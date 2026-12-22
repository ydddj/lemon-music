/**
 * Vite `base` / 飞牛统一网关前缀。
 * 开发直连时 BASE_URL 为 `/`；FPK 构建为 `/app/lemon-music/`。
 */

export function getBaseUrl() {
  const raw = String(import.meta.env.BASE_URL || '/')
  return raw.endsWith('/') ? raw : `${raw}/`
}

/** 无尾斜杠的前缀，根部署时为空串 */
export function getBasePath() {
  const base = getBaseUrl().replace(/\/+$/, '')
  return base === '' ? '' : base
}

/** 把站内绝对路径挂到当前 base 下（外链原样返回） */
export function withBase(path) {
  if (path == null || path === '') return getBaseUrl()
  const s = String(path)
  if (/^(https?:|data:|blob:|ws:|wss:|\/\/)/i.test(s)) return s
  const prefix = getBasePath()
  if (!prefix) return s.startsWith('/') ? s : `/${s}`
  if (s === prefix || s.startsWith(`${prefix}/`)) return s
  if (s.startsWith('/')) return `${prefix}${s}`
  return `${prefix}/${s}`
}

/**
 * 去掉 Vite/网关 base，得到 Vue Router 可用的站内路径。
 * 浏览器 location.pathname 含 base；router.push 会再拼一次，必须先剥掉。
 */
export function withoutBase(path) {
  if (path == null || path === '') return '/'
  let s = String(path)
  if (/^(https?:|\/\/)/i.test(s)) {
    try {
      const u = new URL(s, typeof location !== 'undefined' ? location.origin : 'http://local')
      s = `${u.pathname}${u.search || ''}`
    } catch {
      return '/'
    }
  }
  const q = s.indexOf('?')
  const hash = s.indexOf('#')
  let cut = s.length
  if (q >= 0) cut = Math.min(cut, q)
  if (hash >= 0) cut = Math.min(cut, hash)
  let pathname = s.slice(0, cut) || '/'
  const suffix = s.slice(cut)
  const prefix = getBasePath()
  if (prefix) {
    // 已叠成 /app/xxx/app/xxx/... 时剥到只剩一层站内路径
    while (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      pathname = pathname === prefix ? '/' : pathname.slice(prefix.length) || '/'
    }
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`
  return `${pathname}${suffix}`
}

/** 登录/鉴权回跳：规范成 router 路径，避免双 base 空白页 */
export function toRouterPath(path, fallback = '/library') {
  const raw = String(path || '').trim()
  if (!raw) return fallback
  const stripped = withoutBase(raw)
  const pathname = stripped.split(/[?#]/)[0] || '/'
  if (pathname === '/login' || pathname.startsWith('/login/')) return fallback
  if (pathname === '/change-account' || pathname.startsWith('/change-account/')) return fallback
  if (!pathname.startsWith('/')) return fallback
  return stripped.startsWith('/') ? stripped : fallback
}
