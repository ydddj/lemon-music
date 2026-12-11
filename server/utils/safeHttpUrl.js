/**
 * 公网 HTTP(S) URL 校验 + 受控跳转拉取，降低 SSRF 风险。
 * - 解析后 dns.lookup 全部分辨结果，拒绝回环/私网/链路本地等
 * - needle 关闭自动跟随，改为逐跳校验 Location
 */
import dns from 'node:dns/promises'
import net from 'node:net'

export class SafeHttpUrlError extends Error {
  constructor(message, code = 'URL_NOT_PUBLIC') {
    super(message)
    this.name = 'SafeHttpUrlError'
    this.code = code
  }
}

function parseIpv4(ip) {
  const parts = String(ip || '').split('.').map((x) => Number(x))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return parts
}

export function isPrivateOrLocalIp(ip) {
  const raw = String(ip || '').trim().toLowerCase()
  if (!raw) return true

  if (net.isIP(raw) === 4) {
    const p = parseIpv4(raw)
    if (!p) return true
    const [a, b] = p
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a === 255 && b === 255) return true
    return false
  }

  if (net.isIP(raw) === 6) {
    if (raw === '::' || raw === '::1') return true
    if (raw.startsWith('fc') || raw.startsWith('fd')) return true // ULA
    if (raw.startsWith('fe8') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')) return true
    if (raw.startsWith('::ffff:')) {
      const mapped = raw.slice('::ffff:'.length)
      if (net.isIP(mapped) === 4) return isPrivateOrLocalIp(mapped)
    }
    return false
  }
  return true
}

function rejectBlockedHostname(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  if (!h) throw new SafeHttpUrlError('主机名为空')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new SafeHttpUrlError('禁止访问本机/本地主机名')
  }
  if (h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.internal')) {
    throw new SafeHttpUrlError('禁止访问元数据主机名')
  }
}

/**
 * @param {string} raw
 * @returns {Promise<URL>}
 */
export async function assertPublicHttpUrl(raw) {
  let u
  try {
    u = new URL(String(raw || '').trim())
  } catch {
    throw new SafeHttpUrlError('URL 无效')
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new SafeHttpUrlError('仅允许 http/https')
  }
  if (u.username || u.password) {
    throw new SafeHttpUrlError('禁止带用户信息的 URL')
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  rejectBlockedHostname(host)

  if (net.isIP(host)) {
    if (isPrivateOrLocalIp(host)) throw new SafeHttpUrlError('禁止访问内网 IP')
    return u
  }

  let records
  try {
    records = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    throw new SafeHttpUrlError('无法解析主机名')
  }
  if (!records?.length) throw new SafeHttpUrlError('无法解析主机名')
  for (const row of records) {
    if (isPrivateOrLocalIp(row.address)) {
      throw new SafeHttpUrlError('主机名解析到内网地址')
    }
  }
  return u
}

/** 同步预检（仅字符串/IP 字面量，不做 DNS）；适合快速拒绝明显非法 URL */
export function isLikelyPublicHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim())
    if (!['http:', 'https:'].includes(u.protocol)) return false
    if (u.username || u.password) return false
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false
    if (net.isIP(host) && isPrivateOrLocalIp(host)) return false
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|0\.|169\.254\.)/.test(host)) return false
    return true
  } catch {
    return false
  }
}

/**
 * needle GET，手动跟随跳转并逐跳 assertPublicHttpUrl。
 * @param {string} url
 * @param {object} [needleOpts]
 * @param {{ maxRedirects?: number }} [opts]
 */
export async function safeNeedleGet(url, needleOpts = {}, { maxRedirects = 5 } = {}) {
  const { default: needle } = await import('needle')
  let current = String(url || '').trim()
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await assertPublicHttpUrl(current)
    const resp = await needle('get', validated.href, {
      ...needleOpts,
      follow_max: 0,
    })
    const code = Number(resp?.statusCode) || 0
    if (code >= 300 && code < 400) {
      const loc = resp.headers?.location
      if (!loc) throw new SafeHttpUrlError('重定向缺少 Location')
      current = new URL(String(loc), validated).href
      continue
    }
    return resp
  }
  throw new SafeHttpUrlError('重定向次数过多')
}
