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
  formatPluginStoreError,
  formatPluginStoreLogSummary,
  getOnlineCatalogWithLocal,
  getPluginStoreCatalogInfo,
  installPluginFromOnline,
  normalizeControlledErrorCode,
  removePluginStoreCatalog,
  sanitizeErrorDetails,
  sanitizeStoreErrors,
  setActivePluginStoreCatalog,
  updatePluginStoreCatalog,
} from '../plugin/onlineCatalog.js'
import { assertPluginId } from '../plugin/pluginPaths.js'
import { getPluginDir, getPluginHttpRouter, getPluginPublicHttpRouter } from '../plugin/httpRegistry.js'
import { formatUserError } from '../utils/userError.js'

const uploadDir = path.join(os.tmpdir(), 'lemon-plugin-upload')
fs.mkdirSync(uploadDir, { recursive: true })

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 40 * 1024 * 1024 },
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

export function createPluginsRouter(deps = {}) {
  const router = Router()
  const {
    getOnlineCatalogWithLocal: getOnlineCatalogWithLocalFn = getOnlineCatalogWithLocal,
    getPluginStoreCatalogInfo: getPluginStoreCatalogInfoFn = getPluginStoreCatalogInfo,
    addPluginStoreCatalog: addPluginStoreCatalogFn = addPluginStoreCatalog,
    setActivePluginStoreCatalog: setActivePluginStoreCatalogFn = setActivePluginStoreCatalog,
    updatePluginStoreCatalog: updatePluginStoreCatalogFn = updatePluginStoreCatalog,
    removePluginStoreCatalog: removePluginStoreCatalogFn = removePluginStoreCatalog,
    installPluginFromOnline: installPluginFromOnlineFn = installPluginFromOnline,
  } = deps

  /** 插件自挂 API：/api/plugins/ext/<pluginId>/... */
  router.use('/ext/:pluginId', (req, res, next) => {
    let id
    try {
      id = assertPluginId(req.params.pluginId)
    } catch {
      return res.status(400).json({ error: '非法插件 id', code: 'INVALID_PLUGIN_ID' })
    }
    if (!canUserAccessPlugin(id, req.user)) {
      return res.status(403).json({ error: '仅管理员可使用该插件', code: 'PLUGIN_ADMIN_ONLY' })
    }
    const pluginHttpRouter = getPluginHttpRouter(id)
    if (!pluginHttpRouter) return res.status(404).json({ error: '插件未提供接口或未启用', code: 'PLUGIN_HTTP_MISSING' })
    return pluginHttpRouter(req, res, next)
  })

  router.get('/assets/:pluginId/*relPath', sendPluginAsset)

  router.get('/', (req, res) => {
    try {
      res.json({ ok: true, data: listPluginCatalog({ includeAdminOnly: req.user?.role === 'admin' }) })
    } catch (e) {
      res.status(500).json({ error: formatUserError(e, '读取插件目录失败') })
    }
  })

  router.get('/bootstrap', (req, res) => {
    try {
      res.json({ ok: true, data: getPluginBootstrap(req.user || null) })
    } catch (e) {
      res.status(500).json({ error: formatUserError(e, '读取插件状态失败') })
    }
  })

  router.put('/access', requireAdmin, (req, res) => {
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

  /** 在线插件目录（默认聚合官方商店 + 所有已启用第三方商店；可传 ?storeId=xxx 查单源） */
  router.get('/online', async (req, res) => {
    try {
      const force = String(req.query?.refresh || req.query?.force || '') === '1'
      const storeId = String(req.query?.storeId || '').trim()
      const data = await getOnlineCatalogWithLocalFn({
        force,
        storeId,
        includeAdminOnly: req.user?.role === 'admin',
      })
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'CATALOG_FETCH_FAILED')
      if (code === 'STORE_NOT_FOUND') {
        return res.status(404).json({
          error: formatPluginStoreError(e, '商店不存在'),
          code,
        })
      }
      console.error('[plugins] online catalog failed:', formatPluginStoreLogSummary(e, 'CATALOG_FETCH_FAILED'))
      res.status(502).json({
        error: formatPluginStoreError(e, '获取在线插件列表失败'),
        code,
        details: sanitizeErrorDetails(e?.details),
        storeErrors: sanitizeStoreErrors(e?.storeErrors),
      })
    }
  })

  /** 商店列表（官方固定启用 + 可添加的第三方源） */
  router.get('/store-catalog', (_req, res) => {
    try {
      res.json({ ok: true, data: getPluginStoreCatalogInfoFn() })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'STORE_LIST_FAILED')
      console.error('[plugins] store-catalog list failed:', formatPluginStoreLogSummary(e, 'STORE_LIST_FAILED'))
      res.status(500).json({ error: formatPluginStoreError(e, '读取商店列表失败'), code })
    }
  })

  /** 添加第三方商店（先拉取校验 catalog.json 规范，校验通过默认启用并立即参与聚合） */
  router.post('/store-catalog', requireAdmin, async (req, res) => {
    try {
      const data = await addPluginStoreCatalogFn({
        name: req.body?.name,
        url: req.body?.url ?? req.body?.storeUrl,
      })
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'PLUGIN_STORE_ERROR')
      const status = code === 'STORE_FETCH_FAILED' ? 502 : 400
      res.status(status).json({
        error: formatPluginStoreError(e, '添加商店失败'),
        code,
        details: sanitizeErrorDetails(e?.details),
      })
    }
  })

  /** 兼容旧客户端：切换当前激活商店标识（多源聚合模式下所有已启用源同时生效） */
  router.put('/store-catalog/active', requireAdmin, (req, res) => {
    try {
      const data = setActivePluginStoreCatalogFn(req.body?.id ?? req.body?.activeId)
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'PLUGIN_STORE_ERROR')
      res.status(400).json({
        error: formatPluginStoreError(e, '切换商店失败'),
        code,
      })
    }
  })

  /** 修改第三方商店（支持改名称/地址/启停状态；官方不可改；改地址时重新校验目录） */
  router.put('/store-catalog/:id', requireAdmin, async (req, res) => {
    try {
      const data = await updatePluginStoreCatalogFn(req.params.id, {
        name: req.body?.name,
        url: req.body?.url ?? req.body?.storeUrl,
        enabled: req.body?.enabled,
      })
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'PLUGIN_STORE_ERROR')
      const status = code === 'STORE_NOT_FOUND' ? 404 : code === 'STORE_FETCH_FAILED' ? 502 : 400
      res.status(status).json({
        error: formatPluginStoreError(e, '修改商店失败'),
        code,
        details: sanitizeErrorDetails(e?.details),
      })
    }
  })

  /** 删除第三方商店（官方不可删） */
  router.delete('/store-catalog/:id', requireAdmin, (req, res) => {
    try {
      const data = removePluginStoreCatalogFn(req.params.id)
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'PLUGIN_STORE_ERROR')
      res.status(code === 'STORE_NOT_FOUND' ? 404 : 400).json({
        error: formatPluginStoreError(e, '删除商店失败'),
        code,
      })
    }
  })

  /**
   * 从在线目录或直链 zip 安装并启用：
   * - 目录安装模式（传 id，可选 storeId）：严禁透传请求体 zipUrl/zipUrls，仅采用服务端目录查到的地址并校验包内 manifest.id；
   * - 直链安装模式（仅未传 id 时）：使用请求体 zipUrl/zipUrls（受 SSRF 与体积上限护栏保护）。
   */
  router.post('/install-online', requireAdmin, async (req, res) => {
    try {
      const id = String(req.body?.id || req.body?.pluginId || '').trim()
      const storeId = String(req.body?.storeId || '').trim()
      const zipUrl = String(req.body?.zipUrl || req.body?.url || '').trim()
      const zipUrls = Array.isArray(req.body?.zipUrls)
        ? req.body.zipUrls.map((u) => String(u || '').trim()).filter(Boolean).slice(0, 12)
        : []
      if (!id && !zipUrl) return res.status(400).json({ error: '请提供插件 id 或 zipUrl', code: 'MISSING_ZIP_URL' })
      const payload = id ? { id, storeId } : { zipUrl, zipUrls }
      const data = await installPluginFromOnlineFn(payload)
      res.json({ ok: true, data })
    } catch (e) {
      const code = normalizeControlledErrorCode(e?.code, 'INSTALL_ONLINE_FAILED')
      console.error('[plugins] install-online failed:', formatPluginStoreLogSummary(e, 'INSTALL_ONLINE_FAILED'))
      const status = (code === 'STORE_NOT_FOUND' || code === 'PLUGIN_NOT_IN_CATALOG') ? 404 : 400
      const msg = formatPluginStoreError(e, '在线安装失败')
      res.status(status).json({ error: msg, code, details: sanitizeErrorDetails(e?.details) })
    }
  })

  router.post('/enable', requireAdmin, async (req, res) => {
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

  router.post('/disable', requireAdmin, async (req, res) => {
    try {
      const id = String(req.body?.id || req.body?.pluginId || '').trim()
      if (!id) return res.status(400).json({ error: '缺少插件 id' })
      const data = await disablePlugin(id)
      res.json({ ok: true, data })
    } catch (e) {
      res.status(400).json({ error: formatUserError(e, '停用插件失败') })
    }
  })

  router.post('/import', requireAdmin, upload.single('file'), async (req, res) => {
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

  router.post('/uninstall', requireAdmin, async (req, res) => {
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
  router.post('/boot', requireAdmin, async (req, res) => {
    try {
      const force = req.body?.force !== false
      const data = await bootPlugins({ force })
      res.json({ ok: true, data })
    } catch (e) {
      res.status(500).json({ error: formatUserError(e, '插件启动失败') })
    }
  })

  return router
}

export const pluginsRouter = createPluginsRouter()
