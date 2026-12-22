import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { getDB } from '../db.js'
import { getMusicPaths, getAllMusicScanRoots, isUnderConfiguredMusicDir, isPathUnderMusicDirs, getUserAccessibleRoots, mapToContainerPath } from './filePaths.js'
import { listAudioFiles, listAudioFilesAsync } from './audioScan.js'
import { parseFilename, cleanFilenameNoise } from './filenameParse.js'
import { readMetaLite, isLikelyTagMojibake } from '../meta.js'
import { mapWithConcurrency } from './asyncPool.js'
import { splitArtists } from './artistTag.js'
import { bumpLibraryIndexRevision, getLibraryIndexRevision } from './libraryIndexState.js'
import { isSameSongForLibraryMatch, normalizeSongTitle, normalizeSongArtist } from './sameSong.js'
import { INITIAL_LETTERS, getPinyinInitial, isValidInitial } from '../shared/pinyinInitial.js'

let tableReady = false
let columnsReady = false
/** @type {{ revision: number, mutationSeq: number, db: any, dirsKey: string, tracks: any[], at?: number } | null} */
let allTracksMemo = null
/** 本地写入版本号：确保不经 bumpLibraryIndexRevision 的直接写库也能即时失效派生缓存 */
let localMutationSeq = 0
/**
 * 进程内轻量在线匹配查找索引（随 revision/localMutationSeq/db 自动失效）
 * @type {{ db: any, versionKey: string, byFileBase: Map<string, number[]>, byNormTitle: Map<string, number[]>, paths: string[], titles: string[], artists: string[] } | null}
 */
let matchLookupCache = null
const AGG_CACHE_MAX_DIRS = 8
const ALBUMS_FILTERED_CACHE_MAX = 32
const artistsAggCache = new Map()
const albumsAggCache = new Map()
const genresAggCache = new Map()
const tagDirCountCache = new Map()

let lastCheckedDb = null
let lastCheckedTotalChanges = -1
let lastCheckedDataVersion = -1
let lastCheckedMutationSeq = -1
let lastCheckedRevision = -1
let lastLibraryFingerprint = ''

/**
 * 极轻量两级库新鲜度签名：
 * 1) Fast path：db、revision、localMutationSeq、total_changes()、data_version 均未变 -> O(1) 返回缓存指纹；
 * 2) 当其他表（如 download_tasks/sessions）写入导致 total_changes() 变化时，仅查一次
 *    (COUNT(*), MAX(rowid), MAX(mtime)) 校验 library_index 是否真有变更：无变更则继续复用全部曲库缓存，
 *    若有原始 SQL 直接写入 library_index 则立即变更指纹使缓存自动失效。
 */
export function getLibraryCacheVersionKey(dbOverride = null) {
  const rev = getLibraryIndexRevision()
  const db = dbOverride || getDB()
  if (!db) return `${rev}:${localMutationSeq}:none`
  let tc = 0
  let dv = 0
  try {
    tc = Number(db.prepare('SELECT total_changes() AS tc').get()?.tc) || 0
    dv = Number(db.pragma('data_version', { simple: true })) || 0
  } catch {
    return `${rev}:${localMutationSeq}`
  }
  if (
    db === lastCheckedDb
    && rev === lastCheckedRevision
    && localMutationSeq === lastCheckedMutationSeq
    && tc === lastCheckedTotalChanges
    && dv === lastCheckedDataVersion
    && lastLibraryFingerprint
  ) {
    return lastLibraryFingerprint
  }
  let sig = '0:0:0'
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS c, COALESCE(MAX(rowid), 0) AS r, COALESCE(MAX(mtime), 0) AS m
      FROM library_index
    `).get()
    sig = `${Number(row?.c) || 0}:${Number(row?.r) || 0}:${Number(row?.m) || 0}`
  } catch {
    sig = `${tc}:${dv}`
  }
  lastCheckedDb = db
  lastCheckedRevision = rev
  lastCheckedMutationSeq = localMutationSeq
  lastCheckedTotalChanges = tc
  lastCheckedDataVersion = dv
  // 纳入 PRAGMA data_version：确保外部连接原位 UPDATE（不改变 COUNT/MAX(rowid)/MAX(mtime)）时缓存必然失效；
  // 同一连接内写其他表时 data_version 与 sig 均不变，仍可复用 10 万行曲库缓存。
  lastLibraryFingerprint = `${rev}:${localMutationSeq}:${dv}:${sig}`
  return lastLibraryFingerprint
}

function invalidateDerivedLibraryCaches({ bumpSeq = true } = {}) {
  allTracksMemo = null
  matchLookupCache = null
  if (artistsAggCache.size) artistsAggCache.clear()
  if (albumsAggCache.size) albumsAggCache.clear()
  if (genresAggCache.size) genresAggCache.clear()
  if (tagDirCountCache.size) tagDirCountCache.clear()
  lastLibraryFingerprint = ''
  if (bumpSeq) localMutationSeq += 1
}

function setBoundedMapEntry(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * 计算严格大于所有以 prefix 为前缀字符串的字典序最小上界（供 SQLite B-Tree 范围索引使用）。
 * 从末尾向前寻找第一个码元 < 0xFFFF 的字符进位；若整个前缀全为 0xFFFF（无上界）返回 null。
 */
export function prefixUpperBound(prefix) {
  const s = String(prefix || '')
  if (!s) return ''
  for (let i = s.length - 1; i >= 0; i -= 1) {
    const code = s.charCodeAt(i)
    if (code < 0xffff) {
      return s.slice(0, i) + String.fromCharCode(code + 1)
    }
  }
  return null
}
/** 全量曲目物化缓存有效期（ms）：默认 60s，0 表示禁用常驻缓存（#61） */
const ALLTRACKS_MEMO_MS = (() => {
  const v = Number(process.env.LEMON_ALLTRACKS_MEMO_MS)
  return Number.isFinite(v) && v >= 0 ? v : 60000
})()
const CACHE_READ_BATCH = 2000
const COMPARE_YIELD_EVERY = 300
const STAT_BATCH = 400
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))
/** @type {Promise<any> | null} */
let syncInFlight = null

const VARIOUS_ARTISTS_NAME = '群星 (Various Artists)'

export function ensureLibraryCacheTable() {
  if (tableReady) return
  const db = getDB()
  if (!db) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_index (
      file_path TEXT PRIMARY KEY,
      mtime REAL NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL DEFAULT '{}',
      scanned_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_library_index_mtime ON library_index(mtime DESC);
  `)
  ensureSearchColumns(db)
  tableReady = true
}

function ensureSearchColumns(db) {
  const cols = db.prepare('PRAGMA table_info(library_index)').all().map((c) => c.name)
  const add = (name, ddl) => {
    if (!cols.includes(name)) {
      db.exec(`ALTER TABLE library_index ADD COLUMN ${ddl}`)
      cols.push(name)
    }
  }
  add('title', "title TEXT NOT NULL DEFAULT ''")
  add('artist', "artist TEXT NOT NULL DEFAULT ''")
  add('album_artist', "album_artist TEXT NOT NULL DEFAULT ''")
  add('album', "album TEXT NOT NULL DEFAULT ''")
  add('year', "year TEXT NOT NULL DEFAULT ''")
  add('genre', "genre TEXT NOT NULL DEFAULT ''")
  add('duration', 'duration REAL NOT NULL DEFAULT 0')
  add('format', "format TEXT NOT NULL DEFAULT ''")
  add('track_no', "track_no TEXT NOT NULL DEFAULT ''")
  add('has_picture', 'has_picture INTEGER NOT NULL DEFAULT 0')
  add('has_lyrics', 'has_lyrics INTEGER NOT NULL DEFAULT 0')
  // SensMe 风格情绪地图（本地音频分析）
  add('mood_valence', 'mood_valence REAL')
  add('mood_arousal', 'mood_arousal REAL')
  add('mood_raw_valence', 'mood_raw_valence REAL')
  add('mood_raw_arousal', 'mood_raw_arousal REAL')
  add('mood_bpm', 'mood_bpm REAL NOT NULL DEFAULT 0')
  add('mood_status', "mood_status TEXT NOT NULL DEFAULT ''")
  add('mood_version', 'mood_version INTEGER NOT NULL DEFAULT 0')
  add('mood_analyzed_at', 'mood_analyzed_at INTEGER NOT NULL DEFAULT 0')
  add('mood_file_mtime', 'mood_file_mtime REAL NOT NULL DEFAULT 0')
  add('track_id', "track_id TEXT NOT NULL DEFAULT ''")
  // 主文件名键：忽略扩展名与 (1)/副本 后缀，供下载同名检测 / 去重读索引（# 性能）
  add('file_base', "file_base TEXT NOT NULL DEFAULT ''")
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_title ON library_index(title COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_artist ON library_index(artist COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_album ON library_index(album COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_genre ON library_index(genre COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_album_artist ON library_index(album_artist COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_mood_status ON library_index(mood_status);
    CREATE INDEX IF NOT EXISTS idx_library_mood_xy ON library_index(mood_valence, mood_arousal);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_library_track_id ON library_index(track_id) WHERE track_id != '';
    CREATE INDEX IF NOT EXISTS idx_library_file_base ON library_index(file_base) WHERE file_base != '';
  `)
  scheduleFileBaseBackfill(db)
  try {
    const missing = db.prepare(`SELECT file_path FROM library_index WHERE track_id IS NULL OR track_id = ''`).all()
    if (missing.length) {
      const upd = db.prepare('UPDATE library_index SET track_id = ? WHERE file_path = ?')
      const fill = db.transaction((rows) => {
        for (const r of rows) upd.run(randomUUID(), r.file_path)
      })
      fill(missing)
    }
  } catch { /* ignore backfill errors */ }
  if (columnsReady) return
  // 从 meta_json 回填可查询列（只填仍为空的行，避免反复全表写）
  try {
    db.exec(`
      UPDATE library_index SET
        title = COALESCE(NULLIF(json_extract(meta_json, '$.title'), ''), NULLIF(json_extract(meta_json, '$.parsedTitle'), ''), title),
        artist = COALESCE(NULLIF(json_extract(meta_json, '$.artist'), ''), NULLIF(json_extract(meta_json, '$.parsedArtist'), ''), artist),
        album_artist = COALESCE(NULLIF(json_extract(meta_json, '$.albumArtist'), ''), album_artist),
        album = COALESCE(NULLIF(json_extract(meta_json, '$.album'), ''), album),
        year = COALESCE(NULLIF(json_extract(meta_json, '$.year'), ''), year),
        genre = COALESCE(NULLIF(json_extract(meta_json, '$.genre'), ''), genre),
        duration = COALESCE(json_extract(meta_json, '$.duration'), duration),
        format = COALESCE(NULLIF(json_extract(meta_json, '$.format'), ''), format),
        track_no = COALESCE(NULLIF(CAST(json_extract(meta_json, '$.track') AS TEXT), ''), track_no),
        has_picture = CASE
          WHEN json_extract(meta_json, '$.hasPicture') IN (1, '1', 'true', 'TRUE') THEN 1
          ELSE has_picture
        END,
        has_lyrics = CASE
          WHEN json_extract(meta_json, '$.hasLyrics') IN (1, '1', 'true', 'TRUE') THEN 1
          ELSE has_lyrics
        END
      WHERE (title = '' AND artist = '' AND album = '')
        AND meta_json IS NOT NULL
        AND meta_json != '{}'
        AND meta_json != ''
    `)
  } catch { /* 旧 SQLite 无 json_extract 时跳过，靠后续 upsert 写入 */ }
  columnsReady = true
}

function extractSearchFields(meta = {}, filePath = '') {
  const fileName = meta.fileName || (filePath ? path.basename(filePath) : '')
  const parsed = fileName ? parseFilename(fileName) : { title: '', artist: '' }
  const title = String(meta.title || meta.parsedTitle || parsed.title || fileName || '').trim()
  const artist = String(meta.artist || meta.parsedArtist || parsed.artist || '').trim()
  const albumArtist = String(meta.albumArtist || '').trim()
  const album = String(meta.album || '').trim()
  const year = String(meta.year || '').trim()
  const genre = String(meta.genre || '').trim()
  const duration = Number(meta.duration) || 0
  const format = String(meta.format || '').trim()
  const trackNo = String(meta.track ?? meta.trackNo ?? '').trim()
  const hasPicture = meta.hasPicture ? 1 : 0
  const hasLyrics = meta.hasLyrics || meta.lyric ? 1 : 0
  return { title, artist, albumArtist, album, year, genre, duration, format, trackNo, hasPicture, hasLyrics }
}

function normalizePathKey(filePath) {
  return path.resolve(String(filePath || ''))
}

function collapseDupField(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/**
 * 音频主文件名键：去扩展名、曲序号前缀（06.）、噪声，并剥离 name(1)/副本。
 * 例：`06. 刘德华 - 在梦里.flac` → `刘德华 - 在梦里`
 */
export function normalizeAudioFileBaseKey(nameOrPath = '') {
  const raw = String(nameOrPath || '').trim()
  if (!raw) return ''
  const base = path.basename(raw)
  const ext = path.extname(base)
  let entry = (ext ? base.slice(0, -ext.length) : base).trim()
  entry = cleanFilenameNoise(entry).toLowerCase()
  entry = entry
    .replace(/\s*[\(（]\s*\d+\s*[\)）]\s*$/u, '')
    .replace(/\s+[-\u2013]\s*副本\s*\d*$/u, '')
    .replace(/\s+copy(?:\s*\d+)?$/iu, '')
    .trim()
  return entry
}

/** 下载任务可能产生的多种主文件名键（歌名-歌手 / 歌手-歌名） */
export function buildDownloadFileBaseCandidates(task = {}, baseName = '') {
  const keys = new Set()
  const add = (s) => {
    const k = normalizeAudioFileBaseKey(s)
    if (k) keys.add(k)
  }
  add(baseName)
  const name = String(task?.name || '').trim()
  const singer = String(task?.singer || task?.albumArtist || '').trim()
  if (name && singer) {
    add(`${name} - ${singer}`)
    add(`${singer} - ${name}`)
    add(`${name}_${singer}`)
    add(`${singer}_${name}`)
  } else if (name) {
    add(name)
  }
  return [...keys]
}

let fileBaseBackfillStarted = false
/** 后台分批回填 / 纠正 file_base（含带曲序号的旧值），避免启动堵事件循环 */
function scheduleFileBaseBackfill(db) {
  if (fileBaseBackfillStarted || !db) return
  fileBaseBackfillStarted = true
  const BATCH = 800
  // 用 rowid 游标单调推进，避免「规范化结果不变」时同一批反复查出形成死循环
  let cursor = 0
  const tick = () => {
    try {
      const rows = db.prepare(`
        SELECT rowid AS rid, file_path, file_base FROM library_index
        WHERE rowid > ?
          AND (
            file_base IS NULL OR file_base = ''
            OR file_base GLOB '[0-9]. *'
            OR file_base GLOB '[0-9][0-9]. *'
            OR file_base GLOB '[0-9][0-9][0-9]. *'
            OR file_base GLOB '[0-9] - *'
            OR file_base GLOB '[0-9][0-9] - *'
          )
        ORDER BY rowid
        LIMIT ${BATCH}
      `).all(cursor)
      if (!rows.length) return
      cursor = Number(rows[rows.length - 1].rid) || cursor
      const upd = db.prepare('UPDATE library_index SET file_base = ? WHERE file_path = ?')
      const run = db.transaction((list) => {
        for (const r of list) {
          const next = normalizeAudioFileBaseKey(r.file_path)
          if (next && next !== r.file_base) upd.run(next, r.file_path)
          else if (!r.file_base && next) upd.run(next, r.file_path)
        }
      })
      run(rows)
      if (rows.length >= BATCH) setImmediate(tick)
    } catch {
      /* ignore */
    }
  }
  setImmediate(tick)
}

function normalizeIndexScope(rawRoots) {
  if (rawRoots && typeof rawRoots === 'object' && !Array.isArray(rawRoots) && Array.isArray(rawRoots.roots)) {
    return rawRoots
  }
  const normalized = []
  const seen = new Set()
  let allowAll = false
  for (const item of (Array.isArray(rawRoots) ? rawRoots : [])) {
    if (!item || typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    let resolved = ''
    try {
      const mapped = mapToContainerPath(trimmed) || trimmed
      if (!mapped || !String(mapped).trim()) continue
      resolved = path.resolve(mapped)
    } catch {
      continue
    }
    if (!resolved) continue
    // 仅当明确配置为文件系统根目录（POSIX `/`）时才放行全路径，避免空/非法根 fail-open
    if (process.platform !== 'win32' && resolved === path.parse(resolved).root) {
      allowAll = true
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(resolved)
  }
  return {
    roots: normalized,
    empty: normalized.length === 0,
    allowAll,
  }
}

function resolveIndexScope({ userId = null, roots = null } = {}) {
  // 显式传入 roots 数组（含空数组 []）时严格按其生效，绝不回退全库
  const raw = Array.isArray(roots)
    ? roots
    : (userId ? getUserAccessibleRoots(userId) : getAllMusicScanRoots())
  return normalizeIndexScope(raw)
}

function isPathInIndexScope(fp, scopeOrArray) {
  if (!fp) return false
  const scope = normalizeIndexScope(scopeOrArray)
  if (scope.empty) return false
  if (scope.allowAll) return true
  return isPathUnderMusicDirs(fp, scope.roots)
}

function filterIndexedPathsByScope(rows, scopeOrArray) {
  const scope = normalizeIndexScope(scopeOrArray)
  if (scope.empty) return []
  const found = []
  const seen = new Set()
  for (const row of rows) {
    const fp = normalizePathKey(row.file_path)
    if (!fp || seen.has(fp)) continue
    if (!isPathInIndexScope(fp, scope)) continue
    try {
      if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) continue
    } catch {
      continue
    }
    seen.add(fp)
    found.push(fp)
  }
  return found
}

export function buildScopeSqlFilter(scopeOrArray = []) {
  const scope = normalizeIndexScope(scopeOrArray)
  // fail-closed：空 scope / 无可规范化目录时生成恒假条件，严禁退化为空 WHERE 放行全库
  if (scope.empty) return { clause: '1 = 0', params: [] }
  if (scope.allowAll) return { clause: '', params: [] }
  const clauses = []
  const params = []
  for (const resolved of scope.roots) {
    const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`
    const upper = prefixUpperBound(prefix)
    if (upper === null) {
      clauses.push('(file_path = ? OR file_path >= ?)')
      params.push(resolved, prefix)
    } else {
      clauses.push('(file_path = ? OR (file_path >= ? AND file_path < ?))')
      params.push(resolved, prefix, upper)
    }
  }
  if (!clauses.length) return { clause: '1 = 0', params: [] }
  return { clause: `(${clauses.join(' OR ')})`, params }
}

function pushBucketIndex(map, key, idx) {
  if (!key) return
  let bucket = map.get(key)
  if (!bucket) {
    bucket = [idx]
    map.set(key, bucket)
  } else if (bucket[bucket.length - 1] !== idx) {
    bucket.push(idx)
  }
}

/**
 * 构建/复用按 libraryIndexRevision + localMutationSeq + data_version 失效的轻量进程内查找索引。
 * 冷构建单次流式扫全库（无 LIMIT 截断），热查询 O(1) 定位候选桶后再跑 isSameSongForLibraryMatch 复核。
 */
function getLibraryMatchLookupIndex(db) {
  const versionKey = getLibraryCacheVersionKey(db)
  if (matchLookupCache && matchLookupCache.db === db && matchLookupCache.versionKey === versionKey) {
    return matchLookupCache
  }
  const byFileBase = new Map()
  const byNormTitle = new Map()
  const paths = []
  const titles = []
  const artists = []

  const stmt = db.prepare('SELECT file_path, title, artist, file_base FROM library_index')
  for (const row of stmt.iterate()) {
    const rawPath = row?.file_path
    if (!rawPath) continue
    // library_index 主键由 upsertCacheEntry 规范化写入，常规绝对路径免去重复 path.resolve 开销
    const fp = (rawPath.startsWith(path.sep) && !rawPath.includes('..') && !rawPath.includes('//'))
      ? rawPath
      : normalizePathKey(rawPath)
    if (!fp) continue
    const idx = paths.length
    const title = row.title || ''
    const artist = row.artist || ''
    paths.push(fp)
    titles.push(title)
    artists.push(artist)

    const fb = row.file_base || normalizeAudioFileBaseKey(fp)
    if (fb) pushBucketIndex(byFileBase, fb, idx)

    const normTitle = title ? normalizeSongTitle(title) : ''
    if (normTitle) pushBucketIndex(byNormTitle, normTitle, idx)

    // 当标签缺失或文件名未包含当前标题（疑似错标/占位标题）时，额外索引文件名解析出的候选歌名（含 swapped）
    const titleLooksInFilename = Boolean(
      title
      && artist
      && fb
      && fb.includes(title.toLowerCase()),
    )
    if (!titleLooksInFilename) {
      const baseName = path.basename(fp)
      if (baseName) {
        const parsed = parseFilename(baseName)
        if (parsed?.title && parsed.title !== title) {
          const parsedNorm = normalizeSongTitle(parsed.title)
          if (parsedNorm && parsedNorm !== normTitle) {
            pushBucketIndex(byNormTitle, parsedNorm, idx)
          }
        }
        if (parsed?.swapped?.title) {
          const swappedNorm = normalizeSongTitle(parsed.swapped.title)
          if (swappedNorm && swappedNorm !== normTitle) {
            pushBucketIndex(byNormTitle, swappedNorm, idx)
          }
        }
      }
    }
  }

  matchLookupCache = {
    db,
    versionKey,
    byFileBase,
    byNormTitle,
    paths,
    titles,
    artists,
  }
  return matchLookupCache
}

function checkIndexedFilePath(fp, scopeOrArray, { statCache = null, verifyDisk = true } = {}) {
  if (!fp) return false
  if (!isPathInIndexScope(fp, scopeOrArray)) return false
  if (!verifyDisk) return true
  if (statCache && statCache.has(fp)) return statCache.get(fp)
  let ok = false
  try {
    ok = fs.existsSync(fp) && fs.statSync(fp).isFile()
  } catch {
    ok = false
  }
  if (statCache) statCache.set(fp, ok)
  return ok
}

function lookupExistingInIndex(index, task, {
  baseName = '',
  scope = null,
  statCache = null,
  verifyDisk = true,
} = {}) {
  const scopeInfo = normalizeIndexScope(scope)
  if (scopeInfo.empty) return []
  const seen = new Set()
  const out = []
  const MAX_RESULTS = 50
  const acceptPath = (fp) => {
    if (!fp || seen.has(fp)) return false
    if (!checkIndexedFilePath(fp, scopeInfo, { statCache, verifyDisk })) return false
    seen.add(fp)
    out.push(fp)
    return true
  }

  const keys = buildDownloadFileBaseCandidates(task, baseName)
  for (const key of keys) {
    const bucket = index.byFileBase.get(key)
    if (!bucket) continue
    for (const idx of bucket) {
      acceptPath(index.paths[idx])
      if (out.length >= MAX_RESULTS) return out
    }
  }

  const wantTitle = String(task?.name || task?.title || '').trim()
  const wantArtist = String(task?.singer || task?.artist || task?.albumArtist || '').trim()
  const wantNormTitle = wantTitle ? normalizeSongTitle(wantTitle) : ''
  const wantNormArtist = wantArtist ? normalizeSongArtist(wantArtist) : ''
  if (wantNormTitle && wantNormArtist) {
    const bucket = index.byNormTitle.get(wantNormTitle)
    if (bucket && bucket.length) {
      const probe = { name: wantTitle, singer: wantArtist }
      for (const idx of bucket) {
        const fp = index.paths[idx]
        if (!fp || seen.has(fp)) continue
        if (!isPathInIndexScope(fp, scopeInfo)) continue

        let matched = isSameSongForLibraryMatch(probe, {
          name: index.titles[idx] || '',
          singer: index.artists[idx] || '',
        })
        if (!matched) {
          const parsed = parseFilename(path.basename(fp))
          matched = Boolean(
            (parsed?.title && parsed?.artist && isSameSongForLibraryMatch(
              probe,
              { name: parsed.title, singer: parsed.artist },
            ))
            || (parsed?.swapped?.title && parsed?.swapped?.artist && isSameSongForLibraryMatch(
              probe,
              { name: parsed.swapped.title, singer: parsed.swapped.artist },
            )),
          )
        }
        if (matched) {
          acceptPath(fp)
          if (out.length >= MAX_RESULTS) break
        }
      }
    }
  }

  return out
}

/**
 * 在线搜索结果批量对照本地曲库（全库覆盖无 LIMIT 截断，热查询 O(1) 分桶）。
 * @param {Array<{ key?: string, id?: string, name?: string, title?: string, singer?: string, artist?: string }>} songs
 * @param {{ userId?: string|null, roots?: string[]|null, verifyDisk?: boolean }} [opts]
 * @returns {{ matches: Record<string, { paths: string[], path: string, count: number }>, checked: number }}
 */
export function matchOnlineSongsInLibrary(songs = [], {
  userId = null,
  roots = null,
  verifyDisk = true,
} = {}) {
  const list = Array.isArray(songs) ? songs.slice(0, 120) : []
  if (!list.length) return { matches: {}, checked: 0 }
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return { matches: {}, checked: list.length }

  const scope = resolveIndexScope({ userId, roots })
  if (scope.empty) return { matches: {}, checked: list.length }

  const index = getLibraryMatchLookupIndex(db)
  const statCache = verifyDisk ? new Map() : null
  const matches = {}

  for (let i = 0; i < list.length; i += 1) {
    const song = list[i] || {}
    const name = String(song.name || song.title || '').trim()
    const singer = String(song.singer || song.artist || '').trim()
    if (!name) continue
    const key = String(song.key || song.id || `${name}::${singer}::${i}`)
    const paths = lookupExistingInIndex(index, { name, singer }, { scope, statCache, verifyDisk })
    if (!paths.length) continue
    matches[key] = {
      paths,
      path: paths[0],
      count: paths.length,
    }
  }

  return { matches, checked: list.length }
}

/**
 * 按主文件名键查索引（不扫盘）。
 * @param {string} baseName 任务主文件名或路径
 * @param {{ userId?: string|null, roots?: string[]|null }} [opts]
 * @returns {string[]} 仍存在于磁盘的绝对路径
 */
export function findIndexedFilesByAudioBase(baseName, { userId = null, roots = null } = {}) {
  const key = normalizeAudioFileBaseKey(baseName)
  if (!key) return []
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return []

  const scope = resolveIndexScope({ userId, roots })
  if (scope.empty) return []

  let rows = []
  try {
    rows = db.prepare(`
      SELECT file_path FROM library_index WHERE file_base = ?
    `).all(key)
  } catch {
    return []
  }
  if (!rows.length) return []
  return filterIndexedPathsByScope(rows, scope)
}

/**
 * 下载同名检测专用：多文件名候选 + 歌名/歌手身份匹配（覆盖「06. 歌手 - 歌名」等命名）。
 * 优先走进程内 revision-cached 查找索引（零全表 LIKE 扫描，覆盖全库不丢歌）。
 * @returns {string[]}
 */
export function findIndexedExistingForDownload(task, {
  baseName = '',
  userId = null,
  roots = null,
  /** 兼容旧调用方显式传入自定义索引行数组 */
  indexRows = null,
  verifyDisk = true,
} = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return []
  const scope = resolveIndexScope({ userId, roots })
  if (scope.empty) return []

  // 常规路径：直接走 revision-cached 内存查找索引（涵盖 file_base + title/artist + 文件名解析）
  if (!Array.isArray(indexRows)) {
    const index = getLibraryMatchLookupIndex(db)
    return lookupExistingInIndex(index, task, { baseName, scope, verifyDisk })
  }

  // 兼容显式传入 indexRows 的旧调用方：先查精确 file_base，再扫传入行，已命中即短路
  const scopeSql = buildScopeSqlFilter(scope)
  const seen = new Set()
  const out = []
  const pushRows = (rows) => {
    for (const row of rows || []) {
      const fp = normalizePathKey(row?.file_path)
      if (!fp || seen.has(fp)) continue
      if (!checkIndexedFilePath(fp, scope, { verifyDisk })) continue
      seen.add(fp)
      out.push(fp)
    }
  }

  const keys = buildDownloadFileBaseCandidates(task, baseName)
  if (keys.length) {
    try {
      const placeholders = keys.map(() => '?').join(',')
      const scopeAnd = scopeSql.clause ? ` AND ${scopeSql.clause}` : ''
      const rows = db.prepare(`
        SELECT file_path FROM library_index WHERE file_base IN (${placeholders})${scopeAnd}
      `).all(...keys, ...scopeSql.params)
      pushRows(rows)
    } catch { /* ignore */ }
  }

  const wantTitle = String(task?.name || '').trim()
  const wantArtist = String(task?.singer || task?.albumArtist || '').trim()
  if (wantTitle && wantArtist && normalizeSongTitle(wantTitle) && normalizeSongArtist(wantArtist)) {
    const probe = { name: wantTitle, singer: wantArtist }
    const matched = []
    for (const row of indexRows) {
      if (!row?.file_path) continue
      const fp = normalizePathKey(row.file_path)
      if (!fp || seen.has(fp)) continue
      if (!isPathInIndexScope(fp, scope)) continue
      let ok = isSameSongForLibraryMatch(probe, {
        name: row.title || '',
        singer: row.artist || '',
      })
      if (!ok) {
        const parsed = parseFilename(path.basename(fp))
        ok = Boolean(
          (parsed?.title && parsed?.artist && isSameSongForLibraryMatch(
            probe,
            { name: parsed.title, singer: parsed.artist },
          ))
          || (parsed?.swapped?.title && parsed?.swapped?.artist && isSameSongForLibraryMatch(
            probe,
            { name: parsed.swapped.title, singer: parsed.swapped.artist },
          )),
        )
      }
      if (ok) {
        matched.push({ file_path: fp })
        if (matched.length >= 50) break
      }
    }
    pushRows(matched)
  }

  return out
}

function buildStubEntry(filePath) {
  const fileName = path.basename(filePath)
  const parsed = parseFilename(fileName)
  let mtime = 0
  let size = 0
  try {
    const st = fs.statSync(filePath)
    mtime = st.mtimeMs || 0
    size = st.size || 0
  } catch {}
  return {
    filePath,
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

function attachTrackId(out, row) {
  const id = String(row?.track_id || '').trim()
  if (id) {
    out.id = id
    out.trackId = id
  }
  return out
}

function rowToFile(row) {
  try {
    const meta = sanitizeCacheMeta(JSON.parse(row.meta_json || '{}'))
    return attachTrackId({
      filePath: row.file_path,
      mtime: row.mtime,
      size: row.size,
      ...meta,
    }, row)
  } catch {
    return attachTrackId(buildStubEntry(row.file_path), row)
  }
}

const CACHE_LIST_FIELDS = [
  'fileName', 'parsedTitle', 'parsedArtist', 'title', 'artist', 'albumArtist', 'album',
  'year', 'genre', 'comment', 'format', 'duration', 'track',
  'hasPicture', 'hasLyrics', 'sampleRate', 'bitsPerSample',
]

/**
 * 音频规格（采样率/位深）以 lite meta 全量存于 meta_json，列表通过 json_extract 读取，
 * 不新增表列、不增加文件 I/O。极旧 SQLite 无 JSON1 时惰性降级为不输出该字段。
 */
let jsonExtractSupported = null
const META_SPEC_SELECT_COLS = `
  CAST(json_extract(meta_json, '$.sampleRate') AS INTEGER) AS sample_rate,
  CAST(json_extract(meta_json, '$.bitsPerSample') AS INTEGER) AS bits_per_sample`

function allRowsWithMetaSpec(db, sqlWithSpec, sqlWithoutSpec, params) {
  if (jsonExtractSupported === false) {
    return db.prepare(sqlWithoutSpec).all(...params)
  }
  try {
    const rows = db.prepare(sqlWithSpec).all(...params)
    jsonExtractSupported = true
    return rows
  } catch (e) {
    if (jsonExtractSupported === null && /json_extract/i.test(String(e?.message || ''))) {
      jsonExtractSupported = false
      return db.prepare(sqlWithoutSpec).all(...params)
    }
    throw e
  }
}

function sanitizeCacheMeta(meta) {
  if (!meta || typeof meta !== 'object') return {}
  const next = { ...meta }
  delete next.pictureBase64
  delete next.pictureMime
  delete next.pic
  delete next.lyric
  delete next.ok
  delete next.error
  return next
}

function rowToSlimFile(row) {
  // 列表只取白名单字段，无需 sanitize 全量浅拷贝；
  // parsedTitle/parsedArtist 已落库时不再跑文件名正则（#61）
  let meta = {}
  try {
    meta = JSON.parse(row.meta_json || '{}')
  } catch {}
  const filePath = row.file_path
  const fileName = meta.fileName || path.basename(filePath)
  let parsed = null
  const ensureParsed = () => (parsed || (parsed = parseFilename(fileName)))
  const out = {
    filePath,
    mtime: row.mtime,
    size: row.size,
    fileName,
    parsedTitle: meta.parsedTitle || ensureParsed().title,
    parsedArtist: meta.parsedArtist || ensureParsed().artist,
  }
  for (const key of CACHE_LIST_FIELDS) {
    if (key === 'fileName' || key === 'parsedTitle' || key === 'parsedArtist') continue
    if (meta[key] != null && meta[key] !== '') out[key] = meta[key]
  }
  return attachTrackId(out, row)
}

export function buildDirSqlFilter(dirs, { pathImpl = path } = {}) {
  const musicDirs = (dirs || []).filter((d) => typeof d === 'string' && d.trim())
  if (!musicDirs.length) return null
  const sep = pathImpl?.sep || path.sep
  const resolveFn = typeof pathImpl?.resolve === 'function' ? pathImpl.resolve : path.resolve
  const clauses = []
  const params = []
  const seen = new Set()
  for (const dir of musicDirs) {
    const base = resolveFn(String(dir).trim())
    if (!base || seen.has(base)) continue
    seen.add(base)
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`
    const upper = prefixUpperBound(prefix)
    if (upper === null) {
      clauses.push('(file_path = ? OR file_path >= ?)')
      params.push(base, prefix)
    } else {
      clauses.push('(file_path = ? OR (file_path >= ? AND file_path < ?))')
      params.push(base, prefix, upper)
    }
  }
  if (!clauses.length) return null
  return {
    where: clauses.join(' OR '),
    params,
  }
}

export function getAllCachedTracks(dirsOverride = null) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return []
  const dirs = (Array.isArray(dirsOverride) ? dirsOverride : getMusicPaths()).filter((d) => typeof d === 'string' && d.trim())
  if (!dirs.length) return []

  const versionKey = getLibraryCacheVersionKey(db)
  const dirsKey = dirs.map((d) => normalizePathKey(d)).sort().join('\n')
  const memoFresh = ALLTRACKS_MEMO_MS > 0
    && allTracksMemo
    && allTracksMemo.db === db
    && allTracksMemo.versionKey === versionKey
    && allTracksMemo.dirsKey === dirsKey
    && Array.isArray(allTracksMemo.tracks)
    && Date.now() - (allTracksMemo.at || 0) < ALLTRACKS_MEMO_MS
  if (memoFresh) {
    return allTracksMemo.tracks
  }

  const filter = buildDirSqlFilter(dirs)
  if (!filter) return []
  // iterate 流式转换，避免一次性物化全部 rows（#61）
  const baseSql = 'SELECT file_path, mtime, size, meta_json, track_id FROM library_index'
  const sql = `${baseSql} WHERE ${filter.where} ORDER BY mtime DESC`
  const stmt = db.prepare(sql)
  const iter = stmt.iterate(...filter.params)
  const tracks = []
  for (const row of iter) tracks.push(rowToSlimFile(row))
  allTracksMemo = { db, versionKey, dirsKey, tracks, at: Date.now() }
  return tracks
}

/** 索引变更后丢弃全量物化缓存、聚合缓存与在线匹配内存索引 */
export function clearAllCachedTracksMemo() {
  invalidateDerivedLibraryCaches({ bumpSeq: true })
}

function isRealPathWithinRoots(realTarget, realRoots) {
  if (!realTarget || !Array.isArray(realRoots) || !realRoots.length) return false
  const a = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  return realRoots.some((rootReal) => {
    const b = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
    const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`
    return a === b || a.startsWith(prefix)
  })
}

function resolveConfiguredMusicRealRootsSync() {
  const out = []
  const seen = new Set()
  for (const raw of getAllMusicScanRoots() || []) {
    const mapped = mapToContainerPath((raw || '').trim()) || String(raw || '').trim()
    if (!mapped) continue
    let real = ''
    try {
      real = fs.realpathSync(path.resolve(mapped))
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

async function resolveConfiguredMusicRealRootsAsync() {
  const out = []
  const seen = new Set()
  for (const raw of getAllMusicScanRoots() || []) {
    const mapped = mapToContainerPath((raw || '').trim()) || String(raw || '').trim()
    if (!mapped) continue
    let real = ''
    try {
      real = await fs.promises.realpath(path.resolve(mapped))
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

export function buildDiskIndex(dirs) {
  const map = new Map()
  const allowedRealRoots = resolveConfiguredMusicRealRootsSync()
  if (!allowedRealRoots.length) return map
  for (const dir of dirs) {
    if (!isUnderConfiguredMusicDir(dir)) continue
    if (!fs.existsSync(dir)) continue
    let dirReal = ''
    try {
      dirReal = fs.realpathSync(path.resolve(dir))
    } catch {
      continue
    }
    if (!isRealPathWithinRoots(dirReal, allowedRealRoots)) continue
    const paths = listAudioFiles(dir, { allowedRealRoots })
    for (const fp of paths) {
      const key = normalizePathKey(fp)
      try {
        const st = fs.statSync(fp)
        // 对比阶段只需要 mtime/size，文件名解析延后到 pending 时再做
        map.set(key, {
          filePath: fp,
          mtime: st.mtimeMs || 0,
          size: st.size || 0,
        })
      } catch {}
    }
  }
  return map
}

/** 与 buildDiskIndex 等价，stat 按小批同步 + 批间让出事件循环（#60） */
export async function buildDiskIndexAsync(dirs) {
  const map = new Map()
  const allowedRealRoots = await resolveConfiguredMusicRealRootsAsync()
  if (!allowedRealRoots.length) return map
  for (const dir of dirs) {
    if (!isUnderConfiguredMusicDir(dir)) continue
    if (!fs.existsSync(dir)) continue
    let dirReal = ''
    try {
      dirReal = await fs.promises.realpath(path.resolve(dir))
    } catch {
      continue
    }
    if (!isRealPathWithinRoots(dirReal, allowedRealRoots)) continue
    const paths = await listAudioFilesAsync(dir, { allowedRealRoots })
    for (let i = 0; i < paths.length; i += STAT_BATCH) {
      const end = Math.min(i + STAT_BATCH, paths.length)
      for (let j = i; j < end; j++) {
        const fp = paths[j]
        let st
        try {
          st = fs.statSync(fp)
        } catch {
          continue
        }
        map.set(normalizePathKey(fp), {
          filePath: fp,
          mtime: st.mtimeMs || 0,
          size: st.size || 0,
        })
      }
      if (end < paths.length) await yieldToLoop()
    }
  }
  return map
}

/** 缓存表按 rowid 分页读取，返回 Map；批间让出事件循环 */
async function readCachedRowsMap(db, filter) {
  const cacheMap = new Map()
  const baseCols = 'rowid AS rid, file_path, mtime, size'
  const where = filter ? `WHERE ${filter.where}` : ''
  const params = filter ? filter.params : []
  const sql = `SELECT ${baseCols} FROM library_index ${where ? where + ' AND' : 'WHERE'} rowid > ? ORDER BY rowid LIMIT ${CACHE_READ_BATCH}`
  const stmt = db.prepare(sql)
  let lastRid = 0
  for (;;) {
    const rows = stmt.all(...params, lastRid)
    if (!rows.length) break
    for (const row of rows) cacheMap.set(normalizePathKey(row.file_path), row)
    lastRid = rows[rows.length - 1].rid
    if (rows.length < CACHE_READ_BATCH) break
    await yieldToLoop()
  }
  return cacheMap
}

function compareDiskToCache(disk, cachedMap, musicDirs, { partial = false } = {}) {
  let cachedCount = 0
  const pending = []
  const removed = []

  for (const [, diskEntry] of disk) {
    const key = normalizePathKey(diskEntry.filePath)
    const row = cachedMap.get(key)
    if (row && row.mtime === diskEntry.mtime && row.size === diskEntry.size) {
      cachedCount += 1
      cachedMap.delete(key)
    } else {
      pending.push({
        ...buildStubEntry(diskEntry.filePath),
        mtime: diskEntry.mtime,
        size: diskEntry.size,
      })
    }
  }

  for (const [, row] of cachedMap) {
    if (!partial || isPathUnderMusicDirs(row.file_path, musicDirs)) {
      removed.push(row.file_path)
    }
  }

  return { cachedCount, pending, removed }
}

function deleteRemovedCacheRows(db, removed) {
  if (!removed.length) return
  const stmt = db.prepare('DELETE FROM library_index WHERE file_path = ?')
  const delMany = db.transaction((paths) => {
    for (const p of paths) stmt.run(p)
  })
  delMany(removed)
  invalidateDerivedLibraryCaches({ bumpSeq: true })
}

export function syncLibraryIndex(dirs, { partial = false } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const musicDirs = (dirs?.length ? dirs : getMusicPaths()).filter(Boolean)
  const disk = buildDiskIndex(musicDirs)

  const filter = partial ? buildDirSqlFilter(musicDirs) : null
  // 对比阶段只需 file_path/mtime/size，不再拉 meta_json
  const cachedRows = filter
    ? db.prepare(`SELECT file_path, mtime, size FROM library_index WHERE ${filter.where}`).all(...filter.params)
    : db.prepare('SELECT file_path, mtime, size FROM library_index').all()
  const cachedMap = new Map(cachedRows.map((r) => [normalizePathKey(r.file_path), r]))

  const { cachedCount, pending, removed } = compareDiskToCache(disk, cachedMap, musicDirs, { partial })
  deleteRemovedCacheRows(db, removed)

  // cached 明细无人消费，仅返回空数组 + cachedCount 兼容旧调用方
  return { cached: [], cachedCount, pending, removed, total: disk.size }
}

/**
 * 与 syncLibraryIndex 语义一致，全流程分片让出事件循环；
 * 并发调用串行化，避免后台监测与手动扫描交错删行（#60）。
 */
export async function syncLibraryIndexAsync(dirs, { partial = false } = {}) {
  if (syncInFlight) {
    try {
      await syncInFlight
    } catch {}
  }
  const task = (async () => {
    ensureLibraryCacheTable()
    const db = getDB()
    const musicDirs = (dirs?.length ? dirs : getMusicPaths()).filter(Boolean)

    const disk = await buildDiskIndexAsync(musicDirs)
    const filter = partial ? buildDirSqlFilter(musicDirs) : null
    const cachedMap = await readCachedRowsMap(db, filter)

    let cachedCount = 0
    const pending = []
    const removed = []
    let ops = 0

    for (const [, diskEntry] of disk) {
      const key = normalizePathKey(diskEntry.filePath)
      const row = cachedMap.get(key)
      if (row && row.mtime === diskEntry.mtime && row.size === diskEntry.size) {
        cachedCount += 1
        cachedMap.delete(key)
      } else {
        pending.push({
          ...buildStubEntry(diskEntry.filePath),
          mtime: diskEntry.mtime,
          size: diskEntry.size,
        })
      }
      ops += 1
      if (ops >= COMPARE_YIELD_EVERY) {
        ops = 0
        await yieldToLoop()
      }
    }

    for (const [, row] of cachedMap) {
      if (!partial || isPathUnderMusicDirs(row.file_path, musicDirs)) {
        removed.push(row.file_path)
      }
    }

    deleteRemovedCacheRows(db, removed)
    return { cached: [], cachedCount, pending, removed, total: disk.size }
  })()

  syncInFlight = task
  try {
    return await task
  } finally {
    if (syncInFlight === task) syncInFlight = null
  }
}

export function upsertCacheEntry(filePath, mtime, size, meta, { preserveTrackId } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const key = normalizePathKey(filePath)
  const { filePath: _fp, mtime: _mt, size: _sz, ok: _ok, error: _err, ...rest } = meta || {}
  const clean = sanitizeCacheMeta(rest)
  const metaJson = JSON.stringify(clean)
  const fields = extractSearchFields(clean, key)
  const fileBase = normalizeAudioFileBaseKey(clean.fileName || key)
  const existing = db.prepare('SELECT track_id FROM library_index WHERE file_path = ?').get(key)
  const trackId = String(preserveTrackId || existing?.track_id || '').trim() || randomUUID()
  db.prepare(`
    INSERT INTO library_index (
      file_path, mtime, size, meta_json, scanned_at, track_id, file_base,
      title, artist, album_artist, album, year, genre, duration, format, track_no, has_picture, has_lyrics
    )
    VALUES (?, ?, ?, ?, unixepoch(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      mtime = excluded.mtime,
      size = excluded.size,
      meta_json = excluded.meta_json,
      scanned_at = excluded.scanned_at,
      track_id = CASE
        WHEN library_index.track_id IS NOT NULL AND library_index.track_id != '' THEN library_index.track_id
        ELSE excluded.track_id
      END,
      file_base = excluded.file_base,
      title = excluded.title,
      artist = excluded.artist,
      album_artist = excluded.album_artist,
      album = excluded.album,
      year = excluded.year,
      genre = excluded.genre,
      duration = excluded.duration,
      format = excluded.format,
      track_no = excluded.track_no,
      has_picture = excluded.has_picture,
      has_lyrics = excluded.has_lyrics
  `).run(
    key,
    mtime || 0,
    size || 0,
    metaJson,
    trackId,
    fileBase,
    fields.title,
    fields.artist,
    fields.albumArtist,
    fields.album,
    fields.year,
    fields.genre,
    fields.duration,
    fields.format,
    fields.trackNo,
    fields.hasPicture,
    fields.hasLyrics,
  )
  invalidateDerivedLibraryCaches({ bumpSeq: true })
}

export function removeCachePaths(paths) {
  ensureLibraryCacheTable()
  const db = getDB()
  const list = [...new Set((paths || []).map((p) => normalizePathKey(p)).filter(Boolean))]
  if (!list.length) return 0
  const stmt = db.prepare('DELETE FROM library_index WHERE file_path = ?')
  const delMany = db.transaction((ps) => {
    let n = 0
    for (const p of ps) {
      n += stmt.run(p).changes
    }
    return n
  })
  const n = delMany(list)
  if (n > 0) {
    invalidateDerivedLibraryCaches({ bumpSeq: true })
    bumpLibraryIndexRevision()
  }
  return n
}

/** 磁盘改名后同步缓存主键与 fileName / 文件名解析字段 */
export function renameCachePath(oldPath, newPath) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db || !oldPath || !newPath) return false
  const oldKey = normalizePathKey(oldPath)
  const newKey = normalizePathKey(newPath)
  if (!oldKey || !newKey || oldKey === newKey) return false

  const row = db.prepare('SELECT file_path, mtime, size, meta_json, track_id FROM library_index WHERE file_path = ?').get(oldKey)
  if (!row) return false

  let meta = {}
  try {
    meta = JSON.parse(row.meta_json || '{}') || {}
  } catch {
    meta = {}
  }
  const fileName = path.basename(newPath)
  const parsed = parseFilename(fileName)
  meta.fileName = fileName
  meta.parsedTitle = parsed.title
  meta.parsedArtist = parsed.artist
  const format = path.extname(fileName).replace(/^\./, '').toLowerCase()
  if (format) meta.format = format
  const preserveTrackId = String(row.track_id || '').trim()

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM library_index WHERE file_path = ?').run(oldKey)
    // 目标路径若已有幽灵记录先清掉
    db.prepare('DELETE FROM library_index WHERE file_path = ?').run(newKey)
    upsertCacheEntry(newPath, row.mtime || 0, row.size || 0, meta, { preserveTrackId })
  })
  tx()
  return true
}

export async function scanBatchAndCache(files) {
  ensureLibraryCacheTable()
  const entries = (files || []).filter(f => f?.filePath)
  if (!entries.length) return []

  return mapWithConcurrency(entries, 4, async (entry) => {
    const fp = entry.filePath
    if (!fp || !fs.existsSync(fp)) {
      return { filePath: fp, ok: false, error: '文件不存在' }
    }

    let mtime = entry.mtime || 0
    let size = entry.size || 0
    try {
      const st = fs.statSync(fp)
      mtime = st.mtimeMs || mtime
      size = st.size || size
    } catch {}

    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const meta = await readMetaLite(fp)
        const fileName = path.basename(fp)
        const parsed = parseFilename(fileName)
        const file = {
          filePath: fp,
          fileName,
          mtime,
          size,
          ok: true,
          parsedTitle: parsed.title,
          parsedArtist: parsed.artist,
          ...meta,
        }
        const { filePath: _, mtime: __, size: ___, ok: ____, ...metaOnly } = file
        upsertCacheEntry(fp, mtime, size, metaOnly)
        return file
      } catch (e) {
        lastErr = e
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 120))
      }
    }

    // 写入后立刻读可能被文件锁挡住：不要用文件名 stub 覆盖已有标签缓存
    const existing = getCacheEntry(fp)
    if (existing && (existing.album || existing.year || existing.genre
      || (existing.title && existing.title !== existing.parsedTitle)
      || (existing.artist && existing.artist !== existing.parsedArtist))) {
      return { ...existing, filePath: fp, ok: false, error: lastErr?.message || '读取失败' }
    }
    const stub = buildStubEntry(fp)
    stub.mtime = mtime
    stub.size = size
    stub.ok = false
    stub.error = lastErr?.message || '读取失败'
    const { filePath: _, mtime: __, size: ___, ok: ____, error: _____, ...metaOnly } = stub
    upsertCacheEntry(fp, mtime, size, metaOnly)
    return stub
  })
}

const TAG_WRITE_CACHE_KEYS = ['title', 'artist', 'albumArtist', 'album', 'year', 'genre', 'comment']

/** 标签写入后立刻更新 library_index，避免列表仍显示旧缓存，要点开文件才刷新 */
export async function refreshCacheAfterTagWrite(filePath, writtenMeta = {}) {
  ensureLibraryCacheTable()
  const fp = normalizePathKey(filePath)
  if (!fp || !fs.existsSync(fp)) return { ok: false, filePath: fp, error: '文件不存在' }

  const overlay = {}
  for (const key of TAG_WRITE_CACHE_KEYS) {
    if (writtenMeta[key] != null) overlay[key] = String(writtenMeta[key])
  }
  if (writtenMeta.lyric != null) overlay.hasLyrics = Boolean(String(writtenMeta.lyric).trim())
  if (writtenMeta.pic || writtenMeta.pictureBase64 || writtenMeta.picUrl) overlay.hasPicture = true

  const prev = getCacheEntry(fp) || buildStubEntry(fp)
  let merged = {
    ...prev,
    ...overlay,
    filePath: fp,
    fileName: path.basename(fp),
  }

  let mtime = prev.mtime || 0
  let size = prev.size || 0
  const delays = [0, 160, 360]
  let readOk = false
  for (const delay of delays) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    try {
      const st = fs.statSync(fp)
      mtime = st.mtimeMs || mtime
      size = st.size || size
    } catch {}
    try {
      const meta = await readMetaLite(fp)
      const parsed = parseFilename(path.basename(fp))
      merged = {
        ...merged,
        ...meta,
        ...overlay,
        parsedTitle: parsed.title,
        parsedArtist: parsed.artist,
        fileName: path.basename(fp),
        filePath: fp,
      }
      readOk = true
      break
    } catch {}
  }
  try {
    const st = fs.statSync(fp)
    mtime = st.mtimeMs || mtime
    size = st.size || size
  } catch {}
  upsertCacheEntry(fp, mtime, size, merged)
  return { ok: true, filePath: fp, readOk }
}

function isDiskEntryFresh(row, filePath) {
  if (!row) return false
  try {
    const st = fs.statSync(filePath)
    const diskMtime = st.mtimeMs || 0
    const diskSize = st.size || 0
    return Math.abs((row.mtime || 0) - diskMtime) < 2 && row.size === diskSize
  } catch {
    return false
  }
}

/** 旧版曾误清空「专辑名=标题」的标签，或缓存了重复帧乱码时，需强制重扫 */
function needsAlbumCacheRefresh(cached) {
  if (!cached) return false
  if (
    isLikelyTagMojibake(cached.title)
    || isLikelyTagMojibake(cached.artist)
    || isLikelyTagMojibake(cached.album)
    || isLikelyTagMojibake(cached.albumArtist)
  ) {
    return true
  }
  if (!cached.title) return false
  if (cached.album) return false
  return true
}

export function getCacheEntry(filePath) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db || !filePath) return null
  const key = normalizePathKey(filePath)
  const row = db.prepare(`
    SELECT file_path, mtime, size, meta_json, has_picture, has_lyrics, track_id
    FROM library_index WHERE file_path = ?
  `).get(key)
  if (!row) return null
  const file = rowToFile(row)
  // 列字段与 meta_json 取并集，避免 json 缺标记时列表误判「缺失」
  file.hasPicture = Boolean(file.hasPicture || row.has_picture)
  file.hasLyrics = Boolean(file.hasLyrics || row.has_lyrics)
  return file
}

/** 按稳定 trackId 取曲 */
export function getTrackById(trackId, dirsOverride = null) {
  ensureLibraryCacheTable()
  const db = getDB()
  const id = String(trackId || '').trim()
  if (!db || !id) return null
  const row = db.prepare(`
    SELECT file_path, mtime, size, meta_json, has_picture, has_lyrics, track_id,
           title, artist, album_artist, album, year, genre, duration, format, track_no
    FROM library_index WHERE track_id = ?
  `).get(id)
  if (!row) return null
  const dirs = (Array.isArray(dirsOverride) ? dirsOverride : null)
  if (dirs?.length && !isPathUnderMusicDirs(row.file_path, dirs)) return null
  const file = rowToQueryFile(row)
  file.hasPicture = Boolean(file.hasPicture || row.has_picture)
  file.hasLyrics = Boolean(file.hasLyrics || row.has_lyrics)
  try {
    const meta = sanitizeCacheMeta(JSON.parse(row.meta_json || '{}'))
    Object.assign(file, meta, { filePath: row.file_path })
    attachTrackId(file, row)
  } catch {
    attachTrackId(file, row)
  }
  return file
}

function trackFromRowId(trackId, dirsOverride = null) {
  const id = String(trackId || '').trim()
  if (!id) return null
  // 歌单显式引用的曲目：目录映射不一致时放宽一次，避免详情变空
  return getTrackById(id, dirsOverride) || getTrackById(id, null)
}

function collectPathLookupCandidates(filePath) {
  const raw = String(filePath || '').trim()
  if (!raw) return []
  const out = []
  const seen = new Set()
  const push = (p) => {
    const s = String(p || '').trim()
    if (!s || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  const mapped = mapToContainerPath(raw) || raw
  for (const base of [raw, mapped]) {
    push(base)
    push(base.replace(/\\/g, '/'))
    push(base.replace(/\//g, '\\'))
    try { push(path.resolve(base)) } catch { /* ignore */ }
    try { push(path.resolve(base.replace(/\\/g, '/'))) } catch { /* ignore */ }
  }
  return out
}

/**
 * 按文件路径查库内曲目（兼容斜杠、挂载映射差异）。
 * 用于 Subsonic 歌单 trackKeys（local:路径）解析。
 */
export function lookupLibraryTrackByPath(filePath, dirsOverride = null) {
  ensureLibraryCacheTable()
  const db = getDB()
  const raw = String(filePath || '').trim()
  if (!db || !raw) return null

  for (const candidate of collectPathLookupCandidates(raw)) {
    const entry = getCacheEntry(candidate)
    const id = entry?.trackId || entry?.id
    if (id) {
      const track = trackFromRowId(id, dirsOverride)
      if (track) return track
    }
  }

  const norms = [...new Set(
    collectPathLookupCandidates(raw).map((p) => p.replace(/\\/g, '/').toLowerCase()),
  )]
  if (norms.length) {
    try {
      const placeholders = norms.map(() => '?').join(',')
      const row = db.prepare(`
        SELECT track_id FROM library_index
        WHERE lower(replace(file_path, '\\', '/')) IN (${placeholders})
        LIMIT 1
      `).get(...norms)
      if (row?.track_id) {
        const track = trackFromRowId(row.track_id, dirsOverride)
        if (track) return track
      }
    } catch { /* ignore */ }
  }

  const base = path.basename(raw.replace(/\\/g, '/'))
  if (base && base.includes('.')) {
    try {
      const like = `%${base.replace(/[\\%_]/g, (ch) => `\\${ch}`)}`
      const rows = db.prepare(`
        SELECT track_id, file_path FROM library_index
        WHERE file_path LIKE ? ESCAPE '\\'
        LIMIT 30
      `).all(like)
      const want = raw.replace(/\\/g, '/').toLowerCase()
      const wantBase = base.toLowerCase()
      for (const row of rows || []) {
        const fp = String(row.file_path || '').replace(/\\/g, '/').toLowerCase()
        if (fp === want || fp.endsWith(`/${wantBase}`)) {
          const track = trackFromRowId(row.track_id, dirsOverride)
          if (track) return track
        }
      }
    } catch { /* ignore */ }
  }
  return null
}

/**
 * 按歌名/歌手在本地库中找同曲（导入歌单在线 key 的兜底）。
 */
export function findLibraryTrackByIdentity({ title, artist } = {}, dirsOverride = null) {
  const wantTitle = String(title || '').trim()
  const wantArtist = String(artist || '').trim()
  if (!wantTitle || !normalizeSongTitle(wantTitle)) return null

  const dirs = (Array.isArray(dirsOverride) && dirsOverride.length)
    ? dirsOverride
    : getAllMusicScanRoots()
  if (!dirs.length) return null

  const result = queryCachedTracks({
    dirs,
    page: 1,
    limit: 40,
    maxLimit: 50,
    q: wantTitle,
    sort: 'title',
  })
  const probe = { name: wantTitle, singer: wantArtist }
  for (const item of result.items || []) {
    if (!isSameSongForLibraryMatch(probe, {
      name: item.title || item.name || '',
      singer: item.artist || item.singer || '',
    })) continue
    const id = item.trackId || item.id
    if (id) {
      const track = trackFromRowId(id, dirsOverride)
      if (track) return track
    }
    return item
  }
  return null
}

/** trackId → 绝对路径 */
export function resolvePathByTrackId(trackId) {
  ensureLibraryCacheTable()
  const db = getDB()
  const id = String(trackId || '').trim()
  if (!db || !id) return ''
  const row = db.prepare('SELECT file_path FROM library_index WHERE track_id = ?').get(id)
  return row?.file_path || ''
}

/** 用 SQLite 缓存批量补全文件列表（分块 WHERE file_path IN (...)，消灭 N+1 查库与重复 stat） */
export function enrichFilesFromCache(files) {
  const list = Array.isArray(files) ? files : []
  if (!list.length) return []
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return list

  const keySet = new Set()
  const keyList = []
  for (const file of list) {
    const fp = file?.filePath
    if (!fp) continue
    const key = normalizePathKey(fp)
    if (!key || keySet.has(key)) continue
    keySet.add(key)
    keyList.push(key)
  }
  if (!keyList.length) return list

  const cachedMap = new Map()
  const CHUNK_SIZE = 500
  for (let i = 0; i < keyList.length; i += CHUNK_SIZE) {
    const chunk = keyList.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(',')
    try {
      const rows = db.prepare(`
        SELECT file_path, mtime, size, meta_json, has_picture, has_lyrics, track_id
        FROM library_index WHERE file_path IN (${placeholders})
      `).all(...chunk)
      for (const row of rows) {
        const entry = rowToFile(row)
        entry.hasPicture = Boolean(entry.hasPicture || row.has_picture)
        entry.hasLyrics = Boolean(entry.hasLyrics || row.has_lyrics)
        cachedMap.set(normalizePathKey(row.file_path), entry)
      }
    } catch { /* ignore */ }
  }

  return list.map((file) => {
    const fp = file?.filePath
    if (!fp) return file
    const key = normalizePathKey(fp)
    const cached = cachedMap.get(key)
    if (!cached) return file
    let fresh = false
    if (Number(file.mtime) > 0 && Number(file.size) >= 0 && file.size !== undefined) {
      fresh = Math.abs((cached.mtime || 0) - Number(file.mtime)) < 2 && (cached.size || 0) === Number(file.size)
    } else {
      fresh = isDiskEntryFresh(cached, fp)
    }
    if (!fresh || needsAlbumCacheRefresh(cached)) return file
    return {
      ...file,
      ...cached,
      filePath: fp,
      fileName: file.fileName || cached.fileName || path.basename(fp),
    }
  })
}

/**
 * 从 library_index 按目录范围分页读取标签文件（供 POST /api/tag/scan 优先走主键 B-Tree 索引，避免主线程 30 万次 statSync）。
 * @param {string} dirPath
 * @param {{ recursive?: boolean, page?: number|null, limit?: number|null, defaultCap?: number }} [opts]
 * @returns {{ items: object[], total: number, page: number, limit: number, hasMore: boolean, truncated: boolean }}
 */
export function queryTagFilesFromIndex(dirPath, {
  recursive = true,
  page = null,
  limit = null,
  defaultCap = 2000,
} = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db || !dirPath) {
    return { items: [], total: 0, page: 1, limit: 0, hasMore: false, truncated: false }
  }
  const base = normalizePathKey(dirPath)
  const filter = buildDirSqlFilter([base])
  if (!filter) {
    return { items: [], total: 0, page: 1, limit: 0, hasMore: false, truncated: false }
  }

  const clauses = [`(${filter.where})`]
  const params = [...filter.params]

  if (!recursive) {
    const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`
    // SQLite substr 是 1-based：去掉目录前缀后不应再包含路径分隔符
    clauses.push('instr(substr(file_path, ?), ?) = 0')
    params.push(prefix.length + 1, path.sep)
  }

  const where = clauses.join(' AND ')
  const versionKey = getLibraryCacheVersionKey()
  const countCacheKey = `${base}\n${recursive ? '1' : '0'}`
  const cachedCount = tagDirCountCache.get(countCacheKey)
  let total = 0
  if (cachedCount && cachedCount.db === db && cachedCount.versionKey === versionKey) {
    total = cachedCount.total
  } else {
    total = db.prepare(`SELECT COUNT(*) AS n FROM library_index WHERE ${where}`).get(...params)?.n || 0
    setBoundedMapEntry(tagDirCountCache, countCacheKey, { db, versionKey, total }, 64)
  }
  if (!total) {
    return { items: [], total: 0, page: 1, limit: limit ? clampInt(limit, 200, 1, 500) : 0, hasMore: false, truncated: false }
  }

  const paginated = page != null || limit != null
  const safePage = paginated ? clampInt(page, 1, 1, 1_000_000) : 1
  const safeLimit = paginated
    ? clampInt(limit, 200, 1, 500)
    : clampInt(defaultCap, 2000, 1, 5000)
  const offset = (safePage - 1) * safeLimit

  const rows = db.prepare(`
    SELECT file_path, mtime, size, title, artist, album_artist, album, year, genre,
           duration, format, track_no, has_picture, has_lyrics, track_id
    FROM library_index
    WHERE ${where}
    ORDER BY file_path ASC
    LIMIT ? OFFSET ?
  `).all(...params, safeLimit, offset)

  const items = rows.map((row) => {
    const fileName = path.basename(row.file_path || '')
    const parsed = (!row.title || !row.artist) ? parseFilename(fileName) : null
    return attachTrackId({
      filePath: row.file_path,
      fileName,
      mtime: row.mtime || 0,
      size: row.size || 0,
      parsedTitle: row.title || parsed?.title || '',
      parsedArtist: row.artist || parsed?.artist || '',
      title: row.title || parsed?.title || '',
      artist: row.artist || parsed?.artist || '',
      albumArtist: row.album_artist || '',
      album: row.album || '',
      year: row.year || '',
      genre: row.genre || '',
      comment: '',
      duration: row.duration || 0,
      format: row.format || '',
      track: row.track_no || '',
      hasPicture: Boolean(row.has_picture),
      hasLyrics: Boolean(row.has_lyrics),
      lyric: '',
      pictureBase64: '',
      _fromIndex: true,
    }, row)
  })

  const hasMore = offset + items.length < total
  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    hasMore,
    truncated: !paginated && hasMore,
  }
}

/** 优先读缓存，未命中再扫描并写入 library_index（音乐库与标签编辑共用） */
export async function readBatchFromCacheOrScan(filePaths) {
  const list = [...new Set((filePaths || []).map(String).filter(Boolean))]
  if (!list.length) return []

  const hits = []
  const pending = []

  for (const fp of list) {
    const cached = getCacheEntry(fp)
    if (cached && isDiskEntryFresh(cached, fp) && !needsAlbumCacheRefresh(cached)) {
      hits.push({ ...cached, filePath: fp, ok: true })
      continue
    }
    let mtime = 0
    let size = 0
    try {
      const st = fs.statSync(fp)
      mtime = st.mtimeMs || 0
      size = st.size || 0
    } catch {}
    pending.push({ filePath: fp, mtime, size })
  }

  const scanned = pending.length ? await scanBatchAndCache(pending) : []
  const order = new Map(list.map((fp, idx) => [normalizePathKey(fp), idx]))
  return [...hits, ...scanned].sort((a, b) => {
    const ia = order.get(normalizePathKey(a.filePath)) ?? 0
    const ib = order.get(normalizePathKey(b.filePath)) ?? 0
    return ia - ib
  })
}

/** 若缓存与磁盘 mtime/size 一致则返回缓存条目 */
export function getFreshCacheEntry(filePath) {
  const entry = getCacheEntry(filePath)
  if (!entry || !isDiskEntryFresh(entry, filePath)) return null
  return entry
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function escapeLike(text) {
  return String(text || '').replace(/([%_\\])/g, '\\$1')
}

function tracksOrderSql(sort) {
  switch (String(sort || 'mtime')) {
    case 'title':
      return 'title COLLATE NOCASE ASC, file_path ASC'
    case 'artist':
      return 'artist COLLATE NOCASE ASC, title COLLATE NOCASE ASC'
    case 'album':
      return 'album COLLATE NOCASE ASC, track_no ASC, title COLLATE NOCASE ASC'
    case 'mtime':
    case 'recent':
    default:
      return 'mtime DESC, file_path ASC'
  }
}

function rowToQueryFile(row) {
  const fileName = path.basename(row.file_path || '')
  return attachTrackId({
    filePath: row.file_path,
    mtime: row.mtime,
    size: row.size,
    fileName,
    title: row.title || '',
    artist: row.artist || '',
    albumArtist: row.album_artist || '',
    album: row.album || '',
    year: row.year || '',
    genre: row.genre || '',
    duration: row.duration || 0,
    format: row.format || '',
    track: row.track_no || '',
    hasPicture: Boolean(row.has_picture),
    hasLyrics: Boolean(row.has_lyrics),
    sampleRate: Number(row.sample_rate) || 0,
    bitsPerSample: Number(row.bits_per_sample) || 0,
    parsedTitle: row.title || '',
    parsedArtist: row.artist || '',
  }, row)
}

/**
 * 分页曲目查询（不返回全库）
 * @returns {{ items: object[], total: number, page: number, limit: number }}
 */
export function queryCachedTracks(opts = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return { items: [], total: 0, page: 1, limit: 50 }

  const page = clampInt(opts.page, 1, 1, 1_000_000)
  // Subsonic 全库分页可能一次要更多；默认上限仍 200，opts.maxLimit 可放宽
  const maxLimit = clampInt(opts.maxLimit, 200, 1, 2000)
  const limit = clampInt(opts.limit, 50, 1, maxLimit)
  const offset = opts.offset != null
    ? clampInt(opts.offset, 0, 0, 10_000_000)
    : (page - 1) * limit

  const dirs = (Array.isArray(opts.dirs) ? opts.dirs : getMusicPaths()).filter(Boolean)
  const clauses = []
  const params = []
  const filter = buildDirSqlFilter(dirs)
  if (!filter) return { items: [], total: 0, page, limit }
  clauses.push(`(${filter.where})`)
  params.push(...filter.params)

  const keyword = String(opts.q || '').trim()
  if (keyword) {
    const like = `%${escapeLike(keyword)}%`
    clauses.push(`(
      title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' OR album LIKE ? ESCAPE '\\'
      OR album_artist LIKE ? ESCAPE '\\' OR genre LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\'
    )`)
    params.push(like, like, like, like, like, like)
  }

  const artist = String(opts.artist || '').trim()
  if (artist) {
    pushArtistMatchFilter(clauses, params, artist)
  }

  const album = String(opts.album || '').trim()
  if (album) {
    // 与 queryAlbums 的 album_name 对齐：空标签在列表里显示为「未知专辑」
    if (album === '未知专辑') {
      clauses.push("(NULLIF(TRIM(album), '') IS NULL OR album = ? COLLATE NOCASE)")
      params.push(album)
    } else {
      clauses.push('album = ? COLLATE NOCASE')
      params.push(album)
    }
  }
  const albumArtist = String(opts.albumArtist || '').trim()
  if (albumArtist) {
    // 与 queryAlbums 的 artist_name 表达式对齐（勿用 ""，SQLite 会当成标识符）
    clauses.push(`(
      CASE
        WHEN NULLIF(album_artist, '') IS NOT NULL THEN album_artist
        WHEN NULLIF(artist, '') IS NOT NULL THEN artist
        ELSE '未知艺术家'
      END
    ) = ? COLLATE NOCASE`)
    params.push(albumArtist)
  }
  const genre = String(opts.genre || '').trim()
  if (genre) {
    const like = `%${escapeLike(genre)}%`
    clauses.push("(genre = ? COLLATE NOCASE OR genre LIKE ? ESCAPE '\\')")
    params.push(genre, like)
  }

  const where = clauses.join(' AND ')
  const order = tracksOrderSql(opts.sort)
  const total = db.prepare(`SELECT COUNT(*) AS n FROM library_index WHERE ${where}`).get(...params)?.n || 0
  const baseSelect = `
    SELECT file_path, mtime, size, title, artist, album_artist, album, year, genre,
           duration, format, track_no, has_picture, has_lyrics, track_id`
  const rows = allRowsWithMetaSpec(
    db,
    `${baseSelect},${META_SPEC_SELECT_COLS}
     FROM library_index
     WHERE ${where}
     ORDER BY ${order}
     LIMIT ? OFFSET ?`,
    `${baseSelect}
     FROM library_index
     WHERE ${where}
     ORDER BY ${order}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  )

  return {
    items: rows.map(rowToQueryFile),
    total,
    page,
    limit,
  }
}

/** 按路径批量取曲目（歌单 / 收藏解析，限制数量） */
export function queryTracksByPaths(paths, { limit = 500 } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return []
  const list = [...new Set((paths || []).map((p) => normalizePathKey(p)).filter(Boolean))].slice(0, clampInt(limit, 500, 1, 2000))
  if (!list.length) return []
  const placeholders = list.map(() => '?').join(',')
  const baseSelect = `
    SELECT file_path, mtime, size, title, artist, album_artist, album, year, genre,
           duration, format, track_no, has_picture, has_lyrics, track_id`
  const rows = allRowsWithMetaSpec(
    db,
    `${baseSelect},${META_SPEC_SELECT_COLS}
     FROM library_index
     WHERE file_path IN (${placeholders})`,
    `${baseSelect}
     FROM library_index
     WHERE file_path IN (${placeholders})`,
    list,
  )
  const map = new Map(rows.map((r) => [normalizePathKey(r.file_path), rowToQueryFile(r)]))
  return list.map((p) => map.get(p)).filter(Boolean)
}

function artistNamesForIndex(artistRaw) {
  const names = splitArtists(artistRaw || '').filter((n) => n && n !== '未知艺术家')
  if (!names.length) return []
  if (names.length === 1) return names
  return [...names, VARIOUS_ARTISTS_NAME]
}

function artistToId(name) {
  return encodeURIComponent(String(name || ''))
}

/** SQL：判定多歌手署名（与 splitArtists 分隔符大致对齐，不拆中文「和/与」） */
const MULTI_ARTIST_SQL = `(
  instr(artist, ' / ') > 0 OR instr(artist, '/') > 0
  OR instr(artist, ';') > 0 OR instr(artist, '|') > 0
  OR instr(artist, '_') > 0
  OR instr(artist, '、') > 0 OR instr(artist, '，') > 0 OR instr(artist, ',') > 0
  OR instr(artist, '&') > 0 OR instr(artist, '＆') > 0 OR instr(artist, '×') > 0
  OR instr(lower(artist), ' feat') > 0 OR instr(lower(artist), ' ft') > 0
  OR instr(lower(artist), ' featuring') > 0
)`

/** 单歌手：精确匹配，或作为多歌手串中的一员 */
function pushArtistMatchFilter(clauses, params, artist) {
  const name = String(artist || '').trim()
  if (!name) return
  if (name === VARIOUS_ARTISTS_NAME) {
    clauses.push(MULTI_ARTIST_SQL)
    return
  }
  const esc = escapeLike(name)
  clauses.push(`(
    artist = ? COLLATE NOCASE
    OR album_artist = ? COLLATE NOCASE
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
    OR artist LIKE ? ESCAPE '\\'
  )`)
  params.push(
    name,
    name,
    // A / B
    `${esc} / %`,
    `% / ${esc}`,
    `% / ${esc} / %`,
    // A_B
    `${esc}\\_%`,
    `%\\_${esc}`,
    `%\\_${esc}\\_%`,
    // 、 ， ,
    `${esc}、%`,
    `%、${esc}`,
    `${esc}，%`,
    `%，${esc}`,
    `${esc},%`,
    `%,${esc}`,
  )
}

function buildDirsCacheKey(dirs) {
  return [...new Set((dirs || []).map((d) => normalizePathKey(d)).filter(Boolean))].sort().join('\n')
}

function sortArtistItems(items, sort, q = '') {
  return [...items].sort((a, b) => {
    if (sort === 'name') {
      const ia = ARTIST_INITIAL_ORDER.get(a.initial) ?? ARTIST_INITIAL_ORDER.size
      const ib = ARTIST_INITIAL_ORDER.get(b.initial) ?? ARTIST_INITIAL_ORDER.size
      if (ia !== ib) return ia - ib
      const cmp = artistPinyinCollator.compare(a.name, b.name)
      if (cmp !== 0) return cmp
      return a.name.localeCompare(b.name)
    }
    if (a.name === VARIOUS_ARTISTS_NAME && b.name !== VARIOUS_ARTISTS_NAME) return -1
    if (b.name === VARIOUS_ARTISTS_NAME && a.name !== VARIOUS_ARTISTS_NAME) return 1
    if (sort === 'relevance' && q) {
      const an = String(a.name || '').toLowerCase()
      const bn = String(b.name || '').toLowerCase()
      const ae = an === q ? 0 : 1
      const be = bn === q ? 0 : 1
      if (ae !== be) return ae - be
      const as = an.startsWith(q) ? 0 : 1
      const bs = bn.startsWith(q) ? 0 : 1
      if (as !== bs) return as - bs
      if ((b.trackCount || 0) !== (a.trackCount || 0)) return (b.trackCount || 0) - (a.trackCount || 0)
      return an.localeCompare(bn, 'zh-CN')
    }
    if (sort === 'recent') return (b.latestMtime || 0) - (a.latestMtime || 0)
    return b.trackCount - a.trackCount || (b.latestMtime || 0) - (a.latestMtime || 0)
  })
}

function getArtistsAggregate(db, dirs, filter) {
  const versionKey = getLibraryCacheVersionKey()
  const dirsKey = buildDirsCacheKey(dirs)
  const hit = artistsAggCache.get(dirsKey)
  if (hit && hit.db === db && hit.versionKey === versionKey) {
    return hit
  }

  const stmt = db.prepare(`
    SELECT file_path, artist, album, mtime, has_picture
    FROM library_index
    WHERE ${filter.where}
  `)
  const map = new Map()
  for (const row of stmt.iterate(...filter.params)) {
    const names = artistNamesForIndex(row.artist)
    for (const name of names) {
      const id = artistToId(name)
      let entry = map.get(id)
      if (!entry) {
        entry = {
          id,
          name,
          trackCount: 0,
          albumSet: new Set(),
          latestMtime: 0,
          coverPath: '',
        }
        map.set(id, entry)
      }
      entry.trackCount += 1
      if (row.album) entry.albumSet.add(row.album)
      if ((row.mtime || 0) > entry.latestMtime) entry.latestMtime = row.mtime || 0
      if (!entry.coverPath && row.has_picture) entry.coverPath = row.file_path
    }
  }

  const initialCounts = createEmptyInitialCounts()
  const byLowerName = new Map()
  const allItems = []
  for (const a of map.values()) {
    const initial = getPinyinInitial(a.name)
    initialCounts[initial] = (initialCounts[initial] || 0) + 1
    const item = {
      id: a.id,
      name: a.name,
      initial,
      trackCount: a.trackCount,
      albumCount: a.albumSet.size,
      latestMtime: a.latestMtime,
      coverPath: a.coverPath,
    }
    allItems.push(item)
    const lower = a.name.toLowerCase()
    const prev = byLowerName.get(lower)
    if (!prev) {
      byLowerName.set(lower, { trackCount: item.trackCount, albumCount: item.albumCount })
    } else {
      prev.trackCount += item.trackCount
      prev.albumCount = Math.max(prev.albumCount, item.albumCount)
    }
  }

  const agg = {
    db,
    versionKey,
    allItems,
    initialCounts,
    byLowerName,
    sortedBy: new Map(),
  }
  setBoundedMapEntry(artistsAggCache, dirsKey, agg, AGG_CACHE_MAX_DIRS)
  return agg
}

/**
 * 按歌手名批量取本地曲数/专辑数（复用聚合缓存，供收藏列表等）
 * @param {string[]} names
 * @param {{ dirs?: string[] }} [opts]
 * @returns {Record<string, { trackCount: number, albumCount: number }>}
 */
export function queryArtistStatsByNames(names = [], opts = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const want = new Map()
  for (const raw of names || []) {
    const name = String(raw || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (!want.has(key)) want.set(key, name)
  }
  const empty = {}
  if (!db || !want.size) return empty

  const dirs = (Array.isArray(opts.dirs) ? opts.dirs : getAllMusicScanRoots()).filter(Boolean)
  const filter = buildDirSqlFilter(dirs)
  if (!filter) return empty

  const agg = getArtistsAggregate(db, dirs, filter)
  const out = {}
  for (const [key, displayName] of want) {
    const hit = agg.byLowerName.get(key)
    out[displayName] = {
      trackCount: hit?.trackCount || 0,
      albumCount: hit?.albumCount || 0,
    }
  }
  return out
}

const ARTIST_INITIAL_ORDER = new Map(INITIAL_LETTERS.map((letter, idx) => [letter, idx]))
const artistPinyinCollator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' })

function createEmptyInitialCounts() {
  const counts = {}
  for (const letter of INITIAL_LETTERS) counts[letter] = 0
  return counts
}

/**
 * 歌手聚合（服务端）；多歌手归「群星」，同时每位歌手下独立出现
 */
export function queryArtists(opts = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const page = clampInt(opts.page, 1, 1, 1_000_000)
  const limit = clampInt(opts.limit, 48, 1, 200)
  if (!db) {
    return { items: [], total: 0, totalAll: 0, initialCounts: createEmptyInitialCounts(), page, limit }
  }

  const dirs = (Array.isArray(opts.dirs) ? opts.dirs : getAllMusicScanRoots()).filter(Boolean)
  const filter = buildDirSqlFilter(dirs)
  if (!filter) {
    return { items: [], total: 0, totalAll: 0, initialCounts: createEmptyInitialCounts(), page, limit }
  }

  const agg = getArtistsAggregate(db, dirs, filter)
  const q = String(opts.q || '').trim().toLowerCase()
  const rawInitial = String(opts.initial || '').trim().toUpperCase()
  const hasInitial = isValidInitial(rawInitial)
  const sort = String(opts.sort || 'count')

  let sorted
  let totalAll
  let initialCounts

  if (!q && !hasInitial) {
    totalAll = agg.allItems.length
    initialCounts = { ...agg.initialCounts }
    sorted = agg.sortedBy.get(sort)
    if (!sorted) {
      sorted = sortArtistItems(agg.allItems, sort, '')
      agg.sortedBy.set(sort, sorted)
    }
  } else {
    let baseList = agg.allItems
    if (q) {
      initialCounts = createEmptyInitialCounts()
      const matched = []
      for (const a of agg.allItems) {
        if (!a.name.toLowerCase().includes(q)) continue
        initialCounts[a.initial] = (initialCounts[a.initial] || 0) + 1
        matched.push(a)
      }
      baseList = matched
    } else {
      initialCounts = { ...agg.initialCounts }
    }
    totalAll = baseList.length
    const filtered = hasInitial ? baseList.filter((a) => a.initial === rawInitial) : baseList
    sorted = sortArtistItems(filtered, sort, q)
  }

  const total = sorted.length
  const start = (page - 1) * limit
  const items = sorted.slice(start, start + limit)
  return { items, total, totalAll, initialCounts, page, limit }
}

function sortAlbumItems(items, sort) {
  return [...items].sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name, 'zh-CN')
    if (sort === 'artist') return a.artist.localeCompare(b.artist, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN')
    if (sort === 'count') return b.trackCount - a.trackCount
    return (b.latestMtime || 0) - (a.latestMtime || 0)
  })
}

function mapAlbumRows(rows) {
  return rows.map((r) => {
    const albumName = r.album_name || '未知专辑'
    const artistName = r.artist_name || '未知艺术家'
    return {
      id: `${encodeURIComponent(artistName)}::${encodeURIComponent(albumName)}`,
      name: albumName,
      artist: artistName,
      trackCount: r.track_count || 0,
      latestMtime: r.latest_mtime || 0,
      year: r.year || '',
      genre: r.genre || '',
      coverPath: r.cover_path || '',
    }
  }).filter((a) => a.name !== '未知专辑' || a.trackCount > 0)
}

function getAlbumsDirCache(db, dirs) {
  const versionKey = getLibraryCacheVersionKey()
  const dirsKey = buildDirsCacheKey(dirs)
  const hit = albumsAggCache.get(dirsKey)
  if (hit && hit.db === db && hit.versionKey === versionKey) {
    return hit
  }
  const entry = {
    db,
    versionKey,
    allItems: null,
    sortedBy: new Map(),
    filteredBy: new Map(),
  }
  setBoundedMapEntry(albumsAggCache, dirsKey, entry, AGG_CACHE_MAX_DIRS)
  return entry
}

/**
 * 专辑聚合（服务端）
 */
export function queryAlbums(opts = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const page = clampInt(opts.page, 1, 1, 1_000_000)
  const limit = clampInt(opts.limit, 48, 1, 200)
  if (!db) return { items: [], total: 0, page, limit }

  const dirs = (Array.isArray(opts.dirs) ? opts.dirs : getAllMusicScanRoots()).filter(Boolean)
  const filter = buildDirSqlFilter(dirs)
  if (!filter) return { items: [], total: 0, page, limit }

  const q = String(opts.q || '').trim()
  const album = String(opts.album || '').trim()
  const albumArtist = String(opts.albumArtist || '').trim()
  const artist = String(opts.artist || '').trim()
  const sort = String(opts.sort || 'recent')
  const cacheEntry = getAlbumsDirCache(db, dirs)

  const hasFilter = Boolean(q || album || albumArtist || artist)
  let sorted

  if (!hasFilter) {
    if (!cacheEntry.allItems) {
      const rows = db.prepare(`
        SELECT
          CASE WHEN NULLIF(album, '') IS NULL THEN '未知专辑' ELSE album END AS album_name,
          CASE
            WHEN NULLIF(album_artist, '') IS NOT NULL THEN album_artist
            WHEN NULLIF(artist, '') IS NOT NULL THEN artist
            ELSE '未知艺术家'
          END AS artist_name,
          COUNT(*) AS track_count,
          MAX(mtime) AS latest_mtime,
          MAX(year) AS year,
          MAX(genre) AS genre,
          MAX(CASE WHEN has_picture = 1 THEN file_path ELSE NULL END) AS cover_path
        FROM library_index
        WHERE ${filter.where}
        GROUP BY album_name, artist_name
      `).all(...filter.params)
      cacheEntry.allItems = mapAlbumRows(rows)
    }
    sorted = cacheEntry.sortedBy.get(sort)
    if (!sorted) {
      sorted = sortAlbumItems(cacheEntry.allItems, sort)
      cacheEntry.sortedBy.set(sort, sorted)
    }
  } else {
    const filterKey = JSON.stringify([q, album, albumArtist, artist])
    let baseList = cacheEntry.filteredBy.get(filterKey)
    if (!baseList) {
      const params = [...filter.params]
      let where = filter.where
      if (q) {
        const like = `%${escapeLike(q)}%`
        where = `(${where}) AND (album LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' OR album_artist LIKE ? ESCAPE '\\')`
        params.push(like, like, like)
      }
      if (album) {
        if (album === '未知专辑') {
          where = `(${where}) AND (NULLIF(TRIM(album), '') IS NULL OR album = ? COLLATE NOCASE)`
          params.push(album)
        } else {
          where = `(${where}) AND album = ? COLLATE NOCASE`
          params.push(album)
        }
      }
      if (albumArtist) {
        where = `(${where}) AND (
          CASE
            WHEN NULLIF(album_artist, '') IS NOT NULL THEN album_artist
            WHEN NULLIF(artist, '') IS NOT NULL THEN artist
            ELSE '未知艺术家'
          END
        ) = ? COLLATE NOCASE`
        params.push(albumArtist)
      }
      if (artist && !albumArtist) {
        const albumClauses = []
        const albumParams = []
        pushArtistMatchFilter(albumClauses, albumParams, artist)
        if (albumClauses.length) {
          where = `(${where}) AND (${albumClauses.join(' AND ')})`
          params.push(...albumParams)
        }
      }

      const rows = db.prepare(`
        SELECT
          CASE WHEN NULLIF(album, '') IS NULL THEN '未知专辑' ELSE album END AS album_name,
          CASE
            WHEN NULLIF(album_artist, '') IS NOT NULL THEN album_artist
            WHEN NULLIF(artist, '') IS NOT NULL THEN artist
            ELSE '未知艺术家'
          END AS artist_name,
          COUNT(*) AS track_count,
          MAX(mtime) AS latest_mtime,
          MAX(year) AS year,
          MAX(genre) AS genre,
          MAX(CASE WHEN has_picture = 1 THEN file_path ELSE NULL END) AS cover_path
        FROM library_index
        WHERE ${where}
        GROUP BY album_name, artist_name
      `).all(...params)
      baseList = mapAlbumRows(rows)
      setBoundedMapEntry(cacheEntry.filteredBy, filterKey, baseList, ALBUMS_FILTERED_CACHE_MAX)
    }
    sorted = sortAlbumItems(baseList, sort)
  }

  const total = sorted.length
  const start = (page - 1) * limit
  const items = sorted.slice(start, start + limit)
  return { items, total, page, limit }
}

/** 曲库总数（轻量）；可传入 dirs 限定当前用户可见范围（含空数组=无可见） */
export function countCachedTracks(dirsOverride = null) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return 0
  const dirs = (Array.isArray(dirsOverride) ? dirsOverride : getAllMusicScanRoots()).filter(Boolean)
  const filter = buildDirSqlFilter(dirs)
  if (!filter) return 0
  return db.prepare(`SELECT COUNT(*) AS n FROM library_index WHERE ${filter.where}`).get(...filter.params)?.n || 0
}

function splitGenreTags(genreRaw) {
  const raw = String(genreRaw || '').trim()
  if (!raw) return []
  const parts = raw.split(/[/;；、,，|]/).map((s) => s.trim()).filter(Boolean)
  return parts.length ? parts : []
}

function genreToId(name) {
  return encodeURIComponent(String(name || ''))
}

function sortGenreItems(items, sort) {
  return [...items].sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name, 'zh-CN')
    if (sort === 'recent') return (b.latestMtime || 0) - (a.latestMtime || 0)
    return b.trackCount - a.trackCount || (b.latestMtime || 0) - (a.latestMtime || 0)
  })
}

function getGenresAggregate(db, dirs, filter) {
  const versionKey = getLibraryCacheVersionKey()
  const dirsKey = buildDirsCacheKey(dirs)
  const hit = genresAggCache.get(dirsKey)
  if (hit && hit.db === db && hit.versionKey === versionKey) {
    return hit
  }

  const stmt = db.prepare(`
    SELECT file_path, artist, genre, mtime, has_picture
    FROM library_index
    WHERE ${filter.where}
  `)
  const map = new Map()
  for (const row of stmt.iterate(...filter.params)) {
    const tags = splitGenreTags(row.genre)
    if (!tags.length) continue
    for (const name of tags) {
      if (name === '未知风格') continue
      const id = genreToId(name)
      let entry = map.get(id)
      if (!entry) {
        entry = {
          id,
          name,
          trackCount: 0,
          artistSet: new Set(),
          latestMtime: 0,
          coverPath: '',
        }
        map.set(id, entry)
      }
      entry.trackCount += 1
      if (row.artist) entry.artistSet.add(row.artist)
      if ((row.mtime || 0) > entry.latestMtime) entry.latestMtime = row.mtime || 0
      if (!entry.coverPath && row.has_picture) entry.coverPath = row.file_path
    }
  }

  const allItems = [...map.values()].map((g) => ({
    id: g.id,
    name: g.name,
    trackCount: g.trackCount,
    artistCount: g.artistSet.size,
    latestMtime: g.latestMtime,
    coverPath: g.coverPath,
  }))
  const agg = {
    db,
    versionKey,
    allItems,
    sortedBy: new Map(),
  }
  setBoundedMapEntry(genresAggCache, dirsKey, agg, AGG_CACHE_MAX_DIRS)
  return agg
}

/**
 * 风格聚合（一首歌可属多个标签）；排除「未知风格」
 */
export function queryGenres(opts = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  const page = clampInt(opts.page, 1, 1, 1_000_000)
  const limit = clampInt(opts.limit, 48, 1, 200)
  if (!db) return { items: [], total: 0, page, limit }

  const dirs = (Array.isArray(opts.dirs) ? opts.dirs : getAllMusicScanRoots()).filter(Boolean)
  const filter = buildDirSqlFilter(dirs)
  if (!filter) return { items: [], total: 0, page, limit }

  const agg = getGenresAggregate(db, dirs, filter)
  const q = String(opts.q || '').trim().toLowerCase()
  const sort = String(opts.sort || 'count')

  let sorted
  if (!q) {
    sorted = agg.sortedBy.get(sort)
    if (!sorted) {
      sorted = sortGenreItems(agg.allItems, sort)
      agg.sortedBy.set(sort, sorted)
    }
  } else {
    const filtered = agg.allItems.filter((g) => g.name.toLowerCase().includes(q))
    sorted = sortGenreItems(filtered, sort)
  }

  const total = sorted.length
  const start = (page - 1) * limit
  const items = sorted.slice(start, start + limit)
  return { items, total, page, limit }
}

/**
 * 需要情绪分析的曲目：未分析 / 失败 / 文件已变。
 * includeStale=true 时额外纳入旧算法版本（用于「按新算法重分析」）。
 */
export function listMoodAnalyzePending({ algoVersion = 1, limit = 0, includeStale = false } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return []
  const ver = Math.floor(Number(algoVersion) || 0)
  const staleClause = includeStale && ver > 0
    ? ' OR (mood_status = \'ok\' AND mood_version > 0 AND mood_version != ?)'
    : ''
  const sql = `
    SELECT file_path, mtime, size, title, artist, album, genre, duration
    FROM library_index
    WHERE mood_status = ''
       OR mood_status = 'pending'
       OR mood_status = 'error'
       OR ABS(mood_file_mtime - mtime) > 0.5
       ${staleClause}
    ORDER BY mtime DESC
  `
  const bind = includeStale && ver > 0 ? [ver] : []
  const rows = limit > 0
    ? db.prepare(`${sql} LIMIT ?`).all(...bind, limit)
    : db.prepare(sql).all(...bind)
  return rows.map((r) => ({
    filePath: r.file_path,
    mtime: r.mtime || 0,
    size: r.size || 0,
    title: r.title || '',
    artist: r.artist || '',
    album: r.album || '',
    genre: r.genre || '',
    duration: r.duration || 0,
  }))
}

export function getMoodAnalyzeStats({ algoVersion = 1, dirs = null } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) {
    return { total: 0, analyzed: 0, pending: 0, skipped: 0, error: 0 }
  }
  void algoVersion
  const filter = buildDirSqlFilter(dirs)
  const whereExtra = filter ? ` AND (${filter.where})` : ''
  const params = filter ? filter.params : []
  const total = db.prepare(`SELECT COUNT(*) AS c FROM library_index WHERE 1=1${whereExtra}`).get(...params)?.c || 0
  const analyzed = db.prepare(`
    SELECT COUNT(*) AS c FROM library_index
    WHERE mood_status = 'ok' AND ABS(mood_file_mtime - mtime) <= 0.5${whereExtra}
  `).get(...params)?.c || 0
  const skipped = db.prepare(`
    SELECT COUNT(*) AS c FROM library_index WHERE mood_status = 'skipped'${whereExtra}
  `).get(...params)?.c || 0
  const error = db.prepare(`
    SELECT COUNT(*) AS c FROM library_index WHERE mood_status = 'error'${whereExtra}
  `).get(...params)?.c || 0
  const pending = Math.max(0, total - analyzed - skipped)
  return { total, analyzed, pending, skipped, error }
}

export function updateMoodResult(filePath, result = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return false
  const key = normalizePathKey(filePath)
  const status = String(result.status || '').trim() || 'ok'
  const valence = result.valence == null ? null : Number(result.valence)
  const arousal = result.arousal == null ? null : Number(result.arousal)
  const rawValence = result.rawValence == null
    ? (Number.isFinite(valence) ? valence : null)
    : Number(result.rawValence)
  const rawArousal = result.rawArousal == null
    ? (Number.isFinite(arousal) ? arousal : null)
    : Number(result.rawArousal)
  const bpm = Number(result.bpm) || 0
  const version = Number(result.version) || 0
  const fileMtime = Number(result.fileMtime) || 0
  db.prepare(`
    UPDATE library_index SET
      mood_valence = ?,
      mood_arousal = ?,
      mood_raw_valence = ?,
      mood_raw_arousal = ?,
      mood_bpm = ?,
      mood_status = ?,
      mood_version = ?,
      mood_analyzed_at = unixepoch(),
      mood_file_mtime = ?
    WHERE file_path = ?
  `).run(
    Number.isFinite(valence) ? valence : null,
    Number.isFinite(arousal) ? arousal : null,
    Number.isFinite(rawValence) ? rawValence : null,
    Number.isFinite(rawArousal) ? rawArousal : null,
    bpm,
    status,
    version,
    fileMtime,
    key,
  )
  return true
}

/**
 * 按库内 raw 情绪百分位写回展示坐标（相对分布）。
 * 仅处理指定 mood_version；AI 通道版本不要调用。
 * @returns {{ updated: number }}
 */
export function recalibrateMoodPercentiles({ version, dirs = null } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return { updated: 0 }
  const ver = Number(version)
  if (!Number.isFinite(ver)) return { updated: 0 }

  const filter = buildDirSqlFilter(dirs)
  if (dirs && !filter) return { updated: 0 }
  const whereExtra = filter ? ` AND (${filter.where})` : ''
  const baseParams = filter ? filter.params : []

  const rows = db.prepare(`
    SELECT file_path, mood_raw_valence, mood_raw_arousal
    FROM library_index
    WHERE mood_status = 'ok'
      AND mood_version = ?
      AND mood_raw_valence IS NOT NULL
      AND mood_raw_arousal IS NOT NULL${whereExtra}
  `).all(ver, ...baseParams)

  if (rows.length < 2) return { updated: 0 }

  const xs = rows.map((r) => Number(r.mood_raw_valence)).filter(Number.isFinite).sort((a, b) => a - b)
  const ys = rows.map((r) => Number(r.mood_raw_arousal)).filter(Number.isFinite).sort((a, b) => a - b)
  if (xs.length < 2 || ys.length < 2) return { updated: 0 }

  function percentileRank(sorted, value) {
    const n = sorted.length
    if (n <= 1) return 0.5
    // 已排序：二分找下界 / 上界，避免 14 万行时 O(n²) 卡死主线程
    let lo = 0
    let hi = n
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid] < value) lo = mid + 1
      else hi = mid
    }
    const first = lo
    lo = first
    hi = n
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid] <= value) lo = mid + 1
      else hi = mid
    }
    const eq = lo - first
    return (first + eq * 0.5) / n
  }

  function rankToSigned(rank01) {
    // 轻微拉开中段，避免全挤在 0 附近
    const x = Math.min(1, Math.max(0, rank01))
    const curved = 0.55 * x + 0.45 * (x * x * (3 - 2 * x))
    return Math.round((curved * 2 - 1) * 1000) / 1000
  }

  const upd = db.prepare(`
    UPDATE library_index SET mood_valence = ?, mood_arousal = ?
    WHERE file_path = ?
  `)
  const tx = db.transaction((list) => {
    let n = 0
    for (const r of list) {
      const rv = Number(r.mood_raw_valence)
      const ra = Number(r.mood_raw_arousal)
      if (!Number.isFinite(rv) || !Number.isFinite(ra)) continue
      const vx = rankToSigned(percentileRank(xs, rv))
      const ay = rankToSigned(percentileRank(ys, ra))
      upd.run(vx, ay, r.file_path)
      n += 1
    }
    return n
  })
  const updated = tx(rows)
  return { updated }
}

/**
 * 已分析的情绪地图点
 * @returns {{ points: object[], total: number }}
 */
export function queryMoodMapPoints({ limit = 5000, dirs = null } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return { points: [], total: 0 }
  const max = Math.min(20000, Math.max(1, Number(limit) || 5000))
  const filter = buildDirSqlFilter(dirs)
  if (dirs && !filter) return { points: [], total: 0 }
  const whereExtra = filter ? ` AND (${filter.where})` : ''
  const params = filter ? filter.params : []
  const total = db.prepare(`
    SELECT COUNT(*) AS c FROM library_index
    WHERE mood_status = 'ok'
      AND mood_valence IS NOT NULL
      AND mood_arousal IS NOT NULL${whereExtra}
  `).get(...params)?.c || 0
  const rows = db.prepare(`
    SELECT file_path, title, artist, album, duration, mood_valence, mood_arousal, mood_bpm, has_picture, track_id
    FROM library_index
    WHERE mood_status = 'ok'
      AND mood_valence IS NOT NULL
      AND mood_arousal IS NOT NULL${whereExtra}
    ORDER BY mtime DESC
    LIMIT ?
  `).all(...params, max)
  return {
    total,
    points: rows.map((r) => {
      const id = String(r.track_id || '').trim()
      return {
        id: id || undefined,
        trackId: id || undefined,
        filePath: r.file_path,
        title: r.title || path.basename(r.file_path || ''),
        artist: r.artist || '',
        album: r.album || '',
        duration: r.duration || 0,
        x: Number(r.mood_valence),
        y: Number(r.mood_arousal),
        bpm: Number(r.mood_bpm) || 0,
        hasPicture: Boolean(r.has_picture),
      }
    }),
  }
}

function pointInPolygon(x, y, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i]?.x)
    const yi = Number(polygon[i]?.y)
    const xj = Number(polygon[j]?.x)
    const yj = Number(polygon[j]?.y)
    if (![xi, yi, xj, yj].every(Number.isFinite)) continue
    const intersect = ((yi > y) !== (yj > y))
      && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi)
    if (intersect) inside = !inside
  }
  return inside
}

function pointInBBox(x, y, bbox) {
  if (!bbox) return false
  const minX = Math.min(Number(bbox.x1), Number(bbox.x2))
  const maxX = Math.max(Number(bbox.x1), Number(bbox.x2))
  const minY = Math.min(Number(bbox.y1), Number(bbox.y2))
  const maxY = Math.max(Number(bbox.y1), Number(bbox.y2))
  if (![minX, maxX, minY, maxY].every(Number.isFinite)) return false
  return x >= minX && x <= maxX && y >= minY && y <= maxY
}

/**
 * 按圈选区域返回曲目（坐标为 valence/arousal，范围约 [-1,1]）
 */
export function queryMoodTracksInRegion({ bbox = null, polygon = null, limit = 500, dirs = null } = {}) {
  ensureLibraryCacheTable()
  const db = getDB()
  if (!db) return { items: [], total: 0 }
  const max = Math.min(2000, Math.max(1, Number(limit) || 500))
  const filter = buildDirSqlFilter(dirs)
  if (dirs && !filter) return { items: [], total: 0 }

  let minX = -1
  let maxX = 1
  let minY = -1
  let maxY = 1
  if (bbox) {
    minX = Math.min(Number(bbox.x1), Number(bbox.x2))
    maxX = Math.max(Number(bbox.x1), Number(bbox.x2))
    minY = Math.min(Number(bbox.y1), Number(bbox.y2))
    maxY = Math.max(Number(bbox.y1), Number(bbox.y2))
  } else if (Array.isArray(polygon) && polygon.length) {
    const xs = polygon.map((p) => Number(p.x)).filter(Number.isFinite)
    const ys = polygon.map((p) => Number(p.y)).filter(Number.isFinite)
    if (xs.length && ys.length) {
      minX = Math.min(...xs)
      maxX = Math.max(...xs)
      minY = Math.min(...ys)
      maxY = Math.max(...ys)
    }
  }

  const whereExtra = filter ? ` AND (${filter.where})` : ''
  const dirParams = filter ? filter.params : []
  const rows = db.prepare(`
    SELECT file_path, title, artist, album, album_artist, year, genre, duration, format,
           mood_valence, mood_arousal, mood_bpm, has_picture, has_lyrics, mtime, size, track_id
    FROM library_index
    WHERE mood_status = 'ok'
      AND mood_valence IS NOT NULL
      AND mood_arousal IS NOT NULL
      AND mood_valence BETWEEN ? AND ?
      AND mood_arousal BETWEEN ? AND ?${whereExtra}
    ORDER BY title COLLATE NOCASE ASC
    LIMIT ?
  `).all(minX, maxX, minY, maxY, ...dirParams, Math.min(5000, max * 4))

  const filtered = []
  for (const r of rows) {
    const x = Number(r.mood_valence)
    const y = Number(r.mood_arousal)
    const ok = polygon?.length
      ? pointInPolygon(x, y, polygon)
      : pointInBBox(x, y, bbox || { x1: minX, x2: maxX, y1: minY, y2: maxY })
    if (!ok) continue
    filtered.push({
      ...rowToQueryFile(r),
      x,
      y,
      bpm: Number(r.mood_bpm) || 0,
    })
    if (filtered.length >= max) break
  }
  return { items: filtered, total: filtered.length }
}

export { VARIOUS_ARTISTS_NAME }
