import { getToken } from './auth.js'
import { withBase } from './appBase.js'

const STREAM_PREFIXES = [
  '/api/play/',
  '/api/tag/cover',
  '/api/v1/play/',
  '/api/v1/tag/cover',
]

/** 是否为本站 HLS 电台代理 / 外链 m3u8（query 里编码的 .m3u8 也算） */
export function isHlsPlayUrl(url) {
  const s = String(url || '')
  if (/\/api\/(?:v1\/)?play\/hls(?:\?|$)/i.test(s)) return true
  // 允许 ...m3u8、...m3u8?x、...m3u8&source=（代理 URL 常见）
  return /\.m3u8(?:\?|#|&|$)/i.test(s.split('#')[0])
}

export function needsStreamAuth(url) {
  if (!url) return false
  const s = String(url)
  if (/\/api\/(?:v1\/)?podcasts\/[^/?#]+\/cover(?:\?|#|$)/i.test(s)) return true
  return STREAM_PREFIXES.some((prefix) => s.includes(prefix))
}

/** 服务端常返回根路径 /api/...；网关部署时补上 base */
export function resolveStreamUrl(url) {
  if (!url) return url
  const s = String(url)
  if (/^(https?:|data:|blob:)/i.test(s)) return s
  if (s.startsWith('/api/') || s.startsWith('/share/') || s.startsWith('/rest/')) {
    return withBase(s)
  }
  return s
}

export function stripStreamAuth(url) {
  if (!url || !needsStreamAuth(url)) return url
  try {
    const u = new URL(url, window.location.origin)
    u.searchParams.delete('token')
    u.searchParams.delete('ticket')
    // 用 %20 重写，避免空格变成 +
    const qs = []
    u.searchParams.forEach((value, key) => {
      qs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    })
    return `${u.pathname}${qs.length ? `?${qs.join('&')}` : ''}`
  } catch {
    return String(url)
      .replace(/([?&])(?:token|ticket)=[^&]*&?/g, '$1')
      .replace(/[?&]$/, '')
  }
}

/** 为 audio/img 等无法带 Header 的媒体请求附加登录凭证（不重编码 path） */
export function withStreamAuth(url) {
  const resolved = resolveStreamUrl(url)
  if (!resolved || !needsStreamAuth(resolved)) return resolved
  // 服务端 play/url 已签发短时效 ticket 时无需再叠 session token
  if (/[?&]ticket=/.test(String(resolved))) return resolved
  const token = getToken()
  if (!token) return resolved
  try {
    const u = new URL(resolved, window.location.origin)
    // 替换旧 token，避免重复键被 Express 解析成数组导致 401
    u.searchParams.set('token', token)
    const qs = []
    u.searchParams.forEach((value, key) => {
      qs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    })
    return `${u.pathname}${qs.length ? `?${qs.join('&')}` : ''}${u.hash || ''}`
  } catch {
    const stripped = String(resolved).replace(/([?&])token=[^&]*/g, '$1').replace(/[?&]$/, '').replace(/\?&/, '?')
    const sep = stripped.includes('?') ? '&' : '?'
    return `${stripped}${sep}token=${encodeURIComponent(token)}`
  }
}
