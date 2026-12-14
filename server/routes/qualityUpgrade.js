import path from 'path'
import { Router } from 'express'
import { isAllowedMediaPath, getMusicPathsForUser, getDownloadSavePath } from '../utils/filePaths.js'
import { getAllCachedTracks } from '../utils/libraryCache.js'
import { hasActiveSource } from '../sourceManager.js'
import { createSourceDisabledError, getStoredActiveSourceIds, isUserSourceDisabled } from '../utils/activeSources.js'
import { isPlaceholderName } from '../utils/filenameParse.js'
import {
  scanLossyLibraryTracks,
  matchQualityUpgradeTracks,
  buildUpgradeDownloadTasks,
  getUpgradeTargetSourceSupport,
  inspectUpgradeTagFilenameConflict,
  isArtistConsistentForUpgrade,
  QUALITY_UPGRADE_PLAYLIST_ID,
} from '../utils/libraryQualityUpgrade.js'
import {
  createPlaylistDownloadJob,
  findActiveJobForPlaylist,
  cancelPlaylistDownloadJob,
} from '../utils/playlistDownloadJob.js'
import {
  isDownloadAllowedForUser,
  downloadForbiddenPayload,
} from '../utils/downloadPermission.js'
import { requireOnlineDownloadCapability } from '../plugin/guards.js'

export const qualityUpgradeRouter = Router()

qualityUpgradeRouter.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  if (!isDownloadAllowedForUser(req.user)) {
    return res.status(403).json(downloadForbiddenPayload())
  }
  return next()
})
qualityUpgradeRouter.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  return requireOnlineDownloadCapability()(req, res, next)
})

/** 保留原文件时的归档子目录（位于下载目录下） */
const ORIGINAL_ARCHIVE_SUBDIR = 'lemon-originals'

function getKeepOriginalDir(userId) {
  try {
    const root = getDownloadSavePath(userId)
    return root ? path.join(root, ORIGINAL_ARCHIVE_SUBDIR) : ''
  } catch {
    return ''
  }
}

function noSourcePayload() {
  return {
    error: '请先在设置中激活至少一个音源',
    code: 'NO_ACTIVE_SOURCE',
  }
}

/**
 * GET /api/library/quality-upgrade/options
 * 格式筛选项 + 目标音质在激活音源中的声明支持
 */
qualityUpgradeRouter.get('/options', (req, res) => {
  try {
    const data = getUpgradeTargetSourceSupport(req.user?.id)
    res.json({ ok: true, data: { ...data, keepOriginalDir: getKeepOriginalDir(req.user?.id) } })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取失败' })
  }
})

/**
 * POST /api/library/quality-upgrade/scan
 * 本地扫描有损文件（不访问在线接口）
 */
qualityUpgradeRouter.post('/scan', (req, res) => {
  try {
    const userId = req.user?.id
    const preferredQuality = String(req.body?.preferredQuality || 'flac').trim() || 'flac'
    const formatFilter = String(req.body?.formatFilter || 'all').trim() || 'all'
    const limit = Number(req.body?.limit) || 2000
    const data = scanLossyLibraryTracks(userId, { preferredQuality, formatFilter, limit })
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message || '扫描失败' })
  }
})

/**
 * POST /api/library/quality-upgrade/match
 * 将本地曲目匹配到可升级的在线条目（分块调用，避免一次压垮音源）
 */
qualityUpgradeRouter.post('/match', async (req, res) => {
  try {
    const userId = req.user?.id
    if (isUserSourceDisabled(userId)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    if (!hasActiveSource(getStoredActiveSourceIds(userId))) {
      return res.status(400).json(noSourcePayload())
    }

    const preferredQuality = String(req.body?.preferredQuality || 'flac').trim() || 'flac'
    const exactQuality = req.body?.exactQuality !== false
    const rawTracks = Array.isArray(req.body?.tracks) ? req.body.tracks : []
    if (!rawTracks.length) return res.status(400).json({ error: '没有待匹配曲目' })
    if (rawTracks.length > 40) return res.status(400).json({ error: '单次最多匹配 40 首' })

    const tracks = []
    for (const t of rawTracks) {
      const filePath = String(t?.filePath || '').trim()
      if (!filePath || !isAllowedMediaPath(filePath, { userId })) continue
      tracks.push({
        filePath,
        title: String(t?.title || t?.name || '').trim(),
        artist: String(t?.artist || t?.singer || '').trim(),
        localQuality: String(t?.localQuality || '').trim(),
        localLabel: String(t?.localLabel || '').trim(),
      })
    }
    if (!tracks.length) return res.status(400).json({ error: '没有有效的本地文件路径' })

    const result = await matchQualityUpgradeTracks({
      tracks,
      preferredQuality,
      userId,
      concurrency: 2,
      exactQuality,
    })
    res.json({ ok: true, data: result })
  } catch (e) {
    if (e?.code === 'NO_ACTIVE_SOURCE') {
      return res.status(400).json(noSourcePayload())
    }
    res.status(500).json({ error: e.message || '匹配失败' })
  }
})

/**
 * POST /api/library/quality-upgrade/start
 * 用已匹配结果创建循序下载任务（默认覆盖原文件，keepOriginal=true 时归档原文件）
 */
qualityUpgradeRouter.post('/start', (req, res) => {
  try {
    const userId = req.user?.id
    if (isUserSourceDisabled(userId)) {
      const err = createSourceDisabledError()
      return res.status(403).json({ error: err.message, code: err.code })
    }
    if (!hasActiveSource(getStoredActiveSourceIds(userId))) {
      return res.status(400).json(noSourcePayload())
    }

    const preferredQuality = String(req.body?.preferredQuality || 'flac').trim() || 'flac'
    const strategy = String(req.body?.strategy || 'none').trim() || 'none'
    const floorQuality = String(req.body?.floorQuality || '').trim()
    const batchSize = req.body?.batchSize
    const intervalHours = req.body?.intervalHours
    const keepOriginal = req.body?.keepOriginal === true
    if (keepOriginal && !getKeepOriginalDir(userId)) {
      return res.status(400).json({ error: '未配置下载目录，无法保留原文件' })
    }
    const matched = Array.isArray(req.body?.matched) ? req.body.matched : []
    if (!matched.length) return res.status(400).json({ error: '没有可升级的匹配结果' })
    if (matched.length > 2000) return res.status(400).json({ error: '单次最多 2000 首' })

    const cachedByPath = new Map(
      (getAllCachedTracks(getMusicPathsForUser(userId)) || [])
        .map((t) => [path.resolve(String(t.filePath || '')), t]),
    )
    const safeMatched = []
    const skipped = []
    for (const row of matched) {
      const filePath = String(row?.filePath || '').trim()
      if (!filePath || !isAllowedMediaPath(filePath, { allowMissing: true, userId })) {
        skipped.push({
          filePath,
          code: 'INVALID_PATH',
          reason: '文件路径无效或不在允许的音乐库目录内',
        })
        continue
      }
      if (!row?.onlineItem && !(row?.songId || row?.id)) {
        skipped.push({
          filePath,
          code: 'INVALID_ONLINE_ITEM',
          reason: '缺少有效的在线候选信息',
        })
        continue
      }

      // 二次复验错标冲突与候选歌手一致性，防绕过 /match 直接下发 replacePath 覆盖
      const cached = cachedByPath.get(path.resolve(filePath)) || null
      const localTitle = String(cached?.title || row?.title || row?.name || '').trim()
      const localArtist = String(cached?.artist || row?.artist || row?.singer || '').trim()
      const localFileName = path.basename(filePath)

      const guard = inspectUpgradeTagFilenameConflict({
        filePath,
        fileName: localFileName,
        title: localTitle,
        artist: localArtist,
      })
      if (guard.blocked) {
        skipped.push({
          filePath,
          title: localTitle,
          artist: localArtist,
          code: guard.code || 'TAG_FILENAME_CONFLICT',
          reason: guard.reason || '标签与文件名冲突，疑似错标，已拦截升级',
        })
        continue
      }

      const effectiveLocalArtist = guard.effectiveArtist || (isPlaceholderName(localArtist) ? '' : localArtist)
      const onlineSinger = String(row?.onlineItem?.singer || row?.onlineItem?.artist || row?.singer || '').trim()
      if (effectiveLocalArtist && !isArtistConsistentForUpgrade(effectiveLocalArtist, onlineSinger)) {
        skipped.push({
          filePath,
          title: localTitle,
          artist: effectiveLocalArtist,
          code: 'ARTIST_MISMATCH',
          reason: `在线候选歌手「${onlineSinger || '未知'}」与本地歌手「${effectiveLocalArtist}」不一致，已拦截防串歌`,
        })
        continue
      }

      safeMatched.push({
        ...row,
        filePath,
        title: guard.effectiveTitle || row.title,
        artist: effectiveLocalArtist || row.artist,
      })
    }
    if (!safeMatched.length) {
      const firstBlocked = skipped.find((s) => s.code === 'TAG_FILENAME_CONFLICT' || s.code === 'ARTIST_MISMATCH')
      if (firstBlocked) {
        return res.status(400).json({
          error: firstBlocked.reason,
          code: firstBlocked.code,
          skipped,
        })
      }
      return res.status(400).json({ error: '匹配结果无效或路径不在音乐库内', skipped })
    }

    const existing = findActiveJobForPlaylist(userId, QUALITY_UPGRADE_PLAYLIST_ID)
    if (existing) {
      return res.status(409).json({
        error: '已有进行中的音质升级循序任务，请先取消或等待完成',
        code: 'JOB_EXISTS',
        job: existing,
      })
    }

    const tasks = buildUpgradeDownloadTasks(safeMatched, {
      preferredQuality,
      strategy,
      floorQuality,
      keepOriginal,
    })
    if (!tasks.length) return res.status(400).json({ error: '未能生成下载任务' })

    const job = createPlaylistDownloadJob(userId, {
      playlistId: QUALITY_UPGRADE_PLAYLIST_ID,
      playlistName: '音质升级',
      batchSize,
      intervalHours,
      saveListFolder: false,
      preferredQuality,
      strategy,
      floorQuality,
      tasks,
    })

    res.json({
      ok: true,
      job,
      matchedCount: tasks.length,
      skippedCount: skipped.length,
      ...(skipped.length ? { skipped } : {}),
      dirs: getMusicPathsForUser(userId)?.length || 0,
    })
  } catch (e) {
    if (e?.code === 'JOB_EXISTS') {
      return res.status(409).json({ error: e.message, code: e.code, job: e.job })
    }
    res.status(400).json({ error: e.message || '创建失败' })
  }
})

qualityUpgradeRouter.get('/active-job', (req, res) => {
  try {
    const job = findActiveJobForPlaylist(req.user.id, QUALITY_UPGRADE_PLAYLIST_ID)
    res.json({ job })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

qualityUpgradeRouter.post('/cancel', (req, res) => {
  try {
    const job = findActiveJobForPlaylist(req.user.id, QUALITY_UPGRADE_PLAYLIST_ID)
    if (!job) return res.json({ ok: true, job: null })
    const cancelled = cancelPlaylistDownloadJob(req.user.id, job.id)
    res.json({ ok: true, job: cancelled })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})
