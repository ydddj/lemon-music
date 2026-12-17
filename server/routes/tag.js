import { Router } from 'express'
import fs from 'fs'
import path from 'path'
import { readMeta, readMetaLite, batchWriteMeta, writeMeta, readEmbeddedCover } from '../meta.js'
import { matchByFilename, matchByArtistTitle, fetchMatchMeta, normalizeTagSource } from '../utils/tagMatch.js'
import { parseFilename, isPlaceholderName, isTruePlaceholderTitledTrack } from '../utils/filenameParse.js'
import { detectImageMime, fetchPicBuffer } from '../utils/fetchPic.js'
import {
  buildLocalCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from '../utils/coverCache.js'
import { requireAdmin } from '../middleware/auth.js'
import {
  getMusicPaths,
  getMusicPathsForUser,
  getAllMusicScanRoots,
  mapToContainerPath,
  addMusicPath,
  removeMusicPath,
  isUnderConfiguredMusicDir,
  isAllowedMediaPath,
} from '../utils/filePaths.js'
import { listAudioFiles, listAudioFilesAsync, listDirEntries, listDirEntriesAsync, probeDir, probeDirAsync } from '../utils/audioScan.js'
import { mapWithConcurrency } from '../utils/asyncPool.js'
import { notifyLibraryChanged } from '../utils/libraryNotify.js'
import {
  enrichFilesFromCache,
  readBatchFromCacheOrScan,
  getAllCachedTracks,
  refreshCacheAfterTagWrite,
  queryTagFilesFromIndex,
} from '../utils/libraryCache.js'
import { getMergedSettings } from '../utils/userSettings.js'
import { preferDownloadWordLyric } from '../utils/lyric.js'
import {
  albumHintFromFilePath,
  isMatchArtistAcceptable,
  mergeMatchMetaFillMissing,
} from '../utils/pathAlbumHint.js'
import { recordTagVolume } from '../utils/featureUsage.js'

export const tagRouter = Router()

function matchSongKey(item) {
  return `${item.source || ''}:${item.id || item.songId || item.songmid || item.hash || item.name || ''}`
}

function mergeScoredMatches(...lists) {
  const map = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const key = matchSongKey(item)
      const prev = map.get(key)
      if (!prev || (Number(item._score) || 0) > (Number(prev._score) || 0)) map.set(key, item)
    }
  }
  return [...map.values()].sort((a, b) => (Number(b._score) || 0) - (Number(a._score) || 0))
}

function keepRewriteFields(meta, fields) {
  if (!Array.isArray(fields) || !fields.length) return meta
  const set = new Set(fields)
  const out = { ...meta }
  if (!set.has('title')) delete out.title
  if (!set.has('artist')) delete out.artist
  if (!set.has('albumArtist')) delete out.albumArtist
  if (!set.has('album')) delete out.album
  if (!set.has('cover')) {
    delete out.pic
    delete out.picUrl
  }
  if (!set.has('lyric')) delete out.lyric
  if (!set.has('year')) delete out.year
  if (!set.has('genre')) delete out.genre
  if (!set.has('comment')) delete out.comment
  // 勾选了字段但平台没刮到时不要写空串，避免「整理完仍空白」且误清标签
  for (const key of ['title', 'artist', 'albumArtist', 'album', 'year', 'genre', 'comment', 'lyric']) {
    if (set.has(key) && !String(out[key] || '').trim()) delete out[key]
  }
  if (set.has('cover') && !out.pic && !out.picUrl) {
    delete out.pic
    delete out.picUrl
  }
  return out
}

function buildFileStubFromStat(fp, mtime = 0, size = 0) {
  const fileName = path.basename(fp)
  const parsed = parseFilename(fileName)
  return {
    filePath: fp,
    fileName,
    mtime,
    size,
    parsedTitle: parsed.title,
    parsedArtist: parsed.artist,
    title: parsed.title,
    artist: parsed.artist,
    albumArtist: '',
    album: '',
    year: '',
    genre: '',
    comment: '',
    hasPicture: false,
    hasLyrics: false,
    lyric: '',
    pictureBase64: '',
  }
}

async function buildFileStubsAsync(filePaths) {
  const list = Array.isArray(filePaths) ? filePaths : []
  const out = new Array(list.length)
  const BATCH = 32
  for (let i = 0; i < list.length; i += BATCH) {
    const slice = list.slice(i, i + BATCH)
    const results = await Promise.all(slice.map(async (fp) => {
      let mtime = 0
      let size = 0
      try {
        const st = await fs.promises.stat(fp)
        mtime = st.mtimeMs || 0
        size = st.size || 0
      } catch {}
      return buildFileStubFromStat(fp, mtime, size)
    }))
    for (let j = 0; j < results.length; j += 1) {
      out[i + j] = results[j]
    }
    if (i + BATCH < list.length) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  return out
}

function isRealDirUnderRoots(realDir, realRoots) {
  if (!realDir || !Array.isArray(realRoots) || !realRoots.length) return false
  const target = process.platform === 'win32' ? realDir.toLowerCase() : realDir
  for (const root of realRoots) {
    if (!root) continue
    const r = process.platform === 'win32' ? root.toLowerCase() : root
    if (target === r) return true
    const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`
    if (target.startsWith(prefix)) return true
  }
  return false
}

async function resolveAllowedMusicRealRootsAsync(userId = null) {
  const source = userId ? getMusicPathsForUser(userId) : getAllMusicScanRoots()
  const out = []
  const seen = new Set()
  for (const rawRoot of source || []) {
    if (!rawRoot || typeof rawRoot !== 'string' || !rawRoot.trim()) continue
    let resolved = ''
    try {
      const mapped = mapToContainerPath(rawRoot.trim()) || rawRoot.trim()
      resolved = path.resolve(mapped)
    } catch {
      continue
    }
    let real = ''
    try {
      real = await fs.promises.realpath(resolved)
    } catch {
      continue
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real
    if (seen.has(key)) continue
    seen.add(key)
    out.push(real)
  }
  return out
}

async function assertMusicDirAccessAsync(dirPath, userId = null) {
  const raw = String(dirPath || '').trim()
  if (!raw) {
    return { ok: false, status: 400, error: `目录不存在：${dirPath || ''}` }
  }
  const mappedDir = mapToContainerPath(raw) || raw
  try {
    await fs.promises.access(mappedDir)
  } catch {
    return { ok: false, status: 400, error: `目录不存在：${dirPath || ''}` }
  }
  if (!isUnderConfiguredMusicDir(mappedDir, userId)) {
    return { ok: false, status: 400, error: '该目录未在音乐库路径中配置，请先在设置中添加' }
  }
  let realDir = ''
  try {
    realDir = await fs.promises.realpath(mappedDir)
  } catch {
    return { ok: false, status: 400, error: `目录不存在：${dirPath || ''}` }
  }
  const allowedRealRoots = await resolveAllowedMusicRealRootsAsync(userId)
  if (!isRealDirUnderRoots(realDir, allowedRealRoots)) {
    return { ok: false, status: 403, error: '该目录真实路径超出已配置的音乐库范围，已拒绝访问' }
  }
  const probe = await probeDirAsync(mappedDir)
  if (!probe.readable) {
    return {
      ok: false,
      status: 400,
      error: `目录不可读：${dirPath}（${probe.error || '权限不足'}）。请检查音乐库路径、挂载与目录权限。`,
      probe,
    }
  }
  return { ok: true, probe, realDir, allowedRealRoots }
}

/** 并发解封面上限，避免首屏专辑墙同时砸开大量音乐文件 */
let coverExtractInFlight = 0
const COVER_EXTRACT_MAX = 2
const coverExtractWaiters = []

function acquireCoverExtract() {
  if (coverExtractInFlight < COVER_EXTRACT_MAX) {
    coverExtractInFlight += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    coverExtractWaiters.push(resolve)
  }).then(() => {
    coverExtractInFlight += 1
  })
}

function releaseCoverExtract() {
  coverExtractInFlight = Math.max(0, coverExtractInFlight - 1)
  const next = coverExtractWaiters.shift()
  if (next) next()
}

/**
 * 读取本地音频内嵌封面。
 * 缓存命中只读 CONFIG 盘（内存/cover-cache），不 stat、不打开音乐文件。
 */
tagRouter.get('/cover', async (req, res) => {
  try {
    const filePath = String(req.query.path || '').trim()
    if (!filePath || !isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }
    const cacheKey = buildLocalCoverCacheKey(filePath)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) {
      res.set('Cache-Control', 'private, max-age=604800')
      res.set('X-Cover-Cache', 'HIT')
      res.type(cached.mime || detectImageMime(cached.buffer))
      return res.send(cached.buffer)
    }

    await acquireCoverExtract()
    try {
      // 二次检查：排队期间可能已被其它请求写入
      const again = getCachedCover(cacheKey)
      if (again?.buffer?.length) {
        res.set('Cache-Control', 'private, max-age=604800')
        res.set('X-Cover-Cache', 'HIT')
        res.type(again.mime || detectImageMime(again.buffer))
        return res.send(again.buffer)
      }
      let mtimeMs = 0
      try { mtimeMs = fs.statSync(filePath).mtimeMs || 0 } catch {}
      const cover = await readEmbeddedCover(filePath)
      if (!cover?.buffer?.length) return res.status(404).end()
      const mime = cover.mime || detectImageMime(cover.buffer)
      setCachedCover(cacheKey, cover.buffer, mime, undefined, { sourceMtime: mtimeMs })
      res.set('Cache-Control', 'private, max-age=604800')
      res.set('X-Cover-Cache', 'MISS')
      res.type(mime)
      res.send(cover.buffer)
    } finally {
      releaseCoverExtract()
    }
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** @deprecated 使用 /api/paths */
tagRouter.get('/dirs', (req, res) => {
  res.json({ ok: true, data: getMusicPathsForUser(req.user?.id) })
})

tagRouter.post('/dirs', requireAdmin, (req, res) => {
  try {
    const data = addMusicPath(req.body.dirPath)
    res.json({ ok: true, data })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

tagRouter.delete('/dirs', requireAdmin, (req, res) => {
  try {
    const data = removeMusicPath(req.body.dirPath)
    res.json({ ok: true, data })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

tagRouter.post('/read', async (req, res) => {
  try {
    const { filePath } = req.body
    if (!filePath || !fs.existsSync(filePath)) return res.status(400).json({ error: '文件不存在' })
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }
    const meta = await readMeta(filePath)
    recordTagVolume(1)
    res.json({ ok: true, data: meta })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 批量读取标签（优先 library_index 缓存，未命中再扫描写入） */
tagRouter.post('/read-batch', async (req, res) => {
  try {
    const { filePaths, lite = true } = req.body
    if (!Array.isArray(filePaths) || !filePaths.length) {
      return res.status(400).json({ error: '请提供文件路径数组' })
    }
    if (filePaths.length > 100) {
      return res.status(400).json({ error: '单次最多读取 100 个文件' })
    }

    const allowedPaths = filePaths.filter((fp) => isAllowedMediaPath(fp, { userId: req.user?.id }))
    if (!allowedPaths.length) {
      return res.status(403).json({ error: '无权访问这些文件' })
    }

    if (lite) {
      const data = await readBatchFromCacheOrScan(allowedPaths)
      recordTagVolume(allowedPaths.length)
      return res.json({ ok: true, data })
    }

    const results = await mapWithConcurrency(allowedPaths, 4, async (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) {
        return { filePath, ok: false, error: '文件不存在' }
      }
      let lastErr = null
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const meta = await readMeta(filePath)
          return { filePath, ok: true, ...meta }
        } catch (e) {
          lastErr = e
          if (attempt === 0) {
            await new Promise(resolve => setTimeout(resolve, 120))
          }
        }
      }
      return { filePath, ok: false, error: lastErr?.message || '读取失败' }
    })
    recordTagVolume(allowedPaths.length)
    res.json({ ok: true, data: results })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

tagRouter.post('/write', async (req, res) => {
  try {
    const { filePath, meta } = req.body
    if (!filePath || !fs.existsSync(filePath)) return res.status(400).json({ error: '文件不存在' })
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }

    const ext = path.extname(filePath).toLowerCase()
    const writeData = { ...meta }

    if (meta.picUrl && !meta.pic) {
      const pic = await fetchPicBuffer(meta.picUrl)
      if (pic) writeData.pic = pic
    }

    await writeMeta(filePath, ext, writeData)
    await refreshCacheAfterTagWrite(filePath, writeData).catch(() => {})
    notifyLibraryChanged([filePath], { reason: 'tag-write' })
    recordTagVolume(1)
    res.json({ ok: true })
  } catch (e) {
    console.error('[tag/write]', e.message)
    res.status(500).json({ error: e.message || '标签写入失败' })
  }
})

tagRouter.post('/write-batch', async (req, res) => {
  try {
    const { files } = req.body
    if (!Array.isArray(files)) return res.status(400).json({ error: '请提供文件数组' })

    const prepared = []
    for (const f of files) {
      if (!isAllowedMediaPath(f.filePath, { userId: req.user?.id })) continue
      const meta = { ...f.meta }
      if (meta.picUrl && !meta.pic) {
        const pic = await fetchPicBuffer(meta.picUrl)
        if (pic) meta.pic = pic
      }
      prepared.push({ filePath: f.filePath, meta })
    }
    if (!prepared.length) {
      return res.status(403).json({ error: '无权访问这些文件' })
    }

    const results = await batchWriteMeta(prepared)
    const written = results.filter((row) => row?.ok).map((row) => row.filePath).filter(Boolean)
    const metaByPath = new Map(prepared.map((f) => [f.filePath, f.meta]))
    await Promise.all(written.map((fp) => refreshCacheAfterTagWrite(fp, metaByPath.get(fp) || {}).catch(() => {})))
    notifyLibraryChanged(written, { reason: 'tag-write-batch' })
    recordTagVolume(files.length)
    res.json({ ok: true, data: results })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 列出单层目录（子文件夹 + 当前层音频），用于标签编辑目录树（异步 I/O + 批量查库） */
tagRouter.post('/list-dir', async (req, res) => {
  try {
    const { dirPath, dirsOnly = false } = req.body || {}
    const access = await assertMusicDirAccessAsync(dirPath, req.user?.id)
    if (!access.ok) {
      return res.status(access.status).json({ error: access.error, probe: access.probe })
    }

    const { dirs, audioFiles, error } = await listDirEntriesAsync(dirPath, {
      dirsOnly: Boolean(dirsOnly),
      allowedRealRoots: access.allowedRealRoots,
    })
    if (error) {
      return res.status(400).json({ error: `读取目录失败：${error}` })
    }

    let enriched = []
    if (!dirsOnly && audioFiles.length) {
      const fileStubs = await buildFileStubsAsync(audioFiles)
      enriched = enrichFilesFromCache(fileStubs)
    }

    res.json({
      ok: true,
      data: {
        dirs,
        files: enriched,
        dirPath,
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 快速扫描：优先从 library_index 走主键范围索引分页读取；未入库或显式刷盘走异步分片扫盘 */
tagRouter.post('/scan', async (req, res) => {
  try {
    const {
      dirPath,
      recursive = true,
      page = null,
      limit = null,
      forceDisk = false,
    } = req.body || {}
    const access = await assertMusicDirAccessAsync(dirPath, req.user?.id)
    if (!access.ok) {
      return res.status(access.status).json({ error: access.error, probe: access.probe })
    }
    const probe = access.probe
    const paginated = page != null || limit != null
    const safePage = paginated ? Math.max(1, Number.parseInt(page, 10) || 1) : 1
    const safeLimit = paginated
      ? Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 200))
      : 2000

    // 已纳入音乐库根目录且未强制刷盘：优先从 library_index 直接走范围索引分页读（0 次磁盘 stat）
    if (!forceDisk) {
      const indexed = queryTagFilesFromIndex(dirPath, {
        recursive: Boolean(recursive),
        page: paginated ? safePage : null,
        limit: paginated ? safeLimit : null,
        defaultCap: safeLimit,
      })
      if (indexed.total > 0) {
        recordTagVolume(indexed.items.length)
        return res.json({
          ok: true,
          data: indexed.items,
          total: indexed.total,
          page: indexed.page,
          limit: indexed.limit,
          hasMore: indexed.hasMore,
          truncated: indexed.truncated,
          fromIndex: true,
          tip: '',
          probe,
          scanErrors: [],
        })
      }
    }

    let filePaths = []
    let scanErrors = []
    if (recursive) {
      filePaths = await listAudioFilesAsync(dirPath, { allowedRealRoots: access.allowedRealRoots })
      scanErrors = listAudioFilesAsync.lastErrors?.slice(0, 5) || []
    } else {
      const listed = await listDirEntriesAsync(dirPath, { allowedRealRoots: access.allowedRealRoots })
      if (listed.error) {
        return res.status(400).json({ error: `读取目录失败：${listed.error}` })
      }
      filePaths = listed.audioFiles
    }

    const total = filePaths.length
    const offset = paginated ? (safePage - 1) * safeLimit : 0
    const pagePaths = filePaths.slice(offset, offset + safeLimit)
    const hasMore = offset + pagePaths.length < total
    const truncated = !paginated && hasMore

    const stubs = await buildFileStubsAsync(pagePaths)
    const enriched = enrichFilesFromCache(stubs)

    let tip = ''
    if (!total) {
      if (probe.entryCount === 0) {
        if (dirPath === '/downloads') {
          tip = `下载目录是空的。若这是下载保存位置属正常；请改点左侧音乐库目录扫描。若音乐库也为空，请到「运行设置」重新保存路径。`
        } else {
          tip = `目录 ${dirPath} 是空的。请确认路径正确，且目录内有音频文件（Docker 请检查 /music 挂载）。`
        }
      } else {
        tip = `目录可读（共 ${probe.entryCount} 项），但未发现支持的音频（mp3/flac/wav/ape/m4a 等）。样例：${probe.sampleNames.join(', ') || '无'}`
      }
    }

    recordTagVolume(enriched.length)
    res.json({
      ok: true,
      data: enriched,
      total,
      page: safePage,
      limit: safeLimit,
      hasMore,
      truncated,
      fromIndex: false,
      tip,
      probe,
      scanErrors,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

tagRouter.post('/match', async (req, res) => {
  try {
    const { fileName, keyword, artist, title, album, source = 'wy' } = req.body

    if (artist !== undefined || title !== undefined || album !== undefined) {
      const matches = await matchByArtistTitle(
        artist || '',
        title || '',
        source,
        8,
        null,
        album || '',
        '',
        { allowArtistOnly: true },
      )
      return res.json({
        ok: true,
        data: matches,
        parsed: { artist: artist || '', title: title || '', album: album || '' },
      })
    }

    const searchName = fileName || keyword
    if (!searchName) return res.status(400).json({ error: '请提供歌手/歌名或文件名' })

    const matches = await matchByFilename(searchName, source, 8, album || '')
    res.json({ ok: true, data: matches, parsed: { ...parseFilename(searchName), album: album || '' } })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

tagRouter.post('/match-apply', async (req, res) => {
  try {
    const { match, source, fields } = req.body
    if (!match) return res.status(400).json({ error: '缺少匹配项' })

    const settings = getMergedSettings(req.user?.id)
    // 显式 preferWords（如全屏改歌词）优先；否则跟随后台「试听/下载歌词样式」
    const preferWords = req.body?.preferWords != null
      ? Boolean(req.body.preferWords)
      : preferDownloadWordLyric(settings)
    const meta = await fetchMatchMeta(match, source, fields, null, { preferWords })
    res.json({ ok: true, data: meta })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

tagRouter.post('/match-batch', async (req, res) => {
  try {
    const { files, source = 'wy' } = req.body
    if (!Array.isArray(files)) return res.status(400).json({ error: '请提供文件列表' })
    if (files.length > 50) return res.status(400).json({ error: '单次最多 50 个文件' })

    const settings = getMergedSettings(req.user?.id)
    const preferWords = preferDownloadWordLyric(settings)
    const rewriteAll = req.body.rewriteAll === true
    const useExistingTags = req.body.useExistingTags === true
    const rewriteFields = Array.isArray(req.body.rewriteFields)
      ? req.body.rewriteFields.map((k) => String(k || '').trim()).filter(Boolean)
      : []
    const forceOverwrite = req.body.forceOverwrite === true || rewriteAll
    const preferFolderAlbum = req.body.preferFolderAlbum != null
      ? req.body.preferFolderAlbum !== false
      : settings['tag.matchPreferFolderAlbum'] !== 'false'
    const fillMissingOnly = forceOverwrite
      ? false
      : (req.body.fillMissingOnly != null
        ? req.body.fillMissingOnly !== false
        : settings['tag.matchFillMissingOnly'] !== 'false')
    const rejectForeignArtist = req.body.rejectForeignArtist != null
      ? req.body.rejectForeignArtist !== false
      : settings['tag.matchRejectForeignArtist'] !== 'false'

    const sdkSource = normalizeTagSource(source)
    const cacheMap = new Map(
      (getAllCachedTracks(getMusicPathsForUser(req.user?.id)) || []).map((t) => [path.resolve(String(t.filePath || '')), t]),
    )
    // 有限并发：加速批量匹配，同时降低被音源限流的概率
    const concurrency = Math.min(3, Math.max(1, files.length))
    const results = await mapWithConcurrency(files, concurrency, async (file) => {
      try {
        const cached = cacheMap.get(path.resolve(String(file.filePath || ''))) || {}
        const baseFileName = file.fileName || path.basename(file.filePath || '')
        const parsedName = parseFilename(baseFileName)
        const rawExistArtist = String(file.artist || cached.artist || '').trim()
        const rawExistTitle = String(file.title || cached.title || '').trim()
        const rawExistAlbum = String(file.album || cached.album || '').trim()
        const parsedArtist = String(parsedName.artist || '').trim()
        const parsedTitle = String(parsedName.title || '').trim()

        // 保护本身真歌名即「未知 / Unknown」且文件名与标签一致的真歌；否则将占位词视为空值
        const keepTruePlaceholderTitle = isTruePlaceholderTitledTrack({
          filePath: file.filePath || '',
          fileName: baseFileName,
          title: rawExistTitle,
          artist: rawExistArtist,
        })
        const rawTitleUsable = Boolean(rawExistTitle && (!isPlaceholderName(rawExistTitle) || keepTruePlaceholderTitle))
        let existTitle = rawTitleUsable ? rawExistTitle : ''
        let existArtist = (rawExistArtist && !isPlaceholderName(rawExistArtist)) ? rawExistArtist : ''
        let existAlbum = (rawExistAlbum && !isPlaceholderName(rawExistAlbum)) ? rawExistAlbum : ''

        const usableParsedArtist = (parsedArtist && !isPlaceholderName(parsedArtist)) ? parsedArtist : ''
        const usableParsedTitle = (
          parsedTitle
          && !/^\d{1,3}$/.test(parsedTitle)
          && (!isPlaceholderName(parsedTitle) || keepTruePlaceholderTitle)
        ) ? parsedTitle : ''

        // 内嵌标题缺失或为占位词，且文件名可解析出明确「歌手 - 歌名」→ 整段信文件名，丢弃可能错标的内嵌歌手/专辑
        const fellBackToFilename = Boolean(!rawTitleUsable && usableParsedArtist && usableParsedTitle)
        if (fellBackToFilename) {
          existArtist = ''
          existAlbum = ''
        }

        const folderAlbum = preferFolderAlbum ? albumHintFromFilePath(file.filePath) : ''
        // 整理标签：与右侧「网络获取」一致——文件名与已有歌名/歌手合并搜索，避免只认文件名点到无风格条目
        const artist = rewriteAll
          ? (useExistingTags ? (existArtist || usableParsedArtist) : (usableParsedArtist || existArtist))
          : (fellBackToFilename ? usableParsedArtist : existArtist)
        const title = rewriteAll
          ? (useExistingTags ? (existTitle || usableParsedTitle) : (usableParsedTitle || existTitle))
          : (fellBackToFilename ? usableParsedTitle : (existTitle || usableParsedTitle))
        const taggedAlbum = rewriteAll ? (existAlbum || '') : existAlbum
        const album = taggedAlbum || folderAlbum
        if (!title) {
          return { filePath: file.filePath, ok: false, error: '缺少有效歌名，已跳过盲搜' }
        }
        let matches
        if (rewriteAll) {
          const byName = usableParsedTitle
            ? await matchByFilename(baseFileName, sdkSource, 8, taggedAlbum, folderAlbum)
            : []
          const tagArtist = existArtist || usableParsedArtist
          const tagTitle = existTitle || usableParsedTitle
          // 只要本地已有有效歌名，就并入标签搜索（与右侧手动检测同源）
          if (tagTitle) {
            const byTags = await matchByArtistTitle(
              tagArtist,
              tagTitle,
              sdkSource,
              8,
              null,
              existAlbum || taggedAlbum,
              folderAlbum,
            )
            matches = mergeScoredMatches(byName, byTags)
          } else {
            matches = byName
          }
        } else {
          matches = await matchByArtistTitle(artist, title, sdkSource, 8, null, taggedAlbum, folderAlbum)
        }
        if (!matches.length) {
          return { filePath: file.filePath, ok: false, error: '未找到匹配' }
        }
        let picked = matches[0]
        if (rejectForeignArtist) {
          const filterArtist = artist || existArtist || parsedArtist
          const acceptable = matches.find((m) => isMatchArtistAcceptable(m.singer, filterArtist, file.filePath))
          if (!acceptable) {
            return { filePath: file.filePath, ok: false, error: '未找到与本地歌手/目录相符的结果' }
          }
          picked = acceptable
        }
        const wantGenre = !rewriteFields.length || rewriteFields.includes('genre')
        // 与 match-apply（右侧预览）相同：拉全量标签字段，再按勾选过滤写入
        let meta = await fetchMatchMeta(picked, sdkSource, null, { title, artist }, { preferWords })
        // 勾了风格但首条结果没有：换候选再取（右侧手动常点到有风格的那条）
        if (wantGenre && !String(meta.genre || '').trim()) {
          const pickedKey = matchSongKey(picked)
          const rest = matches.filter((m) => matchSongKey(m) !== pickedKey).slice(0, 4)
          for (const candidate of rest) {
            if (rejectForeignArtist) {
              const filterArtist = artist || existArtist || parsedArtist
              if (!isMatchArtistAcceptable(candidate.singer, filterArtist, file.filePath)) continue
            }
            const alt = await fetchMatchMeta(candidate, sdkSource, null, { title, artist }, { preferWords })
            if (String(alt.genre || '').trim()) {
              meta = {
                ...meta,
                genre: alt.genre,
                year: meta.year || alt.year,
                comment: meta.comment || alt.comment,
                album: meta.album || alt.album,
                albumArtist: meta.albumArtist || alt.albumArtist,
              }
              picked = candidate
              break
            }
          }
        }
        if (fillMissingOnly) {
          meta = mergeMatchMetaFillMissing({
            title: keepTruePlaceholderTitle ? rawExistTitle : existTitle,
            artist: existArtist,
            albumArtist: fellBackToFilename ? '' : (cached.albumArtist || ''),
            album: taggedAlbum,
            year: cached.year || '',
            genre: cached.genre || '',
            comment: cached.comment || '',
            lyric: cached.lyric || '',
            hasPicture: Boolean(cached.hasPicture),
            picUrl: cached.picUrl || '',
          }, meta, { preserveTitle: keepTruePlaceholderTitle })
        } else if (!taggedAlbum && folderAlbum && !String(meta.album || '').trim()) {
          meta.album = folderAlbum
        }
        if (rewriteAll && rewriteFields.length) {
          meta = keepRewriteFields(meta, rewriteFields)
        }
        return {
          filePath: file.filePath,
          ok: true,
          meta,
          match: picked,
          hints: {
            folderAlbum: folderAlbum || undefined,
            fillMissingOnly,
            rewriteAll,
            useExistingTags: rewriteAll ? true : undefined,
            rewriteFields: rewriteAll && rewriteFields.length ? rewriteFields : undefined,
          },
        }
      } catch (e) {
        return { filePath: file.filePath, ok: false, error: e.message }
      }
    })
    recordTagVolume(files.length)
    res.json({ ok: true, data: results })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})
