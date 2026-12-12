/**
 * 按当前浏览器接入环境推断 Subsonic 服务根地址。
 */

function trimHost(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

/**
 * 公网接入用公网 host，局域网用局域网；飞牛统一网关下第三方仍应直连应用端口。
 * @param {{ fallback?: string, port?: number }} [opts]
 * @returns {string}
 */
export function resolveBrowserSubsonicServerUrl(opts = {}) {
  const fallback = trimHost(opts.fallback || '')
  const port = Number(opts.port) > 0 ? Number(opts.port) : 7983
  if (typeof window === 'undefined' || !window.location) return fallback
  try {
    const { protocol, hostname, port: locPort, pathname } = window.location
    if (!hostname || isLoopbackHostname(hostname)) return fallback
    const underFnGateway = /\/app\/lemon-music(\/|$)/i.test(String(pathname || ''))
    if (underFnGateway) {
      return `${protocol}//${hostname}:${port}`
    }
    const host = locPort ? `${hostname}:${locPort}` : hostname
    return `${protocol}//${host}`
  } catch {
    return fallback
  }
}
