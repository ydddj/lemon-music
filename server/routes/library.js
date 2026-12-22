import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { getPinyinInitial } from '../shared/pinyinInitial.js'
import { requireAdmin } from '../middleware/auth.js'
import {
  getMusicPaths,
  getMusicPathsForUser,
  getAllMusicScanRoots,
  isAllowedMediaPath,
  isPathUnderMusicDirs,
  addMusicPath,
  addPersonalMusicPath,
  resolveReal,
  getDownloadSavePath,
  getEffectivePathsMode,
  getUserAccessibleRoots,
  getDeletableMediaRoots,
  isProtectedDeletePath,
  isPathUnderRootEntries,
  mapToContainerPath,
} from '../utils/filePaths.js'
import { AUDIO_EXTS, listAudioFiles, listAudioFilesAsync } from '../utils/audioScan.js'
import {
  getAllCachedTracks,
  syncLibraryIndexAsync,
  scanBatchAndCache,
  removeCachePaths,
  renameCachePath,
  upsertCacheEntry,
  queryCachedTracks,
  queryArtists,
  queryArtistStatsByNames,
  queryAlbums,
  queryGenres,
  queryTracksByPaths,
  countCachedTracks,
  getMoodAnalyzeStats,
  queryMoodMapPoints,
  queryMoodTracksInRegion,
  getTrackById,
  matchOnlineSongsInLibrary,
  getLibraryCacheVersionKey,
} from '../utils/libraryCache.js'
import { inspectFakeFlacFileAsync } from '../utils/audioFormat.js'
import { parseFilename } from '../utils/filenameParse.js'
import {
  getLibraryScanStatus,
  startLibraryScanJob,
} from '../utils/libraryScanJob.js'
import { getLibraryIndexState, bumpLibraryIndexRevision } from '../utils/libraryIndexState.js'
import {
  getMoodAnalyzeStatus,
  startMoodAnalyzeJob,
  stopMoodAnalyzeJob,
} from '../utils/moodAnalyzeJob.js'
import { getActiveMoodAlgoVersion } from '../utils/moodAnalyze.js'
import {
  probeEssentiaAi,
  getMoodModelsStatus,
} from '../utils/moodAiEssentia.js'
import {
  runMoodAiPrepareWizard,
  getMoodAiInstallStatus,
  getMoodAiSetupSnapshot,
} from '../utils/moodAiInstall.js'
import {
  getLibraryScanSettings,
  setLibraryScanSettings,
  resolveScanDirs,
  isPartialScan,
} from '../utils/libraryScanSettings.js'
import { restartLibraryAutoWatch } from '../utils/libraryAutoWatch.js'
import { splitArtists } from '../utils/artistTag.js'
import {
  notifyLibraryRemoved,
  notifyLibraryChanged,
  notifyLibraryUserDataChanged,
} from '../utils/libraryNotify.js'
import {
  getCustomPlaylists,
  setCustomPlaylists,
  getLibraryUserData,
  parseSafeUserDataRevision,
  setLibraryUserData,
  updateLibraryUserDataWithOptimisticLock,
} from '../utils/libraryUserData.js'
import {
  getArtistMetaFromIndex,
  enqueueArtistMetaIndex,
} from '../utils/artistMetaIndex.js'
import {
  mostPlayedSongs,
  mostPlayedAlbums,
  mostPlayedArtists,
  recentSongs,
  recentArtists,
  listAlbums,
} from '../utils/subsonicCatalog.js'
import {
  isSameSongIdentity,
  dedupeSameSongs,
  findSameSongIndex,
  songDupKey,
} from '../utils/sameSong.js'

export const libraryRouter = Router()

/** 读取音乐库曲目：默认分页；?all=1 仍返回全量（兼容整理等内部用途，前端勿用） */
libraryRouter.get('/tracks', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    const wantAll = String(req.query.all || '') === '1'
    if (wantAll) {
      const data = getAllCachedTracks(userDirs)
      return res.json({ ok: true, data, total: data.length })
    }
    const result = queryCachedTracks({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q,
      sort: req.query.sort,
      artist: req.query.artist,
      album: req.query.album,
      albumArtist: req.query.albumArtist,
      genre: req.query.genre,
      dirs: userDirs,
    })
    res.json({
      ok: true,
      data: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 曲库总数 */
libraryRouter.get('/tracks/count', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    res.json({ ok: true, total: countCachedTracks(userDirs) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 按稳定 trackId 取单曲 */
libraryRouter.get('/tracks/:trackId', (req, res) => {
  try {
    const trackId = String(req.params.trackId || '').trim()
    if (!trackId || trackId === 'count') {
      return res.status(400).json({ error: '无效的 trackId' })
    }
    const userDirs = getMusicPathsForUser(req.user?.id)
    const track = getTrackById(trackId, userDirs)
    if (!track) return res.status(404).json({ error: '未找到曲目', code: 'TRACK_NOT_FOUND' })
    res.json({ ok: true, data: track })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 按路径批量取曲（歌单 / 收藏解析） */
libraryRouter.post('/tracks/by-paths', (req, res) => {
  try {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : []
    if (paths.length > 2000) {
      return res.status(400).json({ error: '单次最多 2000 条路径' })
    }
    const userDirs = getMusicPathsForUser(req.user?.id)
    const data = queryTracksByPaths(paths, { limit: paths.length || 500 })
      .filter((t) => isPathUnderMusicDirs(t.filePath || t.localPath, userDirs))
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 歌手聚合分页 */
libraryRouter.get('/artists', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    const result = queryArtists({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q,
      sort: req.query.sort,
      initial: req.query.initial,
      dirs: userDirs,
    })
    res.json({
      ok: true,
      data: result.items,
      total: result.total,
      totalAll: result.totalAll,
      initialCounts: result.initialCounts,
      page: result.page,
      limit: result.limit,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 按歌手名批量取本地曲数（一次扫库） */
libraryRouter.get('/artists/stats', (req, res) => {
  try {
    const raw = String(req.query.names || req.query.name || '').trim()
    const names = raw
      ? raw.split(/[,|]/).map((s) => s.trim()).filter(Boolean).slice(0, 80)
      : []
    if (!names.length) return res.status(400).json({ error: '缺少歌手名' })
    const userDirs = getMusicPathsForUser(req.user?.id)
    const data = queryArtistStatsByNames(names, { dirs: userDirs })
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 按艺人名补全简介 / 头像（网络音源，供音乐库歌手页） */
libraryRouter.get('/artist-info', async (req, res) => {
  try {
    const name = String(req.query.name || req.query.artist || '').trim()
    if (!name) return res.status(400).json({ error: '缺少歌手名' })
    const { lookupArtistBioByName } = await import('../utils/artistBio.js')
    const info = await lookupArtistBioByName(req.user?.id, name)
    res.json({
      ok: true,
      data: info || { name, desc: '', img: '' },
    })
  } catch (e) {
    res.status(500).json({ error: e.message || '获取歌手简介失败' })
  }
})

/**
 * 收藏艺人元数据索引（只读）：专辑数 / 头像。
 * 缺项可 ?ensure=1 后台补齐，响应仍只返回当前索引快照。
 */
libraryRouter.get('/artist-meta', (req, res) => {
  try {
    const raw = String(req.query.names || req.query.name || '').trim()
    const names = raw
      ? raw.split(/[,|]/).map((s) => s.trim()).filter(Boolean).slice(0, 80)
      : []
    if (!names.length) return res.status(400).json({ error: '缺少歌手名' })
    const data = getArtistMetaFromIndex(names)
    const ensure = String(req.query.ensure || '') === '1' || String(req.query.ensure || '') === 'true'
    if (ensure) {
      const missing = names.filter((n) => !(Number(data[n]?.albumCount) > 0))
      if (missing.length) enqueueArtistMetaIndex(req.user?.id, missing)
    }
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取艺人索引失败' })
  }
})

/**
 * 听歌排行：播放最多的歌曲 / 专辑 / 歌手（与 Subsonic getMostPlayed* 同源）
 * query: range=all|week, limit, offset
 */
libraryRouter.get('/play-rank/songs', (req, res) => {
  try {
    const range = String(req.query.range || 'all').trim() === 'week' ? 'week' : 'all'
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = mostPlayedSongs(req.user.id, { size: limit, offset, range })
    res.json({ ok: true, data, total: data.length, range, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取听歌排行失败' })
  }
})

libraryRouter.get('/play-rank/albums', (req, res) => {
  try {
    const range = String(req.query.range || 'all').trim() === 'week' ? 'week' : 'all'
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = mostPlayedAlbums(req.user.id, { size: limit, offset, range })
    res.json({ ok: true, data, total: data.length, range, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取专辑排行失败' })
  }
})

libraryRouter.get('/play-rank/artists', (req, res) => {
  try {
    const range = String(req.query.range || 'all').trim() === 'week' ? 'week' : 'all'
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = mostPlayedArtists(req.user.id, { size: limit, offset, range })
    res.json({ ok: true, data, total: data.length, range, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取歌手排行失败' })
  }
})

/**
 * 最近播放：歌曲 / 专辑 / 歌手（与 Subsonic 同源）
 * 专辑对齐 OpenSubsonic getAlbumList2?type=recent；歌曲/歌手为自定义扩展
 */
libraryRouter.get('/play-history/songs', (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = recentSongs(req.user.id, { size: limit, offset })
    res.json({ ok: true, data, total: data.length, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取最近播放歌曲失败' })
  }
})

libraryRouter.get('/play-history/albums', (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = listAlbums(req.user.id, { type: 'recent', size: limit, offset })
    res.json({ ok: true, data, total: data.length, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取最近播放专辑失败' })
  }
})

libraryRouter.get('/play-history/artists', (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50))
    const offset = Math.max(0, Number(req.query.offset) || 0)
    const data = recentArtists(req.user.id, { size: limit, offset })
    res.json({ ok: true, data, total: data.length, offset, limit })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取最近播放歌手失败' })
  }
})

/** 主动触发：收藏艺人后把搜索歌手的专辑数/歌曲数写入索引 */
libraryRouter.post('/artist-meta/ensure', (req, res) => {
  try {
    const bodyNames = Array.isArray(req.body?.names) ? req.body.names : []
    const single = String(req.body?.name || '').trim()
    const names = [...bodyNames, single]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .slice(0, 80)
    const seed = req.body?.seed && typeof req.body.seed === 'object' ? req.body.seed : null
    const seedByName = {}
    if (seed) {
      const n = String(seed.name || single || names[0] || '').trim()
      if (n) {
        seedByName[n] = {
          name: n,
          albumCount: Number(seed.albumCount) || 0,
          songCount: Number(seed.songCount) || 0,
          img: seed.img || seed.cover || '',
          source: seed.source || '',
          artistId: seed.artistId || seed.id || '',
        }
        if (!names.includes(n)) names.push(n)
      }
    }
    if (!names.length) return res.status(400).json({ error: '缺少歌手名' })
    enqueueArtistMetaIndex(req.user?.id, names, {
      force: !!req.body?.force,
      seedByName,
    })
    res.json({ ok: true, queued: names.length })
  } catch (e) {
    res.status(500).json({ error: e.message || '入队失败' })
  }
})

/** 专辑聚合分页 */
libraryRouter.get('/albums', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    const result = queryAlbums({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q,
      sort: req.query.sort,
      artist: req.query.artist,
      album: req.query.album,
      albumArtist: req.query.albumArtist,
      dirs: userDirs,
    })
    res.json({
      ok: true,
      data: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 风格聚合分页 */
libraryRouter.get('/genres', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    const result = queryGenres({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q,
      sort: req.query.sort,
      dirs: userDirs,
    })
    res.json({
      ok: true,
      data: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 比对磁盘与缓存，返回已缓存、待扫描、已删除列表 */
libraryRouter.post('/sync', async (req, res) => {
  try {
    const userId = req.user?.id
    const dirs = resolveScanDirs(req.body?.dirs, userId)
    const partial = isPartialScan(dirs, userId)
    const result = await syncLibraryIndexAsync(dirs, { partial })
    if (result.removed.length) {
      notifyLibraryRemoved(result.removed)
    }
    res.json({
      ok: true,
      data: {
        cached: [],
        pending: [],
        removed: result.removed || [],
        cachedCount: result.cachedCount || 0,
        pendingCount: result.pending?.length || 0,
        total: result.total || 0,
      },
      scan: getLibraryScanStatus(),
      dirs,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 音乐库扫描配置：自动扫描哪些目录 */
libraryRouter.get('/scan-settings', (_req, res) => {
  try {
    res.json({ ok: true, data: getLibraryScanSettings() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

libraryRouter.put('/scan-settings', requireAdmin, (req, res) => {
  try {
    const { autoMode, autoDirs, watchEnabled, watchIntervalSec } = req.body || {}
    const data = setLibraryScanSettings({ autoMode, autoDirs, watchEnabled, watchIntervalSec })
    restartLibraryAutoWatch()
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 曲库版本：updated 0=无新文件 1=有更新。打开页面只读此接口，勿走扫盘 */
libraryRouter.get('/sync-state', (req, res) => {
  try {
    const userDirs = getMusicPathsForUser(req.user?.id)
    const state = getLibraryIndexState()
    res.json({
      ok: true,
      revision: state.revision,
      updated: state.dirty,
      dirty: state.dirty,
      trackCount: countCachedTracks(userDirs),
      scan: getLibraryScanStatus(),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 启动服务端后台扫描（关闭页面后仍会继续） */
libraryRouter.post('/scan-start', async (req, res) => {
  try {
    const force = Boolean(req.body?.force)
    const scanAll = Boolean(req.body?.scanAll)
    const userId = req.user?.id
    const userDirs = getMusicPathsForUser(userId)
    // 全库扫描仅管理员扫全部租户根；普通/专属用户只扫自己的生效路径
    const dirs = scanAll
      ? (req.user?.role === 'admin' ? getAllMusicScanRoots().filter(Boolean) : userDirs)
      : resolveScanDirs(req.body?.dirs, userId)
    const scanNow = getLibraryScanStatus()
    const state = getLibraryIndexState()
    const indexed = countCachedTracks(userDirs)
    const needsBootstrap = indexed === 0 && (dirs || []).length > 0
    if (!force && (scanNow.running || (state.dirty !== 1 && !needsBootstrap))) {
      return res.json({
        ok: true,
        skipped: true,
        data: {
          cached: [],
          pending: [],
          removed: [],
          cachedCount: indexed,
          pendingCount: 0,
          total: indexed,
        },
        scan: scanNow,
        state: { ...state, updated: state.dirty, trackCount: indexed },
        dirs,
      })
    }
    const partial = isPartialScan(dirs, userId)
    const syncResult = await syncLibraryIndexAsync(dirs, { partial })
    if (syncResult.removed.length) {
      notifyLibraryRemoved(syncResult.removed)
    }
    const scan = startLibraryScanJob({ force, syncResult, dirs })
    res.json({
      ok: true,
      data: {
        // 不再下发全量 cached/pending，避免前端持有整库
        cached: [],
        pending: [],
        removed: syncResult.removed || [],
        cachedCount: syncResult.cachedCount || 0,
        pendingCount: syncResult.pending?.length || 0,
        total: syncResult.total || 0,
      },
      scan,
      state: getLibraryIndexState(),
      dirs,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 查询后台扫描状态 */
libraryRouter.get('/scan-status', (_req, res) => {
  try {
    const state = getLibraryIndexState()
    res.json({
      ok: true,
      scan: getLibraryScanStatus(),
      revision: state.revision,
      updated: state.dirty,
      dirty: state.dirty,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 启动本地情绪分析（SensMe 风格） */
libraryRouter.post('/mood/analyze-start', requireAdmin, async (req, res) => {
  try {
    const { assertFfmpegFeatureReady } = await import('../utils/apePlay.js')
    await assertFfmpegFeatureReady('进行情绪分析')
    const force = Boolean(req.body?.force)
    const reanalyze = Boolean(req.body?.reanalyze)
    const analyzer = String(req.body?.analyzer || '').toLowerCase()
    const useEssentia = analyzer === 'essentia'
    if (useEssentia) {
      const probe = await probeEssentiaAi()
      if (!probe.ready) {
        return res.status(400).json({
          error: probe.hint || 'AI 情绪分析未就绪',
          probe,
        })
      }
    }
    const mood = startMoodAnalyzeJob({
      force: force || reanalyze,
      reanalyze,
      analyzer: useEssentia ? 'essentia' : (analyzer === 'heuristic' ? 'heuristic' : undefined),
    })
    if (mood.blocked) {
      return res.status(409).json({ error: mood.errorMsg || '曲库正在扫描', mood })
    }
    // 记住用户偏好
    if (analyzer === 'essentia' || analyzer === 'heuristic') {
      try {
        const { setUserSettings } = await import('../utils/userSettings.js')
        if (req.user?.id) setUserSettings(req.user.id, { 'mood.analyzer': analyzer })
      } catch {}
    }
    res.json({ ok: true, mood })
  } catch (e) {
    const status = /未找到 ffmpeg|尚未启用|尚未检测到 ffmpeg/i.test(String(e?.message || '')) ? 400 : 500
    res.status(status).json({ error: e.message })
  }
})

libraryRouter.post('/mood/analyze-stop', requireAdmin, (_req, res) => {
  try {
    const mood = stopMoodAnalyzeJob()
    res.json({ ok: true, mood })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

libraryRouter.get('/mood/analyze-status', (_req, res) => {
  try {
    res.json({ ok: true, mood: getMoodAnalyzeStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** AI 情绪分析状态；?probe=1 时才做 Python/Essentia 完整检测（启用时用，装包/进页默认不探测） */
libraryRouter.get('/mood/ai-status', async (req, res) => {
  try {
    const doProbe = req.query.probe === '1' || req.query.probe === 'true'
    const snapshot = await getMoodAiSetupSnapshot({ probe: doProbe })
    const { getMoodLlmPublicStatus } = await import('../utils/moodLlm.js')
    res.json({
      ok: true,
      data: {
        ...snapshot,
        models: getMoodModelsStatus(),
        analyzer: (await import('../utils/moodAnalyze.js')).getMoodAnalyzer(),
        algoVersion: getActiveMoodAlgoVersion(),
        llm: getMoodLlmPublicStatus(null),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 一键准备：便携 Python + venv + pip essentia + 模型（异步，前端轮询状态） */
libraryRouter.post('/mood/ai-prepare', requireAdmin, async (_req, res) => {
  try {
    // 异步跑向导，立刻返回当前进度；前端轮询 /mood/ai-prepare-status
    runMoodAiPrepareWizard().catch(() => {})
    res.json({ ok: true, data: getMoodAiInstallStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message || '准备失败' })
  }
})

libraryRouter.get('/mood/ai-prepare-status', (_req, res) => {
  try {
    res.json({ ok: true, data: getMoodAiInstallStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 情绪地图散点 */
libraryRouter.get('/mood-map', (req, res) => {
  try {
    const limit = Number.parseInt(req.query.limit, 10) || 5000
    const userDirs = getMusicPathsForUser(req.user?.id)
    const data = queryMoodMapPoints({ limit, dirs: userDirs })
    const stats = getMoodAnalyzeStats({ algoVersion: getActiveMoodAlgoVersion(), dirs: userDirs })
    res.json({
      ok: true,
      data: {
        ...data,
        stats,
        algoVersion: getActiveMoodAlgoVersion(),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 圈选区域查轨 */
libraryRouter.post('/mood-map/tracks', (req, res) => {
  try {
    const { bbox, polygon, limit } = req.body || {}
    if (!bbox && !(Array.isArray(polygon) && polygon.length >= 3)) {
      return res.status(400).json({ error: '请提供 bbox 或 polygon' })
    }
    const userDirs = getMusicPathsForUser(req.user?.id)
    const data = queryMoodTracksInRegion({
      bbox: bbox || null,
      polygon: Array.isArray(polygon) ? polygon : null,
      limit: Number.parseInt(limit, 10) || 500,
      dirs: userDirs,
    })
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 批量读取标签并写入缓存 */
libraryRouter.post('/scan-batch', async (req, res) => {
  try {
    const { files } = req.body
    if (!Array.isArray(files) || !files.length) {
      return res.status(400).json({ error: '请提供文件列表' })
    }
    if (files.length > 100) {
      return res.status(400).json({ error: '单次最多扫描 100 个文件' })
    }
    const userId = req.user?.id
    const allowed = files.filter((fp) => isAllowedMediaPath(fp, { userId }))
    if (!allowed.length) {
      return res.status(403).json({ error: '无权扫描这些文件' })
    }
    const data = await scanBatchAndCache(allowed)
    if (data?.length) bumpLibraryIndexRevision()
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * 查重身份：优先文件名解析的标题/歌手。
 * 内嵌标签常被批量写错（多首共用同一 title），会导致不同文件名被误判为重复。
 * 统一走 shared/songIdentity（繁简、尾部杂文、Live 等），与搜索/下载同口径。
 */
function resolveDupIdentity(track) {
  const title = String(track.parsedTitle || track.title || '').trim()
  const artist = String(track.parsedArtist || track.artist || '').trim()
  return {
    title,
    artist,
    dupKey: songDupKey(title, artist),
    displayTitle: track.parsedTitle || track.title || '',
    displayArtist: track.parsedArtist || track.artist || '',
  }
}

function fileSizeOrZero(filePath) {
  try {
    if (!filePath) return 0
    return fs.statSync(filePath).size || 0
  } catch {
    return 0
  }
}

/** 检测重复曲目（同基名歌名+歌手；繁简/杂文/Live 归组；优先文件名解析） */
libraryRouter.get('/duplicates', (req, res) => {
  try {
    // 读 library_index（音乐库 + 下载目录），不整盘扫
    const userDirs = getUserAccessibleRoots(req.user?.id)
    const tracks = getAllCachedTracks(userDirs) || []
    const groups = new Map()
    for (const t of tracks) {
      const id = resolveDupIdentity(t)
      if (!id.dupKey) continue
      if (!groups.has(id.dupKey)) groups.set(id.dupKey, [])
      groups.get(id.dupKey).push({
        filePath: t.filePath,
        fileName: t.fileName,
        title: id.displayTitle || t.title || '',
        artist: id.displayArtist || t.artist || '',
        album: t.album || '',
        duration: t.duration || 0,
        bitrate: t.bitrate || 0,
        size: Number(t.size) || fileSizeOrZero(t.filePath),
      })
    }
    const duplicates = [...groups.values()]
      .filter((g) => g.length > 1)
      .map((files) => {
        // 组标题优先展示较短的基名形态，便于识别「晴天 / 晴天 (Live)」这类组合
        const titles = files.map((f) => String(f.title || '').trim()).filter(Boolean)
        const groupTitle = titles.sort((a, b) => a.length - b.length)[0] || files[0].title
        return {
          title: groupTitle,
          artist: files[0].artist,
          count: files.length,
          files,
        }
      })
      .sort((a, b) => b.count - a.count)
    res.json({
      ok: true,
      data: {
        groupCount: duplicates.length,
        fileCount: duplicates.reduce((n, g) => n + g.count, 0),
        groups: duplicates.slice(0, 200),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 扫描小于阈值的音频（常为试听片段）；maxBytes 默认 1MB，上限 50MB */
libraryRouter.post('/scan-small-files', (req, res) => {
  try {
    const raw = Number(req.body?.maxBytes)
    const maxBytes = Math.min(
      50 * 1024 * 1024,
      Math.max(1024, Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1024 * 1024),
    )
    const userDirs = getMusicPathsForUser(req.user?.id)
    const tracks = getAllCachedTracks(userDirs) || []
    const byPath = new Map()

    for (const t of tracks) {
      const filePath = String(t.filePath || '').trim()
      if (!filePath) continue
      const size = Number(t.size) || fileSizeOrZero(filePath)
      if (size <= 0 || size > maxBytes) continue
      const resolved = path.resolve(filePath)
      byPath.set(resolved, {
        filePath: resolved,
        fileName: t.fileName || path.basename(resolved),
        title: t.title || '',
        artist: t.artist || '',
        album: t.album || '',
        duration: Number(t.duration) || 0,
        size,
      })
    }

    // 下载目录可能尚未入索引：补扫小文件
    try {
      const dl = getDownloadSavePath(req.user?.id)
      if (dl && fs.existsSync(dl) && fs.statSync(dl).isDirectory()) {
        const dlRealRoots = resolveRealRootsSync([dl])
        if (dlRealRoots.length) {
          for (const fp of listAudioFiles(dl, { allowedRealRoots: dlRealRoots })) {
            const resolved = path.resolve(fp)
            if (byPath.has(resolved)) continue
            const size = fileSizeOrZero(resolved)
            if (size <= 0 || size > maxBytes) continue
            byPath.set(resolved, {
              filePath: resolved,
              fileName: path.basename(resolved),
              title: '',
              artist: '',
              album: '',
              duration: 0,
              size,
            })
          }
        }
      }
    } catch {}

    const files = [...byPath.values()].sort((a, b) => a.size - b.size || String(a.fileName).localeCompare(String(b.fileName), 'zh-CN'))
    const truncated = files.length > 1000
    res.json({
      ok: true,
      data: {
        maxBytes,
        count: files.length,
        truncated,
        files: files.slice(0, 1000),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 允许通过 /api/library/delete-files 物理删除的合法媒体与配套歌词扩展名白名单 */
export const DELETABLE_MEDIA_EXTS = new Set([
  ...AUDIO_EXTS,
  '.opus',
  '.alac',
  '.aiff',
  '.aif',
  '.m4b',
  '.lrc',
  '.trc',
  '.srt',
  '.vtt',
  '.cue',
])

export function isDeletableMediaFilename(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  const base = path.basename(filePath.trim())
  if (!base || base.startsWith('.')) return false
  const ext = path.extname(base).toLowerCase()
  if (!ext || base.length <= ext.length) return false
  return DELETABLE_MEDIA_EXTS.has(ext)
}

function findExistingAncestorRealpath(targetPath) {
  let cur = path.dirname(path.resolve(targetPath))
  for (let i = 0; i < 64; i++) {
    try {
      if (fs.existsSync(cur)) return fs.realpathSync(cur)
    } catch {
      return null
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function resolveDeleteBoundaryError(targetPath, { isAdmin, sharedRoots }, { useReal = true } = {}) {
  if (!isAdmin && isPathUnderRootEntries(targetPath, sharedRoots, { useReal })) {
    return '仅管理员可删除全局共享音乐库或共享下载目录内的文件'
  }
  return '路径不在允许的音乐库/下载目录内'
}

/**
 * 安全物理删除单个音乐库文件（含扩展名白名单、受保护目录、共享库管理员门控、realpath 防符号链接/TOCTOU）
 * @returns {{ ok: true, deletedPaths: string[], existed: boolean } | { ok: false, error: string }}
 */
export function deleteLibraryFileSafe(filePath, { userId = null, role = null } = {}) {
  if (!filePath || typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: '无效文件路径' }
  }
  const mapped = mapToContainerPath(filePath) || filePath
  let resolved
  try {
    resolved = path.resolve(mapped)
  } catch {
    return { ok: false, error: '无效文件路径' }
  }

  if (!isDeletableMediaFilename(resolved)) {
    return { ok: false, error: '仅允许删除音频或歌词等合法媒体文件' }
  }
  if (isProtectedDeletePath(resolved)) {
    return { ok: false, error: '禁止删除受保护目录内的文件' }
  }

  const scope = getDeletableMediaRoots({ userId, role })
  const { roots, isAdmin, sharedRoots } = scope

  // 探测物理目标：优先 mapped 路径，若不存在再试原始输入路径；使用 lstat 识别符号链接
  let candidate = resolved
  let lstat = null
  try {
    lstat = fs.lstatSync(candidate)
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return { ok: false, error: e?.message || '无法读取文件状态' }
    }
    try {
      const alt = path.resolve(filePath)
      if (alt !== candidate) {
        const altStat = fs.lstatSync(alt)
        candidate = alt
        lstat = altStat
      }
    } catch (altErr) {
      if (altErr?.code && altErr.code !== 'ENOENT') {
        return { ok: false, error: altErr?.message || '无法读取文件状态' }
      }
    }
  }

  if (lstat) {
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: '禁止通过此接口删除符号链接' }
    }
    if (!lstat.isFile()) {
      return { ok: false, error: '目标不是普通文件' }
    }

    let realPath
    try {
      realPath = fs.realpathSync(candidate)
    } catch (e) {
      return { ok: false, error: e?.message || '无法解析文件真实路径' }
    }

    if (!isDeletableMediaFilename(realPath)) {
      return { ok: false, error: '仅允许删除音频或歌词等合法媒体文件' }
    }
    if (isProtectedDeletePath(realPath)) {
      return { ok: false, error: '禁止删除受保护目录内的文件' }
    }
    if (!isPathUnderRootEntries(realPath, roots, { useReal: true })) {
      return {
        ok: false,
        error: resolveDeleteBoundaryError(realPath, { isAdmin, sharedRoots }, { useReal: true }),
      }
    }

    // 物理删除前再次确认真实目标仍为普通文件且非符号链接，缩小 TOCTOU 窗口
    let finalStat
    try {
      finalStat = fs.lstatSync(realPath)
    } catch (e) {
      if (e?.code === 'ENOENT') {
        return { ok: true, deletedPaths: [...new Set([resolved, realPath])], existed: false }
      }
      return { ok: false, error: e?.message || '删除前校验失败' }
    }
    if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
      return { ok: false, error: '禁止通过此接口删除符号链接或非普通文件' }
    }

    fs.unlinkSync(realPath)
    return {
      ok: true,
      deletedPaths: [...new Set([resolved, realPath])],
      existed: true,
    }
  }

  // allowMissing（幽灵缓存清理）：仅允许对合法允许根目录内（且现有祖先目录未借符号链接逃逸）的合法媒体路径清缓存
  const inAllowedPrefix = isPathUnderRootEntries(resolved, roots, { useReal: true })
    || isPathUnderRootEntries(resolved, roots, { useReal: false })
  if (!inAllowedPrefix) {
    const inSharedPrefix = isPathUnderRootEntries(resolved, sharedRoots, { useReal: true })
      || isPathUnderRootEntries(resolved, sharedRoots, { useReal: false })
    return {
      ok: false,
      error: (!isAdmin && inSharedPrefix)
        ? '仅管理员可删除全局共享音乐库或共享下载目录内的文件'
        : '路径不在允许的音乐库/下载目录内',
    }
  }

  const existingAncestor = findExistingAncestorRealpath(resolved)
  if (!existingAncestor || isProtectedDeletePath(existingAncestor) || !isPathUnderRootEntries(existingAncestor, roots, { useReal: true })) {
    return { ok: false, error: '路径不在允许的音乐库/下载目录内' }
  }

  return { ok: true, deletedPaths: [resolved], existed: false }
}

/** 物理删除音乐库内文件（严格白名单 + 共享库管理员门控 + realpath 防逃逸） */
libraryRouter.post('/delete-files', (req, res) => {
  try {
    const raw = req.body?.filePaths ?? req.body?.paths ?? req.body?.filePath
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : [])
    const filePaths = [...new Set(list.map((p) => String(p || '').trim()).filter(Boolean))]
    if (!filePaths.length) return res.status(400).json({ error: '请指定要删除的文件' })

    const deleted = []
    const cacheCleanPaths = new Set()
    const failed = []
    for (const filePath of filePaths) {
      try {
        const result = deleteLibraryFileSafe(filePath, {
          userId: req.user?.id,
          role: req.user?.role,
        })
        if (!result.ok) {
          failed.push({ filePath, error: result.error })
          continue
        }
        const primary = result.deletedPaths[0]
        deleted.push(primary)
        for (const p of result.deletedPaths) cacheCleanPaths.add(p)
      } catch (e) {
        failed.push({ filePath, error: e.message || '删除失败' })
      }
    }

    if (cacheCleanPaths.size) {
      const cleanList = [...cacheCleanPaths]
      removeCachePaths(cleanList)
      notifyLibraryRemoved(cleanList, { reason: 'manual-delete' })
    }

    res.json({
      ok: true,
      deleted: deleted.length,
      failed: failed.length,
      data: { deleted, failed },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

function resolveRealRootsSync(roots) {
  const out = []
  const seen = new Set()
  for (const root of roots || []) {
    if (!root || typeof root !== 'string' || !root.trim()) continue
    let real = ''
    try {
      real = fs.realpathSync(path.resolve(root.trim()))
    } catch {
      continue
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real
    if (!seen.has(key)) {
      seen.add(key)
      out.push(real)
    }
  }
  return out
}

function isRealPathUnderRoots(realTarget, realRoots) {
  if (!realTarget || !Array.isArray(realRoots) || !realRoots.length) return false
  const a = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  return realRoots.some((rootReal) => {
    const b = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
    const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`
    return a === b || a.startsWith(prefix)
  })
}

function collectFakeFlacScanRoots(userId = null) {
  const roots = []
  for (const p of (userId ? getMusicPathsForUser(userId) : getMusicPaths()) || []) {
    if (p) roots.push(path.resolve(p))
  }
  try {
    const dl = getDownloadSavePath(userId)
    if (dl) roots.push(path.resolve(dl))
  } catch {}
  const seen = new Set()
  const out = []
  for (const r of roots) {
    const key = r.replace(/\\/g, '/').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}

/** 扫描音乐库 / 下载目录中扩展名为 .flac、但文件头不符（或过小）的伪无损（全异步分片，避免阻塞事件循环） */
libraryRouter.post('/scan-fake-flac', async (req, res) => {
  try {
    const dirRaw = String(req.body?.dirPath || '').trim()
    let roots = collectFakeFlacScanRoots(req.user?.id)
    const allowedRealRoots = []
    const seenRealRoots = new Set()
    for (const root of roots) {
      try {
        const real = await fs.promises.realpath(root)
        const key = process.platform === 'win32' ? real.toLowerCase() : real
        if (!seenRealRoots.has(key)) {
          seenRealRoots.add(key)
          allowedRealRoots.push(real)
        }
      } catch {}
    }

    if (dirRaw) {
      const resolved = path.resolve(dirRaw)
      try {
        await fs.promises.access(resolved)
      } catch {
        return res.status(400).json({ error: `目录不存在：${dirRaw}` })
      }
      const under = roots.some((root) => {
        const a = resolved.replace(/\\/g, '/').toLowerCase()
        const b = root.replace(/\\/g, '/').toLowerCase()
        return a === b || a.startsWith(`${b}/`)
      })
      if (!under) {
        return res.status(400).json({ error: '目录不在已配置的音乐库/下载路径内' })
      }
      let dirReal = ''
      try {
        dirReal = await fs.promises.realpath(resolved)
      } catch {
        return res.status(400).json({ error: `目录不存在：${dirRaw}` })
      }
      const realUnder = allowedRealRoots.some((rootReal) => {
        const a = process.platform === 'win32' ? dirReal.toLowerCase() : dirReal
        const b = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
        const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`
        return a === b || a.startsWith(prefix)
      })
      if (!realUnder) {
        return res.status(403).json({ error: '目录真实路径超出已配置的音乐库/下载路径范围' })
      }
      roots = [resolved]
    }
    if (!roots.length) {
      return res.status(400).json({ error: '请先在设置中配置音乐库路径' })
    }

    const BATCH_SIZE = 16
    const MAX_FAKES = 500
    const yieldLoop = () => new Promise((resolve) => setImmediate(resolve))
    let scanned = 0
    const fakes = []

    for (const root of roots) {
      let exists = false
      try {
        await fs.promises.access(root)
        exists = true
      } catch {}
      if (!exists) continue
      const files = await listAudioFilesAsync(root, { allowedRealRoots })
      const flacFiles = files.filter((fp) => path.extname(fp).toLowerCase() === '.flac')

      for (let i = 0; i < flacFiles.length && fakes.length < MAX_FAKES; i += BATCH_SIZE) {
        const batch = flacFiles.slice(i, i + BATCH_SIZE)
        const inspected = await Promise.all(
          batch.map(async (fp) => ({ fp, info: await inspectFakeFlacFileAsync(fp) })),
        )
        for (const { fp, info } of inspected) {
          scanned += 1
          if (!info.fake) continue
          fakes.push({
            filePath: fp,
            fileName: path.basename(fp),
            kind: info.kind,
            size: info.size,
            reason: info.reason,
            suggestedExt: info.suggestedExt,
            issue: info.issue,
          })
          if (fakes.length >= MAX_FAKES) break
        }
        await yieldLoop()
      }
      if (fakes.length >= MAX_FAKES) break
    }

    res.json({
      ok: true,
      data: {
        scanned,
        fakeCount: fakes.length,
        truncated: fakes.length >= MAX_FAKES,
        files: fakes,
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

const AUDIO_RENAME_EXTS = new Set(['.mp3', '.flac', '.wav', '.ape', '.ogg', '.m4a', '.aac', '.wma', '.dsf', '.dff'])

function sanitizeAudioFileName(raw, fallbackExt = '.mp3') {
  let name = String(raw || '').trim()
  name = path.basename(name.replace(/\\/g, '/'))
  name = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!name) return null
  let ext = path.extname(name).toLowerCase()
  let base = ext ? name.slice(0, -ext.length) : name
  base = base.replace(/[. ]+$/g, '').trim()
  if (!base) return null
  if (!ext || !AUDIO_RENAME_EXTS.has(ext)) {
    const fb = String(fallbackExt || '.mp3').toLowerCase()
    ext = AUDIO_RENAME_EXTS.has(fb) ? fb : '.mp3'
  }
  return `${base}${ext}`.slice(0, 200)
}

/** 重命名音乐库/下载目录内的音频文件（仅改文件名，不移动目录） */
libraryRouter.post('/rename-file', (req, res) => {
  try {
    const filePath = String(req.body?.filePath || '').trim()
    const newNameRaw = String(req.body?.newName || req.body?.fileName || '').trim()
    if (!filePath) return res.status(400).json({ error: '请指定文件' })
    if (!newNameRaw) return res.status(400).json({ error: '请输入新文件名' })
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '路径不在允许的音乐库/下载目录内' })
    }

    const resolved = path.resolve(filePath)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return res.status(404).json({ error: '文件不存在' })
    }

    const oldExt = path.extname(resolved).toLowerCase() || '.mp3'
    const safeName = sanitizeAudioFileName(newNameRaw, oldExt)
    if (!safeName) return res.status(400).json({ error: '文件名无效' })

    const dir = path.dirname(resolved)
    const dest = path.resolve(dir, safeName)
    if (path.dirname(dest) !== dir) {
      return res.status(400).json({ error: '不允许改变文件所在目录' })
    }
    if (!isAllowedMediaPath(dest, { allowMissing: true, userId: req.user?.id })) {
      return res.status(403).json({ error: '目标路径不在允许的音乐库/下载目录内' })
    }

    const samePath = dest.replace(/\\/g, '/').toLowerCase() === resolved.replace(/\\/g, '/').toLowerCase()
    if (samePath) {
      return res.json({
        ok: true,
        data: {
          from: resolved,
          to: resolved,
          fileName: path.basename(resolved),
          unchanged: true,
        },
      })
    }
    if (fs.existsSync(dest)) {
      return res.status(409).json({ error: `目标已存在：${safeName}` })
    }

    fs.renameSync(resolved, dest)
    const renamedInCache = renameCachePath(resolved, dest)
    if (!renamedInCache) {
      removeCachePaths([resolved])
      try {
        const st = fs.statSync(dest)
        const parsed = parseFilename(path.basename(dest))
        upsertCacheEntry(dest, st.mtimeMs || 0, st.size || 0, {
          fileName: path.basename(dest),
          parsedTitle: parsed.title,
          parsedArtist: parsed.artist,
          title: parsed.title,
          artist: parsed.artist,
          format: path.extname(dest).replace(/^\./, '').toLowerCase(),
        })
      } catch {}
    }
    notifyLibraryRemoved([resolved], { reason: 'rename' })
    notifyLibraryChanged([dest], { reason: 'rename' })

    res.json({
      ok: true,
      data: {
        from: resolved,
        to: dest,
        fileName: path.basename(dest),
        unchanged: false,
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 读取用户库数据：歌单、收藏、最近播放
 *  ?sinceRevision=N — 若服务端 revision 未变，返回 unchanged:true（省流量）
 *  If-None-Match / ETag 同理
 */
libraryRouter.get('/user-data', (req, res) => {
  try {
    const data = getLibraryUserData(req.user.id)
    const rev = Number(data.revision) || 0
    const etag = `W/"user-data-${rev}"`
    res.setHeader('ETag', etag)
    res.setHeader('Cache-Control', 'private, no-cache')

    const sinceRaw = req.query.sinceRevision
    const since = sinceRaw !== undefined && sinceRaw !== '' ? parseSafeUserDataRevision(sinceRaw) : null
    const inm = String(req.headers['if-none-match'] || '').trim()
    if ((since !== null && since === rev) || (inm && inm === etag)) {
      if (inm && inm === etag) return res.status(304).end()
      return res.json({ ok: true, unchanged: true, revision: rev })
    }

    res.json({ ok: true, data, unchanged: false })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 保存用户库数据（可部分更新）
 *  冲突检测（任选其一）：
 *  - baseRevision：必须等于服务端当前 revision，否则 409
 *  - revision：作为「期望写入的新版本」；若 ≤ 服务端当前 revision 则 409
 *  409 响应带上服务端当前 data，便于客户端三路合并
 */
libraryRouter.put('/user-data', (req, res) => {
  try {
    const {
      playlists,
      favorites,
      favoriteAlbums,
      favoriteArtists,
      recentPlays,
      playStats,
      revision,
      baseRevision,
    } = req.body || {}
    if (playlists !== undefined && !Array.isArray(playlists)) {
      return res.status(400).json({ error: 'playlists 必须是数组' })
    }
    if (favorites !== undefined && !Array.isArray(favorites)) {
      return res.status(400).json({ error: 'favorites 必须是数组' })
    }
    if (favoriteAlbums !== undefined && !Array.isArray(favoriteAlbums)) {
      return res.status(400).json({ error: 'favoriteAlbums 必须是数组' })
    }
    if (favoriteArtists !== undefined && !Array.isArray(favoriteArtists)) {
      return res.status(400).json({ error: 'favoriteArtists 必须是数组' })
    }
    if (recentPlays !== undefined && !Array.isArray(recentPlays)) {
      return res.status(400).json({ error: 'recentPlays 必须是数组' })
    }
    if (playStats !== undefined && !Array.isArray(playStats)) {
      return res.status(400).json({ error: 'playStats 必须是数组' })
    }

    const outcome = updateLibraryUserDataWithOptimisticLock(req.user.id, {
      playlists,
      favorites,
      favoriteAlbums,
      favoriteArtists,
      recentPlays,
      playStats,
      baseRevision,
      revision,
    }, { origin: 'user' })

    if (!outcome.ok) {
      return res.status(outcome.status || 409).json({
        ok: false,
        error: outcome.error,
        code: outcome.code || 'REVISION_CONFLICT',
        serverRevision: outcome.serverRevision,
        ...(outcome.baseRevision !== undefined ? { baseRevision: outcome.baseRevision } : {}),
        ...(outcome.clientRevision !== undefined ? { clientRevision: outcome.clientRevision } : {}),
        data: outcome.data,
      })
    }

    notifyLibraryUserDataChanged(req.user.id, { revision: outcome.revision })
    res.json({ ok: true, revision: outcome.revision, data: outcome.data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

const MATCH_ONLINE_CACHE_TTL_MS = 3000
const MATCH_ONLINE_CACHE_MAX = 64
const matchOnlineRespCache = new Map()

function buildMatchOnlineCacheKey(userId, roots, songs) {
  const versionKey = getLibraryCacheVersionKey()
  const rootsKey = (roots || []).map((r) => path.resolve(String(r))).sort().join('|')
  const songsKey = songs.map((s, i) => {
    const name = String(s?.name || s?.title || '').trim()
    const singer = String(s?.singer || s?.artist || '').trim()
    const key = String(s?.key || s?.id || `${name}::${singer}::${i}`)
    return `${key}\x1f${name}\x1f${singer}`
  }).join('\x1e')
  return `${userId || ''}\x1d${versionKey}\x1d${rootsKey}\x1d${songsKey}`
}

/**
 * 在线搜索结果对照本地库：走 revision-cached 内存索引（不扫盘、无 LIMIT 截断、无全表 LIKE）。
 * body: { songs: [{ key?, id?, name, singer }] }
 * 返回: { matches: { [key]: { paths, path, count } } }
 */
libraryRouter.post('/match-online', (req, res) => {
  try {
    const raw = Array.isArray(req.body?.songs) ? req.body.songs : []
    const songs = raw.slice(0, 120)
    if (!songs.length) {
      return res.json({ ok: true, matches: {}, checked: 0 })
    }
    const userId = req.user?.id || null
    const roots = getUserAccessibleRoots(userId)
    if (!Array.isArray(roots) || !roots.length) {
      return res.json({ ok: true, matches: {}, checked: songs.length })
    }

    const cacheKey = buildMatchOnlineCacheKey(userId, roots, songs)
    const now = Date.now()
    const cached = matchOnlineRespCache.get(cacheKey)
    if (cached && now - cached.at < MATCH_ONLINE_CACHE_TTL_MS) {
      return res.json(cached.payload)
    }

    const { matches, checked } = matchOnlineSongsInLibrary(songs, { userId, roots })
    const payload = { ok: true, matches, checked }

    if (matchOnlineRespCache.has(cacheKey)) matchOnlineRespCache.delete(cacheKey)
    matchOnlineRespCache.set(cacheKey, { at: now, payload })
    while (matchOnlineRespCache.size > MATCH_ONLINE_CACHE_MAX) {
      const oldest = matchOnlineRespCache.keys().next().value
      if (oldest === undefined) break
      matchOnlineRespCache.delete(oldest)
    }

    res.json(payload)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 同曲判定工具：供客户端校验/合并跨平台同曲 */
libraryRouter.post('/match-same-song', (req, res) => {
  try {
    const { a, b, tracks } = req.body || {}
    if (Array.isArray(tracks)) {
      const deduped = dedupeSameSongs(tracks)
      return res.json({
        ok: true,
        count: tracks.length,
        dedupedCount: deduped.length,
        tracks: deduped,
      })
    }
    if (!a || !b) {
      return res.status(400).json({ error: '请提供 a/b 两首曲目，或 tracks 数组' })
    }
    const same = isSameSongIdentity(a, b)
    res.json({
      ok: true,
      same,
      indexInA: findSameSongIndex([a], b),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 读取用户自定义歌单（兼容旧接口） */
libraryRouter.get('/playlists', (req, res) => {
  try {
    const data = getCustomPlaylists(req.user.id)
    res.json({ ok: true, data })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 保存用户自定义歌单（兼容旧接口） */
libraryRouter.put('/playlists', (req, res) => {
  try {
    const { playlists } = req.body
    if (!Array.isArray(playlists)) {
      return res.status(400).json({ error: '请提供歌单数组' })
    }
    setCustomPlaylists(req.user.id, playlists)
    notifyLibraryUserDataChanged(req.user.id)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 多歌手合辑归档目录名 */
const VARIOUS_ARTISTS_DIR = '群星 (Various Artists)'

function sanitizeArtistDirSegment(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80)
  return cleaned || '未知歌手'
}

/** 将歌手/专辑艺术家安全化为目录名；多歌手统一归档到「群星 (Various Artists)」 */
function artistToDirName(singerRaw) {
  const artists = splitArtists(singerRaw)
  if (artists.length >= 2) return VARIOUS_ARTISTS_DIR
  return sanitizeArtistDirSegment(artists[0] || '未知歌手')
}

/** 多歌手取第一位（合唱归主唱专辑） */
function primaryArtistToDirName(singerRaw) {
  const artists = splitArtists(singerRaw)
  return sanitizeArtistDirSegment(artists[0] || '未知歌手')
}

/** 专辑目录名 */
function albumToDirName(albumRaw) {
  const raw = String(albumRaw || '').trim()
  if (!raw || raw === '未知专辑') return '未知专辑'
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80)
  return cleaned || '未知专辑'
}

/**
 * 优先专辑艺术家，否则歌手；再配专辑名 → 目标/<艺术家>/<专辑>/
 * @param {'primary'|'various'} mode primary=多歌手取第一位；various=多歌手进群星（旧行为）
 */
function resolveOrganizeDestDirs(cached = {}, mode = 'primary') {
  const albumArtist = String(cached.albumArtist || '').trim()
  const singer = cached.artist || cached.singer || cached.parsedArtist || ''
  const raw = albumArtist || singer
  const artistMode = mode === 'various' ? 'various' : 'primary'
  return {
    artistDir: artistMode === 'various' ? artistToDirName(raw) : primaryArtistToDirName(raw),
    albumDir: albumToDirName(cached.album),
  }
}

function safeBaseName(fileName) {
  return String(fileName || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 200) || 'untitled'
}

/** 检查目标目录已存在的最深祖先实路径是否仍位于受控根内，防 mkdirSync 沿符号链接越界建目录 */
function isExistingAncestorWithinRoot(dirPath, rootReal) {
  let cur = path.resolve(dirPath)
  const normalizedRoot = String(rootReal || '').replace(/[\\/]+$/, '')
  if (!normalizedRoot) return false
  const rootPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
  while (cur) {
    let stat = null
    try { stat = fs.lstatSync(cur) } catch { stat = null }
    if (stat) {
      if (stat.isSymbolicLink() && !fs.existsSync(cur)) return false
      const real = resolveReal(cur).replace(/[\\/]+$/, '')
      return real === normalizedRoot || real.startsWith(rootPrefix)
    }
    const parent = path.dirname(cur)
    if (!parent || parent === cur) return false
    cur = parent
  }
  return false
}

/** 目录目标：必须落在用户可访问根（音乐库/下载）之内；禁止文件系统根与库根上层 */
function assertOrganizeTargetAllowed(targetDir, userId = null) {
  if (!targetDir || typeof targetDir !== 'string') {
    throw new Error('请填写整理的目标目录')
  }
  const resolved = path.resolve(String(targetDir).trim())
  const fsRoot = path.parse(resolved).root
  if (resolved === fsRoot) {
    throw new Error('目标目录不能是文件系统根目录')
  }
  const accessible = (userId ? getUserAccessibleRoots(userId) : getMusicPaths()).filter(Boolean)
  const matchedAccessible = accessible.filter((dir) => {
    try {
      const base = path.resolve(dir)
      return resolved === base || resolved.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`)
    } catch {
      return false
    }
  })
  if (!matchedAccessible.length) {
    throw new Error('目标目录必须位于已配置的音乐库或下载目录内')
  }
  const ancestorSafe = matchedAccessible.some((dir) => {
    try {
      const base = path.resolve(dir)
      if (!fs.existsSync(base)) {
        // 已配置的白名单根目录本身尚未创建时，仅允许目标等于该根或其纯子路径且不含已存在的符号链接
        let cur = resolved
        while (cur && cur !== base) {
          let st = null
          try { st = fs.lstatSync(cur) } catch { st = null }
          if (st?.isSymbolicLink()) return false
          const parent = path.dirname(cur)
          if (!parent || parent === cur) break
          cur = parent
        }
        return true
      }
      const baseReal = resolveReal(base).replace(/[\\/]+$/, '')
      return isExistingAncestorWithinRoot(resolved, baseReal)
    } catch {
      return false
    }
  })
  if (!ancestorSafe) {
    throw new Error('目标目录路径包含指向音乐库或下载目录外部的符号链接')
  }
  const musicDirs = (userId ? getMusicPathsForUser(userId) : getMusicPaths()).filter(Boolean)
  for (const dir of musicDirs) {
    const base = path.resolve(dir)
    // 目标是音乐库根的上层目录 → 会把全部文件视为"已在目录内"，且可能越权扫全盘
    if (base.startsWith(resolved + path.sep)) {
      throw new Error('目标目录不能是音乐库目录的上层目录')
    }
  }
  return resolved
}

/** 移动文件：同文件系统用 rename；跨文件系统(EXDEV)时退化为复制+删除 */
function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest)
  } catch (e) {
    if (e?.code === 'EXDEV') {
      fs.copyFileSync(src, dest)
      fs.unlinkSync(src)
    } else {
      throw e
    }
  }
}

/** 整理后清理空源目录：向上删除空文件夹，但不碰音乐库根 / 下载根 / 目标目录 */
function pruneEmptyDirsAfterOrganize(movedFromPaths, targetDir, userId = null) {
  const stopRoots = new Set()
  for (const p of (userId ? getMusicPathsForUser(userId) : getMusicPaths())) {
    try { if (p) stopRoots.add(resolveReal(p)) } catch {}
  }
  try {
    const dl = getDownloadSavePath(userId)
    if (dl) stopRoots.add(resolveReal(dl))
  } catch {}
  try {
    if (targetDir) stopRoots.add(resolveReal(targetDir))
  } catch {}

  const candidates = [...new Set(
    (movedFromPaths || [])
      .map((p) => {
        try { return path.dirname(path.resolve(String(p))) } catch { return '' }
      })
      .filter(Boolean),
  )].sort((a, b) => b.length - a.length)

  let removed = 0
  for (const start of candidates) {
    let dir = start
    while (dir) {
      let real = ''
      try { real = resolveReal(dir) } catch { break }
      if (!real || stopRoots.has(real)) break
      if (!isAllowedMediaPath(dir, { userId, allowMissing: true })) break
      try {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) break
        const entries = fs.readdirSync(dir)
        if (entries.length > 0) break
        fs.rmdirSync(dir)
        removed += 1
        const parent = path.dirname(dir)
        if (!parent || parent === dir) break
        dir = parent
      } catch {
        break
      }
    }
  }
  return removed
}

/** 解析整理范围，返回待整理的文件路径数组 */
function resolveOrganizeFiles(body = {}, userId = null) {
  const mode = body.scope || 'all' // all | files | dir
  const input = body.filePaths || body.files
  const userDirs = userId ? getMusicPathsForUser(userId) : getMusicPaths()

  if (mode === 'files') {
    const list = Array.isArray(input) ? input : []
    if (!list.length) throw new Error('请选择要整理的文件')
    const seen = new Set()
    const out = []
    for (const p of list) {
      if (!p) continue
      const full = path.resolve(String(p))
      if (seen.has(full)) continue
      seen.add(full)
      if (!isAllowedMediaPath(full, { userId })) continue
      if (fs.existsSync(full) && fs.statSync(full).isFile()) out.push(full)
    }
    if (!out.length) throw new Error('所选文件均不存在或不在你的音乐库路径内')
    return out
  }

  if (mode === 'dir') {
    const dir = String(body.dir || body.dirPath || '').trim()
    if (!dir) throw new Error('请选择要整理的文件夹')
    const resolvedDir = path.resolve(dir)
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new Error(`文件夹不存在：${dir}`)
    }
    if (!isPathUnderMusicDirs(resolvedDir, userDirs) && !isAllowedMediaPath(resolvedDir, { userId, allowMissing: true })) {
      throw new Error('该文件夹不在你的音乐库路径内')
    }
    const allowedRealRoots = resolveRealRootsSync(collectFakeFlacScanRoots(userId))
    let dirReal = ''
    try {
      dirReal = fs.realpathSync(resolvedDir)
    } catch {
      const err = new Error(`文件夹不存在：${dir}`)
      err.statusCode = 400
      throw err
    }
    if (!isRealPathUnderRoots(dirReal, allowedRealRoots)) {
      const err = new Error('该文件夹真实路径超出允许的音乐库或下载目录范围')
      err.statusCode = 400
      throw err
    }
    return listAudioFiles(resolvedDir, { allowedRealRoots }) // 递归列出该目录下全部音频
  }

  // all / 默认：当前用户生效音乐库
  const tracks = getAllCachedTracks(userDirs) || []
  const out = []
  const seen = new Set()
  for (const t of tracks) {
    const p = t?.filePath
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

/** 整理音乐库：迁移到 目标目录/[首字母/]专辑艺术家(或歌手)/专辑/文件 */
libraryRouter.post('/organize', async (req, res) => {
  try {
    const userId = req.user?.id
    const rawDir = req.body?.targetDir
    const targetDir = assertOrganizeTargetAllowed(rawDir, userId)

    const artistMode = String(req.body?.artistMode || '').trim() === 'various' ? 'various' : 'primary'
    const groupByInitial = req.body?.groupByInitial === true || req.body?.groupByInitial === 'true'

    const srcPaths = resolveOrganizeFiles(req.body || {}, userId)
    if (!srcPaths.length) {
      return res.status(400).json({ error: '音乐库为空，无可整理的歌曲' })
    }

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }

    // 目标根目录规范实路径（用于判断同目录跳过与防符号链接越界）
    const targetResolved = path.resolve(targetDir).replace(/[\\/]+$/, '')
    const targetReal = resolveReal(targetDir).replace(/[\\/]+$/, '')

    // 路径 → 缓存曲目（含 albumArtist/artist/album）；未命中则按文件名兜底
    const userDirs = getMusicPathsForUser(userId)
    const tracksByPath = new Map(
      (getAllCachedTracks(userDirs) || []).map((t) => [path.resolve(t.filePath || ''), t]),
    )

    const moved = []
    const failed = []
    const skipped = []

    for (const src of srcPaths) {
      if (!src || !fs.existsSync(src)) {
        skipped.push({ filePath: src, reason: '文件不存在' })
        continue
      }
      if (!isAllowedMediaPath(src, { userId })) {
        failed.push({ filePath: src, error: '路径不在允许的音乐库/下载目录内' })
        continue
      }
      const srcReal = resolveReal(src)
      if (!groupByInitial && srcReal.startsWith(targetReal + path.sep)) {
        skipped.push({ filePath: src, reason: '已在目标目录内' })
        continue
      }

      const cached = tracksByPath.get(path.resolve(src)) || {}
      const { artistDir, albumDir } = resolveOrganizeDestDirs(cached, artistMode)
      const initialDir = groupByInitial ? getPinyinInitial(artistDir) : ''
      const albumFolder = groupByInitial
        ? path.join(targetDir, initialDir, artistDir, albumDir)
        : path.join(targetDir, artistDir, albumDir)

      const resolvedAlbumFolder = path.resolve(albumFolder)
      if (!resolvedAlbumFolder.startsWith(targetResolved + path.sep)) {
        failed.push({ filePath: src, error: '目标子目录越界' })
        continue
      }

      const srcExt = path.extname(src).toLowerCase()
      const fileName = safeBaseName(path.basename(src, srcExt)) + srcExt
      let dest = path.join(albumFolder, fileName)

      // 处理文件名冲突：已在目标位置则跳过；存在同名异文件则追加序号
      if (srcReal === resolveReal(dest)) {
        skipped.push({ filePath: src, reason: '已在对应专辑目录' })
        continue
      }

      let n = 1
      while (fs.existsSync(dest) && resolveReal(dest) !== srcReal) {
        dest = path.join(albumFolder, `${safeBaseName(path.basename(src, srcExt))} (${n})${srcExt}`)
        n++
      }
      if (srcReal === resolveReal(dest)) {
        skipped.push({ filePath: src, reason: '已在对应专辑目录' })
        continue
      }

      try {
        if (!isExistingAncestorWithinRoot(albumFolder, targetReal)) {
          failed.push({ filePath: src, error: '目标路径不在允许的音乐库/下载目录内' })
          continue
        }
        fs.mkdirSync(albumFolder, { recursive: true })
        const realAlbumFolder = resolveReal(albumFolder)
        if (
          !realAlbumFolder.startsWith(targetReal + path.sep)
          || !isAllowedMediaPath(dest, { userId, allowMissing: true })
        ) {
          failed.push({ filePath: src, error: '目标路径不在允许的音乐库/下载目录内' })
          continue
        }
        moveFile(src, dest)
        moved.push({
          from: src,
          to: dest,
          artist: artistDir,
          album: albumDir,
          ...(groupByInitial ? { initial: initialDir } : {}),
        })
      } catch (e) {
        failed.push({ filePath: src, error: e.message || '迁移失败' })
      }
    }

    // 更新缓存：旧路径移除，新路径加入待扫描
    let cleanedDirs = 0
    if (moved.length) {
      removeCachePaths(moved.map((m) => m.from))
      const pending = moved
        .filter((m) => fs.existsSync(m.to))
        .map((m) => ({ filePath: m.to, mtime: 0, size: 0 }))
      if (pending.length) {
        try {
          await scanBatchAndCache(pending)
        } catch {}
        bumpLibraryIndexRevision()
      }
      // 目标目录不在已配置音乐库内时，自动加入当前用户的扫描列表
      try {
        const roots = getMusicPathsForUser(userId)
        if (!roots.some((p) => resolveReal(p) === resolveReal(targetDir))) {
          if (getEffectivePathsMode(userId) === 'personal') {
            addPersonalMusicPath(userId, targetDir)
          } else if (req.user?.role === 'admin') {
            addMusicPath(targetDir)
          }
        }
      } catch {}
      try {
        cleanedDirs = pruneEmptyDirsAfterOrganize(moved.map((m) => m.from), targetDir, userId)
      } catch {}
      notifyLibraryRemoved(moved.map((m) => m.from), { reason: 'organize' })
      notifyLibraryChanged(moved.map((m) => m.to), { reason: 'organize' })
    }

    res.json({
      ok: true,
      data: {
        targetDir,
        moved: moved.length,
        failed: failed.length,
        skipped: skipped.length,
        cleanedDirs,
        movedList: moved,
        failedList: failed,
        skippedList: skipped,
        artists: [...new Set(moved.map((m) => m.artist))].length,
        albums: [...new Set(moved.map((m) => `${m.artist}/${m.album}`))].length,
      },
    })
  } catch (e) {
    res.status(Number(e?.statusCode) || 500).json({ error: e.message })
  }
})
