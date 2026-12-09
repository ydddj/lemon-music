/**
 * 插件前端贡献：侧栏第三方列表 + 动态路由
 * routes[].entry 相对插件根目录（推荐 web/xxx.js），由 /api/plugins/assets/<id>/ 提供；
 * 也兼容仅文件名（自动回退到 web/）
 *
 * 服务端在登记阶段拦截宿主保留路径/路由名，避免仅靠前端过滤。
 */

import {
  hostPathConflicts,
  hostRouteNameConflicts,
  normalizeHostRoutePath,
} from './hostReservedRoutes.js'

/** @type {Map<string, { nav: object[], routes: object[] }>} */
const byPlugin = new Map()

function normalizeNav(rows, pluginId) {
  if (!Array.isArray(rows)) return []
  return rows.map((row, i) => ({
    id: String(row?.id || `${pluginId}-nav-${i}`),
    pluginId,
    name: String(row?.name || row?.title || pluginId),
    path: normalizeHostRoutePath(row?.path),
    desc: String(row?.desc || ''),
    kind: String(row?.kind || 'plugin'),
    order: Number(row?.order) || 100 + i,
  })).filter((row) => {
    if (!row.path) return false
    if (hostPathConflicts(row.path)) {
      console.warn(`[plugins] 拒绝插件导航占用宿主路径: ${pluginId} -> ${row.path}`)
      return false
    }
    return true
  })
}

function normalizeRoutes(rows, pluginId) {
  if (!Array.isArray(rows)) return []
  return rows.map((row, i) => ({
    name: String(row?.name || `Plugin_${pluginId}_${i}`),
    path: normalizeHostRoutePath(row?.path),
    pluginId,
    entry: String(row?.entry || '').replace(/^\/+/, ''),
    // 相对插件根或 web/；未声明时宿主默认 mv.css（兼容旧 MV 包）
    styleEntry: String(row?.styleEntry || row?.style || '').replace(/^\/+/, ''),
    skeleton: String(row?.skeleton || 'default'),
    hidePlayerBar: Boolean(row?.hidePlayerBar),
    contentFixed: Boolean(row?.contentFixed),
    order: Number(row?.order) || 100 + i,
  })).filter((row) => {
    if (!row.path || !row.entry) return false
    if (hostPathConflicts(row.path)) {
      console.warn(`[plugins] 拒绝插件路由占用宿主路径: ${pluginId} -> ${row.path}`)
      return false
    }
    if (hostRouteNameConflicts(row.name)) {
      console.warn(`[plugins] 拒绝插件路由占用宿主路由名: ${pluginId} -> ${row.name}`)
      return false
    }
    return true
  })
}

export function registerPluginUi(pluginId, contribution = {}) {
  const id = String(pluginId || '').trim()
  if (!id) throw Object.assign(new Error('缺少 pluginId'), { code: 'PLUGIN_ID_REQUIRED' })
  byPlugin.set(id, {
    nav: normalizeNav(contribution.nav, id),
    routes: normalizeRoutes(contribution.routes, id),
  })
}

export function unregisterPluginUi(pluginId) {
  byPlugin.delete(String(pluginId || '').trim())
}

export function getPluginUiSnapshot() {
  const nav = []
  const routes = []
  for (const row of byPlugin.values()) {
    nav.push(...row.nav)
    routes.push(...row.routes)
  }
  nav.sort((a, b) => a.order - b.order || String(a.name).localeCompare(String(b.name), 'zh'))
  routes.sort((a, b) => a.order - b.order || String(a.path).localeCompare(String(b.path)))
  return { nav, routes }
}
