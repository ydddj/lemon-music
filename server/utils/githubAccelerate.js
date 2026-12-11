/**
 * GitHub 资源加速：把 raw/api/release 直链包一层代理。
 * 与关于页 FPK 加速同源；此处做轻量顺序尝试（适合小文件/文本）。
 * 下载大文件前请用 about 路由的 Range 测速排序。
 */

/**
 * 优先节点（2026-03 实测可用）+ 备用。
 * @see https://gh-proxy.org/
 * @see https://v4.gh-proxy.org/
 */
export const GITHUB_PROXY_HOSTS = [
  'gh-proxy.org',
  'v4.gh-proxy.org',
  'gh.qfmc0721.cc.cd',
  'cdn.gh-proxy.com',
  'ghfast.top',
  'gh.monlor.com',
  'gh.dpik.top',
  'ghp.keleyaa.com',
  'gh.sixyin.com',
  'gh.ddlc.top',
  'gh.tryxd.cn',
  'git.669966.xyz',
  'ghproxy.icu',
]

export function isGithubOriginUrl(url) {
  const u = String(url || '')
  return /^https?:\/\/(?:raw\.githubusercontent\.com|github\.com|api\.github\.com|objects\.githubusercontent\.com)\//i.test(u)
}

export function mirrorUrlForHost(host, githubUrl) {
  const origin = String(githubUrl || '').trim()
  if (!origin || !host) return ''
  return `https://${host}/${origin}`
}

/**
 * 加速候选：代理节点 → 可选 jsDelivr（仅 raw 路径可转）→ 直连兜底。
 * 非 GitHub 源站链接不套加速器，原样返回，避免把任意 CDN/对象存储地址喂给 gh-proxy。
 * @param {string} githubUrl raw / api / github 直链
 * @param {{ jsdelivr?: string[] }} [opts]
 */
export function buildGithubAccelerateUrls(githubUrl, opts = {}) {
  const origin = String(githubUrl || '').trim()
  if (!origin) return []
  if (!isGithubOriginUrl(origin)) return [origin]
  const list = []
  for (const host of GITHUB_PROXY_HOSTS) {
    list.push(mirrorUrlForHost(host, origin))
  }
  for (const extra of opts.jsdelivr || []) {
    if (extra) list.push(extra)
  }
  list.push(origin)
  return [...new Set(list.filter(Boolean))]
}

/** raw.githubusercontent.com/owner/repo/branch/path → jsDelivr 多线路 */
export function rawToJsdelivrUrls(rawUrl) {
  const m = String(rawUrl || '').match(
    /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i,
  )
  if (!m) return []
  const path = `${m[1]}/${m[2]}@${m[3]}/${m[4]}`
  return [
    `https://cdn.jsdelivr.net/gh/${path}`,
    `https://fastly.jsdelivr.net/gh/${path}`,
    `https://gcore.jsdelivr.net/gh/${path}`,
  ]
}
