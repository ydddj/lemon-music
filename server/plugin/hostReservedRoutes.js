/**
 * 宿主保留路由名 / 路径（服务端登记插件 UI 时拦截）。
 * 请与 src/utils/pluginRouteSync.js 的 HOST_RESERVED_ROUTE_NAMES
 * 以及 src/router.js 静态路由保持同步。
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

export const HOST_RESERVED_ROUTE_PATHS = new Set([
  '/',
  '/login',
  '/change-account',
  '/search',
  '/discover',
  '/discover/playlists',
  '/discover/new-songs',
  '/discover/new-albums',
  '/discover/ranks',
  '/library',
  '/library/search',
  '/library/songs',
  '/library/playlists',
  '/library/album',
  '/library/albums',
  '/library/genres',
  '/library/genre',
  '/library/artists',
  '/library/artist',
  '/library/mood',
  '/podcasts',
  '/podcasts/favorites',
  '/radio',
  '/download',
  '/file-manager',
  '/tag',
  '/tag/track',
  '/settings',
  '/settings/source-probe',
  '/plugins',
  '/about',
  '/auth-callback',
  '/app-auth',
])

export function normalizeHostRoutePath(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  const withSlash = s.startsWith('/') ? s : `/${s}`
  if (withSlash.length > 1) return withSlash.replace(/\/+$/, '')
  return withSlash
}

/** 去掉动态段后的前缀，用于拦截 /podcasts/:id 一类宿主路径被插件抢注 */
export function hostPathConflicts(rawPath) {
  const p = normalizeHostRoutePath(rawPath)
  if (!p) return false
  if (HOST_RESERVED_ROUTE_PATHS.has(p)) return true
  // 宿主有 /podcasts/:id — 禁止插件占用 /podcasts 及其下一级固定段以外的冲突由精确表覆盖
  if (p === '/podcasts' || p.startsWith('/podcasts/')) return true
  if (p.startsWith('/library/')) return true
  if (p.startsWith('/discover/')) return true
  if (p.startsWith('/settings/')) return true
  if (p.startsWith('/app-auth')) return true
  return false
}

export function hostRouteNameConflicts(rawName) {
  const name = String(rawName || '').trim()
  if (!name) return false
  if (HOST_RESERVED_ROUTE_NAMES.has(name)) return true
  // 插件名应使用 plugin: 前缀；裸宿主名一律拒绝
  return false
}
