import { Router } from 'express'
import fs from 'fs'
import path from 'path'
import { getDB } from '../db.js'
import { broadcast } from '../ws.js'
import { requestSourceWithMeta, hasActiveSource } from '../sourceManager.js'
import {
  createSourceDisabledError,
  getStoredActiveSourceIds,
  isUserSourceDisabled,
  onUserSourcePolicyChanged,
} from '../utils/activeSources.js'
import { writeMeta } from '../meta.js'
import { canWriteM4aExt } from '../utils/m4aTag.js'
import { joinArtists } from '../utils/artistTag.js'
import { buildMusicInfoFromTask } from '../utils/musicInfo.js'
import { buildEmbedLyrics } from '../utils/lyric.js'
import { getDownloadSavePath, isAllowedMediaPath, getMusicPathsForUser } from '../utils/filePaths.js'
import { getAppCacheSubdir } from '../utils/appPaths.js'
import { getMergedSettings } from '../utils/userSettings.js'
import { fetchTrackLyric, fetchTrackCover } from '../utils/trackMeta.js'
import { resolveDownloadEmbedMeta } from '../utils/downloadEmbedMeta.js'
import { isPlatformEnabled, platformsDeclaredBySource } from '../utils/enabledPlatforms.js'
import { AVAILABLE_SOURCES } from '../plugin/onlineMediaRegistry.js'
import {
  getNextLowerQuality,
  isNoActiveSourceError,
  isRetryableDownloadError,
  isSourceExhaustedError,
  assertSafeDownloadUrl,
  downloadRetryDelayMs,
  qualityLabel,
  formatMissingQualityError,
  sleep,
} from '../utils/downloadQuality.js'
import {
  findCrossPlatformMatch,
  findNextCrossPlatformMatch,
  isCrossPlatformSupplementEnabled,
  listOnlinePlatforms,
  listPlatformsForSource,
} from '../utils/crossPlatformMatch.js'
import {
  parseDurationSeconds,
  resolveExpectedDurationSeconds,
  probeFileDurationSeconds,
  probeRemoteAudioDurationSeconds,
  assertNotPreviewClip,
} from '../utils/audioDuration.js'
import { verifyDownloadedAudioFile } from '../utils/downloadAudioVerify.js'
import { recordDownloadFail, recordDownloadOk } from '../utils/featureUsage.js'
import {
  assertLosslessContentType,
  assertLosslessFile,
  detectAudioContainer,
  extForAudioContainer,
  inspectLosslessFirstChunk,
  isLosslessQuality,
  isM4aQuality,
} from '../utils/audioFormat.js'
import { buildMusicCdnHeaders } from '../utils/musicCdnHeaders.js'
import { formatUserError } from '../utils/userError.js'
import { buildSourceFallbackOffer } from '../utils/sourceFallback.js'
import { extractMusicUrl } from '../utils/sourceResult.js'
import { assertPublicHttpUrl, createPinnedAgent, SafeHttpUrlError } from '../utils/safeHttpUrl.js'
import { notifyLibraryChanged, notifyLibraryRemoved } from '../utils/libraryNotify.js'
import { scanBatchAndCache, removeCachePaths } from '../utils/libraryCache.js'
import { bumpLibraryIndexRevision } from '../utils/libraryIndexState.js'
import {
  resolveDownloadGroupDir,
  resolveDownloadGroupMode,
  resolveUpgradeReplaceTarget,
  cleanupEmptyPlaceholderDirs,
} from '../utils/downloadPath.js'
import { isPlaceholderName } from '../utils/filenameParse.js'
import {
  resolveExistFileMode,
  findExistingSameNameFiles,
  pickBestExistingFile,
  probeLocalFileQuality,
  buildExistFileOffer,
  isSameAudioBaseName,
  allocateCoexistFilePath,
  normalizeQualityFloor,
  evaluateVerifiedQualityFloor,
} from '../utils/downloadExist.js'
import {
  recordSourceHealthOutcome,
  recordDownloadSourceFeedback,
  getDownloadSourceScore,
} from '../utils/sourceHealth.js'
import {
  startPlaylistDownloadScheduler,
  stopPlaylistDownloadScheduler,
  createPlaylistDownloadJob,
  listPlaylistDownloadJobs,
  getPlaylistDownloadJob,
  cancelPlaylistDownloadJob,
  continuePlaylistDownloadJob,
  pausePlaylistDownloadJob,
  findActiveJobForPlaylist,
} from '../utils/playlistDownloadJob.js'
import {
  isDownloadAllowedForUser,
  downloadForbiddenPayload,
} from '../utils/downloadPermission.js'
import { requireOnlineDownloadCapability } from '../plugin/guards.js'

export const downloadRouter = Router()

/** 禁止未开放下载权限的普通用户发起/变更下载（允许查看列表） */
downloadRouter.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  if (isDownloadAllowedForUser(req.user)) return next()
  return res.status(403).json(downloadForbiddenPayload())
})

/** 网络下载依赖在线音源能力 */
downloadRouter.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  return requireOnlineDownloadCapability()(req, res, next)
})

const activeDownloads = new Map()

/**
 * 管理员将用户设为 disabled 时立即中止该账号全部在途/排队中的在线下载任务，并清理半成品临时文件。
 * @returns {{ abortedActive: number, cancelledQueued: number }}
 */
export function abortUserDownloadsForSourceDisabled(userId) {
  const uid = String(userId || '').trim()
  if (!uid) return { abortedActive: 0, cancelledQueued: 0 }
  const reasonErr = createSourceDisabledError('管理员已禁用当前账号的在线音源权限，下载任务已中止')
  const activeTaskIds = new Set()
  let abortedActive = 0

  for (const [taskId, entry] of activeDownloads.entries()) {
    if (!entry || entry.userId !== uid) continue
    activeTaskIds.add(taskId)
    entry.revokedBySourcePolicy = true
    abortedActive += 1
    try { entry.abort?.abort(reasonErr) } catch {}
  }

  let cancelledQueued = 0
  let rows = []
  try {
    rows = getDB().prepare(`
      SELECT * FROM download_tasks
      WHERE user_id = ? AND status IN ('waiting', 'downloading', 'await_confirm', 'await_source', 'await_exist')
    `).all(uid)
  } catch {}

  for (const row of rows) {
    if (activeTaskIds.has(row.id)) continue
    const meta = parseTaskMeta(row)
    try { cleanupDownloadPath(getTaskPartPath(row.id)) } catch {}
    try { cleanupStagingDir(row.id) } catch {}
    try { markError(row.id, reasonErr.message, meta) } catch {}
    cancelledQueued += 1
  }

  return { abortedActive, cancelledQueued }
}

onUserSourcePolicyChanged(({ userId, policy }) => {
  if (policy === 'disabled') {
    abortUserDownloadsForSourceDisabled(userId)
  }
})
/** 用户对本批同名文件的默认处理：skip | overwrite */
const autoExistActionByUser = new Map()
/** 防抖：队列空闲后汇总同名待处理提醒 */
const existSummaryTimers = new Map()
const existSummaryNotifiedKeys = new Set()
/** 队列泵单飞：避免多次 processQueue 重入导致并发突破上限 */
let queuePumpRunning = false
let queuePumpQueued = false
/** 启动就绪门控：等待插件与音源恢复后再拉起队列，防止重启瞬间误报无音源失败 */
const DEFAULT_BOOT_READY_TIMEOUT_MS = 20000
let downloadBootReady = true
let downloadQueueShuttingDown = false
let downloadBootReadyTimer = null
let downloadBootReadyPromise = Promise.resolve()
let resolveDownloadBootReady = null

function resolveBootTimeoutMs(overrideMs) {
  const raw = overrideMs ?? process.env.LEMON_DOWNLOAD_BOOT_WAIT_MS ?? DEFAULT_BOOT_READY_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BOOT_READY_TIMEOUT_MS
  return Math.min(Math.max(Math.floor(n), 50), 120000)
}

function clearBootReadyTimer() {
  if (downloadBootReadyTimer) {
    clearTimeout(downloadBootReadyTimer)
    downloadBootReadyTimer = null
  }
}

function armDownloadBootGate(bootTimeoutMs) {
  clearBootReadyTimer()
  downloadBootReady = false
  downloadBootReadyPromise = new Promise((resolve) => {
    resolveDownloadBootReady = resolve
  })
  const timeoutMs = resolveBootTimeoutMs(bootTimeoutMs)
  downloadBootReadyTimer = setTimeout(() => {
    downloadBootReadyTimer = null
    if (!downloadBootReady && !downloadQueueShuttingDown) {
      console.warn(`[下载] 启动就绪门控超时（${timeoutMs}ms），自动放行下载队列`)
      markDownloadQueueBootReady({ reason: 'timeout' })
    }
  }, timeoutMs)
  if (typeof downloadBootReadyTimer.unref === 'function') downloadBootReadyTimer.unref()
}

export function getDownloadQueueBootState() {
  return {
    bootReady: downloadBootReady,
    shuttingDown: downloadQueueShuttingDown,
    activeCount: activeDownloads.size,
  }
}

export function waitForDownloadQueueBootReady() {
  return downloadBootReady ? Promise.resolve() : downloadBootReadyPromise
}

export function getDownloadQueueStats() {
  try {
    const row = getDB().prepare(`
      SELECT COUNT(*) AS c FROM download_tasks WHERE status IN ('waiting', 'downloading', 'await_confirm', 'await_source', 'await_exist')
    `).get()
    return {
      running: activeDownloads.size,
      active: activeDownloads.size,
      pending: Number(row?.c) || 0,
    }
  } catch {
    return { running: activeDownloads.size, active: activeDownloads.size, pending: 0 }
  }
}

const SAME_QUALITY_ATTEMPTS = 3
const RETRY_DELAY_MS = 1200
const DOWNLOAD_ARTIFACT_EXTS = ['.mp3', '.flac', '.wav', '.ape', '.ogg', '.m4a', '.aac', '.wma', '.opus', '.dsf', '.dff']

function isAdmin(user) {
  return user?.role === 'admin'
}

function canAccessTask(user, task) {
  if (!task) return false
  if (isAdmin(user)) return true
  return !task.user_id || task.user_id === user.id
}

function getTaskForUser(user, taskId) {
  const row = getDB().prepare('SELECT * FROM download_tasks WHERE id = ?').get(taskId)
  if (!row || !canAccessTask(user, row)) return null
  return row
}

const RECONCILE_THROTTLE_MS = 30_000
let lastReconcileAt = 0
const PREVIEW_FAIL_RE = /试听时长|试听片段|仅支持试听|PREVIEW_CLIP|时长不完整/i
const PENDING_PROMPT_STATUSES = ['await_confirm', 'await_source', 'await_exist']

function parseTaskMetaRaw(raw) {
  if (raw && typeof raw === 'object') return raw
  try {
    return JSON.parse(raw || '{}') || {}
  } catch {
    return {}
  }
}

function slimTaskMeta(meta, status) {
  if (!meta || typeof meta !== 'object') return {}
  const out = {}
  const keepKeys = [
    'songId', 'songmid', 'hash', 'copyrightId', 'strMediaMid', 'albumAudioId',
    'albumId', 'albumMid', 'albummid', 'img', 'picUrl', 'source', 'album',
    'requestedQuality', 'preferredQuality', 'listName', 'deferExistAsk',
    'downloadArtifacts',
  ]
  for (const key of keepKeys) {
    if (meta[key] !== undefined && meta[key] !== '' && meta[key] !== null) {
      out[key] = meta[key]
    }
  }
  if (status === 'await_confirm' && meta.downgradeOffer) {
    out.downgradeOffer = meta.downgradeOffer
  } else if (status === 'error' && meta.downgradeOffer?.reason) {
    out.downgradeOffer = { reason: meta.downgradeOffer.reason }
  }
  if (status === 'await_source' && meta.sourceFallbackOffer) {
    out.sourceFallbackOffer = meta.sourceFallbackOffer
  } else if (status === 'error' && meta.sourceFallbackOffer?.reason) {
    out.sourceFallbackOffer = { reason: meta.sourceFallbackOffer.reason }
  }
  if (status === 'await_exist' && meta.existFileOffer) {
    out.existFileOffer = meta.existFileOffer
  }
  return out
}

function isPreviewErrorRow(row, parsedMeta = null) {
  if (!row || row.status !== 'error') return false
  const msg = String(row.error || '')
  if (PREVIEW_FAIL_RE.test(msg)) return true
  const meta = parsedMeta || parseTaskMetaRaw(row.meta)
  return PREVIEW_FAIL_RE.test(String(meta?.downgradeOffer?.reason || ''))
}

function formatTaskRow(row, { slim = false } = {}) {
  const meta = parseTaskMetaRaw(row.meta)
  return {
    ...row,
    meta: slim ? slimTaskMeta(meta, row.status) : meta,
  }
}

function buildDownloadUserScope(user) {
  if (isAdmin(user)) return { clause: '', params: [] }
  return { clause: 'user_id = ?', params: [user.id] }
}

function queryDownloadStatusCounts(user) {
  const db = getDB()
  const scope = buildDownloadUserScope(user)
  const where = scope.clause ? `WHERE ${scope.clause}` : ''
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS c
    FROM download_tasks
    ${where}
    GROUP BY status
  `).all(...scope.params)

  const counts = {
    all: 0,
    completed: 0,
    downloading: 0,
    waiting: 0,
    paused: 0,
    error: 0,
    preview: 0,
    await_confirm: 0,
    await_source: 0,
    await_exist: 0,
    await: 0,
  }
  for (const r of rows) {
    const c = Number(r?.c) || 0
    counts.all += c
    if (r?.status && Object.prototype.hasOwnProperty.call(counts, r.status)) {
      counts[r.status] = c
    }
  }
  counts.await = counts.await_confirm + counts.await_source + counts.await_exist

  if (counts.error > 0) {
    const errWhere = scope.clause ? `WHERE ${scope.clause} AND status = 'error'` : "WHERE status = 'error'"
    const errRows = db.prepare(`
      SELECT status, error, meta FROM download_tasks ${errWhere}
    `).all(...scope.params)
    let previewCount = 0
    for (const r of errRows) {
      if (isPreviewErrorRow(r)) previewCount += 1
    }
    counts.preview = previewCount
  }

  return counts
}

function listTasksQuery(user) {
  if (isAdmin(user)) {
    return getDB().prepare('SELECT * FROM download_tasks ORDER BY created_at DESC').all()
  }
  return getDB().prepare('SELECT * FROM download_tasks WHERE user_id = ? ORDER BY created_at DESC').all(user.id)
}

function dlBroadcast(type, data, explicitUserId = undefined) {
  let userId = explicitUserId
  if (userId === undefined) {
    if (data?.id) {
      const row = getDB().prepare('SELECT user_id FROM download_tasks WHERE id = ?').get(data.id)
      userId = row?.user_id || null
    } else {
      userId = null
    }
  }
  broadcast(type, data, userId)
}

const DOWNLOAD_SUMMARY_LIST_LIMIT = 200

downloadRouter.get('/summary', (req, res) => {
  try {
    reconcileStaleDownloads()
    const db = getDB()
    const scope = buildDownloadUserScope(req.user)
    const counts = queryDownloadStatusCounts(req.user)
    const activeCount = (Number(counts.waiting) || 0) + (Number(counts.downloading) || 0)

    const activeWhere = scope.clause
      ? `WHERE ${scope.clause} AND status IN ('waiting', 'downloading')`
      : "WHERE status IN ('waiting', 'downloading')"
    const activeTasks = db.prepare(`
      SELECT id, status FROM download_tasks ${activeWhere} ORDER BY created_at DESC LIMIT ?
    `).all(...scope.params, DOWNLOAD_SUMMARY_LIST_LIMIT)

    const pendingWhere = scope.clause
      ? `WHERE ${scope.clause} AND status IN ('await_confirm', 'await_source', 'await_exist')`
      : "WHERE status IN ('await_confirm', 'await_source', 'await_exist')"
    const pendingRows = db.prepare(`
      SELECT * FROM download_tasks ${pendingWhere} ORDER BY created_at DESC LIMIT ?
    `).all(...scope.params, DOWNLOAD_SUMMARY_LIST_LIMIT)

    const pending = { downgrade: [], source: [], exist: [] }
    for (const row of pendingRows) {
      const task = formatTaskRow(row, { slim: true })
      if (task.status === 'await_confirm') pending.downgrade.push(task)
      else if (task.status === 'await_source') pending.source.push(task)
      else if (task.status === 'await_exist') pending.exist.push(task)
    }

    res.json({
      ok: true,
      counts,
      activeCount,
      hasActive: activeCount > 0,
      activeTasks,
      activeTasksTruncated: activeCount > activeTasks.length,
      pending,
      pendingTruncated: (Number(counts.await) || 0) > pendingRows.length,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.get('/list', (req, res) => {
  try {
    reconcileStaleDownloads()
    const hasQueryControls = req.query.page !== undefined
      || req.query.limit !== undefined
      || req.query.status !== undefined
      || req.query.slim !== undefined

    if (!hasQueryControls) {
      const rows = listTasksQuery(req.user)
      return res.json(rows.map((r) => formatTaskRow(r, { slim: false })))
    }

    const db = getDB()
    const scope = buildDownloadUserScope(req.user)
    const slim = String(req.query.slim || '') === '1' || String(req.query.slim || '').toLowerCase() === 'true'
    const pageRaw = Number.parseInt(req.query.page, 10)
    const limitRaw = Number.parseInt(req.query.limit, 10)
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, limitRaw) : 50
    const offset = (page - 1) * limit
    const status = String(req.query.status || 'all').trim()

    const counts = queryDownloadStatusCounts(req.user)

    if (status === 'preview') {
      const errWhere = scope.clause ? `WHERE ${scope.clause} AND status = 'error'` : "WHERE status = 'error'"
      const errRows = db.prepare(`
        SELECT * FROM download_tasks ${errWhere} ORDER BY created_at DESC, rowid DESC
      `).all(...scope.params)
      const matched = []
      for (const row of errRows) {
        const parsedMeta = parseTaskMetaRaw(row.meta)
        if (isPreviewErrorRow(row, parsedMeta)) {
          matched.push({
            ...row,
            meta: slim ? slimTaskMeta(parsedMeta, row.status) : parsedMeta,
          })
        }
      }
      const total = matched.length
      const items = matched.slice(offset, offset + limit)
      return res.json({
        items,
        total,
        page,
        limit,
        hasMore: offset + items.length < total,
        counts,
      })
    }

    const clauses = []
    const params = []
    if (scope.clause) {
      clauses.push(scope.clause)
      params.push(...scope.params)
    }

    let total = counts.all
    if (status && status !== 'all') {
      if (status === 'await') {
        clauses.push(`status IN (${PENDING_PROMPT_STATUSES.map(() => '?').join(',')})`)
        params.push(...PENDING_PROMPT_STATUSES)
        total = counts.await
      } else {
        clauses.push('status = ?')
        params.push(status)
        total = Object.prototype.hasOwnProperty.call(counts, status) ? counts[status] : 0
      }
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.prepare(`
      SELECT * FROM download_tasks
      ${where}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset)

    const items = rows.map((r) => formatTaskRow(r, { slim }))
    return res.json({
      items,
      total,
      page,
      limit,
      hasMore: offset + items.length < total,
      counts,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

function getNoActiveSourcePayload() {
  let imported = 0
  try {
    imported = Number(getDB().prepare('SELECT COUNT(*) AS c FROM user_apis').get()?.c) || 0
  } catch {}
  const error = imported > 0
    ? '已导入音源但尚未激活，请先在设置中激活音源'
    : '请先在设置中导入并激活音源'
  return { error, code: 'NO_ACTIVE_SOURCE', imported }
}

/**
 * 将下载任务写入队列（供 /add 与歌单循序任务复用）
 * @returns {{ added: string[], skipped: number }}
 */
export function enqueueDownloadTasks(userId, tasks, { broadcastAdded = true } = {}) {
  if (!userId || !Array.isArray(tasks) || !tasks.length) return { added: [], skipped: 0 }

  const insert = getDB().prepare(`
    INSERT INTO download_tasks (id, name, singer, source, album, interval, quality, meta, status, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)
  `)

  const activeKeys = loadActiveDownloadIdentityKeys(userId)
  const added = []
  let skipped = 0
  const tx = getDB().transaction(() => {
    for (const t of tasks) {
      const quality = t.quality || '320k'
      const key = buildDownloadIdentityKey(t, quality)
      if (key && activeKeys.has(key)) {
        skipped += 1
        continue
      }
      if (key) activeKeys.add(key)

      const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      let replacePath = String(t.replacePath || '').trim()
      if (replacePath && !isAllowedMediaPath(replacePath, { allowMissing: true, userId })) {
        replacePath = ''
      }
      const meta = JSON.stringify({
        songId: t.songId || t.id,
        hash: t.hash || '',
        songmid: t.songmid || '',
        copyrightId: t.copyrightId || '',
        albumAudioId: t.albumAudioId || '',
        duration: t.duration || '',
        durationMs: Number(t.durationMs) > 0 ? Math.round(Number(t.durationMs)) : 0,
        musicId: t.musicId || '',
        rid: t.rid || '',
        dcTargetId: t.dcTargetId || '',
        albummid: t.albummid || t.albumMid || t.albumId || '',
        albumId: t.albumId || t.albumMid || t.albummid || '',
        albumMid: t.albumMid || t.albummid || t.albumId || '',
        strMediaMid: t.strMediaMid || '',
        img: t.img || t.picUrl || '',
        picUrl: t.picUrl || t.img || '',
        source: t.source,
        types: t.types || [],
        qualitys: t.qualitys || [],
        requestedQuality: t.preferredQuality || t.quality || '320k',
        preferredQuality: t.preferredQuality || t.quality || '320k',
        qualityPolicy: t.qualityPolicy || '',
        qualityFloor: t.qualityFloor || '',
        upgradeBelowFloor: Boolean(t.upgradeBelowFloor),
        autoCascade: Boolean(t.autoCascade) || t.qualityPolicy === 'cascade',
        deferExistAsk: Boolean(t.deferExistAsk),
        batchId: t.batchId || '',
        listName: t.listName || '',
        albumArtist: t.albumArtist || t.singer || '',
        year: String(t.year || '').trim(),
        genre: String(t.genre || '').trim(),
        comment: String(t.comment || t.desc || t.description || '').trim(),
        desc: String(t.desc || t.comment || t.description || '').trim(),
        publishTime: String(t.publishTime || t.year || '').trim(),
        album: t.album || '',
        replacePath,
        forceOverwrite: Boolean(t.forceOverwrite || replacePath),
        keepOriginal: t.keepOriginal === true,
        sourceApiId: String(t.sourceApiId || '').trim(),
        ...(String(t.lockedSourceApiId || '').trim()
          ? { lockedSourceApiId: String(t.lockedSourceApiId || '').trim() }
          : {}),
      })
      insert.run(id, t.name, t.singer || t.albumArtist || '', t.source || '', t.album || '', t.interval || '', quality, meta, userId)
      added.push(id)
    }
  })
  tx()

  if (broadcastAdded && added.length) {
    const placeholders = added.map(() => '?').join(',')
    const rows = getDB().prepare(
      `SELECT * FROM download_tasks WHERE id IN (${placeholders}) ORDER BY created_at DESC`,
    ).all(...added)
    broadcast('download:added', {
      tasks: rows.map((r) => ({
        ...r,
        meta: (() => {
          try { return JSON.parse(r.meta || '{}') } catch { return {} }
        })(),
      })),
      skipped,
    }, userId)
  }

  if (added.length) processQueue()
  return { added, skipped }
}

downloadRouter.post('/add', async (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    if (!hasActiveSource(getStoredActiveSourceIds(req.user?.id))) {
      return res.status(400).json(getNoActiveSourcePayload())
    }
    const { tasks } = req.body
    if (!Array.isArray(tasks) || !tasks.length) return res.status(400).json({ error: '没有下载任务' })
    if (tasks.length > 50) return res.status(400).json({ error: '单次最多添加 50 个下载任务' })

    const { added, skipped } = enqueueDownloadTasks(req.user.id, tasks)
    res.json({ ok: true, ids: added, skipped })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.get('/playlist-jobs', (req, res) => {
  try {
    const status = String(req.query.status || '').trim() || undefined
    const jobs = listPlaylistDownloadJobs(req.user.id, { status })
    res.json({ jobs })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.get('/playlist-jobs/active', (req, res) => {
  try {
    const playlistId = String(req.query.playlistId || '').trim()
    const job = playlistId
      ? findActiveJobForPlaylist(req.user.id, playlistId)
      : null
    res.json({ job })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.post('/playlist-job', (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    if (!hasActiveSource(getStoredActiveSourceIds(req.user?.id))) {
      return res.status(400).json(getNoActiveSourcePayload())
    }
    const job = createPlaylistDownloadJob(req.user.id, req.body || {})
    res.json({ ok: true, job })
  } catch (e) {
    if (e?.code === 'JOB_EXISTS') {
      return res.status(409).json({ error: e.message, code: e.code, job: e.job })
    }
    res.status(400).json({ error: e.message || '创建失败' })
  }
})

downloadRouter.post('/playlist-job/:id/cancel', (req, res) => {
  try {
    const job = cancelPlaylistDownloadJob(req.user.id, req.params.id)
    if (!job) return res.status(404).json({ error: '任务不存在' })
    res.json({ ok: true, job })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.post('/playlist-job/:id/pause', (req, res) => {
  try {
    const job = pausePlaylistDownloadJob(req.user.id, req.params.id)
    if (!job) return res.status(404).json({ error: '任务不存在' })
    res.json({ ok: true, job })
  } catch (e) {
    if (e?.code === 'JOB_NOT_ACTIVE') {
      return res.status(400).json({ error: e.message, code: e.code, job: e.job })
    }
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.post('/playlist-job/:id/continue', (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    const result = continuePlaylistDownloadJob(req.user.id, req.params.id)
    if (!result?.job) return res.status(404).json({ error: '任务不存在' })
    res.json({
      ok: true,
      job: result.job,
      added: result.added,
      skipped: result.skipped,
      done: result.done,
    })
  } catch (e) {
    if (e?.code === 'JOB_NOT_ACTIVE' || e?.code === 'JOB_EMPTY') {
      return res.status(400).json({ error: e.message, code: e.code, job: e.job })
    }
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.get('/playlist-job/:id', (req, res) => {
  try {
    const includePending = String(req.query.includePending || '') === '1'
      || String(req.query.includePending || '') === 'true'
    const job = getPlaylistDownloadJob(req.user.id, req.params.id, { includePending })
    if (!job) return res.status(404).json({ error: '任务不存在' })
    res.json({ job })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.post('/pause/:id', (req, res) => {
  if (!getTaskForUser(req.user, req.params.id)) {
    return res.status(404).json({ error: '任务不存在' })
  }
  pauseTask(req.params.id)
  res.json({ ok: true })
})

downloadRouter.post('/resume/:id', (req, res) => {
  if (isUserSourceDisabled(req.user?.id)) {
    const err = createSourceDisabledError()
    return res.status(403).json({ error: err.message, code: err.code })
  }
  if (!getTaskForUser(req.user, req.params.id)) {
    return res.status(404).json({ error: '任务不存在' })
  }
  if (!resumeTask(req.params.id)) {
    return res.status(400).json({ error: '该任务当前状态无法继续或重试' })
  }
  res.json({ ok: true })
})

downloadRouter.post('/pause-all', (req, res) => {
  const ids = filterTaskIdsForUser(req.user, normalizeTaskIds(req.body?.ids))
  const count = pauseTasks(ids)
  res.json({ ok: true, count })
})

downloadRouter.post('/resume-all', (req, res) => {
  if (isUserSourceDisabled(req.user?.id)) {
    const err = createSourceDisabledError()
    return res.status(403).json({ error: err.message, code: err.code })
  }
  const ids = filterTaskIdsForUser(req.user, normalizeTaskIds(req.body?.ids))
  const count = resumeTasks(ids)
  res.json({ ok: true, count })
})

/** 用户确认：以降一档音质重新下载；确认后本批任务自动逐档下降，不再逐首询问 */
downloadRouter.post('/confirm-downgrade/:id', (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    const meta = parseTaskMeta(row)
    const offer = meta.downgradeOffer
    if (!offer?.toQuality) {
      return res.status(400).json({ error: '没有待确认的降质选项' })
    }
    enableAutoCascadeForUser(req.user.id)
    applyQualityDowngrade(row, offer.toQuality, { autoCascade: true, reason: offer.reason || '' })
    confirmPendingDowngradesForUser(req.user.id, { exceptId: row.id })
    processQueue()
    res.json({ ok: true, quality: offer.toQuality })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 用户拒绝降质：保留失败状态 */
downloadRouter.post('/reject-downgrade/:id', (req, res) => {
  try {
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    let meta = {}
    try { meta = JSON.parse(row.meta || '{}') } catch { meta = {} }
    const reason = meta.downgradeOffer?.reason || formatUserError(row.error, '下载失败')
    delete meta.downgradeOffer
    getDB().prepare(`
      UPDATE download_tasks SET status = 'error', error = ?, meta = ? WHERE id = ?
    `).run(reason, JSON.stringify(meta), req.params.id)
    dlBroadcast('download:status', {
      id: req.params.id,
      status: 'error',
      error: reason,
      downgradeOffer: null,
    })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 同名文件已存在：仍下载当前音质（与本地其它格式并存，不删已有文件） */
downloadRouter.post('/confirm-exist/:id', (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    if (row.status !== 'await_exist') {
      return res.status(400).json({ error: '该任务没有待确认的同名文件' })
    }
    const applyToRest = Boolean(req.body?.applyToRest)
    if (applyToRest && req.user?.id) {
      autoExistActionByUser.set(req.user.id, 'overwrite')
    }
    confirmExistKeepAndDownload(row)
    if (applyToRest && req.user?.id) {
      confirmPendingExistForUser(req.user.id, { exceptId: row.id, action: 'overwrite' })
    }
    processQueue()
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 同名文件已存在：跳过下载，沿用本地文件 */
downloadRouter.post('/skip-exist/:id', (req, res) => {
  try {
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    if (row.status !== 'await_exist') {
      return res.status(400).json({ error: '该任务没有待确认的同名文件' })
    }
    const applyToRest = Boolean(req.body?.applyToRest)
    if (applyToRest && req.user?.id) {
      autoExistActionByUser.set(req.user.id, 'skip')
    }
    completeTaskWithExistingFile(row)
    if (applyToRest && req.user?.id) {
      confirmPendingExistForUser(req.user.id, { exceptId: row.id, action: 'skip' })
    }
    processQueue()
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 用户确认：切换到指定音源继续下载 */
downloadRouter.post('/confirm-source/:id', (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    const sourceApiId = String(req.body?.sourceApiId || '').trim()
    if (!sourceApiId) return res.status(400).json({ error: '请选择要切换的音源' })

    let meta = {}
    try { meta = JSON.parse(row.meta || '{}') } catch { meta = {} }
    const offer = meta.sourceFallbackOffer
    if (!offer?.alternatives?.length) {
      return res.status(400).json({ error: '没有待确认的音源切换选项' })
    }
    if (!offer.alternatives.some((item) => item.id === sourceApiId)) {
      return res.status(400).json({ error: '所选音源不在可选列表中' })
    }

    meta.sourceApiId = sourceApiId
    meta.lastSourceSwitch = {
      fromId: offer.failedId,
      fromName: offer.failedName,
      toId: sourceApiId,
      toName: offer.alternatives.find((item) => item.id === sourceApiId)?.name || sourceApiId,
      at: new Date().toISOString(),
    }
    delete meta.sourceFallbackOffer

    cleanupTaskDownloadArtifacts(row, meta, taskSettings(row), { onlyTracked: true })
    clearTaskStoredFilePath(row.id)
    meta.forceRedownload = true
    getDB().prepare(`
      UPDATE download_tasks
      SET status = 'waiting', error = NULL, progress = 0, downloaded_size = 0, file_path = NULL, meta = ?
      WHERE id = ?
    `).run(JSON.stringify(meta), req.params.id)
    dlBroadcast('download:status', {
      id: req.params.id,
      status: 'waiting',
      error: '',
      sourceFallbackOffer: null,
    })
    processQueue()
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 用户拒绝切换音源 */
downloadRouter.post('/reject-source/:id', (req, res) => {
  try {
    const row = getTaskForUser(req.user, req.params.id)
    if (!row) return res.status(404).json({ error: '任务不存在' })
    let meta = {}
    try { meta = JSON.parse(row.meta || '{}') } catch { meta = {} }
    delete meta.sourceFallbackOffer
    getDB().prepare(`
      UPDATE download_tasks SET status = 'error', error = ?, meta = ? WHERE id = ?
    `).run('已取消切换音源', JSON.stringify(meta), req.params.id)
    dlBroadcast('download:status', {
      id: req.params.id,
      status: 'error',
      error: '已取消切换音源',
      sourceFallbackOffer: null,
    })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.delete('/:id', (req, res) => {
  try {
    if (!getTaskForUser(req.user, req.params.id)) {
      return res.status(404).json({ error: '任务不存在' })
    }
    removeDownloadTask(req.params.id, { deleteFile: true })
    res.json({ ok: true })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

/** 移出下载列表，不删除已下载文件 */
downloadRouter.post('/dismiss', (req, res) => {
  try {
    const ids = filterTaskIdsForUser(req.user, normalizeTaskIds(req.body?.ids))
    if (!ids?.length) return res.status(400).json({ error: '请选择要清理的任务' })
    const count = dismissDownloadTasks(ids)
    res.json({ ok: true, count })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 清空下载列表记录，不删除已下载文件 */
downloadRouter.post('/dismiss-all', (req, res) => {
  try {
    const rows = listTasksQuery(req.user)
    const ids = rows.map(r => r.id)
    const count = dismissDownloadTasks(ids)
    broadcast('download:cleared', { all: true }, req.user.id)
    res.json({ ok: true, count })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

downloadRouter.post('/clear-completed', (req, res) => {
  const rows = listTasksQuery(req.user).filter(r => r.status === 'completed')
  const count = dismissDownloadTasks(rows.map(r => r.id))
  broadcast('download:cleared', {}, req.user.id)
  res.json({ ok: true, count })
})

function normalizeTaskIds(ids) {
  if (!Array.isArray(ids) || !ids.length) return null
  return ids.map(id => String(id)).filter(Boolean)
}

/** 批量操作仅作用于当前用户可见任务；未传 ids 时对可见范围内全部生效 */
function filterTaskIdsForUser(user, ids) {
  const allowed = new Set(listTasksQuery(user).map((r) => String(r.id)))
  if (!ids?.length) return [...allowed]
  return ids.filter((id) => allowed.has(String(id)))
}

function dismissDownloadTask(id) {
  return removeDownloadTask(id, { deleteFile: false })
}

function dismissDownloadTasks(ids) {
  let count = 0
  for (const id of ids) {
    try {
      removeDownloadTask(id, { deleteFile: false })
      count++
    } catch {}
  }
  return count
}

function removeDownloadTask(id, { deleteFile = false } = {}) {
  const taskId = String(id || '')
  if (!taskId) throw new Error('任务不存在')

  const dl = activeDownloads.get(taskId)
  if (dl?.abort) dl.abort.abort()
  activeDownloads.delete(taskId)

  const row = getDB().prepare('SELECT * FROM download_tasks WHERE id = ?').get(taskId)
  if (!row) throw new Error('任务不存在')
  const ownerId = row.user_id || null

  if (deleteFile) {
    const settings = taskSettings(row)
    const meta = parseTaskMeta(row)
    if (meta.reusedExistingFile) {
      cleanupTaskDownloadArtifacts(row, meta, settings, { exceptPath: row.file_path || '', onlyTracked: true })
    } else {
      cleanupTaskDownloadArtifacts(row, meta, settings)
    }
  }
  getDB().prepare('DELETE FROM download_tasks WHERE id = ?').run(taskId)
  // 删除前已取 user_id，避免广播回落成全站推送
  dlBroadcast('download:removed', { id: taskId }, ownerId)
  return true
}

function reconcileStaleDownloads({ force = false } = {}) {
  const now = Date.now()
  if (!force && lastReconcileAt > 0 && now - lastReconcileAt < RECONCILE_THROTTLE_MS) {
    return
  }
  lastReconcileAt = now
  // 进程重启后 activeDownloads 为空，库里仍标 downloading 会永远卡住
  const rows = getDB().prepare("SELECT * FROM download_tasks WHERE status = 'downloading'").all()
  for (const row of rows) {
    if (activeDownloads.has(row.id)) continue
    const partBytes = partFileSize(getTaskPartPath(row.id))
    const total = Number(row.total_size) || 0
    const downloaded = partBytes > 0 ? partBytes : (Number(row.downloaded_size) || 0)
    const progress = total > 0 ? Math.min(1, downloaded / total) : (Number(row.progress) || 0)
    getDB().prepare(`
      UPDATE download_tasks
      SET status = 'waiting', downloaded_size = ?, progress = ?, error = NULL
      WHERE id = ?
    `).run(downloaded, progress, row.id)
    const tip = partBytes > 0 ? '服务重启，等待断点续传…' : '服务重启，重新排队…'
    dlBroadcast('download:status', {
      id: row.id,
      status: 'waiting',
      progress,
      downloaded,
      total,
      tip,
      error: '',
    })
  }
}

export function pauseTask(id) {
  const dl = activeDownloads.get(id)
  if (dl?.abort) dl.abort.abort()
  const row = getDB().prepare("SELECT id FROM download_tasks WHERE id = ? AND status IN ('waiting', 'downloading')").get(id)
  if (!row) return false
  getDB().prepare("UPDATE download_tasks SET status = 'paused' WHERE id = ?").run(id)
  dlBroadcast('download:status', { id, status: 'paused' })
  // 槽位在 downloadTask.finally 里释放；此处不删 activeDownloads，避免泵超额抢跑
  return true
}

function pauseTasks(ids = null) {
  if (!ids?.length) return 0
  const rows = getDB().prepare(
    `SELECT id FROM download_tasks WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('waiting', 'downloading')`,
  ).all(...ids)
  let count = 0
  for (const row of rows) {
    if (pauseTask(row.id)) count++
  }
  return count
}

function requeueTask(id, {
  allowedStatuses = ['paused', 'error', 'await_confirm', 'await_exist'],
  cleanupFiles = true,
  preserveProgress = false,
  pump = true,
} = {}) {
  const row = getDB().prepare('SELECT * FROM download_tasks WHERE id = ?').get(id)
  if (!row || !allowedStatuses.includes(row.status)) return false

  const forceRedownload = ['error', 'await_confirm', 'await_exist'].includes(row.status)
  // 手动继续 / 续传：保留 .part 与进度，不要当成失败重下
  const shouldCleanup = cleanupFiles && !preserveProgress
  const { meta, restoredSource } = prepareTaskForRetry(row, {
    cleanupFiles: shouldCleanup,
    forceRedownload: forceRedownload && !preserveProgress,
    preserveResume: preserveProgress,
  })
  if (row.status === 'await_exist') {
    meta.existFileConfirmed = true
    delete meta.existFileOffer
  }

  const partBytes = preserveProgress ? partFileSize(getTaskPartPath(id)) : 0
  const total = Number(row.total_size) || 0
  const downloaded = preserveProgress
    ? (partBytes > 0 ? partBytes : (Number(row.downloaded_size) || 0))
    : 0
  const progress = preserveProgress
    ? (total > 0 ? Math.min(1, downloaded / total) : (Number(row.progress) || 0))
    : 0
  const nextSource = restoredSource || row.source

  getDB().prepare(`
    UPDATE download_tasks
    SET status = 'waiting', source = ?, error = NULL, progress = ?, downloaded_size = ?, file_path = NULL, meta = ?
    WHERE id = ?
  `).run(nextSource, progress, downloaded, JSON.stringify(meta), id)
  dlBroadcast('download:status', {
    id,
    status: 'waiting',
    error: '',
    progress,
    downloaded,
    total,
    tip: preserveProgress && downloaded > 0 ? '继续断点续传…' : '',
    downgradeOffer: null,
    existFileOffer: null,
  })
  if (pump) processQueue()
  return true
}

function confirmExistKeepAndDownload(row) {
  const meta = parseTaskMeta(row)
  delete meta.existFileOffer
  meta.existFileConfirmed = true
  meta.forceRedownload = true
  // 与本地其它格式并存：不删 flac/mp3 等同名异扩展名文件
  meta.keepOtherFormats = true
  // 只清本任务已跟踪的半成品 / 旧产物，不动目录里其它同名音频
  cleanupTaskDownloadArtifacts(row, meta, taskSettings(row), { onlyTracked: true })
  clearTaskStoredFilePath(row.id)
  getDB().prepare(`
    UPDATE download_tasks
    SET status = 'waiting', error = NULL, progress = 0, downloaded_size = 0, file_path = NULL, meta = ?
    WHERE id = ?
  `).run(JSON.stringify(meta), row.id)
  dlBroadcast('download:status', {
    id: row.id,
    status: 'waiting',
    error: '',
    progress: 0,
    existFileOffer: null,
  })
}

/** @deprecated 旧名，行为已改为并存下载 */
function confirmExistOverwrite(row) {
  confirmExistKeepAndDownload(row)
}

function completeTaskWithExistingFile(row, {
  preserveBatchTerminal = false,
  verifiedFilePath = '',
  verifiedQuality = '',
} = {}) {
  const settings = taskSettings(row)
  const meta = parseTaskMeta(row)
  const offer = meta.existFileOffer
  const filePath = verifiedFilePath || offer?.filePath || findExistingSameNameFiles(row, settings)[0] || ''
  delete meta.existFileOffer
  meta.existFileSkipped = true
  if (!filePath) {
    getDB().prepare(`
      UPDATE download_tasks SET status = 'error', error = ?, meta = ? WHERE id = ?
    `).run('未找到本地同名文件', JSON.stringify(meta), row.id)
    dlBroadcast('download:status', {
      id: row.id,
      status: 'error',
      error: '未找到本地同名文件',
      existFileOffer: null,
    })
    return
  }
  cleanupTaskDownloadArtifacts(row, meta, settings, { exceptPath: filePath, onlyTracked: true })

  // CS-R4-P2-1：带 batchId 的门槛升级任务复用本地已确证达标文件时，保留 download_tasks 终态（status='completed', progress=1），
  // 供插件批次续刷（hostBridge.inspectDownloadBatch）与前端完成态口径保持一致；普通手动/非批次 skip 维持原移出队列行为。
  if (preserveBatchTerminal) {
    meta.reusedExistingFile = true
    if (verifiedQuality) meta.verifiedQuality = verifiedQuality
    delete meta.existFileConfirmed
    delete meta.keepOtherFormats
    delete meta.activeAttemptSourceId
    delete meta.originalTrackIdentity
    getDB().prepare(`
      UPDATE download_tasks
      SET status = 'completed', file_path = ?, progress = 1, error = NULL, meta = ?
      WHERE id = ?
    `).run(filePath, JSON.stringify(meta), row.id)
    dlBroadcast('download:status', {
      id: row.id,
      status: 'completed',
      progress: 1,
      filePath,
      quality: verifiedQuality || row.quality,
      source: row.source,
      tip: '',
      existFileOffer: null,
      reusedExistingFile: true,
    })
    return
  }

  // 跳过：不占用「已完成」位、不顶到列表前；直接移出下载队列，本地文件不动
  try {
    removeDownloadTask(row.id, { deleteFile: false })
  } catch {
    getDB().prepare('DELETE FROM download_tasks WHERE id = ?').run(row.id)
    dlBroadcast('download:removed', { id: row.id })
  }
}

function confirmPendingExistForUser(userId, { exceptId, action } = {}) {
  if (!userId || !action) return
  const rows = getDB().prepare(`
    SELECT * FROM download_tasks WHERE user_id = ? AND status = 'await_exist'
  `).all(userId)
  for (const row of rows) {
    if (row.id === exceptId) continue
    if (action === 'overwrite') confirmExistOverwrite(row)
    else if (action === 'skip') completeTaskWithExistingFile(row)
  }
}

export function resumeTask(id) {
  return requeueTask(id, { cleanupFiles: false, preserveProgress: true })
}

function resumeTasks(ids = null) {
  if (!ids?.length) return 0
  const rows = getDB().prepare(
    `SELECT id FROM download_tasks WHERE id IN (${ids.map(() => '?').join(',')}) AND status = 'paused'`,
  ).all(...ids)
  let count = 0
  for (const row of rows) {
    // 批量续传：只改状态，最后统一泵一次，避免每条都 processQueue 重入
    if (requeueTask(row.id, { cleanupFiles: false, preserveProgress: true, pump: false })) count++
  }
  if (count) processQueue()
  return count
}

export function initDownloadQueue({ deferPump = false, bootTimeoutMs } = {}) {
  downloadQueueShuttingDown = false
  reconcileStaleDownloads({ force: true })
  if (deferPump) {
    armDownloadBootGate(bootTimeoutMs)
    return
  }
  clearBootReadyTimer()
  downloadBootReady = true
  if (resolveDownloadBootReady) {
    const done = resolveDownloadBootReady
    resolveDownloadBootReady = null
    done()
  }
  processQueue()
  startPlaylistDownloadScheduler({ enqueueDownloadTasks })
}

/** 插件与音源恢复完成（或门控超时兜底）后放行下载队列与歌单循序调度器 */
export function markDownloadQueueBootReady({ reason = 'ready' } = {}) {
  clearBootReadyTimer()
  const wasPending = !downloadBootReady
  downloadBootReady = true
  if (resolveDownloadBootReady) {
    const done = resolveDownloadBootReady
    resolveDownloadBootReady = null
    done(reason)
  }
  if (downloadQueueShuttingDown) return false
  startPlaylistDownloadScheduler({ enqueueDownloadTasks })
  processQueue()
  return wasPending
}

/** 优雅停机：阻止新任务抢占、中止进行中传输流并保留 .part 将状态复位回 waiting */
export function shutdownDownloadQueue() {
  downloadQueueShuttingDown = true
  clearBootReadyTimer()
  try { stopPlaylistDownloadScheduler() } catch {}

  const activeIds = [...activeDownloads.keys()]
  for (const [, entry] of activeDownloads.entries()) {
    try { entry?.abort?.abort() } catch {}
  }

  let resetCount = 0
  try {
    const db = getDB()
    if (db) {
      const rows = db.prepare("SELECT * FROM download_tasks WHERE status = 'downloading'").all()
      for (const row of rows) {
        const partBytes = partFileSize(getTaskPartPath(row.id))
        const total = Number(row.total_size) || 0
        const downloaded = partBytes > 0 ? partBytes : (Number(row.downloaded_size) || 0)
        const progress = total > 0 ? Math.min(1, downloaded / total) : (Number(row.progress) || 0)
        const changed = db.prepare(`
          UPDATE download_tasks
          SET status = 'waiting', downloaded_size = ?, progress = ?, error = NULL
          WHERE id = ? AND status = 'downloading'
        `).run(downloaded, progress, row.id)
        if (changed?.changes > 0) {
          resetCount += 1
          try {
            dlBroadcast('download:status', {
              id: row.id,
              status: 'waiting',
              progress,
              downloaded,
              total,
              tip: partBytes > 0 ? '服务正在重启，已保留断点进度…' : '服务正在重启，等待恢复…',
              error: '',
            }, row.user_id || null)
          } catch {}
        }
      }
    }
  } catch (e) {
    console.warn('[下载] 停机复位下载任务状态异常:', e?.message || e)
  }

  return { abortedCount: activeIds.length, resetCount }
}

function getSettings(userId = null) {
  if (userId) {
    try {
      return getMergedSettings(userId)
    } catch {}
  }
  const rows = getDB().prepare('SELECT key, value FROM settings').all()
  const s = {}
  for (const r of rows) s[r.key] = r.value
  return s
}

function taskSettings(task) {
  const s = getSettings(task?.user_id || null)
  s.__savePath = getDownloadSavePath(task?.user_id || null)
  return s
}

function taskSavePath(task) {
  return getDownloadSavePath(task?.user_id || null)
}

function parseTaskMeta(task) {
  try {
    return JSON.parse(task.meta || '{}')
  } catch {
    return {}
  }
}

/** 任务歌手：列字段优先，空则回落 meta.albumArtist */
function resolveTaskSinger(task, meta = null) {
  const m = meta || (task ? parseTaskMeta(task) : {})
  return String(task?.singer || m.albumArtist || '').trim()
}

function saveTaskMeta(taskId, meta) {
  getDB().prepare('UPDATE download_tasks SET meta = ? WHERE id = ?').run(JSON.stringify(meta), taskId)
}

/** 当前音源本档失败：记入 skip，后续同档尝试换其它激活音源 */
function skipCurrentDownloadSource(meta, taskId, platform, { preview = true } = {}) {
  if (!meta?.sourceApiId) return
  const userId = taskId
    ? (getDB().prepare('SELECT user_id FROM download_tasks WHERE id = ?').get(taskId)?.user_id || null)
    : null
  recordSourceHealthOutcome(meta.sourceApiId, preview, platform || '', userId)
  const skipped = new Set([...(meta.skipSourceIds || []), meta.sourceApiId].filter(Boolean))
  meta.skipSourceIds = [...skipped]
  if (taskId) saveTaskMeta(taskId, meta)
}

/** 本档失败后跳过当前音源，下一轮用其它激活音源 */
function skipFailedSource(meta, taskId, platform = '', { markPreview = true } = {}) {
  const sourceId = meta?.sourceApiId
  if (!sourceId) return false
  const userId = taskId
    ? (getDB().prepare('SELECT user_id FROM download_tasks WHERE id = ?').get(taskId)?.user_id || null)
    : null
  if (markPreview) recordSourceHealthOutcome(sourceId, true, platform, userId)
  const skipped = new Set([...(meta.skipSourceIds || []), sourceId].filter(Boolean))
  meta.skipSourceIds = [...skipped]
  if (taskId) saveTaskMeta(taskId, meta)
  return true
}

/** 记下已试过的平台，避免同档反复搜同一平台 */
function rememberTriedPlatform(meta, platform) {
  const plat = String(platform || '').trim()
  if (!plat) return
  const set = new Set([...(meta.skipPlatforms || []), plat].filter(Boolean))
  meta.skipPlatforms = [...set]
}

/**
 * 同音质跨平台补源：用搜到的同曲替换任务身份，清空本档音源 skip，继续下载
 * @returns {boolean} 是否已切换成功
 */
function applyCrossPlatformDownloadHit(task, meta, hit, quality) {
  if (!hit?.source) return false
  const from = String(meta.source || task.source || '').trim()
  const to = String(hit.source).trim()
  if (!to || to === from) return false

  rememberTriedPlatform(meta, from)
  meta.originalSource = meta.originalSource || from
  meta.source = to
  meta.songId = hit.songId || hit.songmid || hit.hash || hit.copyrightId || ''
  meta.hash = hit.hash || ''
  meta.songmid = hit.songmid || ''
  meta.strMediaMid = hit.strMediaMid || ''
  meta.copyrightId = hit.copyrightId || ''
  meta.albumAudioId = hit.albumAudioId || ''
  meta.albumId = hit.albumId || hit.albumMid || hit.albummid || ''
  meta.albumMid = hit.albumMid || hit.albummid || ''
  meta.albummid = hit.albummid || hit.albumMid || ''
  meta.musicId = hit.musicId || ''
  meta.rid = hit.rid || ''
  meta.dcTargetId = hit.dcTargetId || ''
  meta.picUrl = hit.picUrl || hit.img || meta.picUrl || ''
  meta.img = hit.img || hit.picUrl || meta.img || ''
  meta.types = Array.isArray(hit.types) ? hit.types : meta.types
  meta.qualitys = Array.isArray(hit.qualitys) ? hit.qualitys : meta.qualitys
  meta.duration = hit.duration ?? hit.interval ?? meta.duration
  if (Number(hit.durationMs) > 0) meta.durationMs = Math.round(Number(hit.durationMs))
  // 跨平台切换仅在显式锁源或调用方明确传入 lockedSourceId 时保留单源约束
  delete meta.sourceApiId
  if (!meta.lockedSourceApiId) {
    delete meta.skipSourceIds
  } else {
    meta.skipSourceIds = []
  }
  meta.lastPlatformSwitch = {
    from,
    to,
    quality,
    at: new Date().toISOString(),
    name: hit.name || task.name,
  }
  rememberTriedPlatform(meta, to)

  getDB().prepare(`
    UPDATE download_tasks SET source = ?, meta = ?, error = NULL WHERE id = ?
  `).run(to, JSON.stringify(meta), task.id)

  // 同步内存中的 task，供本轮继续下载
  task.source = to
  dlBroadcast('download:platform-switched', {
    id: task.id,
    name: task.name,
    from,
    to,
    quality,
  })
  dlBroadcast('download:status', {
    id: task.id,
    status: 'downloading',
    quality,
    source: to,
    error: '',
  })
  return true
}

async function tryCrossPlatformSameQuality(task, meta, quality, settings, abort = null, { lockedSourceId = '' } = {}) {
  if (!isCrossPlatformSupplementEnabled(settings)) return false
  if (downloadQueueShuttingDown || abort?.signal?.aborted) return false
  const from = String(meta.source || task.source || '').trim()
  rememberTriedPlatform(meta, from)
  const exclude = [...(meta.skipPlatforms || [])]
  const lockedId = String(lockedSourceId || meta.lockedSourceApiId || '').trim() || null
  const knownSinger = String(task.singer || meta.albumArtist || '').trim()
  const hasKnownArtist = Boolean(knownSinger && !isPlaceholderName(knownSinger))
  const requireArtistMatch = Boolean(meta.replacePath) || hasKnownArtist
  // 锁源时只在该音源支持的平台里继续找，避免跳到其它脚本；存在明确歌手（含音质升级任务）时强制歌手一致防串歌
  const hit = await findNextCrossPlatformMatch({
    name: task.name,
    singer: hasKnownArtist ? knownSinger : task.singer,
    userId: task.user_id,
    excludePlatforms: exclude,
    sourceId: lockedId,
    allowedSourceIds: lockedId ? [lockedId] : null,
    requireArtistMatch,
  })
  if (downloadQueueShuttingDown || abort?.signal?.aborted) return false
  if (!hit) {
    meta.crossPlatformExhausted = true
    saveTaskMeta(task.id, meta)
    return false
  }
  return applyCrossPlatformDownloadHit(task, meta, hit, quality)
}

/** 重试文案：校验失败不要说成「网络抖动」，否则用户以为断点续传坏了 */
function downloadRetryTip(attempt, lastError, partBytes = 0) {
  const n = `${attempt}/${SAME_QUALITY_ATTEMPTS}`
  const msg = String(lastError?.message || '')
  const code = lastError?.code || ''
  if (code === 'RANGE_RESET') {
    return `断点偏移失效，正在重新下载（${n}）…`
  }
  if (code === 'FAKE_LOSSLESS' || /假无损|不是有效 FLAC|不是 FLAC/i.test(msg)) {
    return `文件校验失败（假无损），换源重试（${n}）…`
  }
  if (code === 'QUALITY_FLOOR_NOT_MET' || /实测音质未达到门槛/i.test(msg)) {
    return `实测音质未达到门槛，换源重试（${n}）…`
  }
  if (code === 'PREVIEW_CLIP' || /试听片段|时长不完整/i.test(msg)) {
    return `检测到试听片段，换源重试（${n}）…`
  }
  if (code === 'WRONG_AUDIO' || /疑似错曲|上游返回错曲/i.test(msg)) {
    return `检测到上游返回错曲，换源重试（${n}）…`
  }
  if (/HTTP\s*40[134]|下载响应异常 HTTP 40/i.test(msg)) {
    return `链接失效，换链重试（${n}）…`
  }
  if (partBytes > 0) {
    return `网络中断，断点续传（${n}）…`
  }
  if (/ECONNRESET|ETIMEDOUT|timeout|timed out|socket hang up|请求超时/i.test(msg)) {
    return `网络抖动，重试中（${n}）…`
  }
  return `下载失败，重试中（${n}）…`
}

export function shouldSkipSourceAfterError(error) {
  const message = error?.message || String(error || '')
  const code = error?.code || ''
  if (code === 'RANGE_RESET' || code === 'STREAM_TRUNCATED') return false
  if (code === 'URL_NOT_PUBLIC' || code === 'ENCRYPTED_AUDIO_URL' || error instanceof SafeHttpUrlError) return true
  if (code === 'FAKE_LOSSLESS' || code === 'QUALITY_FLOOR_NOT_MET' || code === 'PREVIEW_CLIP' || code === 'WRONG_AUDIO') return true
  if (/假无损|实测音质未达到门槛|试听片段|时长不完整|疑似错曲|上游返回错曲|HTTP\s*40[134]|拒绝访问|下载响应异常/i.test(message)) return true
  return false
}

function classifyDownloadFailureReason(error) {
  const message = error?.message || String(error || '')
  const code = error?.code || ''
  if (code === 'URL_NOT_PUBLIC' || error instanceof SafeHttpUrlError) return 'blocked_url'
  if (code === 'FAKE_LOSSLESS' || /假无损|假 FLAC|不是有效 FLAC|不是 FLAC/i.test(message)) return 'fake_lossless'
  if (code === 'QUALITY_FLOOR_NOT_MET' || /实测音质未达到门槛/i.test(message)) return 'quality_floor_not_met'
  if (code === 'WRONG_AUDIO' || /疑似错曲|上游返回错曲/i.test(message)) return 'wrong_audio'
  if (code === 'PREVIEW_CLIP' || /试听片段|时长不完整/i.test(message)) return 'preview_clip'
  if (isSourceExhaustedError(error)) return 'exhausted'
  if (code === 'ETIMEDOUT' || /timeout|timed out|请求超时/i.test(message)) return 'timeout'
  if (/HTTP\s*[45]\d\d|下载响应异常/i.test(message)) return 'http_error'
  return 'error'
}

function applyQualityDowngrade(row, toQuality, { autoCascade = false, reason = '' } = {}) {
  const meta = parseTaskMeta(row)
  delete meta.downgradeOffer
  let nextSource = row.source
  if (meta.originalTrackIdentity && typeof meta.originalTrackIdentity === 'object') {
    restoreTrackIdentity(row, meta, meta.originalTrackIdentity)
    nextSource = row.source || meta.source || nextSource
  }
  // 换音质后清空调度临时状态，重新尝试；保留用户显式锁源 meta.lockedSourceApiId
  delete meta.sourceApiId
  delete meta.activeAttemptSourceId
  delete meta.originalTrackIdentity
  delete meta.skipSourceIds
  delete meta.skipPlatforms
  delete meta.crossPlatformExhausted
  meta.autoCascade = autoCascade || Boolean(meta.autoCascade)
  meta.lastDowngrade = {
    from: row.quality,
    to: toQuality,
    at: new Date().toISOString(),
    reason: String(reason || '').slice(0, 300),
  }
  // CS-R5-P1-1：降档清理仅处理本任务自身跟踪产物与暂存/半成品，严禁扫描删除下载分组目录内原有同名文件
  cleanupTaskDownloadArtifacts(row, meta, taskSettings(row), { onlyTracked: true })
  cleanupStagingDir(row.id)
  clearTaskStoredFilePath(row.id)
  const isReplaceTask = Boolean(String(meta.replacePath || '').trim()) || meta.forceOverwrite === true
  if (!isReplaceTask) {
    // 非显式覆盖原文件任务：降档重跑一律保持并存保留语义，绝不删除或覆写目录内原有旧文件（异后缀/同后缀均保留）
    meta.keepOtherFormats = true
  }
  if (isReplaceTask || meta.existFileConfirmed || !meta.upgradeBelowFloor) {
    meta.forceRedownload = true
  } else {
    delete meta.forceRedownload
  }
  getDB().prepare(`
    UPDATE download_tasks
    SET quality = ?, source = ?, meta = ?, status = 'waiting', error = NULL, progress = 0, downloaded_size = 0, file_path = NULL
    WHERE id = ?
  `).run(toQuality, nextSource, JSON.stringify(meta), row.id)
  dlBroadcast('download:status', {
    id: row.id,
    status: 'waiting',
    quality: toQuality,
    error: '',
    downgradeOffer: null,
  })
}

function enableAutoCascadeForUser(userId) {
  if (!userId) return
  const rows = getDB().prepare(`
    SELECT * FROM download_tasks
    WHERE user_id = ? AND status IN ('waiting', 'downloading', 'await_confirm')
  `).all(userId)
  for (const row of rows) {
    const meta = parseTaskMeta(row)
    if (meta.autoCascade) continue
    meta.autoCascade = true
    saveTaskMeta(row.id, meta)
  }
}

function confirmPendingDowngradesForUser(userId, { exceptId } = {}) {
  if (!userId) return
  const rows = getDB().prepare(`
    SELECT * FROM download_tasks WHERE user_id = ? AND status = 'await_confirm'
  `).all(userId)
  for (const row of rows) {
    if (row.id === exceptId) continue
    const meta = parseTaskMeta(row)
    const toQuality = meta.downgradeOffer?.toQuality
    if (!toQuality) continue
    applyQualityDowngrade(row, toQuality, { autoCascade: true, reason: meta.downgradeOffer?.reason || '' })
  }
}

function getMaxDownloadSlots() {
  const raw = getSettings()['download.maxDownloadNum']
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 1) return 3
  return Math.min(8, n)
}

/** 原子领取一条 waiting 任务，避免并发泵重复领到同一条 */
function claimNextWaitingTask() {
  const task = getDB().prepare(`
    SELECT * FROM download_tasks WHERE status = 'waiting' ORDER BY created_at ASC LIMIT 1
  `).get()
  if (!task) return null
  const result = getDB().prepare(`
    UPDATE download_tasks SET status = 'downloading' WHERE id = ? AND status = 'waiting'
  `).run(task.id)
  if (!result.changes) return null
  return task
}

function processQueue() {
  if (downloadQueueShuttingDown || !downloadBootReady) return
  if (queuePumpRunning) {
    queuePumpQueued = true
    return
  }
  queuePumpRunning = true
  try {
    do {
      queuePumpQueued = false
      const maxDl = getMaxDownloadSlots()

      while (activeDownloads.size < maxDl) {
        const task = claimNextWaitingTask()
        if (!task) break

        // 先占槽并创建 abort，暂停/撤权可立刻取消；并发以 Map 大小为准
        const abort = new AbortController()
        activeDownloads.set(task.id, { abort, userId: task.user_id || null, revokedBySourcePolicy: false })
        dlBroadcast('download:status', { id: task.id, status: 'downloading', quality: task.quality })

        Promise.resolve(downloadTask(task, taskSettings(task), abort)).finally(() => {
          activeDownloads.delete(task.id)
          if (task.user_id) scheduleExistSummary(task.user_id)
          processQueue()
        })
      }
    } while (queuePumpQueued)
  } finally {
    queuePumpRunning = false
    if (queuePumpQueued) {
      queuePumpQueued = false
      queueMicrotask(() => processQueue())
    }
  }
}

let downloadUrlValidator = assertPublicHttpUrl

/** 仅限单测进程内注入受控本地测试地址校验器；传 null 恢复生产严格 assertPublicHttpUrl */
export function setDownloadUrlValidatorForTest(fn) {
  downloadUrlValidator = typeof fn === 'function' ? fn : assertPublicHttpUrl
}

function createDownloadAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('下载已中止')
  err.name = 'AbortError'
  return err
}

function raceWithAbortSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createDownloadAbortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createDownloadAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export async function resolveDownloadUrl(source, quality, musicInfo, settings, meta = {}, userId = null, opts = {}) {
  const signal = opts?.signal || null
  if (isUserSourceDisabled(userId)) {
    throw createSourceDisabledError('管理员已禁用当前账号的在线音源权限，下载任务已中止')
  }
  if (signal?.aborted) {
    throw createDownloadAbortError(signal)
  }
  if (!isPlatformEnabled(userId, source)) {
    const name = AVAILABLE_SOURCES[source]?.name || source
    throw new Error(`平台「${name}」已关闭，请在设置 → 音源管理中开启`)
  }
  // 锁定音源时：只打当前插件（换平台后再换其它插件）
  // 未锁定时：同平台按激活音源顺序全量尝试
  const lockedId = String(opts.lockedSourceId || meta.lockedSourceApiId || '').trim() || null
  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : downloadUrlValidator
  const requestFn = typeof opts.requestSourceFn === 'function' ? opts.requestSourceFn : requestSourceWithMeta
  const result = await raceWithAbortSignal(requestFn(source, 'musicUrl', {
    type: quality,
    quality,
    musicInfo,
  }, {
    fallbackMode: 'auto',
    preferredSourceId: lockedId || undefined,
    skipSourceIds: lockedId ? [] : (meta.skipSourceIds || []),
    allowedSourceIds: getStoredActiveSourceIds(userId),
    userId,
  }), signal)
  if (isUserSourceDisabled(userId)) {
    throw createSourceDisabledError('管理员已禁用当前账号的在线音源权限，下载任务已中止')
  }
  if (signal?.aborted) {
    throw createDownloadAbortError(signal)
  }
  const rawUrl = extractMusicUrl(result?.data)
  if (!rawUrl) throw new Error(`获取 ${qualityLabel(quality)} 音质下载链接失败，请尝试其他音质`)
  const url = await raceWithAbortSignal(assertSafeDownloadUrl(rawUrl, { assertUrlFn }), signal)
  if (isUserSourceDisabled(userId)) {
    throw createSourceDisabledError('管理员已禁用当前账号的在线音源权限，下载任务已中止')
  }
  if (signal?.aborted) {
    throw createDownloadAbortError(signal)
  }
  return { url, sourceInfo: result }
}

/** needle 的 read_timeout 是「整段 body 最长耗时」，不是空闲超时；母带大文件常远超 2 分钟 */
const DOWNLOAD_RESPONSE_TIMEOUT_MS = 90000
/** 无数据到达才算卡住；有进度的慢速大文件不中断 */
const DOWNLOAD_IDLE_TIMEOUT_MS = 3 * 60 * 1000
/** 首包魔数早停缓冲上限（字节）：覆盖 ID3v2 小头跳过与常规容器头 */
const FIRST_CHUNK_INSPECT_LIMIT = 256

function parseContentLengthHeader(rawHeader) {
  const s = String(rawHeader ?? '').trim()
  if (!/^\d+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function parseContentRangeHeader(rawHeader) {
  const cr = String(rawHeader || '').trim()
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr)
  if (!match) return { raw: cr, valid: false }
  const start = Number(match[1])
  const end = Number(match[2])
  const hasTotal = match[3] !== '*'
  const total = hasTotal ? Number(match[3]) : 0
  // 206 必须声明明确的完整总长（拒绝 bytes start-end/*），否则无法确认当前分片已到达文件真实末尾
  const valid = hasTotal
    && Number.isSafeInteger(start)
    && Number.isSafeInteger(end)
    && Number.isSafeInteger(total)
    && start >= 0
    && end >= start
    && total > 0
    && end < total
  return {
    raw: cr,
    valid,
    start,
    end,
    total,
    hasTotal,
    length: valid ? (end - start + 1) : 0,
  }
}

export async function streamToFile(url, partPath, taskId, abort, quality = '', source = '', opts = {}) {
  const userId = opts?.userId || null
  const createAbortError = () => {
    const err = new Error('下载已中止')
    err.name = 'AbortError'
    return err
  }
  const createRevokedError = () => createSourceDisabledError('管理员已禁用当前账号的在线音源权限，下载任务已中止')
  const isRevokedBySourcePolicy = () => Boolean(
    abort?.signal?.reason?.code === 'SOURCE_POLICY_DISABLED'
    || (userId && isUserSourceDisabled(userId)),
  )
  const cleanupPartFile = (w = null) => {
    safeUnlink(partPath)
    if (w && typeof w.once === 'function') {
      try { w.once('close', () => safeUnlink(partPath)) } catch {}
    }
  }

  if (isRevokedBySourcePolicy()) {
    cleanupPartFile()
    throw createRevokedError()
  }
  if (abort?.signal?.aborted || downloadQueueShuttingDown) {
    throw createAbortError()
  }

  const { default: needlePkg } = await import('needle')
  if (isRevokedBySourcePolicy()) {
    cleanupPartFile()
    throw createRevokedError()
  }
  if (abort?.signal?.aborted || downloadQueueShuttingDown) {
    throw createAbortError()
  }

  const assertUrlFn = typeof opts.assertUrlFn === 'function' ? opts.assertUrlFn : downloadUrlValidator
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : 5

  let existing = 0
  try {
    if (fs.existsSync(partPath)) existing = fs.statSync(partPath).size || 0
  } catch {
    existing = 0
  }

  if (existing > 0) {
    let knownTotal = 0
    try {
      knownTotal = Number(getDB().prepare('SELECT total_size FROM download_tasks WHERE id = ?').get(taskId)?.total_size) || 0
    } catch {}
    publishTaskProgress(taskId, {
      downloaded: existing,
      total: knownTotal,
      tip: '网络中断，正在断点续传…',
    })
  }

  let validatedObj = null
  let currentUrl = await assertSafeDownloadUrl(url, {
    assertUrlFn,
    onValidated: (v) => { validatedObj = v },
  })

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (isRevokedBySourcePolicy()) {
      cleanupPartFile()
      throw createRevokedError()
    }
    if (abort?.signal?.aborted || downloadQueueShuttingDown) {
      throw createAbortError()
    }

    const headers = buildMusicCdnHeaders(source, existing > 0 ? { Range: `bytes=${existing}-` } : {})
    const pinnedAgent = createPinnedAgent(validatedObj)
    const pinnedLookup = pinnedAgent?.options?.lookup
    const stream = needlePkg.get(currentUrl, {
      follow_max: 0,
      signal: abort.signal,
      open_timeout: 30000,
      response_timeout: DOWNLOAD_RESPONSE_TIMEOUT_MS,
      // 0 = 不限制总传输时长（避免母带下到一半被 read timeout 掐断后从头重下）
      read_timeout: 0,
      headers,
      ...(pinnedAgent ? { agent: pinnedAgent } : {}),
      ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
    })

    let writer = null
    let downloaded = existing
    let receivedBytes = 0
    let expectedBodyBytes = 0
    let expectedFinalSize = 0
    let headerReceived = false
    let total = 0
    let settled = false
    let responseContentType = ''
    const needLosslessCheck = isLosslessQuality(quality)
    // Range 续传（offset > 0）跳过首包魔数校验；从 0 起播的无损下载启用首包早停
    let firstChunkChecked = !needLosslessCheck || existing > 0
    let firstChunkBufs = []
    let firstChunkBytes = 0

    let onAbort = () => {
      try { stream.request?.destroy?.() } catch {}
      try { stream.request?.abort?.() } catch {}
      try { stream.resume?.() } catch {}
      try { writer?.destroy() } catch {}
    }

    try {
      const hopResult = await new Promise((resolve, reject) => {
        let lastProgressAt = 0
        let lastDataAt = Date.now()
        let pendingProgress = null
        let progressTimer = null
        let idleTimer = null

        const finish = (err, result = null) => {
          if (settled) return
          settled = true
          if (progressTimer) {
            clearTimeout(progressTimer)
            progressTimer = null
          }
          if (idleTimer) {
            clearInterval(idleTimer)
            idleTimer = null
          }
          if (err) reject(err)
          else resolve(result)
        }

        const stopUpstream = () => {
          // 只销毁底层 HTTP ClientRequest；勿在 header 回调内同步 destroy(stream)，
          // 否则 needle 在 header 后同步执行 pipeline(resp, stream) 会抛 ERR_STREAM_UNABLE_TO_PIPE
          try { stream.request?.destroy?.() } catch {}
          try { stream.request?.abort?.() } catch {}
          try { stream.resume?.() } catch {}
        }

        const abortStreamEarly = (err) => {
          stopUpstream()
          const prevWriter = writer
          try { prevWriter?.destroy?.() } catch {}
          writer = null
          if (err?.code === 'FAKE_LOSSLESS' || err?.code === 'RANGE_RESET' || err?.code === 'SOURCE_POLICY_DISABLED') {
            cleanupPartFile(prevWriter)
          }
          finish(err)
        }

        const openWriter = (append) => {
          if (writer) {
            try { writer.destroy() } catch {}
            writer = null
          }
          if (!append) safeUnlink(partPath)
          writer = fs.createWriteStream(partPath, append ? { flags: 'a' } : undefined)
          writer.on('error', (err) => {
            abortStreamEarly(err)
          })
        }

        const writeChunkToFile = (buf) => {
          if (!writer || writer.destroyed) {
            finish(new Error('写入流已关闭'))
            return false
          }
          downloaded += buf.length
          receivedBytes += buf.length
          const ok = writer.write(buf)
          if (!ok) {
            stream.pause()
            writer.once('drain', () => {
              if (!settled) {
                try { stream.resume() } catch {}
              }
            })
          }
          return true
        }

        onAbort = () => {
          const revoked = isRevokedBySourcePolicy()
          const prevWriter = writer
          // 先锁死 settled = true 并以对应错误拒绝，再销毁流，防止 destroy() 同步触发无错 done
          finish(revoked ? createRevokedError() : createAbortError())
          stopUpstream()
          try { prevWriter?.destroy() } catch {}
          writer = null
          if (revoked) cleanupPartFile(prevWriter)
        }
        if (isRevokedBySourcePolicy() || abort?.signal?.aborted || downloadQueueShuttingDown) {
          onAbort()
          return
        }
        if (abort?.signal) {
          abort.signal.addEventListener('abort', onAbort, { once: true })
        }

        const flushProgress = (force = false) => {
          if (!pendingProgress) return
          const now = Date.now()
          if (!force && now - lastProgressAt < 400) return
          const { downloaded: d, progress: p, total: t } = pendingProgress
          try {
            getDB().prepare('UPDATE download_tasks SET downloaded_size = ?, progress = ? WHERE id = ?')
              .run(d, p, taskId)
          } catch {}
          dlBroadcast('download:progress', { id: taskId, progress: p, downloaded: d, total: t })
          lastProgressAt = now
          pendingProgress = null
        }

        const scheduleProgress = (nextDownloaded, nextTotal) => {
          const progress = nextTotal > 0 ? nextDownloaded / nextTotal : 0
          pendingProgress = { downloaded: nextDownloaded, progress, total: nextTotal }
          if (!progressTimer) {
            progressTimer = setTimeout(() => {
              progressTimer = null
              flushProgress(true)
            }, 400)
          }
        }

        idleTimer = setInterval(() => {
          if (Date.now() - lastDataAt >= DOWNLOAD_IDLE_TIMEOUT_MS) {
            const err = new Error('read timeout')
            err.code = 'ETIMEDOUT'
            abortStreamEarly(err)
          }
        }, 5000)

        stream.on('header', (code, respHeaders) => {
          if (settled) return
          if (isRevokedBySourcePolicy()) {
            abortStreamEarly(createRevokedError())
            return
          }
          const status = Number(code) || 0
          if (status >= 300 && status < 400) {
            const loc = String(respHeaders?.location || '').trim()
            if (!loc) {
              abortStreamEarly(new SafeHttpUrlError('重定向缺少 Location'))
              return
            }
            if (hop >= maxRedirects) {
              abortStreamEarly(new SafeHttpUrlError('重定向次数过多'))
              return
            }
            let nextUrl
            try {
              nextUrl = new URL(loc, currentUrl).href
            } catch {
              abortStreamEarly(new SafeHttpUrlError('重定向目标 URL 无效'))
              return
            }
            stopUpstream()
            finish(null, { redirectedTo: nextUrl })
            return
          }

          if (status >= 400 || (status !== 200 && status !== 206)) {
            const err = new Error(`下载响应异常 HTTP ${status}`)
            if (status === 416 && existing > 0) {
              // 过期或满尺寸 .part 触发 416：清理半成品以便下一轮从 0 干净重下
              err.code = 'RANGE_RESET'
            }
            abortStreamEarly(err)
            return
          }
          responseContentType = String(respHeaders?.['content-type'] || '')
          try {
            assertLosslessContentType(responseContentType, quality)
          } catch (e) {
            abortStreamEarly(e)
            return
          }

          const contentLength = parseContentLengthHeader(respHeaders?.['content-length'])
          let tip = ''
          if (existing > 0 && status === 200) {
            // CDN 不支持 Range：丢弃半成品从头写，并重新启用首包无损校验
            existing = 0
            downloaded = 0
            receivedBytes = 0
            firstChunkChecked = !needLosslessCheck
            firstChunkBufs = []
            firstChunkBytes = 0
            openWriter(false)
            total = contentLength ?? 0
            expectedBodyBytes = contentLength ?? 0
            expectedFinalSize = contentLength ?? 0
            tip = '当前链接不支持续传，已重新下载'
          } else if (existing > 0 && status === 206) {
            const cr = parseContentRangeHeader(respHeaders?.['content-range'])
            if (!cr.valid || !cr.hasTotal || cr.start !== existing || (contentLength !== null && contentLength !== cr.length)) {
              const err = new Error(`断点续传范围不匹配（期望起点 ${existing}，响应 Content-Range=${cr.raw || '缺失'}）`)
              err.code = 'RANGE_RESET'
              abortStreamEarly(err)
              return
            }
            firstChunkChecked = true
            openWriter(true)
            expectedBodyBytes = cr.length
            total = cr.total
            expectedFinalSize = cr.total
            tip = '断点续传中…'
          } else {
            if (status === 206) {
              const cr = parseContentRangeHeader(respHeaders?.['content-range'])
              if (!cr.valid || !cr.hasTotal || cr.start !== 0 || (contentLength !== null && contentLength !== cr.length)) {
                const err = new Error(`响应 Content-Range 非法（期望起点 0 且含明确总长，响应 Content-Range=${cr.raw || '缺失'}）`)
                err.code = 'RANGE_RESET'
                abortStreamEarly(err)
                return
              }
              expectedBodyBytes = cr.length
              total = cr.total
              expectedFinalSize = cr.total
            } else {
              total = contentLength ?? 0
              expectedBodyBytes = contentLength ?? 0
              expectedFinalSize = contentLength ?? 0
            }
            firstChunkChecked = !needLosslessCheck
            openWriter(false)
          }
          headerReceived = true
          publishTaskProgress(taskId, { downloaded, total, tip })
        })

        stream.on('data', (chunk) => {
          if (settled) return
          if (isRevokedBySourcePolicy()) {
            abortStreamEarly(createRevokedError())
            return
          }
          lastDataAt = Date.now()
          try {
            if (!firstChunkChecked) {
              firstChunkBufs.push(chunk)
              firstChunkBytes += chunk.length
              const headBuf = firstChunkBufs.length === 1
                ? firstChunkBufs[0]
                : Buffer.concat(firstChunkBufs)
              const verdict = inspectLosslessFirstChunk(headBuf, quality, responseContentType)
              if (verdict.decision === 'reject') {
                firstChunkBufs = []
                firstChunkBytes = 0
                abortStreamEarly(verdict.error)
                return
              }
              if (verdict.decision === 'need_more' && firstChunkBytes < FIRST_CHUNK_INSPECT_LIMIT) {
                return
              }
              firstChunkChecked = true
              firstChunkBufs = []
              firstChunkBytes = 0
              if (!writeChunkToFile(headBuf)) return
              scheduleProgress(downloaded, total)
              return
            }
            if (!writeChunkToFile(chunk)) return
          } catch (e) {
            finish(e)
            return
          }
          scheduleProgress(downloaded, total)
        })
        stream.on('done', (err) => {
          if (settled) return
          if (isRevokedBySourcePolicy()) {
            abortStreamEarly(createRevokedError())
            return
          }
          if (!err && !firstChunkChecked && firstChunkBufs.length) {
            const headBuf = firstChunkBufs.length === 1
              ? firstChunkBufs[0]
              : Buffer.concat(firstChunkBufs)
            firstChunkBufs = []
            firstChunkBytes = 0
            const verdict = inspectLosslessFirstChunk(headBuf, quality, responseContentType)
            if (verdict.decision === 'reject') {
              abortStreamEarly(verdict.error)
              return
            }
            firstChunkChecked = true
            if (!writeChunkToFile(headBuf)) return
          }
          let finalErr = err || null
          if (!finalErr && !headerReceived) {
            finalErr = Object.assign(new Error('下载连接未收到有效响应头'), { code: 'STREAM_TRUNCATED' })
          } else if (!finalErr && expectedBodyBytes > 0 && receivedBytes !== expectedBodyBytes) {
            if (receivedBytes < expectedBodyBytes) {
              finalErr = Object.assign(
                new Error(`下载流提前截断（实际接收 ${receivedBytes} 字节，期望 ${expectedBodyBytes} 字节）`),
                { code: 'STREAM_TRUNCATED' },
              )
            } else {
              finalErr = Object.assign(
                new Error(`下载流超出声明长度（实际接收 ${receivedBytes} 字节，声明 ${expectedBodyBytes} 字节）`),
                { code: 'RANGE_RESET' },
              )
            }
          } else if (!finalErr && expectedFinalSize > 0 && downloaded < expectedFinalSize) {
            finalErr = Object.assign(
              new Error(`下载范围不完整（当前 ${downloaded}/${expectedFinalSize} 字节）`),
              { code: 'STREAM_TRUNCATED' },
            )
          }
          if ((!finalErr || finalErr.code === 'STREAM_TRUNCATED') && pendingProgress) {
            flushProgress(true)
          }
          if (!writer || writer.destroyed) {
            if (finalErr) finish(finalErr)
            else finish()
            return
          }
          writer.end(() => {
            if (isRevokedBySourcePolicy()) {
              cleanupPartFile()
              finish(createRevokedError())
              return
            }
            if (finalErr) finish(finalErr)
            else finish()
          })
        })
        const handleStreamErr = (err) => {
          if (settled) return
          const prevWriter = writer
          try { prevWriter?.destroy() } catch {}
          writer = null
          if (isRevokedBySourcePolicy()) {
            cleanupPartFile(prevWriter)
            finish(createRevokedError())
            return
          }
          finish(err)
        }
        stream.on('err', handleStreamErr)
        stream.on('error', handleStreamErr)
        stream.on('timeout', () => {
          const err = new Error('read timeout')
          err.code = 'ETIMEDOUT'
          abortStreamEarly(err)
        })
      })

      if (hopResult?.redirectedTo) {
        validatedObj = null
        currentUrl = await assertSafeDownloadUrl(hopResult.redirectedTo, {
          assertUrlFn,
          onValidated: (v) => { validatedObj = v },
        })
        continue
      }
      return
    } catch (e) {
      try { writer?.destroy() } catch {}
      try { stream.request?.destroy?.() } catch {}
      try { stream.request?.abort?.() } catch {}
      try { stream.resume?.() } catch {}
      // 可重试的网络错误与主动中止（暂停/优雅停机）均保留 .part，下次同路径可 Range 续传；
      // 假无损首包早停或 Range 偏移不匹配必须立即删掉 .part，避免污染续传
      const aborted = e?.name === 'AbortError' || Boolean(abort?.signal?.aborted) || downloadQueueShuttingDown
      const isUrlBlock = e instanceof SafeHttpUrlError || e?.code === 'URL_NOT_PUBLIC' || e?.code === 'ENCRYPTED_AUDIO_URL'
      if (!aborted && (e?.code === 'FAKE_LOSSLESS' || e?.code === 'RANGE_RESET' || (!isRetryableDownloadError(e) && !isUrlBlock))) {
        safeUnlink(partPath)
      }
      throw e
    } finally {
      try { abort?.signal?.removeEventListener?.('abort', onAbort) } catch {}
    }
  }
  throw new SafeHttpUrlError('重定向次数过多')
}

function markSourceFallbackOffer(task, meta, error) {
  const offer = buildSourceFallbackOffer(error)
  if (!offer) return false
  cleanupTaskDownloadArtifacts(task, meta, taskSettings(task), { onlyTracked: true })
  clearTaskStoredFilePath(task.id)
  meta.sourceFallbackOffer = {
    ...offer,
    at: new Date().toISOString(),
  }
  const tip = `音源「${offer.failedName}」取链失败，可切换到其他已激活音源`
  getDB().prepare(`
    UPDATE download_tasks SET status = 'await_source', error = ?, meta = ?, progress = 0 WHERE id = ?
  `).run(tip, JSON.stringify(meta), task.id)
  dlBroadcast('download:status', {
    id: task.id,
    status: 'await_source',
    error: tip,
    name: task.name,
    singer: task.singer,
    sourceFallbackOffer: meta.sourceFallbackOffer,
  })
  return true
}

function markAwaitConfirm(task, meta, fromQuality, toQuality, reason) {
  const friendlyReason = formatUserError(reason, '音源取链失败，请稍后重试')
  cleanupTaskDownloadArtifacts(task, meta, taskSettings(task), { onlyTracked: true })
  clearTaskStoredFilePath(task.id)
  meta.downloadArtifacts = []
  meta.downgradeOffer = {
    fromQuality,
    toQuality,
    fromLabel: qualityLabel(fromQuality),
    toLabel: qualityLabel(toQuality),
    reason: friendlyReason,
    reasonRaw: String(reason || '').slice(0, 300),
    at: new Date().toISOString(),
  }
  const tip = `${qualityLabel(fromQuality)} 多次失败（${friendlyReason}），可改用 ${qualityLabel(toQuality)}`
  getDB().prepare(`
    UPDATE download_tasks SET status = 'await_confirm', error = ?, meta = ?, progress = 0 WHERE id = ?
  `).run(tip, JSON.stringify(meta), task.id)
  dlBroadcast('download:status', {
    id: task.id,
    status: 'await_confirm',
    error: tip,
    quality: fromQuality,
    name: task.name,
    singer: task.singer,
    downgradeOffer: meta.downgradeOffer,
  })
}

async function markAwaitExist(task, meta, offer, { deferred = false } = {}) {
  meta.existFileOffer = offer
  if (deferred) meta.deferExistAsk = true
  // 批量场景汇总处理；勿写成「下载失败」以免与真正写盘失败混淆
  const tip = deferred
    ? `本地已有同名文件（${offer.localLabel}），当前要下 ${offer.requestedLabel}（待批量处理）`
    : `本地已有同名文件（${offer.localLabel}），可跳过或下载 ${offer.requestedLabel}`
  getDB().prepare(`
    UPDATE download_tasks SET status = 'await_exist', error = ?, meta = ?, progress = 0 WHERE id = ?
  `).run(tip, JSON.stringify(meta), task.id)
  dlBroadcast('download:status', {
    id: task.id,
    status: 'await_exist',
    error: tip,
    quality: task.quality,
    name: task.name,
    singer: task.singer,
    existFileOffer: offer,
    deferredExist: deferred,
  })
  if (deferred && task.user_id) {
    scheduleExistSummary(task.user_id)
  }
}

/**
 * 下载前检测同名文件。返回 true 表示已处理完毕（跳过/等待确认），调用方应直接 return。
 */
async function handleExistingSameNameFile(task, meta, settings) {
  // 专辑音质升级：指定覆盖原文件，跳过同名询问
  if (meta.replacePath || meta.forceOverwrite) {
    meta.forceRedownload = true
    meta.existFileConfirmed = true
    saveTaskMeta(task.id, meta)
    return false
  }
  if (meta.forceRedownload || meta.existFileConfirmed) return false

  const existingPaths = findExistingSameNameFiles(task, settings)
  if (!existingPaths.length) return false

  const mode = resolveExistFileMode(settings)
  const upgradeFloor = meta.upgradeBelowFloor ? normalizeQualityFloor(meta.qualityFloor) : ''
  const picked = await pickBestExistingFile(existingPaths, { qualityFloor: upgradeFloor })
  const offer = buildExistFileOffer({
    task,
    requestedQuality: task.quality || meta.preferredQuality || '320k',
    best: picked?.best,
    all: picked?.all || [],
  })

  // CS-R3-P1-1 / CS-R4-P2-1：门槛升级任务（如插件 skipOnlyIfMeetsFloor + qualityFloor）
  // 严格按实测达标证据判定：已确证达标则跳过复用本地文件（带 batchId 时保留 completed 终态）；
  // 低于底线或未确证则保留原文件并以并存路径落盘，不受用户 existFileMode='skip'/'ask' 或 autoExistAction 影响。
  if (upgradeFloor) {
    const evalRes = evaluateVerifiedQualityFloor(picked?.best || null, upgradeFloor)
    if (evalRes.meetsQualityFloor === true && picked?.best?.filePath) {
      meta.existFileOffer = offer
      saveTaskMeta(task.id, meta)
      const preserveBatchTerminal = Boolean(String(meta.batchId || '').trim())
      completeTaskWithExistingFile(
        { ...task, meta: JSON.stringify(meta) },
        {
          preserveBatchTerminal,
          verifiedFilePath: picked.best.filePath,
          verifiedQuality: evalRes.verifiedQuality,
        },
      )
      return true
    }
    meta.existFileConfirmed = true
    meta.forceRedownload = true
    meta.keepOtherFormats = true
    cleanupTaskDownloadArtifacts(task, meta, settings, { onlyTracked: true })
    clearTaskStoredFilePath(task.id)
    saveTaskMeta(task.id, meta)
    return false
  }

  const autoAction = task.user_id ? autoExistActionByUser.get(task.user_id) : ''
  const effectiveMode = autoAction || mode

  if (effectiveMode === 'overwrite') {
    meta.existFileConfirmed = true
    meta.forceRedownload = true
    // 「下载并并存」：不删已有文件；同扩展名冲突时用音质后缀另存
    meta.keepOtherFormats = true
    cleanupTaskDownloadArtifacts(task, meta, settings, { onlyTracked: true })
    clearTaskStoredFilePath(task.id)
    saveTaskMeta(task.id, meta)
    return false
  }

  if (effectiveMode === 'skip') {
    meta.existFileOffer = offer
    saveTaskMeta(task.id, meta)
    completeTaskWithExistingFile({ ...task, meta: JSON.stringify(meta) })
    return true
  }

  // ask：批量延后统一提醒；单曲立即询问
  const deferred = Boolean(meta.deferExistAsk)
  await markAwaitExist(task, meta, offer, { deferred })
  return true
}

function scheduleExistSummary(userId) {
  if (!userId) return
  const prev = existSummaryTimers.get(userId)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    existSummaryTimers.delete(userId)
    notifyExistSummaryIfIdle(userId)
  }, 900)
  timer.unref?.()
  existSummaryTimers.set(userId, timer)
}

function notifyExistSummaryIfIdle(userId) {
  if (!userId) return
  try {
    const active = getDB().prepare(`
      SELECT COUNT(*) AS c FROM download_tasks
      WHERE user_id = ? AND status IN ('waiting', 'downloading')
    `).get(userId)
    if (Number(active?.c) > 0) {
      scheduleExistSummary(userId)
      return
    }

    const rows = getDB().prepare(`
      SELECT * FROM download_tasks WHERE user_id = ? AND status = 'await_exist' ORDER BY created_at ASC
    `).all(userId)
    const pending = []
    for (const row of rows) {
      const meta = parseTaskMeta(row)
      if (!meta.existFileOffer?.filePath) continue
      if (!meta.deferExistAsk) continue
      pending.push({ row, meta })
    }
    if (!pending.length) return

    const key = `${userId}:${pending.map(p => p.row.id).join(',')}`
    if (existSummaryNotifiedKeys.has(key)) return
    existSummaryNotifiedKeys.add(key)
    // 限制集合大小，避免无限增长
    if (existSummaryNotifiedKeys.size > 200) {
      const first = existSummaryNotifiedKeys.values().next().value
      existSummaryNotifiedKeys.delete(first)
    }

    dlBroadcast('download:exist-summary', {
      count: pending.length,
      items: pending.slice(0, 30).map(({ row, meta }) => ({
        id: row.id,
        name: row.name,
        singer: row.singer,
        quality: row.quality,
        localLabel: meta.existFileOffer?.localLabel || '未知音质',
        requestedLabel: meta.existFileOffer?.requestedLabel || row.quality,
        fileName: meta.existFileOffer?.fileName || '',
      })),
    }, userId)
  } catch (e) {
    console.warn('[download] exist summary failed:', e.message)
  }
}

function markError(taskId, message, meta) {
  const friendly = formatUserError(message, '下载失败，请稍后重试')
  const row = getDB().prepare('SELECT * FROM download_tasks WHERE id = ?').get(taskId)
  const taskMeta = meta || parseTaskMeta(row)
  if (row) {
    // 仅清理本任务已记录的写入产物与 .part，不要扫目录删掉用户已有成品文件
    cleanupTaskDownloadArtifacts(row, taskMeta, taskSettings(row), { onlyTracked: true })
    clearTaskStoredFilePath(taskId)
  }
  taskMeta.downloadArtifacts = []
  saveTaskMeta(taskId, taskMeta)
  getDB().prepare("UPDATE download_tasks SET status = 'error', error = ?, file_path = NULL WHERE id = ?").run(friendly, taskId)
  try { recordDownloadFail() } catch {}
  dlBroadcast('download:status', { id: taskId, status: 'error', error: friendly, downgradeOffer: null, existFileOffer: null })
  if (row?.user_id) scheduleExistSummary(row.user_id)
}

function partPathFor(filePath) {
  return `${filePath}.part`
}

function lrcPathFor(audioPath) {
  return audioPath ? audioPath.replace(/\.[^.]+$/, '.lrc') : ''
}

function getDownloadStagingRoot() {
  const base = process.env.CONFIG_PATH || '/config'
  // 与其它磁盘缓存统一进 CONFIG_PATH/cache，旧版 config/download-staging 自动迁移
  return getAppCacheSubdir('download-staging', {
    legacyPaths: [path.join(base, 'download-staging')],
  })
}

function getDownloadStagingDir(taskId) {
  return path.join(getDownloadStagingRoot(), String(taskId || 'unknown'))
}

/** 固定半成品名，避免换文件名/扩展名后找不到 .part，续传失败看起来像「重新下载」 */
function getTaskPartPath(taskId) {
  return path.join(getDownloadStagingDir(taskId), 'download.part')
}

function partFileSize(partPath) {
  try {
    if (partPath && fs.existsSync(partPath)) return fs.statSync(partPath).size || 0
  } catch {}
  return 0
}

function publishTaskProgress(taskId, { downloaded = 0, total = 0, tip = '' } = {}) {
  const progress = total > 0 ? downloaded / total : 0
  try {
    if (total > 0) {
      getDB().prepare('UPDATE download_tasks SET downloaded_size = ?, progress = ?, total_size = ? WHERE id = ?')
        .run(downloaded, progress, total, taskId)
    } else {
      getDB().prepare('UPDATE download_tasks SET downloaded_size = ?, progress = ? WHERE id = ?')
        .run(downloaded, progress, taskId)
    }
  } catch {}
  dlBroadcast('download:progress', { id: taskId, progress, downloaded, total })
  if (tip) {
    dlBroadcast('download:status', {
      id: taskId,
      status: 'downloading',
      progress,
      downloaded,
      total,
      tip,
    })
  }
}

function cleanupStagingDir(taskId) {
  const dir = getDownloadStagingDir(taskId)
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {}
}

/** 本机落盘完成后再一次性发布到下载目录，减少网盘挂载上的 .part/改名/二次写入冲突 */
function publishStagedFile(stagedPath, destPath) {
  if (!stagedPath || !destPath) return
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  safeUnlink(destPath)
  try {
    fs.renameSync(stagedPath, destPath)
    return
  } catch {}
  fs.copyFileSync(stagedPath, destPath)
  safeUnlink(stagedPath)
}

function publishStagedDownload(stagedPath, destPath) {
  publishStagedFile(stagedPath, destPath)
  const stagedLrc = lrcPathFor(stagedPath)
  if (stagedLrc && fs.existsSync(stagedLrc)) {
    publishStagedFile(stagedLrc, lrcPathFor(destPath))
  }
}

function buildDownloadIdentityKey(taskLike = {}, quality = '') {
  const source = String(taskLike.source || '').trim().toLowerCase()
  const q = String(quality || taskLike.quality || '320k').trim().toLowerCase()
  const id = String(
    taskLike.songId
    || taskLike.songmid
    || taskLike.hash
    || taskLike.copyrightId
    || taskLike.musicId
    || taskLike.rid
    || taskLike.dcTargetId
    || '',
  ).trim()
  if (id) return `${source}:${id}:${q}`
  const name = String(taskLike.name || '').trim().toLowerCase()
  const singer = String(taskLike.singer || '').trim().toLowerCase()
  if (!name && !singer) return ''
  return `${source}:${name}|${singer}:${q}`
}

function loadActiveDownloadIdentityKeys(userId) {
  const keys = new Set()
  if (!userId) return keys
  const rows = getDB().prepare(`
    SELECT name, singer, source, quality, meta FROM download_tasks
    WHERE user_id = ?
      AND status IN ('waiting', 'downloading', 'paused', 'await_confirm', 'await_source', 'await_exist')
  `).all(userId)
  for (const row of rows) {
    const meta = parseTaskMeta(row)
    const key = buildDownloadIdentityKey({
      name: row.name,
      singer: row.singer,
      source: meta.source || row.source,
      songId: meta.songId,
      songmid: meta.songmid,
      hash: meta.hash,
      copyrightId: meta.copyrightId,
      musicId: meta.musicId,
      rid: meta.rid,
      dcTargetId: meta.dcTargetId,
    }, row.quality)
    if (key) keys.add(key)
  }
  return keys
}

function safeUnlink(filePath) {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {}
}

function cleanupDownloadPath(filePath) {
  if (!filePath) return
  safeUnlink(filePath)
  safeUnlink(partPathFor(filePath))
  safeUnlink(lrcPathFor(filePath))
}

function rememberDownloadArtifact(meta, filePath) {
  if (!filePath) return meta
  if (!Array.isArray(meta.downloadArtifacts)) meta.downloadArtifacts = []
  if (!meta.downloadArtifacts.includes(filePath)) meta.downloadArtifacts.push(filePath)
  return meta
}

function collectTaskArtifactPaths(task, meta, settings, { includeVariants = true } = {}) {
  const paths = new Set()
  if (task?.file_path) paths.add(task.file_path)
  if (Array.isArray(meta?.downloadArtifacts)) {
    for (const p of meta.downloadArtifacts) paths.add(p)
  }
  if (includeVariants && task && settings) {
    for (const ext of DOWNLOAD_ARTIFACT_EXTS) {
      paths.add(resolveTaskFilePath(task, settings, ext))
    }
  }
  return [...paths]
}

function cleanupTaskDownloadArtifacts(task, meta, settings, { exceptPath, onlyTracked = false } = {}) {
  // 音质升级原文件（replacePath）、并存保留（keepOtherFormats）、门槛升级（upgradeBelowFloor）或复用已有文件
  // 均禁止按扩展名扫删下载分组目录内的非本任务同名成品
  const protectReplace = String(meta?.replacePath || '').trim()
  const protectReused = meta?.reusedExistingFile === true ? String(task?.file_path || '').trim() : ''
  const preserveExisting = Boolean(protectReplace)
    || meta?.keepOtherFormats === true
    || meta?.upgradeBelowFloor === true
    || meta?.reusedExistingFile === true
  const trackedOnly = onlyTracked || preserveExisting
  const except = new Set([exceptPath, protectReplace, protectReused].filter(Boolean))
  const isProtected = (filePath) => {
    if (!filePath || !except.size) return false
    if (except.has(filePath)) return true
    try {
      const resolved = path.resolve(filePath)
      for (const p of except) {
        if (p && path.resolve(p) === resolved) return true
      }
    } catch {}
    return false
  }
  if (trackedOnly) {
    const tracked = new Set()
    if (task?.file_path) tracked.add(task.file_path)
    if (Array.isArray(meta?.downloadArtifacts)) {
      for (const p of meta.downloadArtifacts) tracked.add(p)
    }
    for (const filePath of tracked) {
      if (isProtected(filePath)) continue
      cleanupDownloadPath(filePath)
    }
    // 仍清理同名 .part，避免残留半成品
    cleanupGroupDirPartFiles(task, settings, except)
  } else {
    for (const filePath of collectTaskArtifactPaths(task, meta, settings)) {
      if (isProtected(filePath)) continue
      cleanupDownloadPath(filePath)
    }
    cleanupGroupDirArtifacts(task, settings, except)
  }
  if (meta?.downloadArtifacts) meta.downloadArtifacts = []
}

function cleanupGroupDirPartFiles(task, settings, except = new Set()) {
  const baseName = resolveTaskFileBaseName(task, settings)
  if (!baseName) return
  const groupDir = resolveDownloadGroupDir(taskSavePath(task), settings, task)
  if (!fs.existsSync(groupDir)) return
  let entries = []
  try {
    entries = fs.readdirSync(groupDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.endsWith('.part')) continue
    const partBase = entry.slice(0, -'.part'.length).replace(/\.[^.]+$/, '')
    if (!isSameAudioBaseName(partBase || entry, baseName) && !entry.startsWith(`${baseName}.`)) continue
    const fullPath = path.join(groupDir, entry)
    if (except.has(fullPath)) continue
    safeUnlink(fullPath)
  }
}

function resolveTaskFileBaseName(task, settings) {
  const template = settings['download.fileName'] || '{name} - {singer}'
  const singer = resolveTaskSinger(task)
  return sanitize(template
    .replace(/\{name\}/g, task.name || 'Unknown')
    .replace(/\{singer\}/g, singer || 'Unknown')
    .replace(/\{album\}/g, task.album || ''))
}

function cleanupGroupDirArtifacts(task, settings, except = new Set()) {
  const baseName = resolveTaskFileBaseName(task, settings)
  if (!baseName) return
  const groupDir = resolveDownloadGroupDir(taskSavePath(task), settings, task)
  if (!fs.existsSync(groupDir)) return
  let entries = []
  try {
    entries = fs.readdirSync(groupDir)
  } catch {
    return
  }
  for (const entry of entries) {
    const ext = path.extname(entry)
    const nameOnly = ext ? entry.slice(0, -ext.length) : entry
    const isPart = entry.endsWith('.part')
    const partBase = isPart ? entry.slice(0, -'.part'.length).replace(/\.[^.]+$/, '') : ''
    const matched = isSameAudioBaseName(nameOnly, baseName)
      || (isPart && isSameAudioBaseName(partBase || nameOnly, baseName))
      || entry === baseName
      || entry.startsWith(`${baseName}.`)
    if (!matched) continue
    const fullPath = path.join(groupDir, entry)
    if (except.has(fullPath)) continue
    if (isPart) safeUnlink(fullPath)
    else cleanupDownloadPath(fullPath)
  }
}

function clearTaskStoredFilePath(taskId) {
  getDB().prepare('UPDATE download_tasks SET file_path = NULL WHERE id = ?').run(taskId)
}

function prepareTaskForRetry(taskRow, { cleanupFiles = true, forceRedownload = false, preserveResume = false } = {}) {
  const settings = taskSettings(taskRow)
  let meta = parseTaskMeta(taskRow)
  let restoredSource = ''
  if (cleanupFiles) {
    cleanupTaskDownloadArtifacts(taskRow, meta, settings)
    clearTaskStoredFilePath(taskRow.id)
  }
  if (forceRedownload) meta.forceRedownload = true
  if (meta.downgradeOffer) delete meta.downgradeOffer
  if (meta.existFileOffer) delete meta.existFileOffer
  if (meta.sourceFallbackOffer) delete meta.sourceFallbackOffer
  if (!preserveResume) {
    if (meta.originalTrackIdentity && typeof meta.originalTrackIdentity === 'object') {
      restoreTrackIdentity(taskRow, meta, meta.originalTrackIdentity)
      restoredSource = String(taskRow.source || meta.source || '').trim()
    }
    // 重试原音质：清空本档已跳过的音源/平台与调度临时状态，保留用户显式锁源 meta.lockedSourceApiId
    delete meta.skipSourceIds
    delete meta.skipPlatforms
    delete meta.crossPlatformExhausted
    delete meta.activeAttemptSourceId
    delete meta.originalTrackIdentity
    delete meta.sourceApiId
  }
  return { meta, settings, restoredSource }
}

/** 音质升级保留原文件时的归档子目录（位于下载目录下） */
const ORIGINAL_ARCHIVE_SUBDIR = 'lemon-originals'
const UPGRADE_BACKUP_SUFFIX = '.lemon-upgrading'

/** 归档路径：<下载目录>/lemon-originals/<相对音乐库目录>/<原文件名>，重名时加序号 */
function resolveOriginalArchivePath(sourcePath, userId) {
  const downloadRoot = getDownloadSavePath(userId)
  if (!downloadRoot) throw new Error('未配置下载目录，无法保留原文件')
  let relDir = ''
  for (const root of getMusicPathsForUser(userId)) {
    if (!root) continue
    const rel = path.relative(root, path.dirname(sourcePath))
    if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      relDir = rel || ''
      break
    }
  }
  const dir = path.join(downloadRoot, ORIGINAL_ARCHIVE_SUBDIR, relDir)
  fs.mkdirSync(dir, { recursive: true })
  const ext = path.extname(sourcePath)
  const base = path.basename(sourcePath, ext) || 'track'
  let target = path.join(dir, `${base}${ext}`)
  let seq = 1
  while (fs.existsSync(target)) {
    target = path.join(dir, `${base} (${seq})${ext}`)
    seq += 1
  }
  return target
}

/** 同路径覆盖时的临时备份路径（下载成功后再删；失败则还原） */
function resolveUpgradeBackupPath(sourcePath) {
  const dir = path.dirname(sourcePath)
  const base = path.basename(sourcePath)
  let target = path.join(dir, `${base}${UPGRADE_BACKUP_SUFFIX}`)
  let seq = 1
  while (fs.existsSync(target)) {
    target = path.join(dir, `${base}${UPGRADE_BACKUP_SUFFIX}.${seq}`)
    seq += 1
  }
  return target
}

function moveFilePreferRename(sourcePath, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  try {
    fs.renameSync(sourcePath, targetPath)
  } catch {
    fs.copyFileSync(sourcePath, targetPath)
    fs.unlinkSync(sourcePath)
  }
}

/** 把原文件移动到归档目录；跨盘 rename 失败时退回复制 + 删除 */
function moveOriginalToArchive(sourcePath, userId) {
  const target = resolveOriginalArchivePath(sourcePath, userId)
  moveFilePreferRename(sourcePath, target)
  return target
}

/** 下载失败/中止时：把已挪走的原文件还原回库内路径 */
function restoreMovedAsideFile(asidePath, originalPath) {
  if (!asidePath || !originalPath) return false
  if (!fs.existsSync(asidePath)) return false
  if (fs.existsSync(originalPath)) {
    // 原位已有文件时不覆盖，避免误伤；清掉失败产生的新文件后由调用方再试
    return false
  }
  moveFilePreferRename(asidePath, originalPath)
  return true
}

/**
 * 音质升级落盘失败回滚：去掉已发布的新文件，并把 aside 中的原文件还原。
 * keepOriginal → aside 在 lemon-originals；直接覆盖同路径 → aside 为 .lemon-upgrading 备份。
 */
function rollbackQualityUpgradeReplace({
  movedAsidePath,
  replacePath,
  filePath,
  publishedDest,
  keepOriginal,
}) {
  if (!movedAsidePath || !replacePath) return false
  try {
    if (filePath && publishedDest) {
      cleanupDownloadPath(filePath)
    }
    if (restoreMovedAsideFile(movedAsidePath, replacePath)) {
      return true
    }
    // 原位仍被新文件占着时再清一次后还原
    if (filePath && path.resolve(filePath) === path.resolve(replacePath) && fs.existsSync(replacePath)) {
      cleanupDownloadPath(replacePath)
    }
    const ok = restoreMovedAsideFile(movedAsidePath, replacePath)
    if (!ok && keepOriginal && fs.existsSync(movedAsidePath)) {
      console.warn(`[下载] 音质升级回滚失败，原文件仍在归档：${movedAsidePath}`)
    }
    return ok
  } catch (e) {
    console.warn(`[下载] 音质升级回滚原文件失败: ${e?.message || e}`)
    return false
  }
}

function resolveTaskFilePathWithMeta(task, settings, ext) {
  const meta = typeof task.meta === 'string'
    ? (() => { try { return JSON.parse(task.meta || '{}') } catch { return {} } })()
    : (task.meta && typeof task.meta === 'object' ? task.meta : {})
  const savePath = taskSavePath(task)
  const replacePath = String(meta.replacePath || '').trim()
  if (replacePath) {
    const userId = task?.user_id || null
    const musicPaths = getMusicPathsForUser(userId)
    const target = resolveUpgradeReplaceTarget({
      replacePath,
      task,
      meta,
      settings,
      ext,
      savePath,
      musicPaths,
      buildFallbackFileName: (safeExt) => buildFileName(settings['download.fileName'] || '{name} - {singer}', task, safeExt),
    })
    if (target.relocated && !isAllowedMediaPath(target.filePath, { allowMissing: true, userId })) {
      const dir = path.dirname(replacePath)
      const base = path.basename(replacePath, path.extname(replacePath)) || 'track'
      const safeExt = String(ext || path.extname(replacePath) || '.mp3').replace(/^\.?/, '.')
      return { filePath: path.join(dir, `${base}${safeExt}`), relocated: false, mediaRoot: '' }
    }
    return target
  }
  const fileName = buildFileName(settings['download.fileName'] || '{name} - {singer}', task, ext)
  const groupDir = resolveDownloadGroupDir(savePath, settings, task)
  return { filePath: path.join(groupDir, fileName), relocated: false, mediaRoot: '' }
}

function resolveTaskFilePath(task, settings, ext) {
  return resolveTaskFilePathWithMeta(task, settings, ext).filePath
}

/** 按专辑分组时，落盘前尽量用专辑详情补全真实专辑名 */
async function ensureTaskAlbumForGrouping(task, meta, settings) {
  const mode = resolveDownloadGroupMode(settings || {})
  if (mode !== 'album' && mode !== 'artist-album' && mode !== 'initial-artist-album') return
  const current = String(task?.album || meta?.album || '').trim()
  if (current && !isPlaceholderName(current)) {
    if (!String(task.album || '').trim()) task.album = current
    return
  }
  try {
    const enriched = await resolveDownloadEmbedMeta(task, meta, { timeoutMs: 5000 })
    const album = String(enriched?.album || '').trim()
    if (!album || isPlaceholderName(album)) return
    task.album = album
    meta.album = album
    if (enriched.albumArtist && !String(task.albumArtist || '').trim()) {
      task.albumArtist = enriched.albumArtist
      meta.albumArtist = enriched.albumArtist
    }
    try {
      getDB().prepare('UPDATE download_tasks SET album = ? WHERE id = ?').run(album, task.id)
    } catch {}
    saveTaskMeta(task.id, meta)
  } catch {
    // 补全失败则不建「未知专辑」目录，落到歌手目录或下载根目录
  }
}

function finalizePartFile(partPath, filePath) {
  safeUnlink(filePath)
  if (!fs.existsSync(partPath)) throw new Error('下载文件不完整')
  fs.renameSync(partPath, filePath)
}

/** 判断某激活音源是否支持目标平台（脚本声明为空时按兼容放行，声明非空时按声明 ∩ 用户开关判断） */
function sourceSupportsPlatformForDownload(userId, sourceId, platform) {
  const sid = String(sourceId || '').trim()
  const plat = String(platform || '').trim()
  if (!sid || !plat || plat === 'local') return true
  try {
    const rawDeclared = platformsDeclaredBySource(sid)
    if (!Array.isArray(rawDeclared) || !rawDeclared.length) return true
    const allowed = listPlatformsForSource(userId, sid)
    return allowed.includes(plat)
  } catch {
    return true
  }
}

/**
 * 多音源排序：
 * 1. 若任务显式指定优先/锁定源，保持该源在最前（严格尊重用户/任务指定顺序）；
 * 2. 其余激活源按「支持目标平台优先 → 下载期短期内存健康分高者优先 → 原始激活顺序稳定保序」排列；
 * 3. 仅做短期降权/提权，绝不永久拉黑任何激活源。
 */
export function orderDownloadSourceIds(activeIds, meta = {}, userId = null, opts = {}) {
  const ids = [...new Set((activeIds || []).map(String).filter(Boolean))]
  if (!ids.length) return [null]
  const prefer = String(meta.lockedSourceApiId || meta.sourceApiId || '').trim()
  const plat = String(opts.platform || meta.source || '').trim()
  const lossless = isLosslessQuality(opts.quality || meta.quality || '')
  const now = opts.now

  const sortPool = (pool) => {
    const indexed = pool.map((id, idx) => {
      let supports = 0
      if (plat && plat !== 'local') {
        try {
          const declared = listPlatformsForSource(userId, id)
          supports = declared.includes(plat) ? 1 : 0
        } catch {
          supports = 0
        }
      }
      const health = plat && plat !== 'local'
        ? getDownloadSourceScore(id, plat, { lossless, now }).score
        : 0
      return { id, idx, supports, health }
    })
    indexed.sort((a, b) => {
      if (b.supports !== a.supports) return b.supports - a.supports
      if (b.health !== a.health) return b.health - a.health
      return a.idx - b.idx
    })
    return indexed.map((item) => item.id)
  }

  if (prefer && ids.includes(prefer)) {
    return [prefer, ...sortPool(ids.filter((id) => id !== prefer))]
  }
  return sortPool(ids)
}

function snapshotTrackIdentity(task, meta) {
  return {
    source: String(meta.source || task.source || ''),
    songId: meta.songId || '',
    hash: meta.hash || '',
    songmid: meta.songmid || '',
    strMediaMid: meta.strMediaMid || '',
    copyrightId: meta.copyrightId || '',
    albumAudioId: meta.albumAudioId || '',
    albumId: meta.albumId || '',
    albumMid: meta.albumMid || '',
    albummid: meta.albummid || '',
    musicId: meta.musicId || '',
    rid: meta.rid || '',
    dcTargetId: meta.dcTargetId || '',
    types: meta.types,
    qualitys: meta.qualitys,
    picUrl: meta.picUrl || '',
    img: meta.img || '',
    duration: meta.duration,
    durationMs: meta.durationMs || 0,
  }
}

function restoreTrackIdentity(task, meta, snap) {
  if (!snap) return
  meta.source = snap.source
  task.source = snap.source
  meta.songId = snap.songId
  meta.hash = snap.hash
  meta.songmid = snap.songmid
  meta.strMediaMid = snap.strMediaMid
  meta.copyrightId = snap.copyrightId
  meta.albumAudioId = snap.albumAudioId
  meta.albumId = snap.albumId
  meta.albumMid = snap.albumMid
  meta.albummid = snap.albummid
  meta.musicId = snap.musicId
  meta.rid = snap.rid
  meta.dcTargetId = snap.dcTargetId
  meta.types = snap.types
  meta.qualitys = snap.qualitys
  meta.picUrl = snap.picUrl
  meta.img = snap.img
  meta.duration = snap.duration
  meta.durationMs = snap.durationMs || 0
}

async function downloadTask(task, settings, abortSignal = null, testHooks = null) {
  const resolveDownloadUrlFn = testHooks?.resolveDownloadUrlFn || resolveDownloadUrl
  const probeRemoteDurationFn = testHooks?.probeRemoteDurationFn || probeRemoteAudioDurationSeconds
  const probeFileDurationFn = testHooks?.probeFileDurationFn || probeFileDurationSeconds
  const verifyDownloadedAudioFn = testHooks?.verifyDownloadedAudioFn || verifyDownloadedAudioFile
  const probeLocalQualityFn = testHooks?.probeLocalQualityFn || probeLocalFileQuality

  const abort = abortSignal || new AbortController()
  const prevActive = activeDownloads.get(task.id)
  const activeEntry = prevActive && prevActive.abort === abort
    ? prevActive
    : { abort, userId: task.user_id || null, revokedBySourcePolicy: Boolean(prevActive?.revokedBySourcePolicy) }
  activeEntry.userId = task.user_id || activeEntry.userId || null
  activeDownloads.set(task.id, activeEntry)
  const isTaskAborted = () => downloadQueueShuttingDown || abort.signal.aborted
  const isSourcePolicyRevoked = () => Boolean(
    activeEntry.revokedBySourcePolicy
    || activeDownloads.get(task.id)?.revokedBySourcePolicy
    || abort.signal?.reason?.code === 'SOURCE_POLICY_DISABLED'
    || isUserSourceDisabled(task.user_id),
  )

  const meta = parseTaskMeta(task)
  let sourceDisabledHandled = false
  let taskCompleted = false
  const handleSourceDisabledRevocation = (extraPaths = []) => {
    if (sourceDisabledHandled) return
    sourceDisabledHandled = true
    const paths = Array.isArray(extraPaths) ? extraPaths : (extraPaths ? [extraPaths] : [])
    for (const p of paths) {
      if (p) cleanupDownloadPath(p)
    }
    cleanupDownloadPath(getTaskPartPath(task.id))
    cleanupStagingDir(task.id)
    markError(task.id, '管理员已禁用当前账号的在线音源权限，下载任务已中止', meta)
  }
  const checkAborted = (extraPaths = []) => {
    if (isSourcePolicyRevoked()) {
      handleSourceDisabledRevocation(extraPaths)
      return true
    }
    return isTaskAborted()
  }
  if (isSourcePolicyRevoked()) {
    handleSourceDisabledRevocation()
    return
  }
  if (!String(task.singer || '').trim() && meta.albumArtist) {
    task.singer = meta.albumArtist
  }
  if (!String(task.albumArtist || '').trim() && meta.albumArtist) {
    task.albumArtist = meta.albumArtist
  }
  if (!String(task.year || '').trim() && (meta.year || meta.publishTime)) {
    task.year = meta.year || meta.publishTime
  }
  if (!String(task.genre || '').trim() && meta.genre) {
    task.genre = meta.genre
  }
  if (!String(task.comment || '').trim() && (meta.comment || meta.desc || meta.description)) {
    task.comment = meta.comment || meta.desc || meta.description
  }
  if (!String(task.album || '').trim() && meta.album) {
    task.album = meta.album
  }
  // 占位歌手/专辑名当作空，避免分组落到「未知歌手 / 未知专辑」
  if (isPlaceholderName(task.singer)) task.singer = ''
  if (isPlaceholderName(task.albumArtist)) task.albumArtist = ''
  if (isPlaceholderName(meta.albumArtist)) meta.albumArtist = ''
  if (isPlaceholderName(task.album)) task.album = ''
  if (isPlaceholderName(meta.album)) meta.album = ''
  await ensureTaskAlbumForGrouping(task, meta, settings)
  if (checkAborted()) return
  const quality = task.quality || '320k'
  const losslessDownload = isLosslessQuality(quality)
  let lastError = null
  let lastMeaningfulError = null
  let lastAttemptPath = ''
  const allowCrossPlatform = isCrossPlatformSupplementEnabled(settings)
  const activeIds = getStoredActiveSourceIds(task.user_id)
  // meta.lockedSourceApiId 仅代表用户/调用方显式锁源，调度器绝不覆写，避免暂停/停机重启后误锁单源
  const explicitLockedSourceId = String(meta.lockedSourceApiId || '').trim()
  let resumeAttemptSourceId = String(meta.activeAttemptSourceId || '').trim()
  const currentIdentitySnap = snapshotTrackIdentity(task, meta)
  const hasPersistedOriginalIdentity = Boolean(
    meta.originalTrackIdentity && typeof meta.originalTrackIdentity === 'object' && meta.originalTrackIdentity.source,
  )
  const originalIdentitySnap = hasPersistedOriginalIdentity
    ? { ...currentIdentitySnap, ...meta.originalTrackIdentity }
    : currentIdentitySnap
  const originalPlatform = String(originalIdentitySnap.source || meta.source || task.source || '').trim()
  let currentPlatform = String(currentIdentitySnap.source || meta.source || task.source || '').trim()
  let resumingCrossPlatform = Boolean(
    hasPersistedOriginalIdentity && currentPlatform && originalPlatform && currentPlatform !== originalPlatform,
  )
  if (resumingCrossPlatform && !allowCrossPlatform) {
    // 跨平台阶段暂停后用户已关闭跨平台补源：立即还原原曲身份、清跨平台残留 .part 与临时调度状态，回原平台从头下载
    restoreTrackIdentity(task, meta, originalIdentitySnap)
    safeUnlink(getTaskPartPath(task.id))
    delete meta.originalTrackIdentity
    delete meta.activeAttemptSourceId
    delete meta.sourceApiId
    delete meta.skipSourceIds
    delete meta.skipPlatforms
    delete meta.crossPlatformExhausted
    resumingCrossPlatform = false
    resumeAttemptSourceId = ''
    currentPlatform = originalPlatform
    getDB().prepare('UPDATE download_tasks SET source = ?, meta = ?, downloaded_size = 0, progress = 0 WHERE id = ?')
      .run(task.source, JSON.stringify(meta), task.id)
  }
  const resumePairKey = resumeAttemptSourceId && currentPlatform
    ? `${resumeAttemptSourceId}|${currentPlatform}`
    : ''
  const triedPairs = new Set()

  const preparePartForAttemptPair = (pairKey, hasPriorFailure) => {
    // 同一 (音源, 平台) 暂停/停机恢复且尚未失败：保留 .part 断点续传；
    // 一旦切换至其他音源/平台，清掉旧源残留 .part，避免跨源错误拼接
    if (hasPriorFailure || (resumePairKey && pairKey !== resumePairKey)) {
      safeUnlink(getTaskPartPath(task.id))
    }
  }

  /**
   * 在当前候选 (attemptSourceId, source) 组合上执行最多 SAME_QUALITY_ATTEMPTS 次尝试：
   * - 聚合源内部已穷尽（!enteredStreamPhase && isSourceExhaustedError）或首包/落盘假无损、错曲、试听时立刻结束本组合，不跑 3/3 空转；
   * - 真正进入流传输阶段发生网络抖动时保留 .part 断点续传与 3 次重试语义；
   * - 结束时按本次组合结果写入一次下载期内存健康评分。
   * @returns {Promise<'completed' | 'aborted' | 'failed'>}
   */
  const runSourcePlatformAttempts = async (attemptSourceId, { isFirstStep = false } = {}) => {
    const lockedId = String(attemptSourceId || '').trim() || null
    const hasAttemptLock = Boolean(lockedId || explicitLockedSourceId)
    const source = meta.source || task.source
    const musicInfo = buildMusicInfoFromTask(task, meta)
    let comboLastError = null

    for (let attempt = 1; attempt <= SAME_QUALITY_ATTEMPTS; attempt++) {
      if (checkAborted()) return 'aborted'
      const latest = getDB().prepare('SELECT status FROM download_tasks WHERE id = ?').get(task.id)
      if (!latest || latest.status === 'paused') return 'aborted'

      let filePath = ''
      let partPath = ''
      let stagedPath = ''
      let publishedDest = false
      let movedAsidePath = null
      let replacePathForRestore = ''
      let keepOriginalForRestore = false
      let replaceCommitted = false
      let enteredStreamPhase = false
      try {
        if (attempt > 1 || !isFirstStep) {
          const partBytes = partFileSize(getTaskPartPath(task.id))
          const tip = downloadRetryTip(attempt, lastError, partBytes)
          let totalSize = 0
          try {
            totalSize = Number(getDB().prepare('SELECT total_size FROM download_tasks WHERE id = ?').get(task.id)?.total_size) || 0
          } catch {}
          // 校验失败会删掉半成品，进度归零是预期；有 .part 则保持进度续传
          publishTaskProgress(task.id, {
            downloaded: partBytes,
            total: partBytes > 0 ? totalSize : 0,
            tip,
          })
          dlBroadcast('download:status', {
            id: task.id,
            status: 'downloading',
            quality,
            source,
            retryAttempt: attempt,
            retryTotal: SAME_QUALITY_ATTEMPTS,
            tip,
            progress: partBytes > 0 && totalSize > 0 ? partBytes / totalSize : 0,
            error: '',
          })
          if (attempt > 1) {
            await raceWithAbortSignal(sleep(downloadRetryDelayMs(attempt - 1, lastError, RETRY_DELAY_MS)), abort.signal)
            if (checkAborted([partPath])) return 'aborted'
          }
        }

        const { url, sourceInfo } = await resolveDownloadUrlFn(source, quality, musicInfo, settings, meta, task.user_id, {
          lockedSourceId: lockedId || undefined,
          assertUrlFn: downloadUrlValidator,
          signal: abort.signal,
        })
        if (checkAborted([partPath])) return 'aborted'
        if (sourceInfo?.sourceId && sourceInfo.sourceId !== meta.sourceApiId) {
          meta.sourceApiId = sourceInfo.sourceId
          if (sourceInfo.switched) {
            meta.lastSourceSwitch = {
              fromId: sourceInfo.fromSourceId,
              fromName: sourceInfo.fromSourceName,
              toId: sourceInfo.sourceId,
              toName: sourceInfo.sourceName,
              at: new Date().toISOString(),
            }
            saveTaskMeta(task.id, meta)
            dlBroadcast('download:source-switched', {
              id: task.id,
              name: task.name,
              fromName: sourceInfo.fromSourceName,
              toName: sourceInfo.sourceName,
            })
          }
        }

        let ext = guessExt(url, quality)
        const protectReplacePath = String(meta.replacePath || '').trim()
        const resolvedTarget = resolveTaskFilePathWithMeta(task, settings, ext)
        filePath = resolvedTarget.filePath
        const relocatedFromPlaceholder = resolvedTarget.relocated === true
        const replaceMediaRoot = resolvedTarget.mediaRoot || ''
        if (relocatedFromPlaceholder && protectReplacePath
          && path.resolve(filePath) !== path.resolve(protectReplacePath)
          && fs.existsSync(filePath)) {
          // 占位目录归位防覆盖：若规范目录已存在同名文件，另存并存路径绝不静默覆写
          filePath = allocateCoexistFilePath(filePath, quality)
        }
        const stagingDir = getDownloadStagingDir(task.id)
        fs.mkdirSync(stagingDir, { recursive: true })
        stagedPath = path.join(stagingDir, path.basename(filePath))
        // 固定 part 路径，同任务网络重试可续传；换音质则清掉旧半成品
        partPath = getTaskPartPath(task.id)
        if (meta.resumeQuality && meta.resumeQuality !== quality) {
          safeUnlink(partPath)
        }
        meta.resumeQuality = quality
        lastAttemptPath = filePath
        publishedDest = false
        saveTaskMeta(task.id, meta)

        fs.mkdirSync(path.dirname(filePath), { recursive: true })

        const forceRedownload = meta.forceRedownload === true
        const keepOtherFormats = meta.keepOtherFormats === true || meta.upgradeBelowFloor === true
        if (forceRedownload) {
          if (protectReplacePath) {
            // 音质升级：成功落盘前绝不删除/覆盖原文件（含各扩展名变体扫描）；归位场景更严禁清目标目录已有文件
            const except = new Set([protectReplacePath])
            if (filePath && path.resolve(filePath) !== path.resolve(protectReplacePath)) {
              if (!relocatedFromPlaceholder) cleanupDownloadPath(filePath)
              except.add(filePath)
            }
            cleanupTaskDownloadArtifacts(task, meta, settings, {
              exceptPath: protectReplacePath,
              onlyTracked: true,
            })
            cleanupGroupDirPartFiles(task, settings, except)
          } else if (keepOtherFormats) {
            // 并存 / 门槛升级：绝不删已有同名文件（含同扩展名与异扩展名）；仅清理本任务跟踪产物与残留 .part，目标占用时在发布阶段用音质后缀另存
            cleanupTaskDownloadArtifacts(task, meta, settings, { onlyTracked: true })
            cleanupGroupDirPartFiles(task, settings, new Set([filePath]))
          } else {
            cleanupTaskDownloadArtifacts(task, meta, settings)
          }
          delete meta.forceRedownload
          // keepOtherFormats 保留到成功落盘，避免失败重试或降档重跑时又按同路径覆盖
          saveTaskMeta(task.id, meta)
        }

        if (!forceRedownload && !meta.existFileConfirmed) {
          const sameNameAgain = findExistingSameNameFiles(task, settings)
          if (sameNameAgain.length) {
            if (await handleExistingSameNameFile(task, meta, settings)) return 'completed'
            if (checkAborted([partPath, stagedPath])) return 'aborted'
            if (meta.forceRedownload) {
              delete meta.forceRedownload
              saveTaskMeta(task.id, meta)
            }
          }
        }

        cleanupTaskDownloadArtifacts(task, meta, settings, {
          exceptPath: protectReplacePath || filePath,
          onlyTracked: true,
        })

        const expectedSec = resolveExpectedDurationSeconds({
          durationMs: meta.durationMs || musicInfo.durationMs,
          interval: task.interval || meta.interval || musicInfo.interval,
          duration: meta.duration || musicInfo.duration,
        })

        const remoteSec = await probeRemoteDurationFn(url, {
          source,
          quality,
          assertUrlFn: downloadUrlValidator,
          signal: abort.signal,
        })
        if (checkAborted([partPath, stagedPath])) return 'aborted'
        const preErr = assertNotPreviewClip(remoteSec, expectedSec, { forDownload: true })
        if (preErr) {
          if (!hasAttemptLock) skipCurrentDownloadSource(meta, task.id, source)
          throw preErr
        }

        if (checkAborted([partPath, stagedPath])) return 'aborted'
        enteredStreamPhase = true
        await streamToFile(url, partPath, task.id, abort, quality, source, {
          assertUrlFn: downloadUrlValidator,
          userId: task.user_id,
        })
        if (checkAborted([partPath, stagedPath])) return 'aborted'
        finalizePartFile(partPath, stagedPath)

        {
          const actualSec = await raceWithAbortSignal(probeFileDurationFn(stagedPath), abort.signal)
          if (checkAborted([partPath, stagedPath])) return 'aborted'
          const checkSec = actualSec > 0 ? actualSec : remoteSec
          const postErr = assertNotPreviewClip(checkSec, expectedSec, { forDownload: true })
          if (postErr) {
            cleanupDownloadPath(stagedPath)
            cleanupStagingDir(task.id)
            publishTaskProgress(task.id, {
              downloaded: 0,
              total: 0,
              tip: '检测到试听片段，已拒绝保存，正在换源…',
            })
            if (!hasAttemptLock) skipCurrentDownloadSource(meta, task.id, source)
            throw postErr
          }

          // 写标签前核验暂存文件原生内嵌标签与时长，拦住上游吐错歌（如自带无关歌手标签/严重偏长）
          const wrongAudioErr = await raceWithAbortSignal(verifyDownloadedAudioFn(stagedPath, {
            title: task.name || musicInfo.name || '',
            artist: task.singer || meta.albumArtist || musicInfo.singer || '',
            expectedSec,
            actualSec: checkSec,
          }), abort.signal)
          if (checkAborted([partPath, stagedPath])) return 'aborted'
          if (wrongAudioErr) {
            cleanupDownloadPath(stagedPath)
            cleanupStagingDir(task.id)
            publishTaskProgress(task.id, {
              downloaded: 0,
              total: 0,
              tip: '检测到上游返回错曲，已拒绝保存，正在换源…',
            })
            if (!hasAttemptLock) skipCurrentDownloadSource(meta, task.id, source)
            throw wrongAudioErr
          }
        }

        try {
          assertLosslessFile(stagedPath, quality)
        } catch (formatErr) {
          cleanupDownloadPath(stagedPath)
          cleanupStagingDir(task.id)
          // 下到 100% 后因假无损被拒：立刻提示，避免被当成「网络抖动又重下」
          publishTaskProgress(task.id, {
            downloaded: 0,
            total: 0,
            tip: formatErr?.code === 'FAKE_LOSSLESS'
              ? '文件校验失败（假无损），已拒绝保存，正在换源…'
              : '文件校验失败，正在换源…',
          })
          if (formatErr?.code === 'FAKE_LOSSLESS' && !hasAttemptLock) {
            skipCurrentDownloadSource(meta, task.id, source)
          }
          throw formatErr
        }

        // 按真实容器纠正扩展名（杜比 M4A / AAC 等）
        {
          const aligned = alignDownloadExtWithContainer(stagedPath, filePath, ext)
          stagedPath = aligned.stagedPath
          filePath = aligned.filePath
          ext = aligned.ext
          if (relocatedFromPlaceholder && protectReplacePath
            && path.resolve(filePath) !== path.resolve(protectReplacePath)
            && fs.existsSync(filePath)) {
            filePath = allocateCoexistFilePath(filePath, quality)
          }
        }

        // CS-R4-P1-3：发布前实测门槛校验（拦截上游声明档位高于实际档位、有损 Atmos 充无损或损坏无法验证音质）
        {
          const effectiveFloor = (meta.qualityPolicy === 'floor' || meta.upgradeBelowFloor === true)
            ? normalizeQualityFloor(meta.qualityFloor)
            : ''
          if (effectiveFloor) {
            const probedStaged = await raceWithAbortSignal(probeLocalQualityFn(stagedPath), abort.signal)
            if (checkAborted([partPath, stagedPath])) return 'aborted'
            const floorEval = evaluateVerifiedQualityFloor(probedStaged, effectiveFloor)
            if (floorEval.meetsQualityFloor !== true) {
              cleanupDownloadPath(stagedPath)
              cleanupStagingDir(task.id)
              const actualDesc = floorEval.qualityVerified
                ? `${qualityLabel(floorEval.verifiedQuality) || floorEval.verifiedQuality}${floorEval.isLossless ? '' : '（有损）'}`
                : '无法验证音质'
              const floorDesc = qualityLabel(effectiveFloor) || effectiveFloor
              publishTaskProgress(task.id, {
                downloaded: 0,
                total: 0,
                tip: `实测音质（${actualDesc}）未达到门槛（${floorDesc}），已拒绝保存，正在换源…`,
              })
              if (!hasAttemptLock) skipCurrentDownloadSource(meta, task.id, source)
              throw Object.assign(
                new Error(`实测音质未达到门槛：需要不低于 ${floorDesc}，实测为 ${actualDesc}`),
                {
                  code: 'QUALITY_FLOOR_NOT_MET',
                  qualityFloor: effectiveFloor,
                  verifiedQuality: floorEval.verifiedQuality || '',
                  qualityVerified: Boolean(floorEval.qualityVerified),
                  qualityMatchStatus: floorEval.qualityMatchStatus || 'unverified',
                },
              )
            }
          }
        }

        const replacePath = protectReplacePath
        const keepOriginal = meta.keepOriginal === true
        keepOriginalForRestore = keepOriginal
        replacePathForRestore = replacePath
        const sameDest = Boolean(
          replacePath && filePath && path.resolve(replacePath) === path.resolve(filePath),
        )

        // 并存：目标路径已有文件时用 [音质] 后缀另存，避免 320K/128K 等同扩展名互相覆盖（#63）
        if ((keepOtherFormats || meta.existFileConfirmed || meta.keepOtherFormats) && !replacePath) {
          filePath = allocateCoexistFilePath(filePath, quality)
        }

        // 先写标签到暂存文件，再挪动原文件，缩短「原文件已离开原位」的窗口
        await writeMetaIfNeeded(task, meta, stagedPath, ext, settings, abort)
        if (checkAborted([partPath, stagedPath])) return 'aborted'

        // 发布前同步防覆盖校验（闭合 await writeMetaIfNeeded 期间并发占位归位/并存的 TOCTOU 窗口）
        if (relocatedFromPlaceholder && protectReplacePath
          && path.resolve(filePath) !== path.resolve(protectReplacePath)
          && fs.existsSync(filePath)) {
          filePath = allocateCoexistFilePath(filePath, quality)
        } else if ((keepOtherFormats || meta.existFileConfirmed || meta.keepOtherFormats) && !replacePath
          && fs.existsSync(filePath)) {
          filePath = allocateCoexistFilePath(filePath, quality)
        }
        if (checkAborted([partPath, stagedPath])) return 'aborted'

        // 发布前挪走原文件：保留→归档；同路径覆盖→临时备份。失败可回滚。
        if (replacePath && fs.existsSync(replacePath)) {
          if (keepOriginal) {
            movedAsidePath = moveOriginalToArchive(replacePath, task.user_id)
          } else if (sameDest) {
            movedAsidePath = resolveUpgradeBackupPath(replacePath)
            moveFilePreferRename(replacePath, movedAsidePath)
          }
        }

        publishStagedDownload(stagedPath, filePath)
        publishedDest = true

        const okSourceId = meta.sourceApiId || lockedId || ''
        if (okSourceId) {
          recordSourceHealthOutcome(okSourceId, false, source, task.user_id)
          recordDownloadSourceFeedback(okSourceId, source, {
            lossless: losslessDownload,
            ok: true,
            reason: 'ok',
          })
        }
        cleanupStagingDir(task.id)
        cleanupTaskDownloadArtifacts(task, meta, settings, { exceptPath: filePath, onlyTracked: true })
        rememberDownloadArtifact(meta, filePath)
        meta.downloadArtifacts = [filePath]
        delete meta.existFileConfirmed
        delete meta.keepOtherFormats
        delete meta.activeAttemptSourceId
        delete meta.originalTrackIdentity
        // 先标完成（仍保留 replacePath），失败时可回滚；成功后再清理原文件标记
        saveTaskMeta(task.id, meta)

        getDB().prepare("UPDATE download_tasks SET status = 'completed', file_path = ?, progress = 1, error = NULL WHERE id = ?")
          .run(filePath, task.id)
        // 已成功入库：后续清原文件/备份失败不再回滚，避免已完成任务被 catch 撤掉
        replaceCommitted = true
        taskCompleted = true

        if (replacePath) {
          try {
            const oldResolved = path.resolve(replacePath)
            const newResolved = path.resolve(filePath)
            if (oldResolved !== newResolved) {
              if (!keepOriginal) {
                try { if (fs.existsSync(replacePath)) fs.unlinkSync(replacePath) } catch {}
              }
              if (relocatedFromPlaceholder && replaceMediaRoot) {
                try { cleanupEmptyPlaceholderDirs(path.dirname(replacePath), replaceMediaRoot) } catch {}
              }
              try { removeCachePaths([replacePath]) } catch {}
              try { notifyLibraryRemoved([replacePath], { reason: 'album-sync-upgrade' }) } catch {}
            } else {
              try { removeCachePaths([replacePath]) } catch {}
            }
          } catch {}
          delete meta.replacePath
          delete meta.forceOverwrite
          delete meta.keepOriginal
          saveTaskMeta(task.id, meta)
        }
        // 同路径覆盖：成功后丢掉临时备份；保留模式 aside 已在归档目录
        if (movedAsidePath && !keepOriginal) {
          safeUnlink(movedAsidePath)
        }
        movedAsidePath = null

        try { recordDownloadOk() } catch {}
        dlBroadcast('download:status', { id: task.id, status: 'completed', progress: 1, filePath, quality, source, tip: '' })
        scanBatchAndCache([{ filePath }]).then((rows) => {
          if (rows?.length) bumpLibraryIndexRevision()
        }).catch(() => {})
        notifyLibraryChanged([filePath], { reason: 'download' })
        try {
          const { scheduleMoodAutoAnalyze } = await import('../utils/moodAnalyzeJob.js')
          scheduleMoodAutoAnalyze({ delayMs: 3000 })
        } catch {}
        return 'completed'
      } catch (e) {
        // 音质升级：落盘未完成时还原原文件（已标 completed 则不再回滚）
        if (!replaceCommitted && movedAsidePath && replacePathForRestore) {
          rollbackQualityUpgradeReplace({
            movedAsidePath,
            replacePath: replacePathForRestore,
            filePath,
            publishedDest,
            keepOriginal: keepOriginalForRestore,
          })
          publishedDest = false
          movedAsidePath = null
        }
        // 已成功完成则不再清成品；仅处理真正失败的半成品
        if (replaceCommitted) {
          if (e.name === 'AbortError' || abort.signal.aborted || downloadQueueShuttingDown) return 'aborted'
          console.warn(`[下载] ${task.name} 完成后置清理异常（不影响已完成）: ${e.message}`)
          return 'completed'
        }
        if (filePath && publishedDest) {
          cleanupDownloadPath(filePath)
          rememberDownloadArtifact(meta, filePath)
        }
        // 管理员禁用在线源撤权中止：立即清理全部半成品/暂存文件并标记失败，绝不保留 .part 或继续重试
        if (e?.code === 'SOURCE_POLICY_DISABLED' || isSourcePolicyRevoked()) {
          handleSourceDisabledRevocation([partPath, stagedPath])
          return 'aborted'
        }
        // 暂停或服务优雅停机中止：保留 .part 半成品以便断点续传，直接退出不标失败
        if (e.name === 'AbortError' || abort.signal.aborted || downloadQueueShuttingDown) return 'aborted'
        const retryableEarly = isRetryableDownloadError(e)
        // 首包假无损、实测未达门槛、Range 失配或不可重试错误立即清掉半成品，避免污染后续换源续传；网络流传输抖动保留 .part 断点续传
        if (e?.code === 'FAKE_LOSSLESS' || e?.code === 'QUALITY_FLOOR_NOT_MET' || e?.code === 'RANGE_RESET' || !retryableEarly) {
          cleanupDownloadPath(partPath)
          cleanupStagingDir(task.id)
        }
        if (e?.code === 'FAKE_LOSSLESS') {
          publishTaskProgress(task.id, {
            downloaded: 0,
            total: 0,
            tip: '文件校验失败（假无损），已拒绝保存，正在换源…',
          })
        }
        lastError = e
        comboLastError = e
        if (!isNoActiveSourceError(e)) lastMeaningfulError = e

        // 聚合源在取链阶段已明确穷尽后端 → 仅在 !enteredStreamPhase 跳过 1/3→2/3→3/3 原位死重试
        const exhaustedBeforeStream = !enteredStreamPhase && isSourceExhaustedError(e)
        const skipNow = exhaustedBeforeStream || shouldSkipSourceAfterError(e)
        if (hasAttemptLock) {
          console.warn(`[下载] ${task.name} ${quality}@${source} 音源尝试(${lockedId || explicitLockedSourceId})第 ${attempt}/${SAME_QUALITY_ATTEMPTS} 次失败: ${e.message}`)
          if (!retryableEarly || skipNow || attempt >= SAME_QUALITY_ATTEMPTS) break
        } else {
          if (retryableEarly && meta.sourceApiId && e?.code !== 'RANGE_RESET' && e?.code !== 'STREAM_TRUNCATED') {
            const alreadySkipped = (meta.skipSourceIds || []).includes(meta.sourceApiId)
            if (!alreadySkipped) skipCurrentDownloadSource(meta, task.id, source)
          }
          console.warn(`[下载] ${task.name} ${quality}@${source} 第 ${attempt}/${SAME_QUALITY_ATTEMPTS} 次失败: ${e.message}`)
          if (!retryableEarly || skipNow || attempt >= SAME_QUALITY_ATTEMPTS) break
        }
      }
    }

    if (checkAborted()) return 'aborted'
    const feedbackSourceId = meta.sourceApiId || lockedId || ''
    if (feedbackSourceId && comboLastError) {
      recordDownloadSourceFeedback(feedbackSourceId, source, {
        lossless: losslessDownload,
        ok: false,
        reason: classifyDownloadFailureReason(comboLastError),
      })
    }
    if (lockedId) {
      skipFailedSource(meta, task.id, source, {
        markPreview: comboLastError?.code === 'PREVIEW_CLIP' || /试听/i.test(String(comboLastError?.message || '')),
      })
    }
    return 'failed'
  }

  try {
    // 取链前先按「主文件名」检测本地同名（扩展名不同也算），避免无效请求
    if (await handleExistingSameNameFile(task, meta, settings)) {
      taskCompleted = true
      return
    }
    if (checkAborted()) return

    let hadAttemptFailure = false

    // 模式 1：用户显式单源锁定或单/零激活源 → 保留「单源内先当前/原平台再跨平台」语义，绝不把临时尝试源写进 meta.lockedSourceApiId
    if (explicitLockedSourceId || activeIds.length <= 1) {
      const sourceOrder = explicitLockedSourceId
        ? [explicitLockedSourceId]
        : orderDownloadSourceIds(activeIds, meta, task.user_id, { platform: currentPlatform || originalPlatform, quality })

      for (let si = 0; si < sourceOrder.length; si++) {
        const attemptSid = sourceOrder[si]
        if (attemptSid) meta.activeAttemptSourceId = attemptSid
        else delete meta.activeAttemptSourceId
        saveTaskMeta(task.id, meta)

        const platformCount = attemptSid
          ? listPlatformsForSource(task.user_id, attemptSid).length
          : listOnlinePlatforms(task.user_id).length
        const maxPlatformHops = allowCrossPlatform ? Math.max(1, platformCount || 5) : 1

        for (let hop = 0; hop < maxPlatformHops; hop++) {
          const curPlat = String(meta.source || task.source || '').trim()
          const pairKey = `${attemptSid || '*'}|${curPlat}`
          if (!triedPairs.has(pairKey)) {
            triedPairs.add(pairKey)
            preparePartForAttemptPair(pairKey, hadAttemptFailure)
            const outcome = await runSourcePlatformAttempts(attemptSid, { isFirstStep: si === 0 && hop === 0 })
            if (outcome === 'completed' || outcome === 'aborted') return
            hadAttemptFailure = true
          }
          if (checkAborted()) return
          if (isNoActiveSourceError(lastError)) break
          if (!allowCrossPlatform) break
          try {
            if (!meta.originalTrackIdentity) {
              meta.originalTrackIdentity = originalIdentitySnap
              saveTaskMeta(task.id, meta)
            }
            dlBroadcast('download:status', {
              id: task.id,
              status: 'downloading',
              quality,
              error: '',
              tip: '正在跨平台补源…',
            })
            const switched = await tryCrossPlatformSameQuality(task, meta, quality, settings, abort, {
              lockedSourceId: attemptSid || '',
            })
            if (checkAborted()) return
            if (switched) {
              lastError = null
              continue
            }
          } catch (e) {
            console.warn(`[下载] ${task.name} 跨平台补源失败: ${e.message}`)
          }
          break
        }
        if (checkAborted()) return
        if (isNoActiveSourceError(lastError) && si === sourceOrder.length - 1) break
      }

      if (meta.originalTrackIdentity) {
        restoreTrackIdentity(task, meta, originalIdentitySnap)
        delete meta.originalTrackIdentity
        getDB().prepare('UPDATE download_tasks SET source = ?, meta = ? WHERE id = ?')
          .run(task.source, JSON.stringify(meta), task.id)
      }
    } else {
      // 模式 2（多激活源且无用户显式锁源）：
      // - 若为跨平台暂停/停机恢复：先优先续传当前跨平台同源（并允许切该跨平台其余源），失败再还原原曲身份走原平台与其余跨平台；
      // - 正常/原平台恢复：阶段一遍历原平台全部支持激活源（若上次暂停在原平台某源，优先该源续传但不锁死），全失败后再进阶段二跨平台补源。
      let stepIndex = 0
      const exhaustedCrossPlatforms = new Set()

      if (resumingCrossPlatform && allowCrossPlatform) {
        const resumeSupporting = activeIds.filter((id) =>
          sourceSupportsPlatformForDownload(task.user_id, id, currentPlatform),
        )
        const resumePool = resumeSupporting.length ? resumeSupporting : activeIds
        const orderedResume = orderDownloadSourceIds(
          resumePool,
          resumeAttemptSourceId ? { sourceApiId: resumeAttemptSourceId } : {},
          task.user_id,
          { platform: currentPlatform, quality },
        )

        for (const sid of orderedResume) {
          if (checkAborted()) return
          const pairKey = `${sid}|${currentPlatform}`
          if (triedPairs.has(pairKey)) continue
          triedPairs.add(pairKey)
          preparePartForAttemptPair(pairKey, hadAttemptFailure)

          restoreTrackIdentity(task, meta, currentIdentitySnap)
          meta.originalTrackIdentity = originalIdentitySnap
          meta.activeAttemptSourceId = sid
          delete meta.sourceApiId
          meta.skipSourceIds = []
          if (stepIndex > 0) {
            meta.lastSourcePluginSwitch = {
              toId: sid,
              at: new Date().toISOString(),
            }
            saveTaskMeta(task.id, meta)
            dlBroadcast('download:status', {
              id: task.id,
              status: 'downloading',
              quality,
              source: currentPlatform,
              tip: '正在切换音源继续查找…',
            })
          } else {
            saveTaskMeta(task.id, meta)
          }

          const outcome = await runSourcePlatformAttempts(sid, { isFirstStep: stepIndex === 0 })
          stepIndex += 1
          if (outcome === 'completed' || outcome === 'aborted') return
          hadAttemptFailure = true
        }
        exhaustedCrossPlatforms.add(currentPlatform)
      }

      // 阶段一：原曲目平台按动态健康度遍历全部支持源（若暂停/停机在原平台，优先原尝试源续传，失败后顺次切换其余激活源）
      const phase1MetaHint = (!resumingCrossPlatform && resumeAttemptSourceId)
        ? { ...meta, sourceApiId: resumeAttemptSourceId }
        : meta
      const orderedOrig = orderDownloadSourceIds(activeIds, phase1MetaHint, task.user_id, {
        platform: originalPlatform,
        quality,
      })
      const supportedOrig = orderedOrig.filter((id) =>
        sourceSupportsPlatformForDownload(task.user_id, id, originalPlatform),
      )
      const phase1Sources = supportedOrig.length ? supportedOrig : orderedOrig

      if (resumingCrossPlatform && allowCrossPlatform) {
        restoreTrackIdentity(task, meta, originalIdentitySnap)
        delete meta.originalTrackIdentity
        getDB().prepare('UPDATE download_tasks SET source = ?, meta = ? WHERE id = ?')
          .run(task.source, JSON.stringify(meta), task.id)
      }

      for (const sid of phase1Sources) {
        if (checkAborted()) return
        const pairKey = `${sid}|${originalPlatform}`
        if (triedPairs.has(pairKey)) continue
        triedPairs.add(pairKey)
        preparePartForAttemptPair(pairKey, hadAttemptFailure)

        restoreTrackIdentity(task, meta, originalIdentitySnap)
        meta.activeAttemptSourceId = sid
        delete meta.sourceApiId
        meta.skipSourceIds = []
        meta.skipPlatforms = [...exhaustedCrossPlatforms]
        delete meta.crossPlatformExhausted
        if (stepIndex > 0) {
          meta.lastSourcePluginSwitch = {
            toId: sid,
            at: new Date().toISOString(),
          }
          saveTaskMeta(task.id, meta)
          dlBroadcast('download:status', {
            id: task.id,
            status: 'downloading',
            quality,
            source: originalPlatform,
            tip: '正在切换音源继续查找…',
          })
        } else {
          saveTaskMeta(task.id, meta)
        }

        const outcome = await runSourcePlatformAttempts(sid, { isFirstStep: stepIndex === 0 })
        stepIndex += 1
        if (outcome === 'completed' || outcome === 'aborted') return
        hadAttemptFailure = true
      }

      // 阶段二：原平台所有激活源均无法交付目标音质 → 再跨平台同档补源（每平台单次搜索，按健康度遍历支持源，绝不重跑已失败组合）
      if (allowCrossPlatform && !checkAborted()) {
        const knownSinger = String(task.singer || meta.albumArtist || '').trim()
        const hasKnownArtist = Boolean(knownSinger && !isPlaceholderName(knownSinger))
        const requireArtistMatch = Boolean(meta.replacePath) || hasKnownArtist
        const excludePlats = [originalPlatform, ...exhaustedCrossPlatforms].filter(Boolean)
        const candidatePlatforms = listOnlinePlatforms(task.user_id, excludePlats)
        const triedPlatforms = new Set(excludePlats)
        let announcedCrossPlatform = false

        for (const targetPlat of candidatePlatforms) {
          if (checkAborted()) return
          const supporting = activeIds.filter((id) =>
            sourceSupportsPlatformForDownload(task.user_id, id, targetPlat),
          )
          const orderedForPlat = orderDownloadSourceIds(supporting, {}, task.user_id, {
            platform: targetPlat,
            quality,
          }).filter((id) => id && !triedPairs.has(`${id}|${targetPlat}`))
          if (!orderedForPlat.length) continue

          if (!announcedCrossPlatform) {
            announcedCrossPlatform = true
            dlBroadcast('download:status', {
              id: task.id,
              status: 'downloading',
              quality,
              error: '',
              tip: '正在跨平台补源…',
            })
          }

          let hit = null
          try {
            hit = await findCrossPlatformMatch({
              name: task.name,
              singer: hasKnownArtist ? knownSinger : task.singer,
              platform: targetPlat,
              allowedSourceIds: orderedForPlat,
              requireArtistMatch,
            })
          } catch (e) {
            console.warn(`[下载] ${task.name} 跨平台搜索(${targetPlat})失败: ${e.message}`)
          }
          if (checkAborted()) return
          triedPlatforms.add(targetPlat)
          if (!hit) {
            rememberTriedPlatform(meta, targetPlat)
            continue
          }

          restoreTrackIdentity(task, meta, originalIdentitySnap)
          meta.originalTrackIdentity = originalIdentitySnap
          meta.skipPlatforms = [...triedPlatforms].filter((p) => p !== targetPlat)
          if (!applyCrossPlatformDownloadHit(task, meta, hit, quality)) continue
          const platHitSnap = snapshotTrackIdentity(task, meta)

          for (const sid of orderedForPlat) {
            if (checkAborted()) return
            const pairKey = `${sid}|${targetPlat}`
            if (triedPairs.has(pairKey)) continue
            triedPairs.add(pairKey)
            preparePartForAttemptPair(pairKey, hadAttemptFailure)

            restoreTrackIdentity(task, meta, platHitSnap)
            meta.originalTrackIdentity = originalIdentitySnap
            meta.activeAttemptSourceId = sid
            delete meta.sourceApiId
            meta.skipSourceIds = []
            meta.lastSourcePluginSwitch = {
              toId: sid,
              at: new Date().toISOString(),
            }
            saveTaskMeta(task.id, meta)

            const outcome = await runSourcePlatformAttempts(sid, { isFirstStep: false })
            stepIndex += 1
            if (outcome === 'completed' || outcome === 'aborted') return
            hadAttemptFailure = true
          }
        }

        // 阶段二未命中：还原原始曲目身份并清除临时调度标记，避免后续降档停留在最后一个跨平台身份上
        restoreTrackIdentity(task, meta, originalIdentitySnap)
        delete meta.originalTrackIdentity
        delete meta.activeAttemptSourceId
        meta.crossPlatformExhausted = true
        getDB().prepare('UPDATE download_tasks SET source = ?, meta = ? WHERE id = ?')
          .run(task.source, JSON.stringify(meta), task.id)
      }
    }

    if (checkAborted()) return
    // 失败收尾：不要按路径名删除音乐库里已有成品（仅清本任务跟踪产物与 .part）
    cleanupTaskDownloadArtifacts(task, meta, settings, { onlyTracked: true })
    clearTaskStoredFilePath(task.id)
    cleanupStagingDir(task.id)
    if (meta.originalTrackIdentity) {
      restoreTrackIdentity(task, meta, originalIdentitySnap)
      delete meta.originalTrackIdentity
      getDB().prepare('UPDATE download_tasks SET source = ? WHERE id = ?').run(task.source, task.id)
    }
    delete meta.activeAttemptSourceId
    const finalError = (activeIds.length > 0 && isNoActiveSourceError(lastError) && lastMeaningfulError)
      ? lastMeaningfulError
      : lastError
    const reason = finalError?.message || '下载失败'
    if (isNoActiveSourceError(finalError) || isNoActiveSourceError(reason)) {
      markError(task.id, reason, meta)
      return
    }
    // 各音源/平台均为试听片段：不再降档，直接失败提示
    if (finalError?.code === 'PREVIEW_CLIP' || /试听时长|仅提供约.*试听片段|仅支持试听约|时长不完整/i.test(reason)) {
      markError(task.id, reason, meta)
      return
    }

    const preferred = meta.preferredQuality || meta.requestedQuality || quality
    const policy = meta.qualityPolicy || (meta.autoCascade ? 'cascade' : '')
    const floor = policy === 'floor'
      ? (normalizeQualityFloor(meta.qualityFloor) || preferred)
      : (meta.upgradeBelowFloor ? normalizeQualityFloor(meta.qualityFloor) : '')
    const available = [
      ...(Array.isArray(meta.qualitys) ? meta.qualitys : []),
      ...(Array.isArray(meta.types) ? meta.types.map(t => t?.type || t).filter(Boolean) : []),
    ]

    const nextQuality = getNextLowerQuality(
      quality,
      available,
      floor,
    )

    // 「不降档」：不自动改档，但弹出确认是否降到下一档（避免重试死循环）
    if (policy === 'none') {
      if (nextQuality) {
        const msg = finalError?.code === 'FAKE_LOSSLESS'
          ? (finalError.message || formatMissingQualityError(preferred, '', reason))
          : formatMissingQualityError(preferred, '', reason)
        markAwaitConfirm(task, meta, quality, nextQuality, msg)
        return
      }
      markError(task.id, formatMissingQualityError(preferred, '', reason), meta)
      return
    }

    if (nextQuality) {
      const latestMeta = parseTaskMeta(getDB().prepare('SELECT meta FROM download_tasks WHERE id = ?').get(task.id) || {})
      const shouldCascade = policy === 'cascade'
        || policy === 'floor'
        || meta.autoCascade
        || latestMeta.autoCascade
      if (shouldCascade) {
        applyQualityDowngrade({ ...task, quality, meta: JSON.stringify(meta) }, nextQuality, {
          autoCascade: policy !== 'floor',
          reason,
        })
        return
      }
      markAwaitConfirm(task, meta, quality, nextQuality, reason)
      return
    }

    if (policy === 'floor' || policy === 'cascade') {
      markError(task.id, formatMissingQualityError(preferred, floor, reason), meta)
      return
    }
    markError(task.id, reason, meta)
  } catch (e) {
    if (e?.code === 'SOURCE_POLICY_DISABLED' || isSourcePolicyRevoked()) {
      handleSourceDisabledRevocation()
      return
    }
    if (e.name === 'AbortError' || abort?.signal?.aborted || downloadQueueShuttingDown) return
    markError(task.id, e.message || '下载失败', meta)
  } finally {
    // 最终兜底：只要未完成落盘且已触发在线源禁用撤权，确保绝不绕过统一清理与标错
    if (!taskCompleted && isSourcePolicyRevoked() && !sourceDisabledHandled) {
      handleSourceDisabledRevocation()
    }
  }
}

/** 仅限单测进程内受控执行单个下载任务（带 activeDownloads 生命周期注册与释放） */
export async function runDownloadTaskForTest(task, settings, abort = new AbortController(), testHooks = null) {
  activeDownloads.set(task.id, { abort, userId: task.user_id || null, revokedBySourcePolicy: false })
  try {
    return await downloadTask(task, settings || taskSettings(task), abort, testHooks)
  } finally {
    activeDownloads.delete(task.id)
  }
}

async function writeMetaIfNeeded(task, meta, filePath, ext, settings, abort = null) {
  const aborted = () => downloadQueueShuttingDown || Boolean(abort?.signal?.aborted)
  if (aborted()) return
  const on = (key) => settings[key] === 'true' || settings[key] === true
  const wantEmbedPic = on('download.isEmbedPic')
  const wantEmbedLyric = on('download.isEmbedLyric')
  const wantLrcFile = on('download.isDownloadLrc')
  const canEmbed = ['.mp3', '.flac', '.wav', '.ape'].includes(ext) || canWriteM4aExt(ext)
  const artist = joinArtists(task.singer || meta.albumArtist || '')
  const albumHint = task.album || meta.album || ''
  // 有歌名/歌手时始终写入基础标签，避免文件名落成 Unknown 且内置标签空白
  const wantBasicTags = canEmbed && Boolean(task.name || artist || albumHint)

  if (!wantBasicTags && !wantEmbedPic && !wantEmbedLyric && !wantLrcFile) {
    return
  }

  const source = meta.source || task.source
  const musicInfo = buildMusicInfoFromTask(task, meta)

  let picBuf = null
  if (wantEmbedPic && canEmbed) {
    try {
      picBuf = await fetchTrackCover({
        source,
        musicInfo,
        meta,
        task,
        asBuffer: true,
        useOtherSource: true,
        userId: task.user_id,
      })
    } catch (e) {
      console.warn('获取封面失败:', task.name, e.message)
    }
    if (aborted()) return
  }

  let lrcResult = null
  if (wantEmbedLyric || wantLrcFile) {
    try {
      const wantWord = String(settings['download.lyricStyle'] || 'line').toLowerCase() === 'word'
      lrcResult = await fetchTrackLyric({
        source,
        songId: meta.songmid || meta.hash || meta.songId || meta.copyrightId
          || musicInfo.songmid || musicInfo.hash || musicInfo.songId,
        musicInfo,
        meta,
        task,
        settings,
        useOtherSource: true,
        preferWords: wantWord,
        userId: task.user_id,
      })
    } catch (e) {
      console.warn('获取歌词失败:', task.name, e.message)
    }
    if (aborted()) return
  }

  if (wantBasicTags || (canEmbed && (wantEmbedPic || wantEmbedLyric))) {
    let albumArtist = joinArtists(task.albumArtist || meta.albumArtist || task.singer || '')
    let album = albumHint
    let year = ''
    let genre = ''
    let comment = ''
    try {
      const enriched = await resolveDownloadEmbedMeta(task, meta)
      if (aborted()) return
      albumArtist = enriched.albumArtist || albumArtist
      album = enriched.album || album
      year = enriched.year || ''
      genre = enriched.genre || ''
      comment = enriched.comment || ''
      if (year && !String(task.year || '').trim()) task.year = year
      if (genre && !String(task.genre || '').trim()) task.genre = genre
      if (comment && !String(task.comment || '').trim()) task.comment = comment
      if (album && !String(task.album || '').trim()) task.album = album
      if (albumArtist && !String(task.albumArtist || '').trim()) task.albumArtist = albumArtist
    } catch (e) {
      console.warn('补全专辑标签失败:', task.name, e.message)
    }

    if (aborted()) return
    const metaData = {
      title: task.name || '',
      artist,
      albumArtist,
      album,
    }
    if (year) metaData.year = year
    if (genre) metaData.genre = genre
    if (comment) metaData.comment = comment
    if (wantEmbedPic && picBuf) metaData.pic = picBuf
    if (wantEmbedLyric && (lrcResult?.lyric || lrcResult?.ylyric)) {
      const embedded = buildEmbedLyrics(lrcResult, settings)
      if (embedded) metaData.lyric = embedded
    }
    try {
      // 不在此写 .lrc：是否落盘歌词文件只看 download.isDownloadLrc
      await writeMeta(filePath, ext, metaData, { writeExternalLrc: false })
    } catch (e) {
      console.error('写入内嵌标签失败:', task.name, e.message)
    }
    if (aborted()) return
  }

  // 开启「下载歌词文件」时，在下载目录写入同名 .lrc（与音频格式无关）
  if (wantLrcFile && (lrcResult?.lyric || lrcResult?.ylyric)) {
    if (aborted()) return
    try {
      await saveLrcFile(filePath, lrcResult, settings)
    } catch (e) {
      console.error('保存歌词文件失败:', task.name, e.message)
    }
  }
}

async function saveLrcFile(filePath, lrcResult, settings) {
  const on = (key) => settings[key] === 'true' || settings[key] === true
  const lrcPath = filePath.replace(/\.[^.]+$/, '.lrc')

  // 与内嵌共用：歌词样式（逐行/逐词）+ 翻译/罗马音开关
  const content = buildEmbedLyrics(lrcResult, {
    ...settings,
    'download.isEmbedLyricT': on('download.isDownloadTLrc') ? 'true' : 'false',
    'download.isEmbedLyricR': on('download.isDownloadRLrc') ? 'true' : 'false',
  })

  if (!content) return

  const encoding = settings['download.lrcFormat'] === 'gbk' ? 'gbk' : 'utf-8'
  if (encoding === 'gbk') {
    const iconv = await import('iconv-lite')
    fs.writeFileSync(lrcPath, iconv.default.encode(content, 'gbk'))
  } else {
    fs.writeFileSync(lrcPath, content, 'utf-8')
  }
}

function guessExt(url, quality) {
  const q = String(quality || '').toLowerCase()
  const u = String(url || '').toLowerCase()
  // 杜比全景声等为 M4A/AAC，不能当成 FLAC
  if (isM4aQuality(q)) return '.m4a'
  if (isLosslessQuality(quality)) return '.flac'
  if (u.includes('.flac') || q.includes('flac')) return '.flac'
  if (u.includes('.wav')) return '.wav'
  if (u.includes('.ape')) return '.ape'
  if (u.includes('.ogg') || u.includes('.opus')) return '.ogg'
  if (u.includes('.m4a') || u.includes('.mp4') || q.includes('m4a')) return '.m4a'
  if (u.includes('.aac') || q === 'aac') return '.m4a'
  return '.mp3'
}

/** 按文件头纠正落盘扩展名（如 atmos 误标 .flac / AAC 误标 .mp3） */
function alignDownloadExtWithContainer(stagedPath, filePath, currentExt) {
  const kind = detectAudioContainer(stagedPath)
  const realExt = extForAudioContainer(kind)
  if (!realExt || !currentExt || realExt === currentExt) {
    return { stagedPath, filePath, ext: currentExt }
  }
  const nextStaged = stagedPath.replace(/\.[^.]+$/i, realExt)
  const nextFile = filePath.replace(/\.[^.]+$/i, realExt)
  if (nextStaged !== stagedPath && fs.existsSync(stagedPath)) {
    if (fs.existsSync(nextStaged)) safeUnlink(nextStaged)
    fs.renameSync(stagedPath, nextStaged)
  }
  return { stagedPath: nextStaged, filePath: nextFile, ext: realExt }
}

function buildFileName(template, task, ext) {
  return resolveTaskFileBaseName(task, { 'download.fileName': template }) + ext
}

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'untitled'
}
