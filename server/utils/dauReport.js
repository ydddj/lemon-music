/**
 * 日活上报：实例心跳（启动 + 默认每 30 分钟），带在线时长与上海时区日/小时。
 *
 * 环境变量：
 *   LEMON_DAU_URL     接收端地址，如 http://host:8099/api/dau/ping
 *   LEMON_DAU_TOKEN   与接收端 DAU_TOKEN 一致
 *   LEMON_DAU_DISABLED=1  关闭上报
 *   LEMON_DAU_HEARTBEAT_MS  心跳间隔（默认 30 分钟；下限 5 分钟）
 */
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { fileURLToPath } from 'url'
import { getAppVersion } from './version.js'
import { getDeployEdition } from './filePaths.js'
import {
  drainFeatureCounts,
  drainQualityCounts,
  drainTagVolumes,
  peekClientSurface,
  restoreFeatureCounts,
  restoreQualityCounts,
  restoreTagVolumes,
} from './featureUsage.js'
import {
  setRemoteFeatureFlagsConfigPath,
  loadRemoteFeatureFlagsFromDisk,
  saveRemoteFeatureFlags,
} from './remoteFeatureFlags.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HEARTBEAT_MS = Math.max(
  5 * 60 * 1000,
  Number(process.env.LEMON_DAU_HEARTBEAT_MS) || 30 * 60 * 1000,
)
const BOOT_DELAY_MS = 5 * 1000
const MAX_ACTIVE_SEC = 30 * 60
const TZ = 'Asia/Shanghai'

let timer = null
let bootTimer = null
let lastBeatAt = 0
let inflight = false

function shanghaiParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(
    fmt.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]),
  )
  let hour = Number(parts.hour)
  if (hour === 24) hour = 0
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
  }
}

function resolveConfigPath() {
  return process.env.CONFIG_PATH || path.join(__dirname, '..', '..', 'config')
}

function installIdPath(configPath) {
  return path.join(configPath, 'dau-install-id.json')
}

function lastBeatPath(configPath) {
  return path.join(configPath, 'dau-last-beat.json')
}

function installReportedPath(configPath) {
  return path.join(configPath, 'dau-install-reported.json')
}

function hasInstallReported(configPath) {
  try {
    return fs.existsSync(installReportedPath(configPath))
  } catch {
    return false
  }
}

function markInstallReported(configPath, event = 'install') {
  try {
    fs.mkdirSync(path.dirname(installReportedPath(configPath)), { recursive: true })
    fs.writeFileSync(
      installReportedPath(configPath),
      JSON.stringify({ at: new Date().toISOString(), event }, null, 2),
      'utf8',
    )
  } catch {}
}

export function getOrCreateInstallId(configPath = resolveConfigPath()) {
  const file = installIdPath(configPath)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const id = String(raw?.installId || '').trim()
    if (id.length >= 8) return id
  } catch {}
  const installId = randomUUID()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ installId, createdAt: new Date().toISOString() }, null, 2), 'utf8')
  } catch (e) {
    console.warn('[dau] 无法写入 installId:', e?.message || e)
  }
  return installId
}

function readLastBeatAt(configPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(lastBeatPath(configPath), 'utf8'))
    const n = Number(raw?.at)
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}

function writeLastBeatAt(configPath, at) {
  try {
    fs.writeFileSync(
      lastBeatPath(configPath),
      JSON.stringify({ at, iso: new Date(at).toISOString() }, null, 2),
      'utf8',
    )
  } catch {}
}

function isDisabled() {
  const flag = String(process.env.LEMON_DAU_DISABLED || '').trim().toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes'
}

function getEndpoint() {
  return String(process.env.LEMON_DAU_URL || '').trim()
}

function getToken() {
  return String(process.env.LEMON_DAU_TOKEN || '').trim()
}

/** ping URL → flags URL（…/api/dau/ping → …/api/dau/flags） */
function getFlagsEndpoint() {
  const ping = getEndpoint()
  if (!ping) return ''
  try {
    const u = new URL(ping)
    u.pathname = u.pathname.replace(/\/ping\/?$/i, '/flags')
    if (!/\/flags\/?$/i.test(u.pathname)) {
      u.pathname = `${u.pathname.replace(/\/$/, '')}/flags`
    }
    return u.toString()
  } catch {
    return ping.replace(/\/ping\/?$/i, '/flags')
  }
}

function applyRemoteFlagsFromPayload(payload, configPath) {
  const flags = payload?.flags
  if (!flags || typeof flags !== 'object') return null
  return saveRemoteFeatureFlags(flags, configPath)
}

/** 主动拉一次开关（不依赖心跳间隔，启动时也会调） */
export async function fetchRemoteFeatureFlagsOnce({ configPath } = {}) {
  const url = getFlagsEndpoint()
  const token = getToken()
  if (!url || !token || isDisabled()) return null
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), 10000)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-DAU-Token': token,
      },
      signal: ac.signal,
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    return applyRemoteFlagsFromPayload(data, configPath)
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

/**
 * @param {{ configPath?: string, event?: string, force?: boolean }} [opts]
 */
export async function reportDailyActive(opts = {}) {
  if (isDisabled()) return { skipped: true, reason: 'disabled' }
  const url = getEndpoint()
  if (!url) return { skipped: true, reason: 'no-url' }
  if (inflight && !opts.force) return { skipped: true, reason: 'inflight' }

  const configPath = opts.configPath || resolveConfigPath()
  const now = Date.now()
  const event = String(opts.event || 'heartbeat')
  const isInstallEvent = event === 'install' || event === 'upgrade'
  const prev = lastBeatAt || readLastBeatAt(configPath) || now
  let activeSec = Math.floor((now - prev) / 1000)
  if (!Number.isFinite(activeSec) || activeSec < 0) activeSec = 0
  if (event === 'boot' || isInstallEvent) activeSec = 0
  if (activeSec > MAX_ACTIVE_SEC) activeSec = MAX_ACTIVE_SEC

  const { day, hour } = shanghaiParts(new Date(now))
  const installId = getOrCreateInstallId(configPath)
  const features = isInstallEvent ? {} : drainFeatureCounts()
  const quality = isInstallEvent ? null : drainQualityCounts()
  const tagVolumes = isInstallEvent ? [] : drainTagVolumes()
  const clientSurfaceSnap = isInstallEvent ? null : peekClientSurface()
  const body = {
    installId,
    appVersion: getAppVersion(),
    platform: process.platform,
    edition: getDeployEdition(),
    event,
    day,
    hour,
    activeSec,
    ts: now,
  }
  if (Object.keys(features).length) body.features = features
  if (quality) body.quality = quality
  if (tagVolumes?.length) body.tagVolumes = tagVolumes
  // 当日访问端绝对值（UA 粗分 + 柠檬客户端 ID + Subsonic）；失败无需回滚
  if (clientSurfaceSnap?.day) {
    body.clientSurface = {
      day: clientSurfaceSnap.day,
      users: clientSurfaceSnap.users,
      hits: clientSurfaceSnap.hits,
      apps: clientSurfaceSnap.apps || {},
      subsonic: clientSurfaceSnap.subsonic || { users: 0, hits: 0 },
    }
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  const token = getToken()
  if (token) headers['X-DAU-Token'] = token

  inflight = true
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), 12000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    })
    if (!res.ok) {
      if (!isInstallEvent) {
        restoreFeatureCounts(features)
        restoreQualityCounts(quality)
        restoreTagVolumes(tagVolumes)
      }
      const text = await res.text().catch(() => '')
      console.warn(`[dau] 上报失败 HTTP ${res.status}: ${text.slice(0, 160)}`)
      return { ok: false, status: res.status }
    }
    lastBeatAt = now
    writeLastBeatAt(configPath, now)
    if (isInstallEvent) markInstallReported(configPath, event)
    let remoteFlags = null
    try {
      const data = await res.json().catch(() => null)
      remoteFlags = applyRemoteFlagsFromPayload(data, configPath)
    } catch {}
    return {
      ok: true,
      day,
      hour,
      activeSec,
      event,
      features,
      quality,
      tagVolumes,
      clientSurface: body.clientSurface,
      flags: remoteFlags,
    }
  } catch (e) {
    if (!isInstallEvent) {
      restoreFeatureCounts(features)
      restoreQualityCounts(quality)
      restoreTagVolumes(tagVolumes)
    }
    if (e?.name !== 'AbortError') {
      console.warn('[dau] 上报失败:', e?.message || e)
    }
    return { ok: false, error: e?.message || String(e) }
  } finally {
    clearTimeout(t)
    inflight = false
  }
}

/**
 * 启动后：若尚未上报过安装完成则先发 install，再 boot；并按间隔 heartbeat（默认 30 分钟）。
 * Docker / 旧 FPK（安装脚本未 curl）靠首次启动补报安装。
 * @param {{ configPath?: string }} [opts]
 */
export function startDauReporter(opts = {}) {
  const configPath = opts.configPath || resolveConfigPath()
  setRemoteFeatureFlagsConfigPath(configPath)
  loadRemoteFeatureFlagsFromDisk(configPath)

  if (isDisabled()) {
    console.info('[dau] 已禁用（LEMON_DAU_DISABLED），跳过上报')
    return () => {}
  }
  if (!getEndpoint()) {
    console.info('[dau] 未配置 LEMON_DAU_URL，跳过上报（发行包需在构建时注入）')
    return () => {}
  }
  console.info(
    `[dau] 上报已启用 → ${getEndpoint()} · edition=${getDeployEdition()} · heartbeat=${Math.round(HEARTBEAT_MS / 60000)}m`,
  )

  lastBeatAt = Date.now()

  const beat = (event) => {
    reportDailyActive({ configPath, event }).catch(() => {})
  }

  if (bootTimer) clearTimeout(bootTimer)
  bootTimer = setTimeout(() => {
    const run = async () => {
      try {
        await fetchRemoteFeatureFlagsOnce({ configPath })
      } catch {}
      try {
        if (!hasInstallReported(configPath)) {
          await reportDailyActive({ configPath, event: 'install', force: true })
        }
      } catch {}
      beat('boot')
    }
    run().catch(() => beat('boot'))
  }, BOOT_DELAY_MS)
  bootTimer.unref?.()

  if (timer) clearInterval(timer)
  timer = setInterval(() => beat('heartbeat'), HEARTBEAT_MS)
  timer.unref?.()

  const onExit = () => {
    // best-effort；进程退出时不一定等得到
    try {
      reportDailyActive({ configPath, event: 'shutdown', force: true })
    } catch {}
  }
  process.once('SIGINT', onExit)
  process.once('SIGTERM', onExit)

  return () => {
    if (bootTimer) clearTimeout(bootTimer)
    if (timer) clearInterval(timer)
    bootTimer = null
    timer = null
  }
}
