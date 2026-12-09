import { Router } from 'express'
import fs from 'fs'
import multer from 'multer'
import os from 'os'
import path from 'path'
import { requireAdmin } from '../middleware/auth.js'
import {
  bootPlugins,
  disablePlugin,
  enablePlugin,
  getPluginBootstrap,
  importPluginZip,
  listPluginCatalog,
  uninstallPlugin,
} from '../plugin/pluginStore.js'
import {
  getOnlineCatalogWithLocal,
  installPluginFromOnline,
} from '../plugin/onlineCatalog.js'
import { getPluginDir, getPluginHttpRouter } from '../plugin/httpRegistry.js'
import { formatUserError } from '../utils/userError.js'

export const pluginsRouter = Router()

/** 插件自挂 API：/api/plugins/ext/<pluginId>/... */
pluginsRouter.use('/ext/:pluginId', (req, res, next) => {
  const id = String(req.params.pluginId || '').trim()
  const router = getPluginHttpRouter(id)
  if (!router) return res.status(404).json({ error: '插件未提供接口或未启用', code: 'PLUGIN_HTTP_MISSING' })
  return router(req, res, next)
})

/**
 * 插件前端静态资源：/api/plugins/assets/<pluginId>/<relpath>
 * entry 相对插件根目录（如 web/mv-page.js）；也兼容只写 web/ 下文件名（mv-page.js）
 */
export function sendPluginAsset(req, res) {
  const id = String(req.params.pluginId || '').trim()
  const dir = getPluginDir(id)
  if (!dir) return res.status(404).json({ error: '插件资源不可用' })
  const root = path.resolve(dir)
  const rawRel = req.params.relPath ?? req.params[0] ?? ''
  const rel = (Array.isArray(rawRel) ? rawRel.join('/') : String(rawRel)).replace(/^\/+/, '')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
    return res.status(400).json({ error: '非法路径' })
  }
  const candidates = [
    path.resolve(root, rel),
    path.resolve(root, 'web', rel),
  ]
  let filePath = ''
  for (const cand of candidates) {
    if (cand !== root && !cand.startsWith(root + path.sep)) continue
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        filePath = cand
        break
      }
    } catch {}
  }
  if (!filePath) return res.status(404).json({ error: '资源不存在' })
  res.setHeader('Cache-Control', 'no-cache')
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

pluginsRouter.get('/', (_req, res) => {
  try {
    res.json({ ok: true, data: listPluginCatalog() })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '读取插件目录失败') })
  }
})

pluginsRouter.get('/bootstrap', (_req, res) => {
  try {
    res.json({ ok: true, data: getPluginBootstrap() })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '读取插件状态失败') })
  }
})

/** GitHub 托管的在线插件目录 */
pluginsRouter.get('/online', async (req, res) => {
  try {
    const force = String(req.query?.refresh || req.query?.force || '') === '1'
    const data = await getOnlineCatalogWithLocal({ force })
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
