import { computed, ref, watch } from 'vue'
import { router } from '../router.js'
import {
  pluginBootstrap,
  pluginBootstrapReady,
  refreshPluginBootstrap,
  resetPluginBootstrap,
} from './plugins.js'
import { getToken, isSessionValid } from '../utils/auth.js'
import {
  normalizePluginRouteName,
  syncPluginRoutesToRouter,
} from '../utils/pluginRouteSync.js'

const synced = ref(false)
const routeSyncState = {
  dynamicNames: new Set(),
  lastSignature: '',
  reservedNames: null,
  reservedPaths: null,
}
let guardInstalled = false
let watching = false
let syncing = null

export const pluginUiNav = computed(() => {
  const ui = pluginBootstrap.value?.ui
  return Array.isArray(ui?.nav) ? ui.nav : []
})

export const pluginUiRoutes = computed(() => {
  const ui = pluginBootstrap.value?.ui
  return Array.isArray(ui?.routes) ? ui.routes : []
})

export const pluginContentFixed = computed(() => {
  const path = router.currentRoute.value?.path || ''
  return pluginUiRoutes.value.some((r) => {
    if (!r.contentFixed) return false
    return routeMatches(r.path, path)
  })
})

export const pluginHidePlayerBar = computed(() => {
  if (router.currentRoute.value?.meta?.hidePlayerBar) return true
  const path = router.currentRoute.value?.path || ''
  return pluginUiRoutes.value.some((r) => {
    if (!r.hidePlayerBar) return false
    return routeMatches(r.path, path)
  })
})

function routeMatches(pattern, path) {
  const p = String(pattern || '')
  const cur = String(path || '')
  if (!p) return false
  if (!p.includes(':')) return cur === p || cur.startsWith(`${p}/`)
  const re = new RegExp(`^${p.replace(/:[^/]+/g, '[^/]+')}$`)
  return re.test(cur)
}

export function syncPluginUiRoutes() {
  const registered = syncPluginRoutesToRouter(
    router,
    pluginUiRoutes.value,
    routeSyncState,
    (row, safeName) => ({
      path: row.path,
      name: safeName,
      component: () => import('../views/PluginPageHost.vue'),
      props: () => ({
        pluginId: row.pluginId,
        entry: row.entry,
        contentFixed: Boolean(row.contentFixed),
        styleEntry: row.styleEntry || 'mv.css',
      }),
      meta: {
        pluginId: row.pluginId,
        pluginRouteName: safeName,
        skeleton: row.skeleton || 'default',
        hidePlayerBar: Boolean(row.hidePlayerBar),
        contentFixed: Boolean(row.contentFixed),
      },
    }),
  )
  synced.value = true
  // 若当前停留的插件动态路由因权限收紧/停用/切号被卸载，及时离开失效页面
  const curRoute = router.currentRoute?.value
  const curPluginRouteName = curRoute?.meta?.pluginRouteName
  if (
    curPluginRouteName
    && !curRoute?.meta?.public
    && !router.hasRoute(curPluginRouteName)
    && typeof router.replace === 'function'
  ) {
    router.replace('/library').catch(() => {})
  }
  return registered
}

/** 别名导出，兼容调用方命名 */
export const syncPluginDynamicRoutes = syncPluginUiRoutes
export { normalizePluginRouteName }

/** 切号/登出时清空插件 bootstrap 并立即移除全部已登记的插件动态路由 */
export function resetPluginUiState() {
  resetPluginBootstrap()
  syncPluginUiRoutes()
}

/** 刷新插件 bootstrap 并同步注册/移除动态路由（支持 { force: true } 穿透 60s 缓存） */
export async function loadPluginUi({ force = false } = {}) {
  const data = await refreshPluginBootstrap({ force })
  syncPluginUiRoutes()
  return data
}

/** 拉 bootstrap（如需）并注册插件路由；可在导航守卫里 await */
export async function ensurePluginRoutesReady() {
  ensurePluginUiSync()
  if (syncing) return syncing
  syncing = (async () => {
    try {
      if (!pluginBootstrapReady.value && (getToken() || isSessionValid.value)) {
        await refreshPluginBootstrap().catch(() => {})
      }
      syncPluginUiRoutes()
    } finally {
      syncing = null
    }
  })()
  return syncing
}

export function ensurePluginUiSync() {
  if (watching) return
  watching = true
  watch(
    () => [pluginBootstrapReady.value, pluginUiRoutes.value],
    () => {
      // 仅根据当前 bootstrap 路由表做同步注册/卸载；切号重置为未就绪时绝不反手用旧会话重拉 bootstrap
      syncPluginUiRoutes()
    },
    { immediate: true, deep: true },
  )
}

/**
 * 插件路由来自 bootstrap，首屏直达 /mv 时静态表尚无匹配。
 * 在 beforeEach 里补注册后 return fullPath，强制用新表重新匹配（同 URL replace 会被当成重复导航跳过）。
 */
export function installPluginRouteGuard() {
  if (guardInstalled) return
  guardInstalled = true
  let rematchBudget = 0
  router.beforeEach(async (to) => {
    if (to.meta?.public) {
      rematchBudget = 0
      return true
    }
    if (!getToken() && !isSessionValid.value) {
      rematchBudget = 0
      return true
    }
    if (to.matched.length > 0 && to.name) {
      rematchBudget = 0
      return true
    }

    await ensurePluginRoutesReady()
    const resolved = router.resolve(to.fullPath)
    if (resolved.matched.length > 0 && rematchBudget < 2) {
      rematchBudget += 1
      return to.fullPath
    }
    rematchBudget = 0
    return true
  })
}
