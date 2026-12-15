import { Router } from 'express'
import fs from 'fs'
import multer from 'multer'
import os from 'os'
import path from 'path'
import { requireAdmin } from '../middleware/auth.js'
import {
  bootPlugins,
  canUserAccessPlugin,
  disablePlugin,
  enablePlugin,
  getEffectivePluginAccess,
  getPluginBootstrap,
  importPluginZip,
  listPluginCatalog,
  setPluginAccessOverride,
  uninstallPlugin,
} from '../plugin/pluginStore.js'
import {
  addPluginStoreCatalog,
  getOnlineCatalogWithLocal,
  getPluginStoreCatalogInfo,
  installPluginFromOnline,
  removePluginStoreCatalog,
  setActivePluginStoreCatalog,
  updatePluginStoreCatalog,
} from '../plugin/onlineCatalog.js'
import { assertPluginId } from '../plugin/pluginPaths.js'
import { getPluginDir, getPluginHttpRouter, getPluginPublicHttpRouter } from '../plugin/httpRegistry.js'
import { formatUserError } from '../utils/userError.js'

export const pluginsRouter = Router()

/** 插件自挂 API：/api/plugins/ext/<pluginId>/... */
pluginsRouter.use('/ext/:pluginId', (req, res, next) => {
  let id
  try {
    id = assertPluginId(req.params.pluginId)
  } catch {
    return res.status(400).json({ error: '非法插件 id', code: 'INVALID_PLUGIN_ID' })
  }
  if (!canUserAccessPlugin(id, req.user)) {
    return res.status(403).json({ error: '仅管理员可使用该插件', code: 'PLUGIN_ADMIN_ONLY' })
  }
  const router = getPluginHttpRouter(id)
  if (!router) return res.status(404).json({ error: '插件未提供接口或未启用', code: 'PLUGIN_HTTP_MISSING' })
  return router(req, res, next)
})

/**
 * 插件公开子路由：/api/plugins/pub/<pluginId>/...
 * 位于全局 requireAuth 之前，供扫码互动、外链分享、Webhook 等免 Web 会话场景使用；
 * 仅限清单声明 routes.public 且已启用的插件响应，内部可按需调用 api.services.authenticateRequest(req)。
 */
export function handlePluginPublicHttp(req, res, next) {
  let id
  try {
    id = assertPluginId(req.params.pluginId)
  } catch {
    return res.status(400).json({ error: '非法插件 id', code: 'INVALID_PLUGIN_ID' })
  }
  const router = getPluginPublicHttpRouter(id)
  if (!router) {
    return res.status(404).json({ error: '插件未提供公开接口或未启用', code: 'PLUGIN_PUBLIC_HTTP_MISSING' })
  }
  res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  return router(req, res, next)
}

/**
 * 插件前端静态资源：仅允许 web/ 子目录内的文件（all 插件免 Authorization 供 dynamic import；admin 插件强制校验管理员会话）。
 * 兼容 entry 写成 web/xxx.js 或仅 xxx.js。
 */
export function sendPluginAsset(req, res) {
  let id
  try {
    id = assertPluginId(req.params.pluginId)
  } catch {
    return res.status(400).json({ error: '非法插件 id' })
  }
  if (!canUserAccessPlugin(id, req.user)) {
    return res.status(403).json({ error: '仅管理员可使用该插件', code: 'PLUGIN_ADMIN_ONLY' })
  }
  const dir = getPluginDir(id)
  if (!dir) return res.status(404).json({ error: '插件资源不可用' })
  let webRoot
  try {
    webRoot = fs.realpathSync(path.join(dir, 'web'))
  } catch {
    return res.status(404).json({ error: '插件前端资源目录不存在' })
  }
  const rawRel = req.params.relPath ?? req.params[0] ?? ''
  let rel = (Array.isArray(rawRel) ? rawRel.join('/') : String(rawRel)).replace(/^\/+/, '')
  if (rel.startsWith('web/')) rel = rel.slice(4)
  if (!rel || rel.includes('..') || path.isAbsolute(rel) || rel.includes('\\')) {
    return res.status(400).json({ error: '非法路径' })
  }
  const cand = path.resolve(webRoot, rel)
  const prefix = webRoot.endsWith(path.sep) ? webRoot : `${webRoot}${path.sep}`
  if (cand !== webRoot && !cand.startsWith(prefix)) {
    return res.status(400).json({ error: '非法路径' })
  }
  let filePath = ''
  try {
    const st = fs.lstatSync(cand)
    if (st.isSymbolicLink()) return res.status(403).json({ error: '禁止符号链接资源' })
    if (!st.isFile()) return res.status(404).json({ error: '资源不存在' })
    const real = fs.realpathSync(cand)
    if (real !== webRoot && !real.startsWith(prefix)) {
      return res.status(403).json({ error: '资源越界' })
    }
    filePath = real
  } catch {
    return res.status(404).json({ error: '资源不存在' })
  }
  if (getEffectivePluginAccess(id) === 'admin') {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Vary', 'Cookie, Authorization')
  } else {
    res.setHeader('Cache-Control', 'no-cache')
  }
  if (filePath.endsWith('.js')) res.type('application/javascript')
  else if (filePath.endsWith('.css')) res.type('text/css')
  return res.sendFile(filePath)
}

pluginsRouter.get('/assets/:pluginId/*relPath', sendPluginAsset)

const uploadDir = path.join(os.tmpdir(), 'lemon-plugin-upload')
fs.mkdirSync(uploadDir, { recursive: true })

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 40 * 1024 * 1024 },
})

pluginsRouter.get('/', (req, res) => {
  try {
    res.json({ ok: true, data: listPluginCatalog({ includeAdminOnly: req.user?.role === 'admin' }) })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '读取插件目录失败') })
  }
})

pluginsRouter.get('/bootstrap', (req, res) => {
  try {
    res.json({ ok: true, data: getPluginBootstrap(req.user || null) })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '读取插件状态失败') })
  }
})

pluginsRouter.put('/access', requireAdmin, (req, res) => {
  try {
    const id = String(req.body?.id || req.body?.pluginId || '').trim()
    if (!id) return res.status(400).json({ error: '缺少插件 id', code: 'INVALID_PLUGIN_ID' })
    const data = setPluginAccessOverride(id, req.body?.access)
    res.json({ ok: true, data })
  } catch (e) {
    const code = e?.code || 'INVALID_PLUGIN_ACCESS'
    const status = code === 'PLUGIN_NOT_FOUND' ? 404 : 400
    res.status(status).json({ error: formatUserError(e, '更新插件访问权限失败'), code })
  }
})

/** 在线插件目录（默认官方仓库 catalog.json，可换成第三方商店地址） */
pluginsRouter.get('/online', async (req, res) => {
  try {
    const force = String(req.query?.refresh || req.query?.force || '') === '1'
    const data = await getOnlineCatalogWithLocal({ force, includeAdminOnly: req.user?.role === 'admin' })
    res.json({ ok: true, data })
  } catch (e) {
    console.error('[plugins] online catalog failed:', e?.message || e)
    res.status(502).json({
      error: formatUserError(e, '获取在线插件列表失败'),
      code: e?.code || 'CATALOG_FETCH_FAILED',
      details: e?.details,
    })
  }
})

/** 商店列表（官方固定 + 可添加的第三方） */
pluginsRouter.get('/store-catalog', (_req, res) => {
  try {
    res.json({ ok: true, data: getPluginStoreCatalogInfo() })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '读取商店列表失败') })
  }
})

/** 添加第三方商店并切换过去（先拉取校验 catalog.json 规范） */
pluginsRouter.post('/store-catalog', requireAdmin, async (req, res) => {
  try {
    const data = await addPluginStoreCatalog({
      name: req.body?.name,
      url: req.body?.url ?? req.body?.storeUrl,
    })
    res.json({ ok: true, data })
  } catch (e) {
    const code = e?.code || 'INVALID_STORE_URL'
    const status = code === 'STORE_FETCH_FAILED' ? 502 : 400
    res.status(status).json({
      error: formatUserError(e, '添加商店失败'),
      code,
      details: e?.details,
    })
  }
})

/** 切换当前商店 */
pluginsRouter.put('/store-catalog/active', requireAdmin, (req, res) => {
  try {
    const data = setActivePluginStoreCatalog(req.body?.id ?? req.body?.activeId)
    res.json({ ok: true, data })
  } catch (e) {
    res.status(400).json({
      error: formatUserError(e, '切换商店失败'),
      code: e?.code || 'STORE_NOT_FOUND',
    })
  }
})

/** 修改第三方商店（官方不可改；改地址时重新校验目录） */
pluginsRouter.put('/store-catalog/:id', requireAdmin, async (req, res) => {
  try {
    const data = await updatePluginStoreCatalog(req.params.id, {
      name: req.body?.name,
      url: req.body?.url ?? req.body?.storeUrl,
    })
    res.json({ ok: true, data })
  } catch (e) {
    const code = e?.code || 'INVALID_STORE_URL'
    const status = code === 'STORE_NOT_FOUND' ? 404 : code === 'STORE_FETCH_FAILED' ? 502 : 400
    res.status(status).json({
      error: formatUserError(e, '修改商店失败'),
      code,
      details: e?.details,
    })
  }
})

/** 删除第三方商店（官方不可删） */
pluginsRouter.delete('/store-catalog/:id', requireAdmin, (req, res) => {
  try {
    const data = removePluginStoreCatalog(req.params.id)
    res.json({ ok: true, data })
  } catch (e) {
    const code = e?.code || 'STORE_NOT_FOUND'
    res.status(code === 'STORE_NOT_FOUND' ? 404 : 400).json({
      error: formatUserError(e, '删除商店失败'),
      code,
    })
  }
})

/** 从在线目录 / zip 链接安装并启用 */
pluginsRouter.post('/install-online', requireAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || req.body?.pluginId || '').trim()
    const zipUrl = String(req.body?.zipUrl || req.body?.url || '').trim()
    if (!id && !zipUrl) return res.status(400).json({ error: '请提供插件 id 或 zipUrl' })
    const data = await installPluginFromOnline({ id, zipUrl })
    res.json({ ok: true, data })
  } catch (e) {
    console.error('[plugins] install-online failed:', e?.code || '', e?.message || e)
    const detail = String(e?.message || '').trim()
    const msg = detail && /[\u4e00-\u9fff]/.test(detail)
      ? detail.slice(0, 200)
      : formatUserError(e, detail ? `在线安装失败：${detail.slice(0, 120)}` : '在线安装失败')
    res.status(400).json({ error: msg, code: e?.code || 'INSTALL_ONLINE_FAILED', details: e?.details })
  }
})

pluginsRouter.post('/enable', requireAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || req.body?.pluginId || '').trim()
    if (!id) return res.status(400).json({ error: '缺少插件 id' })
    const data = await enablePlugin(id)
    res.json({ ok: true, data })
  } catch (e) {
    const status = e?.code === 'PLUGIN_NOT_FOUND' ? 404 : 400
    res.status(status).json({ error: formatUserError(e, '启用插件失败') })
  }
})

pluginsRouter.post('/disable', requireAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || req.body?.pluginId || '').trim()
    if (!id) return res.status(400).json({ error: '缺少插件 id' })
    const data = await disablePlugin(id)
    res.json({ ok: true, data })
  } catch (e) {
    res.status(400).json({ error: formatUserError(e, '停用插件失败') })
  }
})

pluginsRouter.post('/import', requireAdmin, upload.single('file'), async (req, res) => {
  const file = req.file
  if (!file?.path) return res.status(400).json({ error: '请上传插件 zip' })
  try {
    const data = await importPluginZip(file.path)
    res.json({ ok: true, data })
  } catch (e) {
    console.error('[plugins] import failed:', e?.code || '', e?.message || e)
    const detail = String(e?.message || '').trim()
    const msg = detail && /[\u4e00-\u9fff]/.test(detail)
      ? detail.slice(0, 200)
      : formatUserError(e, detail ? `导入插件失败：${detail.slice(0, 120)}` : '导入插件失败')
    res.status(400).json({ error: msg, code: e?.code || 'IMPORT_FAILED' })
  } finally {
    try { fs.unlinkSync(file.path) } catch {}
  }
})

pluginsRouter.post('/uninstall', requireAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || req.body?.pluginId || '').trim()
    if (!id) return res.status(400).json({ error: '缺少插件 id' })
    const data = await uninstallPlugin(id)
    res.json({ ok: true, data })
  } catch (e) {
    const status = e?.code === 'PRESET_NO_UNINSTALL' ? 400 : 400
    res.status(status).json({ error: formatUserError(e, '卸载插件失败') })
  }
})

/** 供启动脚本调用；路由侧也可手动强制刷新 */
pluginsRouter.post('/boot', requireAdmin, async (req, res) => {
  try {
    const force = req.body?.force !== false
    const data = await bootPlugins({ force })
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '插件启动失败') })
  }
})
