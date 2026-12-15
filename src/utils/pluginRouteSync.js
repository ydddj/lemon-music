/**
 * 插件动态路由归一化与安全同步（纯逻辑，无全局单例耦合，便于单测）。
 *
 * 安全约束（BUG-007）：
 * 1. 所有插件动态路由名强制带有 `plugin:${pluginId}:` 前缀；
 * 2. 禁止覆盖或删除任何宿主保留路由名与宿主保留静态路径；
 * 3. 清理动态路由时仅允许移除由本同步器登记的 dynamicNames。
 */

export const HOST_RESERVED_ROUTE_NAMES = new Set([
  'Login',
  'ChangeDefaultAccount',
  'Search',
  'Discover',
  'DiscoverPlaylists',
  'DiscoverNewSongs',
  'DiscoverNewAlbums',
  'DiscoverRanks',
  'Library',
  'LibrarySearch',
  'LibrarySongs',
  'LibraryPlaylists',
  'LibraryAlbum',
  'LibraryAlbums',
  'LibraryGenres',
  'LibraryGenre',
  'LibraryArtists',
  'LibraryArtist',
  'LibraryMood',
  'Podcasts',
  'PodcastFavorites',
  'PodcastFeed',
  'Radio',
  'Download',
  'FileManager',
  'TagEditTrack',
  'Settings',
  'SourceProbe',
  'PluginStore',
  'About',
  'AuthCallback',
  'AppAuthPassthrough',
])

export function normalizeRoutePath(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  const withSlash = s.startsWith('/') ? s : `/${s}`
  if (withSlash.length > 1) return withSlash.replace(/\/+$/, '')
  return withSlash
}

export function normalizePluginRouteName(pluginId, rawName, fallback = '') {
  const pid = String(pluginId || '').trim()
  const prefix = `plugin:${pid}:`
  const base = String(rawName || fallback || 'page').trim() || 'page'
  if (base.startsWith(prefix)) return base
  return `${prefix}${base}`
}

export function orderPluginRoutes(routes) {
  return [...(Array.isArray(routes) ? routes : [])].sort((a, b) => {
    const ad = String(a?.path || '').includes(':') ? 1 : 0
    const bd = String(b?.path || '').includes(':') ? 1 : 0
    if (ad !== bd) return ad - bd
    return (Number(a?.order) || 0) - (Number(b?.order) || 0)
  })
}

export function buildPluginRouteSignature(routes) {
  return JSON.stringify((Array.isArray(routes) ? routes : []).map((row) => ([
    normalizePluginRouteName(row?.pluginId, row?.name, row?.path),
    normalizeRoutePath(row?.path),
    row?.pluginId || '',
    row?.entry || '',
    Boolean(row?.contentFixed),
    Boolean(row?.hidePlayerBar),
    row?.styleEntry || 'mv.css',
    row?.skeleton || 'default',
  ])))
}

/**
 * 收集宿主保留路由名与静态路径（所有已存在且不属于插件动态路由的路由均视为宿主保留路由）。
 */
export function collectReservedHostRoutes(targetRouter, dynamicNames = new Set()) {
  const names = new Set(HOST_RESERVED_ROUTE_NAMES)
  const paths = new Set(['/'])
  const existing = typeof targetRouter?.getRoutes === 'function' ? targetRouter.getRoutes() : []
  for (const r of existing) {
    const name = r?.name ? String(r.name) : ''
    if (name && dynamicNames.has(name)) continue
    if (name) names.add(name)
    const p = normalizeRoutePath(r?.path)
    if (p) paths.add(p)
  }
  return { names, paths }
}

/**
 * 将插件路由安全同步到目标 Vue Router。
 * @param {object} targetRouter
 * @param {Array<object>} routes
 * @param {{ dynamicNames: Set<string>, lastSignature: string, reservedNames?: Set<string>, reservedPaths?: Set<string> }} state
 * @param {(row: object, safeName: string) => object} buildRecord
 */
export function syncPluginRoutesToRouter(targetRouter, routes, state, buildRecord) {
  const dynamicNames = state.dynamicNames
  if (!state.reservedNames || !state.reservedPaths) {
    const collected = collectReservedHostRoutes(targetRouter, dynamicNames)
    state.reservedNames = collected.names
    state.reservedPaths = collected.paths
  }
  const reservedNames = state.reservedNames
  const reservedPaths = state.reservedPaths

  const ordered = orderPluginRoutes(routes)
  const signature = buildPluginRouteSignature(ordered)

  // 解析每条路由的合法目标名（过滤非法/冲突条目）
  const planned = []
  const usedNames = new Set()
  const usedPaths = new Set()
  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i]
    const pid = String(row?.pluginId || '').trim()
    const routePath = normalizeRoutePath(row?.path)
    if (!pid || !routePath || !row?.entry) continue

    // 禁止覆盖宿主保留路径
    if (reservedPaths.has(routePath)) {
      console.warn(`[plugins] 拒绝插件路由覆盖宿主保留路径: ${pid} -> ${routePath}`)
      continue
    }
    if (usedPaths.has(routePath)) {
      console.warn(`[plugins] 跳过重复插件路由路径: ${pid} -> ${routePath}`)
      continue
    }

    let safeName = normalizePluginRouteName(pid, row.name, routePath)
    if (usedNames.has(safeName)) {
      safeName = `${safeName}#${i}`
    }
    // 双保险：绝不允许覆盖任何宿主保留路由名
    if (reservedNames.has(safeName)) {
      console.warn(`[plugins] 拒绝插件路由覆盖宿主保留路由名: ${pid} -> ${safeName}`)
      continue
    }

    usedNames.add(safeName)
    usedPaths.add(routePath)
    planned.push({ row: { ...row, path: routePath }, safeName })
  }

  if (
    signature === state.lastSignature
    && dynamicNames.size === planned.length
    && planned.every(({ safeName }) => dynamicNames.has(safeName) && targetRouter.hasRoute(safeName))
  ) {
    return planned.map(({ row, safeName }) => ({ ...row, registeredName: safeName }))
  }

  // 仅清理之前登记的插件动态路由，绝不触碰宿主静态路由
  for (const name of [...dynamicNames]) {
    if (!reservedNames.has(name) && targetRouter.hasRoute(name)) {
      targetRouter.removeRoute(name)
    }
    dynamicNames.delete(name)
  }

  const registered = []
  for (const { row, safeName } of planned) {
    // 再次确保不会误删宿主路由
    if (targetRouter.hasRoute(safeName)) {
      if (!dynamicNames.has(safeName)) {
        console.warn(`[plugins] 跳过已存在的非插件路由名: ${safeName}`)
        continue
      }
      targetRouter.removeRoute(safeName)
    }
    targetRouter.addRoute(buildRecord(row, safeName))
    dynamicNames.add(safeName)
    registered.push({ ...row, registeredName: safeName })
  }

  state.lastSignature = signature
  return registered
}
