/**
 * 统一同曲身份（查重 / 搜索对照本地 / 下载已存在 / 最近播放去重）。
 *
 * 口径：
 * - 繁简统一为简体后再比
 * - 歌名剥尾部杂文括号（英/Duet/国语等），可选再剥 Live/Remix（查重清理）
 * - 歌手取主唱；同名异人不算重复
 * - 跨平台身份默认：版本冲突（Live vs 原版）不合并；双方有时长时相差 ≤5s
 */

import { toSimplified } from './zhT2s.js'

/** 真版本标记：身份合并时冲突则不并；查重清理时会剥掉用于归组 */
export const VERSION_TAG_RE =
  /\b(live|remix|mix|cover|inst\.?|instrumental|acoustic|demo|edit|bootleg|karaoke|unplugged|remaster(?:ed)?|伴奏|纯音乐|钢琴曲|弦乐|现场|翻唱|串烧|慢摇|dj\s*版|dj版)\b/i

const VERSION_INNER_RE =
  /^(?:.*\b)?(?:live|remix|mix|cover|inst\.?|instrumental|acoustic|demo|edit|ver\.?|version|remaster(?:ed)?|mono|stereo|explicit|clean|radio|extended|bonus|karaoke|unplugged|伴奏|纯音乐|钢琴曲|弦乐|现场|完整版|正式版|翻唱|慢摇|加速|减速|剪辑|纯享|dj)\b|(?:.*版)$/i

const VERSION_TAIL_RE =
  /\s*(?:[-–—_～~]\s*)?(?:live|remix|mix|cover|inst\.?|instrumental|acoustic|demo|edit|ver\.?|version|remaster(?:ed)?|karaoke|unplugged|伴奏|纯音乐|钢琴曲|弦乐|现场|完整版|正式版|翻唱|慢摇|dj)(?:\s*版)?\s*$/i

/** 尾部「杂文」括号：语言/合唱说明等，剥掉后仍算同一首歌 */
const NOISE_INNER_RE =
  /^(?:英|粤|国|中|日|韩|英语|英文|国语|粤语|中文|日语|韩语|原曲|原版|电台|广播|剧场|电影|电视剧|片头|片尾|插曲|主题曲|推广曲|宣传曲|duet(?:\s*(?:with|w\.?|feat\.?|ft\.?).*)?|合唱|对唱|男女对唱|独唱|伴唱)$/i

const FEAT_RE = /(?:feat\.?|ft\.?|featuring|with)\b/i

function collapseSpace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

function stripDecorChars(text) {
  return collapseSpace(
    String(text || '')
      .replace(/[《》「」『』【】[\]()（）·・._\-–—]/g, ' ')
      .toLowerCase(),
  )
}

function isVersionInner(inner) {
  const s = String(inner || '').trim()
  if (!s) return false
  if (FEAT_RE.test(s)) return false
  return VERSION_INNER_RE.test(s)
}

function isNoiseInner(inner) {
  const s = String(inner || '').trim()
  if (!s) return true
  // Duet / Chorus 说明（可含 with xxx），优先当杂文
  if (/^(?:duet|chorus|solo)\b/i.test(s)) return true
  // feat. 合作信息保留（与 Duet 标注区分）
  if (FEAT_RE.test(s)) return false
  // Part 2 / 续集等是曲目区分，不剥
  if (/\b(?:part|pt\.?|vol\.?|disc|cd)\s*\d*\b|[续上下前后篇章曲]/i.test(s)) return false
  if (isVersionInner(s)) return true
  if (NOISE_INNER_RE.test(s)) return true
  // 短英文语言码：英 / EN / JP
  if (/^[a-z]{1,3}$/i.test(s)) return true
  if (/^(?:instrumental|karaoke)\b/i.test(s)) return true
  return false
}

/**
 * 剥尾部括号杂文；stripVersions=true 时再剥 Live/Remix 等（查重清理用）
 * @param {string} title
 * @param {{ stripVersions?: boolean }} [opts]
 */
export function canonicalizeTitle(title, opts = {}) {
  const stripVersions = Boolean(opts.stripVersions)
  let t = collapseSpace(toSimplified(title)).toLowerCase()
  if (!t) return ''

  let prev = ''
  while (t && t !== prev) {
    prev = t
    t = t.replace(/\s*[\(\[（【]([^\)\]）】]*)[\)\]）】]\s*$/u, (full, inner) => {
      if (stripVersions) return isVersionInner(inner) || isNoiseInner(inner) ? '' : full
      // 身份模式：只剥杂文，保留真版本括号供 versionTagsConflict 检测
      return isNoiseInner(inner) && !isVersionInner(inner) ? '' : full
    })
    if (stripVersions) t = t.replace(VERSION_TAIL_RE, '')
    // 语言短标签无括号时也剥
    t = t.replace(/\s*(?:国语|粤语|英语|英文|中文|日语|韩语|电台版)\s*$/gi, '')
    t = collapseSpace(t)
  }

  t = stripDecorChars(t)
  // 去掉所有空白，便于 JENNY我不会 ↔ Jenny 我不會
  t = t.replace(/\s+/g, '')
  return t
}

export function normalizeSongTitle(name) {
  return canonicalizeTitle(name, { stripVersions: false })
}

export function normalizeSongArtist(artist) {
  if (!artist) return ''
  const primary = String(artist).split(/[/／,，&＆+、]/)[0] || ''
  return stripDecorChars(toSimplified(primary)).replace(/\s+/g, '')
}

/**
 * 查重分组键：剥版本 + 杂文后的 歌名|歌手
 * @param {string} title
 * @param {string} artist
 */
export function songDupKey(title, artist) {
  const t = canonicalizeTitle(title, { stripVersions: true })
  const a = normalizeSongArtist(artist)
  if (!t) return ''
  return `${t}\n${a}`
}

function extractVersionTags(name) {
  const text = String(name || '')
  const tags = new Set()
  const re = new RegExp(VERSION_TAG_RE.source, 'gi')
  let m
  while ((m = re.exec(text))) tags.add(m[1].toLowerCase().replace(/\s+/g, ''))
  return tags
}

function versionTagsConflict(a, b) {
  const ta = extractVersionTags(a)
  const tb = extractVersionTags(b)
  if (!ta.size && !tb.size) return false
  if (ta.size !== tb.size) return true
  for (const t of ta) {
    if (!tb.has(t)) return true
  }
  return false
}

export function parseTrackDurationSec(track) {
  const rawMs = Number(track?.durationMs)
  if (Number.isFinite(rawMs) && rawMs > 0) return rawMs / 1000
  const raw = track?.duration ?? track?.interval ?? 0
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 10000 ? raw / 1000 : raw
  }
  const s = String(raw || '').trim()
  if (!s) return 0
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s)
    return n > 10000 ? n / 1000 : n
  }
  const parts = s.split(':').map((p) => Number(p))
  if (parts.some((n) => Number.isNaN(n))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return 0
}

function trackTitle(track) {
  return track?.name || track?.title || track?.parsedTitle || ''
}

function trackArtist(track) {
  return track?.singer || track?.artist || track?.parsedArtist || ''
}

/**
 * 跨平台 / 列表同曲判定。
 * @param {object} a
 * @param {object} b
 * @param {{ maxDurationDiffSec?: number, ignoreVersion?: boolean }} [opts]
 */
export function isSameSongIdentity(a, b, opts = {}) {
  if (!a || !b) return false
  const keyA = String(a.key || '')
  const keyB = String(b.key || '')
  if (keyA && keyB && keyA === keyB) return true

  const titleA = normalizeSongTitle(trackTitle(a))
  const titleB = normalizeSongTitle(trackTitle(b))
  if (!titleA || !titleB || titleA !== titleB) return false

  const artistA = normalizeSongArtist(trackArtist(a))
  const artistB = normalizeSongArtist(trackArtist(b))
  if (!artistA || !artistB || artistA !== artistB) return false

  if (!opts.ignoreVersion) {
    if (versionTagsConflict(trackTitle(a), trackTitle(b))) return false
  }

  // maxDurationDiffSec === null → 不比时长；未传则默认 5 秒
  if (opts.maxDurationDiffSec !== null) {
    const limit = Number.isFinite(opts.maxDurationDiffSec) ? opts.maxDurationDiffSec : 5
    const durA = parseTrackDurationSec(a)
    const durB = parseTrackDurationSec(b)
    if (durA > 0 && durB > 0 && Math.abs(durA - durB) > limit) return false
  }

  return true
}

/** 下载/索引「是否已有」：同曲身份，忽略时长；版本杂文已在标题归一中处理 */
export function isSameSongForLibraryMatch(a, b) {
  return isSameSongIdentity(a, b, { maxDurationDiffSec: null, ignoreVersion: true })
}

export function findSameSongIndex(list, track) {
  if (!Array.isArray(list) || !track) return -1
  const key = String(track.key || '')
  if (key) {
    const byKey = list.findIndex((item) => item?.key === key)
    if (byKey >= 0) return byKey
  }
  return list.findIndex((item) => isSameSongIdentity(item, track))
}

export function mergeSameSongSnapshots(prev, next) {
  if (!prev) return next
  if (!next) return prev
  const prevCover = prev.picUrl || prev.img || prev.cover || ''
  const nextCover = next.picUrl || next.img || next.cover || ''
  const cover = nextCover || prevCover
  const prevAt = Number(prev.playedAt || prev.updatedAt || prev.savedAt || 0)
  const nextAt = Number(next.playedAt || next.updatedAt || next.savedAt || 0)
  const newerIsNext = nextAt >= prevAt
  const base = newerIsNext ? { ...prev, ...next } : { ...next, ...prev }
  const count = Math.max(Number(prev.count) || 0, Number(next.count) || 0)
  const playedSec = Math.max(Number(prev.playedSec) || 0, Number(next.playedSec) || 0)
  return {
    ...base,
    key: newerIsNext ? (next.key || prev.key) : (prev.key || next.key),
    picUrl: cover,
    img: cover,
    hasPicture: Boolean(cover || base.hasPicture),
    name: base.name || prev.name || next.name,
    singer: base.singer || prev.singer || next.singer,
    album: base.album || prev.album || next.album,
    duration: base.duration || prev.duration || next.duration,
    interval: base.interval || prev.interval || next.interval,
    ...(count ? { count } : {}),
    ...(playedSec ? { playedSec } : {}),
  }
}

export function dedupeSameSongs(list) {
  if (!Array.isArray(list) || list.length < 2) return Array.isArray(list) ? list : []
  const out = []
  for (const item of list) {
    if (!item) continue
    const idx = findSameSongIndex(out, item)
    if (idx < 0) out.push(item)
    else out[idx] = mergeSameSongSnapshots(out[idx], item)
  }
  return out
}

function recentRowLocalPathNorm(row) {
  if (!row || typeof row !== 'object') return ''
  const key = String(row.key || '').trim()
  const raw = row.localPath || row.filePath || (key.startsWith('local:') ? key.slice(6) : '')
  return String(raw || '').trim().replace(/\\/g, '/').toLowerCase()
}

function findMatchingRecentIndex(list, item) {
  if (!Array.isArray(list) || !item) return -1
  const byIdentity = findSameSongIndex(list, item)
  if (byIdentity >= 0) return byIdentity
  const tid = String(item.trackId || item.id || '').trim()
  const pathNorm = recentRowLocalPathNorm(item)
  return list.findIndex((row) => {
    if (!row) return false
    if (tid) {
      const rTid = String(row.trackId || row.id || '').trim()
      if (rTid && rTid === tid) return true
    }
    if (pathNorm) {
      const rPath = recentRowLocalPathNorm(row)
      if (rPath && rPath === pathNorm) return true
    }
    return false
  })
}

/**
 * 合并两份最近播放列表（服务端 + 本地）：
 * - 同曲（按 key / trackId / localPath / 歌名+歌手）合并元数据并取更晚的 playedAt；
 * - 按 playedAt 降序排列（同时间戳保持 primary 优先顺序），避免网页端用旧快照覆盖 Subsonic scrobble。
 */
export function mergeRecentPlaysLists(primary = [], secondary = [], { limit = 200 } = {}) {
  const max = Math.max(1, Number(limit) || 200)
  const merged = []
  const orderMap = new WeakMap()
  let seq = 0

  const absorb = (list) => {
    if (!Array.isArray(list)) return
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const idx = findMatchingRecentIndex(merged, raw)
      if (idx < 0) {
        const singer = raw.singer || raw.artist || ''
        const artist = raw.artist || raw.singer || ''
        const name = raw.name || raw.title || ''
        const title = raw.title || raw.name || ''
        const normalized = {
          ...raw,
          ...(name ? { name } : {}),
          ...(title ? { title } : {}),
          ...(singer ? { singer } : {}),
          ...(artist ? { artist } : {}),
          playedAt: Number(raw.playedAt) || 0,
        }
        orderMap.set(normalized, seq++)
        merged.push(normalized)
      } else {
        const prev = merged[idx]
        const prevOrder = orderMap.get(prev) ?? seq++
        const nextPlayedAt = Math.max(Number(prev.playedAt) || 0, Number(raw.playedAt) || 0)
        const combined = mergeSameSongSnapshots(prev, raw)
        const singer = combined.singer || combined.artist || prev.singer || prev.artist || raw.singer || raw.artist || ''
        const artist = combined.artist || combined.singer || prev.artist || prev.singer || raw.artist || raw.singer || ''
        const name = combined.name || combined.title || prev.name || raw.name || ''
        const title = combined.title || combined.name || prev.title || raw.title || ''
        const nextRow = {
          ...combined,
          ...(name ? { name } : {}),
          ...(title ? { title } : {}),
          ...(singer ? { singer } : {}),
          ...(artist ? { artist } : {}),
          playedAt: nextPlayedAt,
        }
        orderMap.set(nextRow, prevOrder)
        merged[idx] = nextRow
      }
    }
  }

  absorb(primary)
  absorb(secondary)

  return merged
    .sort((a, b) => (Number(b.playedAt) || 0) - (Number(a.playedAt) || 0)
      || (orderMap.get(a) ?? 0) - (orderMap.get(b) ?? 0))
    .slice(0, max)
}
