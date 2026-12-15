/** 插件 HTTP 子路由：受鉴权路由挂到 /api/plugins/ext/<pluginId>，公开路由挂到 /api/plugins/pub/<pluginId> */

/** @type {Map<string, import('express').Router>} */
const routers = new Map()
/** @type {Map<string, import('express').Router>} */
const publicRouters = new Map()
/** @type {Map<string, string>} */
const dirs = new Map()

export function rememberPluginDir(pluginId, pluginDir = '') {
  const id = String(pluginId || '').trim()
  if (id && pluginDir) dirs.set(id, pluginDir)
}

export function registerPluginHttp(pluginId, router, pluginDir = '') {
  const id = String(pluginId || '').trim()
  if (!id) throw Object.assign(new Error('缺少 pluginId'), { code: 'PLUGIN_ID_REQUIRED' })
  if (!router) throw Object.assign(new Error('缺少 router'), { code: 'PLUGIN_HTTP_INVALID' })
  routers.set(id, router)
  rememberPluginDir(id, pluginDir)
}

export function registerPluginPublicHttp(pluginId, router, pluginDir = '') {
  const id = String(pluginId || '').trim()
  if (!id) throw Object.assign(new Error('缺少 pluginId'), { code: 'PLUGIN_ID_REQUIRED' })
  if (!router) throw Object.assign(new Error('缺少 router'), { code: 'PLUGIN_HTTP_INVALID' })
  publicRouters.set(id, router)
  rememberPluginDir(id, pluginDir)
}

export function unregisterPluginHttp(pluginId) {
  const id = String(pluginId || '').trim()
  routers.delete(id)
  publicRouters.delete(id)
  dirs.delete(id)
}

export function getPluginHttpRouter(pluginId) {
  return routers.get(String(pluginId || '').trim()) || null
}

export function getPluginPublicHttpRouter(pluginId) {
  return publicRouters.get(String(pluginId || '').trim()) || null
}

export function getPluginDir(pluginId) {
  return dirs.get(String(pluginId || '').trim()) || ''
}

export function listPluginHttpIds() {
  return [...routers.keys()]
}

export function listPluginPublicHttpIds() {
  return [...publicRouters.keys()]
}
