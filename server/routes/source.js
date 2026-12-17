import fs from 'fs'
import path from 'path'
import { Router } from 'express'
import multer from 'multer'
import { getDB } from '../db.js'
import {
  loadSource,
  unloadSource,
  getActiveSources,
  getActiveSourceIds,
  getMergedSources,
  requestSource,
  getSourceUpdateAlert,
  clearSourceUpdateAlert,
} from '../sourceManager.js'
import {
  createSourceDisabledError,
  getGlobalActiveSourceIds,
  getStoredActiveSourceIds,
  getUnionActiveSourceIds,
  getUserSourceAccessSummary,
  isUserSourceDisabled,
  addActiveSourceId,
  removeActiveSourceId,
  removeActiveSourceIdFromAllUsers,
  resetUserActiveSourcesToDefault,
  setGlobalDefaultSourceIds,
  isSourceActiveForAnyUser,
  saveActiveSourceIds,
} from '../utils/activeSources.js'
import {
  validateExistingSourceIds,
  syncSourceSandboxes,
} from '../utils/sourcePolicySync.js'
import { getSourceFault, clearSourceFault, recordSourceFault } from '../sourceFault.js'
import {
  getAllSourceHealth,
  dismissSourceHealth,
  clearSourceHealth,
  recordSourceHealthOutcome,
  sourceHealthPublicView,
} from '../utils/sourceHealth.js'
import {
  buildPlayUrlCacheKey,
  getCachedPlayUrlEntry,
  clearCachedPlayUrl,
} from '../utils/playUrlCache.js'
import { parseScriptMeta, metaToDbFields, scriptUpdateUrl } from '../utils/parseScriptMeta.js'
import { peekPluginMeta, tryParsePluginManifest } from '../utils/musicFreeRuntime.js'
import { fetchSourceScriptFromUrl } from '../utils/fetchSourceScript.js'
import { compareVersion } from '../utils/version.js'
import { requireAdmin } from '../middleware/auth.js'
import { getDownloadPathInfo, getMusicPathsForUser, isNativeHostMode } from '../utils/filePaths.js'
import { buildSourcesExportPayload } from '../utils/backupExport.js'
import {
  getAutoClosedPlatformsPublic,
  dismissAutoClosedPlatforms,
} from '../utils/enabledPlatforms.js'
import {
  getSourceProbeStatus,
  runSourceProbeRound,
  updateProbeScheduleConfig,
  isSourceProbeRunning,
} from '../utils/sourceProbeRunner.js'
import { getProbeCell, getProbePublicBySource } from '../utils/sourceProbeStore.js'
export const sourceRouter = Router()
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 30 },
})

function newUserApiId() {
  return `user_api_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function insertUserApi(script, metaExtra = {}) {
  const meta = parseScriptMeta(script)
  const peek = peekPluginMeta(script)
  const fields = metaToDbFields(meta, {
    ...metaExtra,
    name: metaExtra.name || meta.name || peek.name,
    version: metaExtra.version || meta.version || peek.version,
    author: metaExtra.author || meta.author || peek.author,
    homepage: metaExtra.homepage || meta.homepage || peek.homepage,
    description: metaExtra.description || meta.description || peek.description,
  })
  const id = newUserApiId()
  getDB().prepare(`
    INSERT INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, fields.name, fields.description, script, fields.author, fields.version, fields.homepage, '{}')
  import('../utils/autoUserBackup.js')
    .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
    .catch(() => {})
  return { id, name: fields.name, version: fields.version, homepage: fields.homepage }
}

/** 拆分逗号 / 换行 / 分号分隔的多个 URL */
export function splitSourceUrls(raw) {
  if (Array.isArray(raw)) {
    return raw.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u))
  }
  const text = String(raw || '').trim()
  if (!text) return []
  return text
    .split(/[\n,;，；]+/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u))
}

function storedNameIsPlaceholder(name) {
  const n = String(name || '').trim()
  return !n || n === '未命名音源'
}

function applyScriptUpdate(id, script, homepageHint = '') {
  const row = getDB().prepare('SELECT * FROM user_apis WHERE id = ?').get(id)
  if (!row) throw new Error('音源不存在')
  const meta = parseScriptMeta(script)
  const peek = peekPluginMeta(script)
  const fields = metaToDbFields(meta, {
    name: storedNameIsPlaceholder(row.name) ? (peek.name || meta.name || row.name) : row.name,
    description: row.description || peek.description,
    author: row.author || peek.author,
    version: row.version || peek.version,
    homepage: homepageHint || row.homepage || peek.homepage,
  })
  // 保留原 homepage（导入 URL），除非脚本自带 @homepage 且原先为空
  const homepage = row.homepage || fields.homepage || homepageHint || ''
  getDB().prepare(`
    UPDATE user_apis
    SET name = ?, description = ?, script = ?, author = ?, version = ?, homepage = ?
    WHERE id = ?
  `).run(fields.name, fields.description, script, fields.author, fields.version, homepage, id)
  clearSourceUpdateAlert(id)
  import('../utils/autoUserBackup.js')
    .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
    .catch(() => {})
  return {
    id,
    name: fields.name,
    version: fields.version,
    homepage,
    previousVersion: row.version || '',
  }
}

async function reloadSourceIfActive(id, script) {
  if (!isSourceActiveForAnyUser(id) && !getActiveSourceIds().includes(id)) return false
  await loadSource(id, script)
  return true
}

async function fetchScriptFromUrl(url) {
  return fetchSourceScriptFromUrl(url)
}

function repairUnnamedSourceNames() {
  const rows = getDB().prepare(`
    SELECT id, script, name, author, version, homepage
    FROM user_apis
    WHERE name IS NULL OR TRIM(name) = '' OR name = '未命名音源'
  `).all()
  if (!rows.length) return
  const update = getDB().prepare(`
    UPDATE user_apis SET name = ?, author = ?, version = ?, homepage = ? WHERE id = ?
  `)
  for (const row of rows) {
    const peek = peekPluginMeta(row.script)
    if (!peek.name) continue
    update.run(
      peek.name,
      row.author || peek.author || '',
      row.version || peek.version || '',
      row.homepage || peek.homepage || '',
      row.id,
    )
  }
}

function assertUserSourceNotDisabled(userId) {
  if (isUserSourceDisabled(userId)) {
    throw createSourceDisabledError()
  }
}

function requireSourceWriteAdmin(req, res, next) {
  if (isUserSourceDisabled(req.user?.id)) {
    const err = createSourceDisabledError()
    return res.status(403).json({ error: err.message, code: err.code })
  }
  return requireAdmin(req, res, next)
}

sourceRouter.get('/list', (req, res) => {
  // 勿在每次列表时 refreshStoredSourceMeta：会把全部脚本读进内存并同步解析，大音源导入后易把事件循环卡住
  repairUnnamedSourceNames()
  const summary = getUserSourceAccessSummary(req.user?.id)
  const isDisabledUser = summary.sourcePolicy === 'disabled' && req.user?.role !== 'admin'
  const activeIds = new Set(summary.effectiveSourceIds)
  const visibleDefaultIds = isDisabledUser ? [] : summary.globalDefaultIds
  const globalDefaultSet = new Set(visibleDefaultIds)
  const healthMap = getAllSourceHealth()
  const probeView = getSourceProbeStatus()
  const rows = getDB().prepare('SELECT id, name, description, author, version, homepage, sources FROM user_apis').all()
  const items = rows.map(r => ({
    ...r,
    sources: JSON.parse(r.sources || '{}'),
    active: activeIds.has(r.id),
    isGlobalDefault: globalDefaultSet.has(r.id),
    health: {
      ...(sourceHealthPublicView(healthMap[r.id], r.id) || {}),
      autoClosedPlatforms: getAutoClosedPlatformsPublic(req.user?.id, r.id),
    },
    probe: probeView.sources?.[r.id] || null,
  }))
  res.setHeader('X-Lemon-Source-Policy', summary.sourcePolicy)
  if (req.query?.withMeta === '1' || req.query?.withMeta === 'true') {
    return res.json({
      sources: items,
      sourcePolicy: summary.sourcePolicy,
      isFollowingDefault: summary.isFollowingDefault,
      globalDefaultIds: visibleDefaultIds,
      activeIds: summary.effectiveSourceIds,
    })
  }
  res.json(items)
})

/** 读取全员默认激活源 ID 与当前账号音源策略（不泄露脚本源码或凭据） */
sourceRouter.get('/default-active', (req, res) => {
  const summary = getUserSourceAccessSummary(req.user?.id)
  const isDisabledUser = summary.sourcePolicy === 'disabled' && req.user?.role !== 'admin'
  const visibleDefaultIds = isDisabledUser ? [] : summary.globalDefaultIds
  res.json({
    ok: true,
    ids: visibleDefaultIds,
    count: visibleDefaultIds.length,
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
    activeIds: summary.effectiveSourceIds,
  })
})

/** 管理员更新全员默认激活源（支持直接传 ids 或 copyFromCurrent 一键同步当前激活源） */
sourceRouter.put('/default-active', requireAdmin, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const rawIds = body.copyFromCurrent
      ? getGlobalActiveSourceIds()
      : body.ids
    const validIds = validateExistingSourceIds(rawIds)
    const prevUnion = getUnionActiveSourceIds()
    setGlobalDefaultSourceIds(validIds)
    const { loadErrors } = await syncSourceSandboxes(prevUnion)
    const summary = getUserSourceAccessSummary(req.user?.id)
    res.json({
      ok: true,
      ids: validIds,
      count: validIds.length,
      loadErrors,
      sourcePolicy: summary.sourcePolicy,
      isFollowingDefault: summary.isFollowingDefault,
      activeIds: summary.effectiveSourceIds,
      globalDefaultIds: summary.globalDefaultIds,
    })
  } catch (e) {
    const status = Number(e.status) || 500
    res.status(status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

/**
 * 历史兼容接口：方案 B 已移除个人自定义模式，普通用户调用按 fail-closed 拦截（403）；
 * 管理员调用幂等对齐当前全员默认激活源。
 */
sourceRouter.post('/reset-default', requireSourceWriteAdmin, async (req, res) => {
  try {
    const prevUnion = getUnionActiveSourceIds()
    const activeIds = resetUserActiveSourcesToDefault(req.user.id)
    const { loadErrors } = await syncSourceSandboxes(prevUnion)
    res.json({
      ok: true,
      sourcePolicy: 'default',
      isFollowingDefault: true,
      activeIds,
      globalDefaultIds: getGlobalActiveSourceIds(),
      mergedSources: getMergedSources(activeIds),
      loadErrors,
    })
  } catch (e) {
    const status = Number(e.status) || 500
    res.status(status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

function assertSourceImportTrusted(req) {
  const raw = req.body?.confirmTrusted ?? req.headers['x-lemon-source-trusted']
  const ok = raw === true || raw === 'true' || raw === '1' || raw === 1
  if (!ok) {
    const err = new Error('导入第三方音源脚本前须确认：脚本与本机同权运行，仅导入可信来源')
    err.status = 400
    err.code = 'SOURCE_TRUST_REQUIRED'
    throw err
  }
}

sourceRouter.post('/import', requireAdmin, upload.any(), (req, res) => {
  try {
    assertSourceImportTrusted(req)
    const files = (req.files || []).filter((f) => f?.buffer)
    if (files.length > 1) {
      const results = []
      const errors = []
      for (const file of files) {
        try {
          const script = file.buffer.toString('utf-8')
          if (!script.trim()) {
            errors.push({ file: file.originalname || 'file', error: '空文件' })
            continue
          }
          results.push({ ...insertUserApi(script), file: file.originalname || '' })
        } catch (e) {
          errors.push({ file: file.originalname || 'file', error: e.message })
        }
      }
      if (!results.length) {
        return res.status(400).json({ error: errors[0]?.error || '没有成功导入的文件', errors })
      }
      return res.json({
        ok: true,
        batch: true,
        imported: results.length,
        failed: errors.length,
        results,
        errors,
        // 兼容旧前端单条字段
        id: results[0].id,
        name: results[0].name,
      })
    }

    const script = files[0]
      ? files[0].buffer.toString('utf-8')
      : req.body?.script
    if (!script) return res.status(400).json({ error: '没有提供脚本内容' })

    const result = insertUserApi(script)
    res.json({ ok: true, ...result })
  } catch (e) {
    const status = Number(e.status) || 500
    res.status(status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

function asImportJob(item) {
  if (typeof item === 'string') return { url: item, name: '', version: '', author: '' }
  return {
    url: String(item?.url || '').trim(),
    name: String(item?.name || '').trim(),
    version: String(item?.version || '').trim(),
    author: String(item?.author || '').trim(),
  }
}

async function collectImportScripts(urls, depth = 0) {
  const results = []
  const errors = []
  const seen = new Set()
  const queue = (urls || []).map(asImportJob)
  while (queue.length) {
    const job = queue.shift()
    const url = job?.url
    if (!url || seen.has(url)) continue
    seen.add(url)
    if (seen.size > 40) {
      errors.push({ url, error: '订阅列表超过 40 条，已截断' })
      break
    }
    try {
      const script = await fetchScriptFromUrl(url)
      const nested = depth < 2 ? tryParsePluginManifest(script, url) : null
      if (nested?.length) {
        queue.push(...nested.map(asImportJob))
        continue
      }
      results.push({
        ...insertUserApi(script, {
          homepage: url,
          name: job.name,
          version: job.version,
          author: job.author,
        }),
        url,
      })
    } catch (e) {
      errors.push({ url, error: e.message })
    }
  }
  return { results, errors }
}

sourceRouter.post('/import-url', requireAdmin, async (req, res) => {
  try {
    assertSourceImportTrusted(req)
    const urls = splitSourceUrls(req.body?.urls ?? req.body?.url)
    if (!urls.length) return res.status(400).json({ error: '请提供音源链接（多个可用逗号或换行分隔）' })

    const { results, errors } = await collectImportScripts(urls)
    if (!results.length) {
      return res.status(500).json({
        error: errors[0]?.error || '全部导入失败',
        errors,
      })
    }
    if (urls.length === 1 && results.length === 1 && !errors.length) {
      return res.json({ ok: true, ...results[0] })
    }
    res.json({
      ok: true,
      batch: true,
      imported: results.length,
      failed: errors.length,
      results,
      errors,
      id: results[0].id,
      name: results[0].name,
    })
  } catch (e) {
    const status = Number(e.status) || 500
    res.status(status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

/** 检查已导入音源是否有新版本（@updateUrl / @sourceUrl / homepage / updateAlert） */
sourceRouter.post('/check-updates', requireAdmin, async (req, res) => {
  try {
    const onlyId = String(req.body?.id || '').trim()
    const rows = onlyId
      ? getDB().prepare('SELECT id, name, version, homepage, script FROM user_apis WHERE id = ?').all(onlyId)
      : getDB().prepare('SELECT id, name, version, homepage, script FROM user_apis').all()

    const updates = []
    for (const row of rows) {
      const meta = parseScriptMeta(row.script || '')
      const homepage = String(row.homepage || meta.homepage || '').trim()
      const alert = getSourceUpdateAlert(row.id)
      const updateUrl = scriptUpdateUrl(meta, alert?.updateUrl || homepage)
      const item = {
        id: row.id,
        name: row.name,
        currentVersion: row.version || meta.version || '',
        homepage,
        hasUpdate: false,
        remoteVersion: '',
        updateUrl,
        log: alert?.log || '',
        reason: '',
      }

      if (!updateUrl || !/^https?:\/\//i.test(updateUrl)) {
        const alertUrl = String(alert?.updateUrl || '').trim()
        if (alertUrl && /^https?:\/\//i.test(alertUrl)) {
          item.hasUpdate = true
          item.reason = 'script-alert'
          item.updateUrl = alertUrl
          updates.push(item)
        } else {
          item.reason = 'no-homepage'
          updates.push(item)
        }
        continue
      }

      try {
        const remoteScript = await fetchScriptFromUrl(updateUrl)
        const remoteMeta = parseScriptMeta(remoteScript)
        item.remoteVersion = remoteMeta.version || ''
        const verNewer = item.remoteVersion
          && compareVersion(item.remoteVersion, item.currentVersion || '0') > 0
        const contentChanged = remoteScript.trim() !== String(row.script || '').trim()
        if (verNewer) {
          item.hasUpdate = true
          item.reason = 'version'
        } else if (contentChanged) {
          item.hasUpdate = true
          item.reason = 'content'
        } else if (alert?.log || alert?.updateUrl) {
          item.hasUpdate = Boolean(item.updateUrl || alert.updateUrl)
          item.reason = item.hasUpdate ? 'script-alert' : 'up-to-date'
        } else {
          item.reason = 'up-to-date'
        }
        if (!item.updateUrl && alert?.updateUrl && /^https?:\/\//i.test(alert.updateUrl)) {
          item.updateUrl = alert.updateUrl
        }
        if (alert?.log) item.log = alert.log
      } catch (e) {
        item.reason = 'fetch-failed'
        item.error = e.message
        const alertUrl = String(alert?.updateUrl || '').trim()
        if (alertUrl && /^https?:\/\//i.test(alertUrl) && alertUrl !== updateUrl) {
          item.hasUpdate = true
          item.reason = 'script-alert'
          item.updateUrl = alertUrl
        }
        if (alert?.log) item.log = alert.log
      }
      updates.push(item)
    }

    res.json({
      ok: true,
      checked: updates.length,
      outdated: updates.filter((u) => u.hasUpdate).length,
      updates,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 按 @updateUrl / homepage 拉取并原地更新音源（保留 id 与激活状态） */
sourceRouter.post('/update/:id', requireAdmin, async (req, res) => {
  try {
    assertSourceImportTrusted(req)
    const id = req.params.id
    const row = getDB().prepare('SELECT * FROM user_apis WHERE id = ?').get(id)
    if (!row) return res.status(404).json({ error: '音源不存在' })

    const meta = parseScriptMeta(row.script || '')
    const alert = getSourceUpdateAlert(id)
    const url = String(
      req.body?.url || scriptUpdateUrl(meta, alert?.updateUrl || row.homepage || ''),
    ).trim()
    if (!url || !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: '该音源没有可用的更新链接（@updateUrl / homepage）' })
    }

    const script = await fetchScriptFromUrl(url)
    const result = applyScriptUpdate(id, script, row.homepage || url)
    let reloaded = false
    try {
      reloaded = await reloadSourceIfActive(id, script)
    } catch (e) {
      return res.json({
        ok: true,
        updated: true,
        reloaded: false,
        reloadError: e.message,
        ...result,
        hint: '脚本已更新，但重新加载失败，请手动停用后再激活',
      })
    }
    res.json({ ok: true, updated: true, reloaded, ...result })
  } catch (e) {
    const status = Number(e.status) || 500
    res.status(status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

function safeSourceFilename(name, id) {
  const base = String(name || 'source')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  const suffix = String(id || '').replace(/[^\w.-]/g, '').slice(0, 12)
  return `${base || 'source'}${suffix ? `-${suffix}` : ''}.js`
}

function isDockerStubPath(dir) {
  const p = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return p === '/downloads' || p === '/music' || p === '/data'
}

function collectSourceExportRoots(userId) {
  const info = getDownloadPathInfo(userId) || {}
  const native = isNativeHostMode()
  const raw = [
    info.savePath,
    info.sharedPath,
    info.personalPath,
    process.env.DOWNLOADS_HOST_PATH,
    process.env.DOWNLOAD_PATH,
    ...getMusicPathsForUser(userId || null),
    process.env.MUSIC_HOST_PATH,
  ]
  const seen = new Set()
  const roots = []
  for (const item of raw) {
    const dir = String(item || '').trim()
    if (!dir) continue
    if (native && isDockerStubPath(dir)) continue
    let key = dir
    try { key = path.resolve(dir) } catch {}
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(dir)
  }
  return roots
}

function saveSourceExportToDownloadDir(userId, filename, script) {
  const roots = collectSourceExportRoots(userId)
  const errors = []
  for (const root of roots) {
    try {
      const outDir = path.join(root, '音源导出')
      fs.mkdirSync(outDir, { recursive: true })
      const filePath = path.join(outDir, filename)
      fs.writeFileSync(filePath, script, 'utf8')
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 1) {
        throw new Error('写入后文件不存在')
      }
      return { savedDir: outDir, savedPath: filePath }
    } catch (e) {
      errors.push(`${root}（${e.message || e}）`)
    }
  }
  const err = new Error(
    roots.length
      ? `无法写入 NAS 目录，已尝试：${errors.join('；')}。请到设置 → 文件路径确认下载/音乐库目录可写。`
      : '未配置下载或音乐库目录，请先在设置 → 文件路径里指定',
  )
  err.code = 'NO_DOWNLOAD_DIR'
  throw err
}

/** 导出全部音源脚本，格式与备份导入兼容 */
sourceRouter.get('/export-all', requireAdmin, (_req, res) => {
  try {
    res.json({ ok: true, ...buildSourcesExportPayload() })
  } catch (e) {
    res.status(500).json({ error: e.message || '导出失败' })
  }
})

sourceRouter.get('/:id/export', requireAdmin, (req, res) => {
  try {
    const row = getDB().prepare('SELECT id, name, version, script FROM user_apis WHERE id = ?').get(req.params.id)
    if (!row) return res.status(404).json({ error: '音源不存在' })
    const script = String(row.script || '')
    if (!script.trim()) return res.status(404).json({ error: '该音源没有可导出的脚本' })
    const filename = safeSourceFilename(row.name, row.id)
    const payload = {
      ok: true,
      id: row.id,
      name: row.name,
      version: row.version || '',
      filename,
      script,
    }
    try {
      Object.assign(payload, saveSourceExportToDownloadDir(req.user?.id, filename, script))
    } catch (e) {
      payload.saveError = e.message || '未能写入下载目录'
    }
    res.json(payload)
  } catch (e) {
    res.status(500).json({ error: e.message || '导出失败' })
  }
})

sourceRouter.delete('/:id', requireAdmin, (req, res) => {
  deleteUserApi(req.params.id)
  res.json({ ok: true })
})

sourceRouter.get('/fault', (_req, res) => {
  res.json(getSourceFault())
})

sourceRouter.post('/fault/dismiss', (req, res) => {
  // 仅管理员可清除全站故障状态；普通用户仍返回 ok 以便关闭本地弹窗提示
  if (req.user?.role === 'admin') {
    clearSourceFault()
  }
  res.json({ ok: true })
})

/** 音源健康聚合：各源近期试听/失败率，供客户端避开异常源 */
sourceRouter.get('/health', (req, res) => {
  try {
    const map = getAllSourceHealth()
    const sources = {}
    for (const [id, entry] of Object.entries(map)) {
      sources[id] = {
        ...(sourceHealthPublicView(entry, id) || {}),
        autoClosedPlatforms: getAutoClosedPlatformsPublic(req.user?.id, id),
      }
    }
    res.json({ ok: true, sources })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

const REPORT_PLATFORM_RE = /^[a-z0-9_-]{1,32}$/i
const REPORT_QUALITY_RE = /^[a-z0-9_-]{1,32}$/i
const REPORT_CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/

function parseOptionalDurationSec(raw) {
  if (raw == null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 86400) return undefined
  return n
}

export function resolveReportCacheKey(body = {}) {
  const rawCacheKey = typeof body.cacheKey === 'string' ? body.cacheKey.trim() : ''
  if (rawCacheKey) {
    if (rawCacheKey.length <= 256 && !REPORT_CONTROL_OR_SPACE_RE.test(rawCacheKey)) {
      const firstColon = rawCacheKey.indexOf(':')
      const lastColon = rawCacheKey.lastIndexOf(':')
      if (firstColon > 0 && lastColon > firstColon + 1 && lastColon < rawCacheKey.length - 1) {
        const plat = rawCacheKey.slice(0, firstColon)
        const songId = rawCacheKey.slice(firstColon + 1, lastColon)
        const rawQuality = rawCacheKey.slice(lastColon + 1)
        const at = rawQuality.lastIndexOf('@')
        const quality = at < 0 ? rawQuality : rawQuality.slice(0, at)
        let sourceApiId = ''
        if (at >= 0) {
          try { sourceApiId = decodeURIComponent(rawQuality.slice(at + 1)) } catch { return '' }
          if (!sourceApiId || sourceApiId.length > 120 || REPORT_CONTROL_OR_SPACE_RE.test(sourceApiId)) return ''
        }
        if (REPORT_PLATFORM_RE.test(plat) && songId.length <= 180 && REPORT_QUALITY_RE.test(quality)) {
          return buildPlayUrlCacheKey(plat.toLowerCase(), songId, quality, sourceApiId)
        }
      }
    }
    return ''
  }

  const rawPlat = String(body.platform || body.source || '').trim().toLowerCase()
  const rawSongId = typeof body.songId === 'string' || typeof body.songId === 'number'
    ? String(body.songId).trim()
    : ''
  if (!rawPlat || !REPORT_PLATFORM_RE.test(rawPlat)) return ''
  if (!rawSongId || rawSongId.length > 180 || REPORT_CONTROL_OR_SPACE_RE.test(rawSongId)) return ''

  const rawQuality = typeof body.quality === 'string' ? body.quality.trim() : ''
  const quality = rawQuality
    ? (REPORT_QUALITY_RE.test(rawQuality) ? rawQuality : '')
    : '128k'
  if (!quality) return ''
  const sourceApiId = typeof body.sourceId === 'string' ? body.sourceId.trim() : ''
  if (sourceApiId && (sourceApiId.length > 120 || REPORT_CONTROL_OR_SPACE_RE.test(sourceApiId))) return ''
  return buildPlayUrlCacheKey(rawPlat, rawSongId, quality, sourceApiId)
}

const HEALTH_REPORT_RATE_WINDOW_MS = 60 * 1000
const HEALTH_REPORT_RATE_LIMIT = 60
const HEALTH_REPORT_RATE_MAX_USERS = 1000
const healthReportRateMap = new Map()

function checkHealthReportRateLimit(userId, nowMs = Date.now()) {
  const key = String(userId || 'anon')
  const cutoff = nowMs - HEALTH_REPORT_RATE_WINDOW_MS
  const prev = healthReportRateMap.get(key)
  const kept = Array.isArray(prev) ? prev.filter((ts) => ts > cutoff) : []
  if (kept.length >= HEALTH_REPORT_RATE_LIMIT) {
    healthReportRateMap.set(key, kept)
    return false
  }
  kept.push(nowMs)
  if (healthReportRateMap.has(key)) healthReportRateMap.delete(key)
  healthReportRateMap.set(key, kept)
  while (healthReportRateMap.size > HEALTH_REPORT_RATE_MAX_USERS) {
    const oldest = healthReportRateMap.keys().next().value
    if (!oldest) break
    healthReportRateMap.delete(oldest)
  }
  return true
}

/** 客户端上报试听片段检测结果（播放侧） */
sourceRouter.post('/health/report', (req, res) => {
  try {
    if (!checkHealthReportRateLimit(req.user?.id)) {
      return res.status(429).json({ error: '健康度上报过于频繁，请稍后再试', code: 'RATE_LIMITED' })
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : ''
    if (!sourceId || sourceId.length > 120 || REPORT_CONTROL_OR_SPACE_RE.test(sourceId)) {
      return res.status(400).json({ error: '缺少或无效的 sourceId' })
    }
    const existsRow = getDB().prepare('SELECT id FROM user_apis WHERE id = ?').get(sourceId)
    if (!existsRow) {
      return res.status(400).json({ error: '音源不存在', code: 'SOURCE_NOT_FOUND' })
    }
    const isAdmin = req.user?.role === 'admin'
    if (!isAdmin) {
      const userActiveIds = getStoredActiveSourceIds(req.user?.id)
      if (!Array.isArray(userActiveIds) || !userActiveIds.includes(sourceId)) {
        return res.status(403).json({ error: '无权上报未激活音源的健康状态', code: 'SOURCE_NOT_ACTIVE' })
      }
      // 非管理员上报仅返回当前只读视图（安全空操作）：绝不修改全站持久化健康度、不触发全局冷却、不清全站播放缓存
      const currentEntry = getAllSourceHealth()[sourceId] || null
      return res.json({
        ok: true,
        scope: 'noop',
        health: {
          ...(sourceHealthPublicView(currentEntry, sourceId) || {}),
          autoClosedPlatforms: getAutoClosedPlatformsPublic(req.user?.id, sourceId),
        },
      })
    }

    const isPreview = Boolean(body.isPreview)
    const rawPlatform = String(body.platform || body.source || '').trim().toLowerCase()
    const platform = rawPlatform && REPORT_PLATFORM_RE.test(rawPlatform) ? rawPlatform : ''
    const actualSec = parseOptionalDurationSec(body.actualSec)
    const expectedSec = parseOptionalDurationSec(body.expectedSec)

    if (isPreview) {
      const targetCacheKey = resolveReportCacheKey({
        cacheKey: body.cacheKey,
        platform,
        songId: body.songId,
        quality: body.quality,
      })
      if (targetCacheKey) {
        const existing = getCachedPlayUrlEntry(targetCacheKey)
        if (!existing || !existing.sourceId || existing.sourceId === sourceId) {
          clearCachedPlayUrl(targetCacheKey)
        }
      }
    }

    const entry = recordSourceHealthOutcome(
      sourceId,
      isPreview,
      platform,
      req.user?.id || null,
      { actualSec, expectedSec },
    )
    res.json({
      ok: true,
      scope: 'global',
      health: {
        ...(sourceHealthPublicView(entry, sourceId) || {}),
        autoClosedPlatforms: getAutoClosedPlatformsPublic(req.user?.id, sourceId),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

sourceRouter.post('/health/dismiss', (req, res) => {
  try {
    const { sourceId } = req.body || {}
    if (!sourceId) return res.status(400).json({ error: '缺少 sourceId' })
    // 仅管理员可清除全站音源健康告警；普通用户仅清除其个人自动关闭平台标记
    const entry = req.user?.role === 'admin'
      ? dismissSourceHealth(sourceId)
      : (getAllSourceHealth()[sourceId] || null)
    dismissAutoClosedPlatforms(req.user?.id, sourceId)
    res.json({
      ok: true,
      health: {
        ...(sourceHealthPublicView(entry, sourceId) || {}),
        autoClosedPlatforms: [],
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

sourceRouter.post('/health/clear', requireAdmin, (req, res) => {
  try {
    const { sourceId } = req.body || {}
    if (!sourceId) return res.status(400).json({ error: '缺少 sourceId' })
    clearSourceHealth(sourceId)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 音源状态监测：周期探针结果 + 配置 */
sourceRouter.get('/probe', (req, res) => {
  try {
    res.json({ ok: true, ...getSourceProbeStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

sourceRouter.post('/probe/config', requireAdmin, (req, res) => {
  try {
    const body = req.body || {}
    const patch = {}
    if (body.enabled != null) patch.enabled = Boolean(body.enabled)
    if (body.intervalMin != null) patch.intervalMin = Number(body.intervalMin)
    if (body.autoDisable != null) patch.autoDisable = Boolean(body.autoDisable)
    const config = updateProbeScheduleConfig(patch)
    res.json({ ok: true, config })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 立即跑一轮监测（管理员）；可传 sourceId / sourceIds 只测单个或若干音源；进行中则返回 busy */
sourceRouter.post('/probe/run', requireAdmin, async (req, res) => {
  try {
    if (isSourceProbeRunning()) {
      return res.json({ ok: true, skipped: true, reason: 'busy', ...getSourceProbeStatus() })
    }
    const body = req.body || {}
    const sourceIds = []
    if (Array.isArray(body.sourceIds)) {
      for (const id of body.sourceIds) {
        const s = String(id || '').trim()
        if (s) sourceIds.push(s)
      }
    }
    const one = String(body.sourceId || '').trim()
    if (one) sourceIds.push(one)
    const uniq = [...new Set(sourceIds)]
    const result = await runSourceProbeRound({
      reason: uniq.length ? 'manual-one' : 'manual',
      sourceIds: uniq.length ? uniq : null,
    })
    res.json({ ok: true, ...result, status: getSourceProbeStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 单格探针详情（调试 / 面板展开） */
sourceRouter.get('/probe/cell', (req, res) => {
  try {
    const sourceId = String(req.query.sourceId || '').trim()
    const platform = String(req.query.platform || '').trim()
    if (!sourceId || !platform) return res.status(400).json({ error: '缺少 sourceId 或 platform' })
    res.json({ ok: true, cell: getProbeCell(sourceId, platform) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

sourceRouter.post('/fault/delete', requireAdmin, (_req, res) => {
  try {
    const fault = getSourceFault()
    if (!fault?.id) {
      clearSourceFault()
      return res.json({ ok: true })
    }
    unloadSource(fault.id)
    removeActiveSourceIdFromAllUsers(fault.id)
    getDB().prepare('DELETE FROM user_apis WHERE id = ?').run(fault.id)
    clearSourceFault()
    res.json({ ok: true, deletedId: fault.id })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

sourceRouter.post('/fault/reimport', requireAdmin, async (_req, res) => {
  try {
    const fault = getSourceFault()
    if (!fault?.id) return res.status(400).json({ error: '没有待处理的音源故障' })

    const row = getDB().prepare('SELECT * FROM user_apis WHERE id = ?').get(fault.id)
    const script = row?.script
    const homepage = row?.homepage || fault.homepage

    unloadSource(fault.id)
    removeActiveSourceIdFromAllUsers(fault.id)
    getDB().prepare('DELETE FROM user_apis WHERE id = ?').run(fault.id)
    clearSourceFault()

    if (homepage && /^https?:\/\//i.test(homepage)) {
      try {
        const fetched = await fetchScriptFromUrl(homepage)
        const result = insertUserApi(fetched, { homepage })
        return res.json({ ok: true, reimported: true, method: 'url', ...result })
      } catch (e) {
        return res.json({
          ok: true,
          reimported: false,
          method: 'url',
          error: e.message,
          homepage,
          hint: '链接重新导入失败，请在设置中手动导入音源脚本',
        })
      }
    }

    if (script) {
      const result = insertUserApi(script, { homepage: homepage || '' })
      return res.json({ ok: true, reimported: true, method: 'script', ...result })
    }

    res.json({
      ok: true,
      reimported: false,
      hint: '无法自动重新导入，请在设置 → 音源管理中手动导入',
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

function normalizeSourceIds(raw) {
  const list = Array.isArray(raw) ? raw : []
  return [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))]
}

async function activateUserApi(id) {
  const row = getDB().prepare('SELECT * FROM user_apis WHERE id = ?').get(id)
  if (!row) {
    const err = new Error('音源不存在')
    err.status = 404
    throw err
  }
  const meta = parseScriptMeta(row.script)
  const peek = peekPluginMeta(row.script)
  const fields = metaToDbFields(meta, {
    name: storedNameIsPlaceholder(row.name) ? (peek.name || meta.name || row.name) : row.name,
    description: row.description || peek.description,
    author: row.author || peek.author,
    version: row.version || peek.version,
    homepage: row.homepage || peek.homepage,
  })
  const alreadyLoaded = getActiveSourceIds().includes(row.id)
  const sources = alreadyLoaded
    ? (getActiveSources().find((s) => s.id === row.id)?.sources || JSON.parse(row.sources || '{}'))
    : await loadSource(row.id, row.script)
  const ids = addActiveSourceId(row.id)
  getDB().prepare(`
    UPDATE user_apis SET name = ?, description = ?, author = ?, version = ?, homepage = ?, sources = ? WHERE id = ?
  `).run(fields.name, fields.description, fields.author, fields.version, fields.homepage, JSON.stringify(sources), row.id)
  const fault = getSourceFault()
  if (fault?.id === row.id) clearSourceFault()
  return { id: row.id, sources, name: fields.name, activeIds: ids }
}

function deactivateUserApi(id) {
  const ids = removeActiveSourceId(id)
  if (!isSourceActiveForAnyUser(id)) unloadSource(id)
  return ids
}

function deleteUserApi(id) {
  unloadSource(id)
  removeActiveSourceIdFromAllUsers(id)
  getDB().prepare('DELETE FROM user_apis WHERE id = ?').run(id)
  const fault = getSourceFault()
  if (fault?.id === id) clearSourceFault()
  clearSourceHealth(id)
  import('../utils/autoUserBackup.js')
    .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
    .catch(() => {})
}

sourceRouter.post('/batch/activate', requireSourceWriteAdmin, async (req, res) => {
  const ids = normalizeSourceIds(req.body?.ids)
  if (!ids.length) return res.status(400).json({ error: '请选择要启用的音源' })
  const results = []
  const errors = []
  let activeIds = getGlobalActiveSourceIds()
  for (const id of ids) {
    try {
      const result = await activateUserApi(id)
      activeIds = result.activeIds
      results.push({ id, name: result.name, sources: result.sources })
    } catch (e) {
      const { formatUserError } = await import('../utils/userError.js')
      const msg = formatUserError(e, '音源激活失败，请稍后重试')
      recordSourceFault(id, e)
      errors.push({ id, error: msg })
    }
  }
  const summary = getUserSourceAccessSummary(req.user.id)
  res.json({
    ok: results.length > 0,
    imported: results.length,
    failed: errors.length,
    results,
    errors,
    activeIds,
    globalDefaultIds: summary.globalDefaultIds,
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
    mergedSources: getMergedSources(activeIds),
  })
})

sourceRouter.post('/batch/deactivate', requireSourceWriteAdmin, (req, res) => {
  const ids = normalizeSourceIds(req.body?.ids)
  if (!ids.length) return res.status(400).json({ error: '请选择要停用的音源' })
  let activeIds = getGlobalActiveSourceIds()
  for (const id of ids) activeIds = deactivateUserApi(id)
  const summary = getUserSourceAccessSummary(req.user.id)
  res.json({
    ok: true,
    activeIds,
    globalDefaultIds: summary.globalDefaultIds,
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
  })
})

sourceRouter.post('/batch/delete', requireAdmin, (req, res) => {
  const ids = normalizeSourceIds(req.body?.ids)
  if (!ids.length) return res.status(400).json({ error: '请选择要删除的音源' })
  const deleted = []
  for (const id of ids) {
    const row = getDB().prepare('SELECT id FROM user_apis WHERE id = ?').get(id)
    if (!row) continue
    deleteUserApi(id)
    deleted.push(id)
  }
  const summary = getUserSourceAccessSummary(req.user.id)
  res.json({
    ok: true,
    deleted,
    activeIds: summary.effectiveSourceIds,
    globalDefaultIds: summary.globalDefaultIds,
  })
})

sourceRouter.post('/activate/:id', requireSourceWriteAdmin, async (req, res) => {
  try {
    const result = await activateUserApi(req.params.id)
    const summary = getUserSourceAccessSummary(req.user.id)
    res.json({
      ok: true,
      sources: result.sources,
      name: result.name,
      activeIds: result.activeIds,
      globalDefaultIds: summary.globalDefaultIds,
      sourcePolicy: summary.sourcePolicy,
      isFollowingDefault: summary.isFollowingDefault,
      mergedSources: getMergedSources(result.activeIds),
    })
  } catch (e) {
    if (e.status === 403) {
      return res.status(403).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
    }
    const { formatUserError } = await import('../utils/userError.js')
    const msg = formatUserError(e, '音源激活失败，请稍后重试')
    const status = e.status === 404 ? 404 : 500
    if (status === 500 && recordSourceFault(req.params.id, e)) {
      res.status(500).json({ error: msg, fault: true })
    } else {
      res.status(status).json({ error: msg })
    }
  }
})

sourceRouter.post('/deactivate/:id', requireSourceWriteAdmin, (req, res) => {
  const ids = deactivateUserApi(req.params.id)
  const summary = getUserSourceAccessSummary(req.user.id)
  res.json({
    ok: true,
    activeIds: ids,
    globalDefaultIds: summary.globalDefaultIds,
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
  })
})

sourceRouter.post('/deactivate', requireSourceWriteAdmin, (req, res) => {
  const prev = getGlobalActiveSourceIds()
  saveActiveSourceIds([])
  for (const id of prev) {
    if (!isSourceActiveForAnyUser(id)) unloadSource(id)
  }
  const summary = getUserSourceAccessSummary(req.user.id)
  res.json({
    ok: true,
    activeIds: [],
    globalDefaultIds: summary.globalDefaultIds,
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
  })
})

sourceRouter.get('/active', (req, res) => {
  const summary = getUserSourceAccessSummary(req.user?.id)
  const isDisabledUser = summary.sourcePolicy === 'disabled' && req.user?.role !== 'admin'
  const ids = summary.effectiveSourceIds
  const loaded = new Set(getActiveSourceIds())
  const list = getActiveSources()
    .filter((s) => ids.includes(s.id))
    .map((s) => ({ id: s.id, sources: s.sources }))
  let probeBySource = {}
  try {
    probeBySource = getProbePublicBySource(ids)?.sources || {}
  } catch {
    probeBySource = {}
  }
  const metaFields = {
    sourcePolicy: summary.sourcePolicy,
    isFollowingDefault: summary.isFollowingDefault,
    globalDefaultIds: isDisabledUser ? [] : summary.globalDefaultIds,
    probe: probeBySource,
  }
  if (!list.length) {
    return res.json({ id: null, ids, sources: {}, list: [], ...metaFields })
  }
  const latest = [...ids].reverse().find((id) => loaded.has(id)) || ids[ids.length - 1] || null
  res.json({
    id: latest,
    ids,
    sources: getMergedSources(ids),
    list,
    ...metaFields,
  })
})

sourceRouter.post('/request', async (req, res) => {
  try {
    assertUserSourceNotDisabled(req.user?.id)
    const { source, action, info } = req.body
    const result = await requestSource(source, action, info, {
      allowedSourceIds: getStoredActiveSourceIds(req.user?.id),
    })
    res.json({ ok: true, data: result })
  } catch (e) {
    if (e.status === 403) {
      return res.status(403).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
    }
    const { formatUserError } = await import('../utils/userError.js')
    res.status(500).json({ error: formatUserError(e, '音源请求失败，请稍后重试') })
  }
})

export function refreshStoredSourceMeta() {
  const rows = getDB().prepare('SELECT id, script, name, description, author, version, homepage FROM user_apis').all()
  const update = getDB().prepare(`
    UPDATE user_apis SET name = ?, description = ?, author = ?, version = ?, homepage = ? WHERE id = ?
  `)
  for (const row of rows) {
    const meta = parseScriptMeta(row.script)
    const peek = peekPluginMeta(row.script)
    const unnamed = storedNameIsPlaceholder(row.name)
    if (!meta.name && !meta.author && !meta.version && !peek.name && !unnamed) continue
    const fields = metaToDbFields(meta, {
      name: unnamed ? (peek.name || meta.name || row.name) : (row.name || peek.name || meta.name),
      description: row.description || peek.description,
      author: row.author || peek.author || meta.author,
      version: row.version || peek.version || meta.version,
      homepage: row.homepage || peek.homepage,
    })
    if (fields.name === '未命名音源' && row.name !== '未命名音源') continue
    update.run(fields.name, fields.description, fields.author, fields.version, fields.homepage, row.id)
  }
}

sourceRouter.post('/refresh-meta', requireAdmin, (req, res) => {
  try {
    refreshStoredSourceMeta()
    const activeIds = new Set(getStoredActiveSourceIds(req.user?.id))
    const globalDefaultIds = new Set(getGlobalActiveSourceIds())
    const rows = getDB().prepare('SELECT id, name, description, author, version, homepage, sources FROM user_apis').all()
    res.json(rows.map(r => ({
      ...r,
      sources: JSON.parse(r.sources),
      active: activeIds.has(r.id),
      isGlobalDefault: globalDefaultIds.has(r.id),
    })))
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})
