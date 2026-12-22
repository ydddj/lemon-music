import { ref } from 'vue'

export const isRouteLoading = ref(false)
/** 全屏骨架：仅冷启动/首次进入某页时展示，已访问过的主 Tab 不再挡内容 */
export const showRouteSkeletonOverlay = ref(false)
export const pendingRoutePage = ref('default')

/** 防止骨架一直不关（触控预加载后未真正跳转、导航中断等） */
let safetyTimer = null
let finishTimer = null
let loadingToken = 0
let loadingStartedAt = 0
const ROUTE_LOADING_SAFETY_MS = 3500
/** 挡住点穿到新页「返回」的残留点击 */
const ROUTE_LOADING_MIN_MS = 180
/** 等异步路由 CSS 落到 document 的上限，避免 NAS 慢链永远卡骨架 */
const ROUTE_CSS_WAIT_MS = 700
/** 已成功进入过的页面骨架键，再次进入只保留顶栏细进度 */
const warmRoutePages = new Set()

export function getRouteLoadingToken() {
  return loadingToken
}

const ROUTE_PAGE_MAP = {
  Search: 'search',
  Discover: 'discover',
  DiscoverPlaylists: 'discover',
  DiscoverNewSongs: 'discover',
  DiscoverNewAlbums: 'discover',
  DiscoverRanks: 'discover',
  Library: 'library',
  LibrarySearch: 'library',
  LibraryPlaylists: 'library',
  LibraryAlbum: 'library',
  LibraryAlbums: 'library',
  LibraryGenres: 'library',
  LibraryGenre: 'library',
  LibraryArtists: 'library',
  LibraryArtist: 'library',
  LibraryMood: 'library',
  Podcasts: 'podcasts',
  PodcastFeed: 'podcasts',
  PodcastFavorites: 'podcasts',
  PodcastCatalog: 'podcasts',
  PluginMv: 'mv',
  PluginMvPlayer: 'mv',
  Radio: 'radio',
  Download: 'download',
  FileManager: 'file-manager',
  TagEditTrack: 'tag',
  Settings: 'settings',
  SourceProbe: 'settings',
  PluginStore: 'plugins',
  About: 'about',
}

const PATH_PAGE_MAP = {
  '/search': 'search',
  '/discover': 'discover',
  '/library': 'library',
  '/podcasts': 'podcasts',
  '/radio': 'radio',
  '/download': 'download',
  '/file-manager': 'file-manager',
  '/tag': 'file-manager',
  '/settings': 'settings',
  '/settings/source-probe': 'settings',
  '/plugins': 'plugins',
  '/about': 'about',
}

const prefetchers = {
  '/search': () => import('../views/Search.vue'),
  '/discover': () => import('../views/Discover.vue'),
  '/library': () => import('../views/Library.vue'),
  '/library/mood': () => import('../views/LibraryMood.vue'),
  '/podcasts': () => import('../views/Podcasts.vue'),
  '/radio': () => import('../views/Radio.vue'),
  '/download': () => import('../views/Download.vue'),
  '/file-manager': () => import('../views/FileManager.vue'),
  '/tag': () => import('../views/FileManager.vue'),
  '/settings': () => import('../views/Settings.vue'),
  '/settings/source-probe': () => import('../views/SourceProbe.vue'),
  '/plugins': () => import('../views/PluginStore.vue'),
  '/about': () => import('../views/About.vue'),
}

const prefetched = new Set()

function resolvePage(to) {
  if (typeof to === 'string') {
    const path = to.split('?')[0]
    if (PATH_PAGE_MAP[path]) return PATH_PAGE_MAP[path]
    if (path.startsWith('/discover')) return 'discover'
    if (path.startsWith('/library')) return 'library'
    if (path.startsWith('/podcasts')) return 'podcasts'
    if (path.startsWith('/mv')) return 'mv'
    if (path.startsWith('/radio')) return 'radio'
    if (path.startsWith('/tag')) return 'tag'
    if (path.startsWith('/file-manager')) return 'file-manager'
    if (path.startsWith('/settings')) return 'settings'
    if (path.startsWith('/plugins')) return 'plugins'
    return 'default'
  }
  return ROUTE_PAGE_MAP[to.name] || 'default'
}

/** 强制收起导航骨架/进度（路由已落地或点击被取消时用） */
export function cancelRouteLoadingIfStillOn(_path) {
  if (!isRouteLoading.value && !showRouteSkeletonOverlay.value) return false
  hideRouteLoading()
  return true
}

function clearLoadingTimers() {
  if (safetyTimer) {
    clearTimeout(safetyTimer)
    safetyTimer = null
  }
  if (finishTimer) {
    clearTimeout(finishTimer)
    finishTimer = null
  }
}

function hideRouteLoading() {
  clearLoadingTimers()
  isRouteLoading.value = false
  showRouteSkeletonOverlay.value = false
}

export function startRouteLoading(to) {
  const page = resolvePage(to)
  pendingRoutePage.value = page
  isRouteLoading.value = true
  // 已进过的页（含 keep-alive 回访）不再盖全屏骨架，避免固定素材页每次空白闪一下
  showRouteSkeletonOverlay.value = !warmRoutePages.has(page)
  loadingToken += 1
  const token = loadingToken
  loadingStartedAt = Date.now()
  clearLoadingTimers()
  safetyTimer = setTimeout(() => {
    if (token !== loadingToken) return
    hideRouteLoading()
  }, ROUTE_LOADING_SAFETY_MS)
  return token
}

/** 生产构建里路由 CSS 是独立 link；JS chunk resolve 后样式表可能还在下 */
export function waitForPendingStylesheets(timeoutMs = ROUTE_CSS_WAIT_MS) {
  if (typeof document === 'undefined') return Promise.resolve()
  const pending = [...document.querySelectorAll('link[rel="stylesheet"]')].filter((link) => {
    if (link.dataset.lemonCssReady === '1') return false
    try {
      return !link.sheet
    } catch {
      return !(link.complete || link.dataset.lemonCssReady === '1')
    }
  })
  if (!pending.length) return Promise.resolve()
  return Promise.race([
    Promise.all(pending.map((link) => new Promise((resolve) => {
      const done = () => {
        link.dataset.lemonCssReady = '1'
        resolve()
      }
      try {
        if (link.sheet) return done()
      } catch {
        return done()
      }
      link.addEventListener('load', done, { once: true })
      link.addEventListener('error', done, { once: true })
    }))),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ])
}

export function finishRouteLoading(token) {
  if (token != null && token !== loadingToken) return
  const page = pendingRoutePage.value
  const wasWarm = Boolean(page && warmRoutePages.has(page))
  if (page) warmRoutePages.add(page)
  // 回访已缓存页：立刻收起进度条；首次仍保留最短遮罩，避免点穿
  const minMs = wasWarm ? 0 : ROUTE_LOADING_MIN_MS
  const remain = Math.max(0, minMs - (Date.now() - loadingStartedAt))
  if (remain <= 0) {
    hideRouteLoading()
    return
  }
  if (finishTimer) clearTimeout(finishTimer)
  finishTimer = setTimeout(() => {
    if (token != null && token !== loadingToken) return
    hideRouteLoading()
  }, remain)
}

export async function finishRouteLoadingAfterPaint(token) {
  if (token != null && token !== loadingToken) return
  try {
    await waitForPendingStylesheets()
  } catch {}
  if (token != null && token !== loadingToken) return
  finishRouteLoading(token)
}

export function prefetchRoute(path) {
  const normalized = path.split('?')[0]
  const loader = prefetchers[normalized]
  if (!loader || prefetched.has(normalized)) return
  prefetched.add(normalized)
  loader().catch(() => prefetched.delete(normalized))
}

/** 登录后空闲预拉主 Tab 的 JS+CSS，减少首次点进时样式半截 */
export function prefetchMainTabs() {
  const tabs = [
    '/library',
    '/search',
    '/discover',
    '/podcasts',
    '/radio',
    '/download',
    '/settings',
    '/file-manager',
    '/plugins',
    '/about',
  ]
  const kick = () => {
    for (const path of tabs) prefetchRoute(path)
  }
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(kick, { timeout: 2800 })
    return
  }
  setTimeout(kick, 900)
}

export const MAIN_TAB_NAMES = [
  'Search',
  'Discover',
  'Library',
  'LibraryMood',
  'Podcasts',
  'PodcastFeed',
  'Mv',
  'Radio',
  'Download',
  'FileManager',
  'Settings',
  'About',
]
