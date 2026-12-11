import { getDB } from '../db.js'
import {
  applyPreviewAutoClose,
  clearPreviewAutoCloseSkip,
} from './enabledPlatforms.js'
import { platformDisplayName } from './platformCatalog.js'
import { clearCachedPlayUrlsBySource } from './playUrlCache.js'

const HEALTH_KEY = 'source.health'
const WINDOW = 20
const MIN_SAMPLES = 5
const UNHEALTHY_RATIO = 0.5
/** 有「完整」与「试听」两类平台并存时，标为混合 */
const MIXED_OK_RATIO = 0.35

/** 极短占位音频自动短冷却参数（纯内存，不放大 DB 写入） */
const SHORT_AUDIO_THRESHOLD_SEC = 5
const SHORT_COOLDOWN_CONSECUTIVE_THRESHOLD = 2
export const SHORT_COOLDOWN_TTL_MS = 10 * 60 * 1000
const MAX_SHORT_COOLDOWN_ENTRIES = 500

/** 下载期短期健康评分参数（纯内存有界滑动窗口，不写 DB、不永久拉黑） */
export const DOWNLOAD_HEALTH_TTL_MS = 12 * 60 * 1000
const MAX_DOWNLOAD_HEALTH_ENTRIES = 1000
const MAX_DOWNLOAD_HEALTH_EVENTS = 12

/**
 * @type {Map<string, {
 *   sourceId: string,
 *   platform: string,
 *   consecutiveShortCount: number,
 *   cooldownUntil: number,
 *   updatedAt: number,
 * }>}
 */
const shortCooldownMap = new Map()

/**
 * @type {Map<string, {
 *   sourceId: string,
 *   platform: string,
 *   bucket: 'lossless' | 'lossy',
 *   events: Array<{ ok: boolean, weight: number, reason: string, at: number }>,
 *   consecutiveFailures: number,
 *   lastSuccessAt: number,
 *   lastFailureAt: number,
 *   updatedAt: number,
 * }>}
 */
const downloadHealthMap = new Map()

const PLATFORM_LABELS = {
  kw: '酷我',
  kg: '酷狗',
  tx: 'QQ音乐',
  wy: '网易云',
  mg: '咪咕',
  qs: '汽水',
  bili: 'B站',
  ytb: 'YouTube',
  xm: '喜马拉雅',
}

function readAll() {
  const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get(HEALTH_KEY)
  if (!row?.value) return {}
  try {
    const parsed = JSON.parse(row.value)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeAll(map) {
  getDB().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(HEALTH_KEY, JSON.stringify(map))
}

function emptyPlatformBucket() {
  return { outcomes: [] }
}

function emptyEntry() {
  return {
    outcomes: [], // legacy overall window (still maintained)
    byPlatform: {},
    unhealthy: false,
    dismissed: false,
    previewCount: 0,
    sampleCount: 0,
    ratio: 0,
    level: 'unknown',
    updatedAt: '',
  }
}

function normalizePlatform(platform) {
  const p = String(platform || '').trim().toLowerCase()
  if (!p || p === 'local' || p === 'all') return ''
  return p.slice(0, 16)
}

function resolveNowMs(now) {
  if (typeof now === 'function') {
    const v = Number(now())
    if (Number.isFinite(v)) return v
  }
  if (now != null && Number.isFinite(Number(now))) return Number(now)
  return Date.now()
}

function shortCooldownKey(sourceId, platform) {
  return `${sourceId}|${platform}`
}

function pruneShortCooldownMap(nowMs) {
  for (const [k, entry] of shortCooldownMap.entries()) {
    if (entry.cooldownUntil > 0 && nowMs >= entry.cooldownUntil) {
      shortCooldownMap.delete(k)
    }
  }
  while (shortCooldownMap.size > MAX_SHORT_COOLDOWN_ENTRIES) {
    const oldestKey = shortCooldownMap.keys().next().value
    if (!oldestKey) break
    shortCooldownMap.delete(oldestKey)
  }
}

function readShortCooldownEntry(key, nowMs) {
  const entry = shortCooldownMap.get(key)
  if (!entry) return null
  if (entry.cooldownUntil > 0 && nowMs >= entry.cooldownUntil) {
    shortCooldownMap.delete(key)
    return null
  }
  return entry
}

function getSourceShortCooldownSummary(sourceId, opts = {}) {
  const id = String(sourceId || '').trim()
  if (!id) return { shortCooldownRemainingSec: 0, shortCooldownPlatforms: [] }
  const nowMs = resolveNowMs(opts?.now)
  const platforms = []
  let maxRemainingSec = 0
  for (const [key, entry] of shortCooldownMap.entries()) {
    if (entry.sourceId !== id || !entry.platform) continue
    if (entry.cooldownUntil <= 0) continue
    if (nowMs >= entry.cooldownUntil) {
      shortCooldownMap.delete(key)
      continue
    }
    const remainingSec = Math.max(1, Math.ceil((entry.cooldownUntil - nowMs) / 1000))
    if (remainingSec > maxRemainingSec) maxRemainingSec = remainingSec
    platforms.push({
      id: entry.platform,
      label: platformLabel(entry.platform),
      remainingSec,
      consecutiveShortCount: entry.consecutiveShortCount || 0,
    })
  }
  platforms.sort((a, b) => b.remainingSec - a.remainingSec)
  return {
    shortCooldownRemainingSec: maxRemainingSec,
    shortCooldownPlatforms: platforms,
  }
}

export function getSourceShortCooldown(sourceId, platform = '', opts = {}) {
  const id = String(sourceId || '').trim()
  const plat = normalizePlatform(platform)
  if (!id || !plat) {
    return { active: false, remainingSec: 0, cooldownUntil: 0, consecutiveShortCount: 0 }
  }
  const nowMs = resolveNowMs(opts?.now)
  const picked = readShortCooldownEntry(shortCooldownKey(id, plat), nowMs)
  if (!picked) {
    return { active: false, remainingSec: 0, cooldownUntil: 0, consecutiveShortCount: 0 }
  }
  const active = picked.cooldownUntil > nowMs
  const remainingSec = active ? Math.max(1, Math.ceil((picked.cooldownUntil - nowMs) / 1000)) : 0
  return {
    active,
    remainingSec,
    cooldownUntil: active ? picked.cooldownUntil : 0,
    consecutiveShortCount: picked.consecutiveShortCount || 0,
  }
}

export function clearSourceShortCooldown(sourceId, platform = '') {
  const id = String(sourceId || '').trim()
  if (!id) return 0
  const plat = normalizePlatform(platform)
  if (plat) {
    return shortCooldownMap.delete(shortCooldownKey(id, plat)) ? 1 : 0
  }
  let removed = 0
  for (const [key, entry] of shortCooldownMap.entries()) {
    if (entry.sourceId === id) {
      shortCooldownMap.delete(key)
      removed += 1
    }
  }
  return removed
}

function downloadHealthBucket(lossless) {
  return lossless ? 'lossless' : 'lossy'
}

function downloadHealthKey(sourceId, platform, lossless) {
  return `${sourceId}|${platform}|${downloadHealthBucket(lossless)}`
}

function resolveDownloadHealthTtlMs(ttlMs) {
  if (ttlMs != null && Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0) {
    return Number(ttlMs)
  }
  return DOWNLOAD_HEALTH_TTL_MS
}

function downloadFailureWeight(reason) {
  switch (String(reason || '').toLowerCase()) {
    case 'exhausted':
      return -6
    case 'fake_lossless':
    case 'wrong_audio':
    case 'preview_clip':
      return -5
    case 'timeout':
    case 'http_error':
      return -3
    default:
      return -3
  }
}

function pruneDownloadHealthEntry(entry, nowMs, ttlMs) {
  if (!entry || !Array.isArray(entry.events)) return null
  const cutoff = nowMs - ttlMs
  const kept = entry.events.filter((ev) => ev && ev.at > cutoff)
  if (!kept.length) return null
  let consecutiveFailures = 0
  for (let i = kept.length - 1; i >= 0; i -= 1) {
    if (kept[i].ok) break
    consecutiveFailures += 1
  }
  let lastSuccessAt = 0
  let lastFailureAt = 0
  for (const ev of kept) {
    if (ev.ok && ev.at > lastSuccessAt) lastSuccessAt = ev.at
    if (!ev.ok && ev.at > lastFailureAt) lastFailureAt = ev.at
  }
  return {
    ...entry,
    events: kept,
    consecutiveFailures,
    lastSuccessAt,
    lastFailureAt,
    updatedAt: kept[kept.length - 1].at,
  }
}

function pruneDownloadHealthMap(nowMs, ttlMs) {
  for (const [key, entry] of downloadHealthMap.entries()) {
    const valid = pruneDownloadHealthEntry(entry, nowMs, ttlMs)
    if (!valid) {
      downloadHealthMap.delete(key)
    } else if (valid.events.length !== entry.events.length) {
      downloadHealthMap.set(key, valid)
    }
  }
  while (downloadHealthMap.size > MAX_DOWNLOAD_HEALTH_ENTRIES) {
    const oldestKey = downloadHealthMap.keys().next().value
    if (!oldestKey) break
    downloadHealthMap.delete(oldestKey)
  }
}

/**
 * 记录下载期单次音源+平台+音质桶反馈（纯内存短期滑动窗口，不写 DB、不永久拉黑）。
 */
export function recordDownloadSourceFeedback(sourceId, platform = '', {
  lossless = false,
  ok = false,
  reason = '',
  now,
  ttlMs,
} = {}) {
  const id = String(sourceId || '').trim()
  const plat = normalizePlatform(platform)
  if (!id || !plat) return null
  const nowMs = resolveNowMs(now)
  const windowMs = resolveDownloadHealthTtlMs(ttlMs)
  const key = downloadHealthKey(id, plat, lossless)
  const prev = pruneDownloadHealthEntry(downloadHealthMap.get(key), nowMs, windowMs)
  const bucket = downloadHealthBucket(lossless)
  const weight = ok ? (lossless ? 4 : 3) : downloadFailureWeight(reason)
  const events = prev ? [...prev.events] : []
  events.push({
    ok: Boolean(ok),
    weight,
    reason: String(reason || (ok ? 'ok' : 'error')).slice(0, 32),
    at: nowMs,
  })
  while (events.length > MAX_DOWNLOAD_HEALTH_EVENTS) events.shift()

  const next = pruneDownloadHealthEntry({
    sourceId: id,
    platform: plat,
    bucket,
    events,
    consecutiveFailures: 0,
    lastSuccessAt: 0,
    lastFailureAt: 0,
    updatedAt: nowMs,
  }, nowMs, windowMs)

  if (downloadHealthMap.has(key)) downloadHealthMap.delete(key)
  if (next) downloadHealthMap.set(key, next)
  pruneDownloadHealthMap(nowMs, windowMs)
  return getDownloadSourceScore(id, plat, { lossless, now: nowMs, ttlMs: windowMs })
}

/**
 * 查询下载期音源短期健康评分（正分提权、负分降权；窗口过期后自动归零恢复）。
 */
export function getDownloadSourceScore(sourceId, platform = '', {
  lossless = false,
  now,
  ttlMs,
} = {}) {
  const id = String(sourceId || '').trim()
  const plat = normalizePlatform(platform)
  if (!id || !plat) {
    return {
      score: 0,
      okCount: 0,
      failCount: 0,
      consecutiveFailures: 0,
      lastSuccessAt: 0,
      lastFailureAt: 0,
    }
  }
  const nowMs = resolveNowMs(now)
  const windowMs = resolveDownloadHealthTtlMs(ttlMs)
  const key = downloadHealthKey(id, plat, lossless)
  const raw = downloadHealthMap.get(key)
  const valid = pruneDownloadHealthEntry(raw, nowMs, windowMs)
  if (!valid) {
    if (raw) downloadHealthMap.delete(key)
  } else if (valid.events.length !== raw.events.length) {
    downloadHealthMap.set(key, valid)
  }

  let score = 0
  let okCount = 0
  let failCount = 0
  if (valid) {
    for (const ev of valid.events) {
      const age = Math.max(0, nowMs - ev.at)
      // 线性时间衰减：越近的反馈权重越高（最新 1.0 → 窗口尾 0.5）
      const factor = Math.max(0.5, 1 - 0.5 * (age / windowMs))
      score += ev.weight * factor
      if (ev.ok) okCount += 1
      else failCount += 1
    }
    if (valid.consecutiveFailures >= 2) {
      score -= Math.min(12, valid.consecutiveFailures * 2)
    }
  }

  // 叠加试听极短音频短冷却信号（降权但不硬屏蔽）
  const cd = getSourceShortCooldown(id, plat, { now: nowMs })
  if (cd.active) {
    score -= 20
  }

  return {
    score: Math.round(score * 100) / 100,
    okCount,
    failCount,
    consecutiveFailures: valid?.consecutiveFailures || 0,
    lastSuccessAt: valid?.lastSuccessAt || 0,
    lastFailureAt: valid?.lastFailureAt || 0,
  }
}

export function clearDownloadSourceHealth(sourceId = '', platform = '') {
  const id = String(sourceId || '').trim()
  const plat = normalizePlatform(platform)
  if (!id && !plat) {
    const n = downloadHealthMap.size
    downloadHealthMap.clear()
    return n
  }
  let removed = 0
  for (const [key, entry] of downloadHealthMap.entries()) {
    if (id && entry.sourceId !== id) continue
    if (plat && entry.platform !== plat) continue
    downloadHealthMap.delete(key)
    removed += 1
  }
  return removed
}

function platformLabel(key) {
  return PLATFORM_LABELS[key] || platformDisplayName(key)
}

function summarizeOutcomes(outcomes) {
  const list = Array.isArray(outcomes) ? outcomes : []
  const sampleCount = list.length
  const previewCount = list.filter((x) => x === 1).length
  const ratio = sampleCount ? previewCount / sampleCount : 0
  const marked = sampleCount >= MIN_SAMPLES && ratio >= UNHEALTHY_RATIO
  const okEnough = sampleCount >= MIN_SAMPLES && ratio <= MIXED_OK_RATIO
  return {
    sampleCount,
    previewCount,
    ratio: Math.round(ratio * 1000) / 1000,
    marked,
    okEnough,
  }
}

function buildPlatformViews(byPlatform) {
  const views = []
  for (const [id, bucket] of Object.entries(byPlatform || {})) {
    const s = summarizeOutcomes(bucket?.outcomes)
    if (!s.sampleCount) continue
    let level = 'unknown'
    if (s.marked) level = 'preview'
    else if (s.okEnough) level = 'ok'
    else if (s.sampleCount >= MIN_SAMPLES) level = 'watch'
    views.push({
      id,
      label: platformLabel(id),
      level,
      sampleCount: s.sampleCount,
      previewCount: s.previewCount,
      ratio: s.ratio,
    })
  }
  views.sort((a, b) => b.sampleCount - a.sampleCount)
  return views
}

function deriveLevel(overall, platforms) {
  const previewPlatforms = platforms.filter((p) => p.level === 'preview')
  const okPlatforms = platforms.filter((p) => p.level === 'ok')
  if (previewPlatforms.length && okPlatforms.length) return 'mixed'
  if (overall.marked) return okPlatforms.length ? 'mixed' : 'preview'
  if (previewPlatforms.length) return 'preview'
  return 'ok'
}

function buildTip(level, overall, platforms) {
  if (level !== 'preview' && level !== 'mixed') return ''
  const pct = Math.round((overall.ratio || 0) * 100)
  const base = overall.sampleCount
    ? `近 ${overall.sampleCount} 次取链中约 ${pct}% 为试听片段`
    : '近期多次检测到试听片段'

  const previewNames = platforms.filter((p) => p.level === 'preview').map((p) => p.label)
  const okNames = platforms.filter((p) => p.level === 'ok').map((p) => p.label)

  if (level === 'mixed') {
    const previewPart = previewNames.length ? `${previewNames.join('、')} 多为试听` : '部分平台多为试听'
    const okPart = okNames.length ? `${okNames.join('、')} 较完整` : '另有平台相对完整'
    return `${base}。此音源内平台质量不一：${previewPart}，${okPart}。可继续使用，但下载/播放时注意平台；建议同时激活其他更完整的音源作兜底。`
  }

  if (previewNames.length) {
    return `${base}（${previewNames.join('、')}）。多数情况下只能听短片段，完整曲请换其他音源或同时激活备用音源。`
  }
  return `${base}，音源可能主要为试听。完整曲请更换或额外激活其他音源。`
}

function summarize(entry, sourceId = '') {
  const outcomes = Array.isArray(entry.outcomes) ? entry.outcomes : []
  const byPlatform = entry.byPlatform && typeof entry.byPlatform === 'object' ? entry.byPlatform : {}
  const overall = summarizeOutcomes(outcomes)
  const platforms = buildPlatformViews(byPlatform)
  let level = deriveLevel(overall, platforms)
  if (overall.sampleCount < MIN_SAMPLES && !platforms.some((p) => p.level === 'preview')) {
    level = 'unknown'
  }
  const shouldWarn = (level === 'preview' || level === 'mixed') && !entry.dismissed
  const sid = String(sourceId || entry.sourceId || '').trim()
  return {
    ...entry,
    ...(sid ? { sourceId: sid } : {}),
    outcomes,
    byPlatform,
    sampleCount: overall.sampleCount,
    previewCount: overall.previewCount,
    ratio: overall.ratio,
    level,
    unhealthy: shouldWarn,
    platforms,
    tip: shouldWarn ? buildTip(level, overall, platforms) : '',
    badge: level === 'mixed' ? '部分平台试听' : (level === 'preview' ? '多为试听' : ''),
    updatedAt: entry.updatedAt || '',
  }
}

function pushOutcome(list, isPreview) {
  const next = Array.isArray(list) ? [...list] : []
  next.push(isPreview ? 1 : 0)
  while (next.length > WINDOW) next.shift()
  return next
}

/** Record one outcome for a source. isPreview=true means clip/trial length. */
export function recordSourceHealthOutcome(sourceId, isPreview, platform = '', userId = null, opts = {}) {
  const id = String(sourceId || '').trim()
  if (!id) return null
  const previewFlag = Boolean(isPreview)
  const map = readAll()
  const prev = map[id] || emptyEntry()
  const outcomes = pushOutcome(prev.outcomes, previewFlag)
  const byPlatform = { ...(prev.byPlatform && typeof prev.byPlatform === 'object' ? prev.byPlatform : {}) }
  const plat = normalizePlatform(platform)
  if (plat) {
    const bucket = byPlatform[plat] || emptyPlatformBucket()
    byPlatform[plat] = { outcomes: pushOutcome(bucket.outcomes, previewFlag) }
  }

  let dismissed = Boolean(prev.dismissed)
  const draft = summarize({
    ...prev,
    outcomes,
    byPlatform,
    dismissed,
    updatedAt: new Date().toISOString(),
  }, id)
  // recovered → clear dismiss; still bad → keep dismissed until user sees again after new samples
  if (draft.level === 'ok' || draft.level === 'unknown') dismissed = false

  const next = summarize({
    ...prev,
    outcomes,
    byPlatform,
    dismissed,
    updatedAt: new Date().toISOString(),
  }, id)
  map[id] = next
  writeAll(map)

  // < 5s 极短占位音频自动短冷却（纯内存状态机；仅归属明确平台时生效，杜绝空平台触发全平台全局冷却与跨平台清缓存）
  if (plat) {
    const nowMs = resolveNowMs(opts?.now)
    const ttlMs = (opts?.cooldownTtlMs != null && Number.isFinite(Number(opts.cooldownTtlMs)) && Number(opts.cooldownTtlMs) > 0)
      ? Number(opts.cooldownTtlMs)
      : SHORT_COOLDOWN_TTL_MS
    const actualSec = opts?.actualSec != null ? Number(opts.actualSec) : NaN
    const cdKey = shortCooldownKey(id, plat)
    if (!previewFlag) {
      shortCooldownMap.delete(cdKey)
    } else if (Number.isFinite(actualSec) && actualSec > 0 && actualSec < SHORT_AUDIO_THRESHOLD_SEC) {
      const existing = readShortCooldownEntry(cdKey, nowMs)
      const consecutiveShortCount = (existing?.consecutiveShortCount || 0) + 1
      let cooldownUntil = existing?.cooldownUntil || 0
      if (consecutiveShortCount >= SHORT_COOLDOWN_CONSECUTIVE_THRESHOLD) {
        cooldownUntil = nowMs + ttlMs
        clearCachedPlayUrlsBySource(id, plat)
      }
      if (shortCooldownMap.has(cdKey)) shortCooldownMap.delete(cdKey)
      shortCooldownMap.set(cdKey, {
        sourceId: id,
        platform: plat,
        consecutiveShortCount,
        cooldownUntil,
        updatedAt: nowMs,
      })
      pruneShortCooldownMap(nowMs)
    } else if (Number.isFinite(actualSec) && actualSec >= SHORT_AUDIO_THRESHOLD_SEC) {
      const existing = readShortCooldownEntry(cdKey, nowMs)
      if (existing) {
        if (existing.cooldownUntil > nowMs) {
          shortCooldownMap.set(cdKey, {
            ...existing,
            consecutiveShortCount: 0,
            updatedAt: nowMs,
          })
        } else {
          shortCooldownMap.delete(cdKey)
        }
      }
    }
  }

  if (userId && plat) {
    const platView = (next.platforms || []).find((p) => p.id === plat)
    if (platView?.level === 'preview') {
      applyPreviewAutoClose(userId, id, plat, platView.label)
    } else if (platView?.level === 'ok') {
      clearPreviewAutoCloseSkip(userId, id, plat)
    }
  }
  return next
}

export function getSourceHealth(sourceId) {
  const id = String(sourceId || '').trim()
  if (!id) return null
  const map = readAll()
  if (!map[id]) return null
  return summarize(map[id], id)
}

export function getAllSourceHealth() {
  const map = readAll()
  const out = {}
  for (const [id, entry] of Object.entries(map)) {
    out[id] = summarize(entry, id)
  }
  return out
}

/** User dismisses the badge until health recovers or worsens again after new samples. */
export function dismissSourceHealth(sourceId) {
  const id = String(sourceId || '').trim()
  if (!id) return null
  const map = readAll()
  const prev = map[id] || emptyEntry()
  const next = summarize({
    ...prev,
    dismissed: true,
    updatedAt: new Date().toISOString(),
  }, id)
  next.unhealthy = false
  next.tip = ''
  next.badge = ''
  map[id] = { ...next, dismissed: true }
  writeAll(map)
  return getSourceHealth(id)
}

export function clearSourceHealth(sourceId) {
  const id = String(sourceId || '').trim()
  if (!id) return
  const map = readAll()
  delete map[id]
  writeAll(map)
  clearSourceShortCooldown(id)
  clearDownloadSourceHealth(id)
}

export function sourceHealthPublicView(entry, sourceId = '', opts = {}) {
  const resolvedId = String(sourceId || entry?.sourceId || '').trim()
  const cooldown = getSourceShortCooldownSummary(resolvedId, opts)
  if (!entry) {
    if (!cooldown.shortCooldownRemainingSec) return null
    return {
      unhealthy: false,
      level: 'unknown',
      badge: '',
      tip: '',
      previewCount: 0,
      sampleCount: 0,
      ratio: 0,
      platforms: [],
      shortCooldownRemainingSec: cooldown.shortCooldownRemainingSec,
      shortCooldownPlatforms: cooldown.shortCooldownPlatforms,
    }
  }
  const summarized = entry.level ? entry : summarize(entry, resolvedId)
  return {
    unhealthy: Boolean(summarized.unhealthy),
    level: summarized.level || 'unknown',
    badge: summarized.unhealthy ? (summarized.badge || '') : '',
    tip: summarized.unhealthy ? (summarized.tip || '') : '',
    previewCount: summarized.previewCount || 0,
    sampleCount: summarized.sampleCount || 0,
    ratio: summarized.ratio || 0,
    platforms: (summarized.platforms || []).map((p) => ({
      id: p.id,
      label: p.label,
      level: p.level,
      sampleCount: p.sampleCount,
      previewCount: p.previewCount,
      ratio: p.ratio,
    })),
    shortCooldownRemainingSec: cooldown.shortCooldownRemainingSec,
    shortCooldownPlatforms: cooldown.shortCooldownPlatforms,
  }
}
