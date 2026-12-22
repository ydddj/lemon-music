/**
 * 飞牛原生：TCP 监听地址（LISTEN_HOST）。
 * 默认仅 IPv4 `0.0.0.0`（商店审核：勿默认公网暴露 IPv6 [::]）。
 * 用户可通过开关显式开启双栈 `::`；网页入口仍走统一网关，一般不必开。
 */
import fs from 'fs'
import path from 'path'
import os from 'os'

/** 审核与新装默认：仅 IPv4 全接口，不监听 [::] */
export const DEFAULT_LISTEN_HOST = '0.0.0.0'

const PREF_FILE = 'listen-host.json'

export function isNativeRuntime() {
  return String(process.env.LEMON_NATIVE || '') === '1'
}

export function normalizeListenHost(raw, { nativeFallback = true } = {}) {
  const v = String(raw || '').trim()
  if (!v) {
    if (nativeFallback) return DEFAULT_LISTEN_HOST
    return DEFAULT_LISTEN_HOST
  }
  if (v === '*' || v === '0.0.0.0' || v === '::' || v === '127.0.0.1') return v === '*' ? '0.0.0.0' : v
  return v
}

/** 是否为会绑定 IPv6 的监听（含双栈 ::） */
export function isIpv6ListenHost(host) {
  const h = normalizeListenHost(host)
  return h === '::'
}

export function listenHostFromIpv6Flag(enabled) {
  return enabled ? '::' : DEFAULT_LISTEN_HOST
}

/** 当前进程实际监听（启动时读入的环境变量） */
export function getRuntimeListenHost() {
  return normalizeListenHost(process.env.LISTEN_HOST)
}

function configDir() {
  const fromEnv = String(process.env.CONFIG_PATH || '').trim()
  if (fromEnv) return fromEnv
  // 与 server/index.js 一致：本地开发默认仓库根 config/
  try {
    return path.join(process.cwd(), 'config')
  } catch {
    return ''
  }
}

export function getListenHostPrefPath() {
  const dir = configDir()
  return dir ? path.join(dir, PREF_FILE) : ''
}

function tryReadPrefFile(filePath) {
  if (!filePath) return null
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const host = normalizeListenHost(raw?.host || listenHostFromIpv6Flag(Boolean(raw?.ipv6)))
    return {
      host,
      ipv6: isIpv6ListenHost(host),
      source: 'preference',
      path: filePath,
      updatedAt: String(raw?.updatedAt || ''),
    }
  } catch {
    return null
  }
}

/** 读取用户保存的偏好（未设置则按当前运行时） */
export function readListenHostPreference() {
  const candidates = []
  const configPref = getListenHostPrefPath()
  if (configPref) candidates.push(configPref)
  const pkgEtc = resolvePkgEtcDir()
  if (pkgEtc) candidates.push(path.join(pkgEtc, PREF_FILE))

  let best = null
  for (const p of candidates) {
    const cur = tryReadPrefFile(p)
    if (!cur) continue
    if (!best) {
      best = cur
      continue
    }
    // 取更新时间较新的；同则优先 ipv6=true（避免 etc 旧 false 盖住用户卷上的 true）
    if (cur.updatedAt && best.updatedAt && cur.updatedAt > best.updatedAt) best = cur
    else if (cur.ipv6 && !best.ipv6) best = cur
  }
  if (best) {
    return { host: best.host, ipv6: best.ipv6, source: best.source }
  }
  const host = getRuntimeListenHost()
  return {
    host,
    ipv6: isIpv6ListenHost(host),
    source: 'runtime',
  }
}

/**
 * 启动时把 CONFIG_PATH 偏好同步到 etc/ + app.env，保证下次停启用 shell 能读到。
 */
export function syncListenHostPreferenceToEtc() {
  if (!isNativeRuntime()) return { ok: false, reason: 'not-native' }
  const pref = readListenHostPreference()
  if (pref.source !== 'preference') return { ok: false, reason: 'no-preference' }
  const pkgEtc = resolvePkgEtcDir()
  const written = []
  if (pkgEtc) {
    try {
      writePrefPayload(path.join(pkgEtc, PREF_FILE), {
        host: pref.host,
        ipv6: pref.ipv6,
        updatedAt: new Date().toISOString(),
      })
      written.push(path.join(pkgEtc, PREF_FILE))
    } catch {}
  }
  const envPatch = patchAppEnvListenHost(pref.host)
  return {
    ok: true,
    host: pref.host,
    written,
    appEnvUpdated: Boolean(envPatch.ok),
  }
}

function resolvePkgEtcDir() {
  const pkgEtc = String(process.env.PKGETC_PATH || '').trim()
  if (pkgEtc) return pkgEtc
  const envFile = String(process.env.APP_ENV_FILE || '').trim()
  if (envFile) return path.dirname(envFile)
  const fallback = '/var/apps/lemon-music/etc'
  try {
    if (fs.existsSync(fallback)) return fallback
  } catch {}
  return ''
}

function resolveAppEnvPath() {
  const explicit = String(process.env.APP_ENV_FILE || '').trim()
  if (explicit) return explicit
  const pkgEtc = resolvePkgEtcDir()
  if (pkgEtc) return path.join(pkgEtc, 'app.env')
  return ''
}

function writePrefPayload(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function patchAppEnvListenHost(host) {
  const envPath = resolveAppEnvPath()
  if (!envPath) return { ok: false, reason: 'no-app-env' }
  try {
    let text = ''
    if (fs.existsSync(envPath)) {
      text = fs.readFileSync(envPath, 'utf8')
    }
    const line = `LISTEN_HOST=${host}`
    if (/^LISTEN_HOST=/m.test(text)) {
      text = text.replace(/^LISTEN_HOST=.*$/m, line)
    } else {
      text = `${text.replace(/\s*$/, '')}\n${line}\n`
    }
    fs.mkdirSync(path.dirname(envPath), { recursive: true })
    fs.writeFileSync(envPath, text, 'utf8')
    return { ok: true, path: envPath }
  } catch (e) {
    return { ok: false, reason: e.message || String(e) }
  }
}

/**
 * 保存公网 IPv6 监听开关。需停用再启用后生效。
 * 同时写入 CONFIG_PATH 与 PKGETC（与 app.env 同目录），避免启动脚本读不到用户卷上的偏好。
 * @param {boolean} ipv6Enabled
 */
export function saveListenIpv6Preference(ipv6Enabled) {
  const host = listenHostFromIpv6Flag(Boolean(ipv6Enabled))
  const prefPath = getListenHostPrefPath()
  const pkgEtc = resolvePkgEtcDir()
  const etcPrefPath = pkgEtc ? path.join(pkgEtc, PREF_FILE) : ''
  if (!prefPath && !etcPrefPath) {
    const err = new Error('CONFIG_PATH / PKGETC 未配置，无法保存')
    err.code = 'NO_CONFIG_PATH'
    throw err
  }
  const payload = {
    host,
    ipv6: isIpv6ListenHost(host),
    updatedAt: new Date().toISOString(),
  }
  const written = []
  if (prefPath) {
    writePrefPayload(prefPath, payload)
    written.push(prefPath)
  }
  if (etcPrefPath) {
    try {
      writePrefPayload(etcPrefPath, payload)
      written.push(etcPrefPath)
    } catch {}
  }
  const envPatch = patchAppEnvListenHost(host)
  return {
    ok: true,
    host,
    ipv6: payload.ipv6,
    preferencePath: written[0] || prefPath || etcPrefPath,
    preferencePaths: written,
    appEnvUpdated: Boolean(envPatch.ok),
    restartRequired: true,
    runtimeHost: getRuntimeListenHost(),
    applied: getRuntimeListenHost() === host,
  }
}

export function getListenHostPublicStatus() {
  const pref = readListenHostPreference()
  const runtime = getRuntimeListenHost()
  return {
    native: isNativeRuntime(),
    ipv6: pref.ipv6,
    host: pref.host,
    runtimeHost: runtime,
    runtimeIpv6: isIpv6ListenHost(runtime),
    pendingRestart: pref.host !== runtime,
    defaultHost: DEFAULT_LISTEN_HOST,
    port: getServicePort(),
  }
}

/** 选一个常见局域网 IPv4，供设置页展示连接示例 */
export function pickLanIpv4() {
  try {
    const ifaces = os.networkInterfaces()
    for (const list of Object.values(ifaces || {})) {
      for (const item of list || []) {
        if (!item || item.internal || item.family !== 'IPv4') continue
        const addr = String(item.address || '')
        if (/^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) return addr
      }
    }
    for (const list of Object.values(ifaces || {})) {
      for (const item of list || []) {
        if (!item || item.internal || item.family !== 'IPv4') continue
        return String(item.address || '')
      }
    }
  } catch {}
  return ''
}

export function getServicePort() {
  const n = Number.parseInt(String(process.env.PORT || '7983'), 10)
  return Number.isFinite(n) && n > 0 ? n : 7983
}
