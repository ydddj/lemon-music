import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { performance } from 'node:perf_hooks'
import express from 'express'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-large-lib-perf-'))
const cfgDir = path.join(tmpRoot, 'config')
const musicRoot = path.join(tmpRoot, 'music')
const siblingRoot = path.join(tmpRoot, 'music2')
const siblingDashRoot = path.join(tmpRoot, 'music-bak')
const subDirA = path.join(musicRoot, '华语流行')
const subDirB = path.join(musicRoot, '粤语经典')
const flacTestDir = path.join(musicRoot, 'flac-check')
const emptyDir = path.join(musicRoot, 'empty-unindexed')

fs.mkdirSync(cfgDir, { recursive: true })
fs.mkdirSync(subDirA, { recursive: true })
fs.mkdirSync(subDirB, { recursive: true })
fs.mkdirSync(flacTestDir, { recursive: true })
fs.mkdirSync(emptyDir, { recursive: true })
fs.mkdirSync(siblingRoot, { recursive: true })
fs.mkdirSync(siblingDashRoot, { recursive: true })

const prevConfigPath = process.env.CONFIG_PATH
const prevDataDir = process.env.LEMON_DATA_DIR
process.env.CONFIG_PATH = cfgDir
process.env.LEMON_DATA_DIR = cfgDir

const { initDB, getDB } = await import('../db.js')
initDB(cfgDir)

const {
  ensureLibraryCacheTable,
  buildDirSqlFilter,
  buildScopeSqlFilter,
  prefixUpperBound,
  getLibraryCacheVersionKey,
  matchOnlineSongsInLibrary,
  findIndexedExistingForDownload,
  findIndexedFilesByAudioBase,
  queryArtists,
  queryAlbums,
  queryGenres,
  queryArtistStatsByNames,
  queryTagFilesFromIndex,
  enrichFilesFromCache,
  upsertCacheEntry,
  removeCachePaths,
  clearAllCachedTracksMemo,
  getAllCachedTracks,
  buildDiskIndex,
  buildDiskIndexAsync,
} = await import('./libraryCache.js')
const {
  addMusicPath,
  removeMusicPath,
  setPathsAccessPolicy,
  addPersonalMusicPath,
  removePersonalMusicPath,
  setPersonalDownloadSavePath,
} = await import('./filePaths.js')
const {
  listAudioFiles,
  listAudioFilesAsync,
  listDirEntries,
  listDirEntriesAsync,
} = await import('./audioScan.js')
const { default: Database } = await import('better-sqlite3')
const { downloadRouter } = await import('../routes/download.js')
const { tagRouter } = await import('../routes/tag.js')
const { libraryRouter } = await import('../routes/library.js')

ensureLibraryCacheTable()
addMusicPath(musicRoot)

// 创建若干真实音频文件（覆盖首段、5万行后、10.6万行末尾、仅文件名无标签、繁简体、兄弟目录隔离）
const realFiles = {
  early: path.join(subDirA, '周杰伦 - 晴天.flac'),
  after50k: path.join(subDirA, '林俊杰 - 江南.flac'),
  atTail: path.join(subDirB, '陈奕迅 - 富士山下.flac'),
  filenameOnly: path.join(subDirB, '06. 刘德华 - 在梦里.flac'),
  traditional: path.join(subDirA, '鄧紫棋 - 泡沫.mp3'),
  topLevel: path.join(musicRoot, '单层直属歌曲.mp3'),
  siblingLeak: path.join(siblingRoot, '陈奕迅 - 十年.flac'),
  siblingDashLeak: path.join(siblingDashRoot, '王菲 - 红豆.flac'),
}
for (const fp of Object.values(realFiles)) {
  fs.writeFileSync(fp, Buffer.from('fLaC' + '0'.repeat(64)))
}

// 伪 FLAC 扫描样本：真 FLAC (>256KB)、假 FLAC (MP3 头)、过小 FLAC (<256KB)
const flacSamples = {
  realFlac: path.join(flacTestDir, 'real-lossless.flac'),
  fakeMp3Flac: path.join(flacTestDir, 'fake-mp3.flac'),
  tinyFlac: path.join(flacTestDir, 'tiny-truncated.flac'),
}
const realFlacBuf = Buffer.alloc(300 * 1024, 0)
realFlacBuf.write('fLaC', 0, 'ascii')
fs.writeFileSync(flacSamples.realFlac, realFlacBuf)
const fakeMp3Buf = Buffer.alloc(400 * 1024, 0)
fakeMp3Buf.write('ID3', 0, 'ascii')
fakeMp3Buf[3] = 3
fakeMp3Buf[6] = 0
fakeMp3Buf[7] = 0
fakeMp3Buf[8] = 0
fakeMp3Buf[9] = 16
fakeMp3Buf[26] = 0xff
fakeMp3Buf[27] = 0xfb
fs.writeFileSync(flacSamples.fakeMp3Flac, fakeMp3Buf)
const tinyFlacBuf = Buffer.alloc(12 * 1024, 0)
tinyFlacBuf.write('fLaC', 0, 'ascii')
fs.writeFileSync(flacSamples.tinyFlac, tinyFlacBuf)

const TOTAL_TARGET_ROWS = 106_095
const db = getDB()

// 批量灌入 106,095 行 library_index（含兄弟目录隔离数据）
{
  const t0 = performance.now()
  const insert = db.prepare(`
    INSERT OR REPLACE INTO library_index (
      file_path, mtime, size, meta_json, scanned_at, track_id, file_base,
      title, artist, album_artist, album, year, genre, duration, format, track_no, has_picture, has_lyrics
    ) VALUES (?, ?, ?, ?, unixepoch(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const genres = ['流行', '摇滚', '民谣', '爵士', '电子', '古典', '国风', 'R&B', '流行/民谣', '粤语流行']
  const insertAll = db.transaction(() => {
    const specialRows = new Map([
      [100, { fp: realFiles.early, title: '晴天', artist: '周杰伦', album: '叶惠美', genre: '流行', fb: '周杰伦 - 晴天' }],
      [60_000, { fp: realFiles.after50k, title: '江南', artist: '林俊杰', album: '第二天堂', genre: '流行', fb: '林俊杰 - 江南' }],
      [85_000, { fp: realFiles.filenameOnly, title: '', artist: '', album: '', genre: '粤语流行', fb: '刘德华 - 在梦里' }],
      [90_000, { fp: realFiles.traditional, title: '泡沫 (國語)', artist: '鄧紫棋', album: 'Xposed', genre: '流行', fb: '鄧紫棋 - 泡沫' }],
      [95_000, { fp: realFiles.topLevel, title: '单层直属歌曲', artist: '测试歌手', album: '测试单曲', genre: '民谣', fb: '单层直属歌曲' }],
      [TOTAL_TARGET_ROWS, { fp: realFiles.atTail, title: '富士山下', artist: '陈奕迅', album: 'What\'s Going On...?', genre: '粤语流行', fb: '陈奕迅 - 富士山下' }],
    ])
    for (let i = 1; i <= TOTAL_TARGET_ROWS; i += 1) {
      const sp = specialRows.get(i)
      if (sp) {
        const st = fs.statSync(sp.fp)
        const meta = JSON.stringify({
          fileName: path.basename(sp.fp),
          title: sp.title,
          artist: sp.artist,
          album: sp.album,
          genre: sp.genre,
          format: path.extname(sp.fp).slice(1),
          hasPicture: true,
          hasLyrics: true,
        })
        insert.run(
          sp.fp, st.mtimeMs, st.size, meta, `tid-sp-${i}`, sp.fb,
          sp.title, sp.artist, sp.artist, sp.album, '2020', sp.genre, 240,
          path.extname(sp.fp).slice(1), String(i % 20), 1, 1,
        )
        continue
      }
      const artistIdx = i % 1500
      const albumIdx = i % 6000
      const artist = `歌手_${artistIdx}`
      const album = `专辑_${albumIdx}`
      const title = `曲目_${i}`
      const genre = genres[i % genres.length]
      const dir = i % 2 === 0 ? subDirA : subDirB
      const fp = path.join(dir, `batch_${Math.floor(i / 500)}`, `${artist} - ${title}.flac`)
      const fb = `${artist.toLowerCase()} - ${title.toLowerCase()}`
      insert.run(
        fp, 1700000000000 + i, 25000000, '{}', `tid-${i}`, fb,
        title, artist, artist, album, String(2000 + (i % 25)), genre, 210, 'flac', String((i % 12) + 1), i % 3 === 0 ? 1 : 0, i % 4 === 0 ? 1 : 0,
      )
    }
    // 写入兄弟目录记录验证前缀边界绝不串目录
    for (const [idx, fp, title, artist] of [
      [1, realFiles.siblingLeak, '十年', '陈奕迅'],
      [2, realFiles.siblingDashLeak, '红豆', '王菲'],
    ]) {
      const st = fs.statSync(fp)
      insert.run(
        fp, st.mtimeMs, st.size, '{}', `tid-sib-${idx}`, `${artist} - ${title}`,
        title, artist, artist, '兄弟专辑', '2003', '流行', 200, 'flac', '1', 1, 0,
      )
    }
  })
  insertAll()
  clearAllCachedTracksMemo()
  const seedMs = Math.round(performance.now() - t0)
  console.log(`[perf-seed] seeded ${TOTAL_TARGET_ROWS} library_index rows (+2 sibling rows) in ${seedMs}ms`)
}

// 批量灌入 3,000 行 download_tasks（含大 meta.qualitys 与各类待处理状态）
const DOWNLOAD_TASK_TOTAL = 3000
{
  const bigQualitys = Array.from({ length: 40 }, (_, k) => ({
    type: `q${k}`,
    size: '42.8MB',
    hash: 'a'.repeat(64),
  }))
  const insertDl = db.prepare(`
    INSERT INTO download_tasks (
      id, name, singer, source, album, interval, quality, file_path, status,
      progress, total_size, downloaded_size, meta, error, created_at, updated_at, user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertAllDl = db.transaction(() => {
    const baseTs = 1700000000
    for (let i = 1; i <= DOWNLOAD_TASK_TOTAL; i += 1) {
      let status = 'completed'
      let err = ''
      const metaObj = {
        songId: `s_${i}`,
        source: 'wy',
        album: `专辑${i % 50}`,
        picUrl: `https://example.com/c/${i}.jpg`,
        qualitys: bigQualitys,
        types: [{ type: 'flac' }, { type: '320k' }],
      }
      if (i <= 2) status = 'downloading'
      else if (i <= 7) status = 'waiting'
      else if (i <= 12) status = 'paused'
      else if (i <= 22) {
        status = 'error'
        err = i <= 16 ? '仅支持试听片段，时长不完整' : '网络超时'
      } else if (i === 23) {
        status = 'await_confirm'
        metaObj.downgradeOffer = { fromQuality: 'flac', toQuality: '320k', reason: '无损暂不可用' }
      } else if (i === 24) {
        status = 'await_source'
        metaObj.sourceFallbackOffer = { alternatives: [{ id: 'src-2', name: '备用源' }], reason: '主源限流' }
      } else if (i === 25) {
        status = 'await_exist'
        metaObj.existFileOffer = { filePath: realFiles.early, fileName: '周杰伦 - 晴天.flac', localLabel: 'FLAC', requestedLabel: 'FLAC' }
      }
      insertDl.run(
        `dl_${i}`, `歌曲_${i}`, `歌手_${i % 100}`, 'wy', `专辑${i % 50}`, '03:45', 'flac',
        status === 'completed' ? `/music/s_${i}.flac` : '',
        status, status === 'completed' ? 1 : 0, 1000, status === 'completed' ? 1000 : 0,
        JSON.stringify(metaObj), err, baseTs + i, baseTs + i, 'u-perf',
      )
    }
  })
  insertAllDl()
}

// 搭建轻量测试 HTTP server 挂载真实 router
function startTestServer() {
  const app = express()
  app.use(express.json({ limit: '2mb' }))
  app.use((req, _res, next) => {
    const uid = String(req.headers['x-test-user-id'] || 'u-perf')
    const role = String(req.headers['x-test-user-role'] || 'admin')
    req.user = { id: uid, username: uid, role }
    next()
  })
  app.use('/api/download', downloadRouter)
  app.use('/api/tag', tagRouter)
  app.use('/api/library', libraryRouter)
  const server = http.createServer(app)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` })
    })
  })
}

async function reqJson(baseUrl, urlPath, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  return { status: res.status, json }
}

const { server: httpServer, baseUrl } = await startTestServer()

test.after(() => {
  httpServer.close()
  try { db.close() } catch {}
  if (prevConfigPath === undefined) delete process.env.CONFIG_PATH
  else process.env.CONFIG_PATH = prevConfigPath
  if (prevDataDir === undefined) delete process.env.LEMON_DATA_DIR
  else process.env.LEMON_DATA_DIR = prevDataDir
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('1. buildDirSqlFilter 命中主键 B-Tree 范围索引（EXPLAIN QUERY PLAN 非 SCAN）且严格隔离兄弟目录', () => {
  const filter = buildDirSqlFilter([musicRoot])
  assert.ok(filter)
  assert.ok(!filter.where.includes('LIKE'), `不应退化为 LIKE: ${filter.where}`)

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT COUNT(*) FROM library_index WHERE ${filter.where}
  `).all(...filter.params)
  const details = plan.map((r) => r.detail).join(' | ')
  console.log('[perf-eqp] buildDirSqlFilter:', details)

  assert.match(details, /SEARCH library_index USING/i)
  assert.doesNotMatch(details, /\bSCAN library_index\b/i)

  const count = db.prepare(`SELECT COUNT(*) AS n FROM library_index WHERE ${filter.where}`).get(...filter.params)?.n
  assert.equal(count, TOTAL_TARGET_ROWS, '应精确统计 musicRoot 下 106,095 首，绝不包含 music2 与 music-bak')
})

test('2. matchOnlineSongsInLibrary (120 首) 覆盖 10.6 万行全库不漏歌，且冷/热性能达标', () => {
  clearAllCachedTracksMemo()
  const songs = [
    { key: 'k-early', name: '晴天', singer: '周杰伦' },
    { key: 'k-after50k', name: '江南', singer: '林俊杰' },
    { key: 'k-tail', name: '富士山下', singer: '陈奕迅' },
    { key: 'k-filename-only', name: '在梦里', singer: '刘德华' },
    { key: 'k-trad', name: '泡沫', singer: '邓紫棋' },
    { key: 'k-sibling-blocked', name: '十年', singer: '陈奕迅' },
    { key: 'k-sibling-dash-blocked', name: '红豆', singer: '王菲' },
  ]
  while (songs.length < 120) {
    const n = songs.length + 1
    songs.push({ key: `k-miss-${n}`, name: `未入库歌曲_${n}`, singer: `未知歌手_${n}` })
  }

  const tCold0 = performance.now()
  const cold = matchOnlineSongsInLibrary(songs, { roots: [musicRoot] })
  const coldMs = performance.now() - tCold0

  const tHot0 = performance.now()
  const hot = matchOnlineSongsInLibrary(songs, { roots: [musicRoot] })
  const hotMs = performance.now() - tHot0

  console.log(`[perf-match-online] 106,095 rows x 120 songs -> cold=${coldMs.toFixed(1)}ms, hot=${hotMs.toFixed(2)}ms`)

  assert.equal(cold.checked, 120)
  assert.equal(cold.matches['k-early']?.path, realFiles.early)
  assert.equal(cold.matches['k-after50k']?.path, realFiles.after50k, '50,000 行之后必须命中，零漏歌')
  assert.equal(cold.matches['k-tail']?.path, realFiles.atTail, '第 106,095 行末尾必须命中')
  assert.equal(cold.matches['k-filename-only']?.path, realFiles.filenameOnly, '无内嵌标签仅靠 06. 歌手 - 歌名 必须命中')
  assert.equal(cold.matches['k-trad']?.path, realFiles.traditional, '繁简体与语言括号后缀必须命中')
  assert.equal(cold.matches['k-sibling-blocked'], undefined, '兄弟目录 music2 不得越权命中')
  assert.equal(cold.matches['k-sibling-dash-blocked'], undefined, '兄弟目录 music-bak 不得越权命中')
  assert.deepEqual(hot.matches, cold.matches)
  assert.ok(hotMs < 100, `热查询 120 首应 < 100ms，实测 ${hotMs.toFixed(2)}ms`)

  // 单曲下载查重接口同样走 revision-cached 索引并命中 50,000 名后曲目
  const dlPaths = findIndexedExistingForDownload({ name: '富士山下', singer: '陈奕迅' }, { roots: [musicRoot] })
  assert.deepEqual(dlPaths, [realFiles.atTail])
})

test('3. queryArtists / queryAlbums / queryGenres 聚合缓存冷/热加速与写入自动失效', () => {
  clearAllCachedTracksMemo()

  const tA0 = performance.now()
  const artistsCold = queryArtists({ dirs: [musicRoot], page: 1, limit: 48, sort: 'count' })
  const aColdMs = performance.now() - tA0
  const tA1 = performance.now()
  const artistsHot = queryArtists({ dirs: [musicRoot], page: 2, limit: 48, sort: 'count' })
  const aHotMs = performance.now() - tA1

  const tAl0 = performance.now()
  const albumsCold = queryAlbums({ dirs: [musicRoot], page: 1, limit: 48, sort: 'recent' })
  const alColdMs = performance.now() - tAl0
  const tAl1 = performance.now()
  const albumsHot = queryAlbums({ dirs: [musicRoot], page: 2, limit: 48, sort: 'recent' })
  const alHotMs = performance.now() - tAl1

  const tG0 = performance.now()
  const genresCold = queryGenres({ dirs: [musicRoot], page: 1, limit: 48, sort: 'count' })
  const gColdMs = performance.now() - tG0
  const tG1 = performance.now()
  const genresHot = queryGenres({ dirs: [musicRoot], page: 1, limit: 48, sort: 'name' })
  const gHotMs = performance.now() - tG1

  console.log(
    `[perf-agg] 106,095 rows -> artists cold=${aColdMs.toFixed(1)}ms hot=${aHotMs.toFixed(2)}ms`
    + ` | albums cold=${alColdMs.toFixed(1)}ms hot=${alHotMs.toFixed(2)}ms`
    + ` | genres cold=${gColdMs.toFixed(1)}ms hot=${gHotMs.toFixed(2)}ms`,
  )

  assert.ok(artistsCold.total >= 1500)
  assert.equal(artistsHot.items.length, 48)
  assert.ok(aHotMs < 20, `artists 热翻页应 < 20ms，实测 ${aHotMs.toFixed(2)}ms`)
  assert.ok(albumsCold.total >= 6000)
  assert.equal(albumsHot.items.length, 48)
  assert.ok(alHotMs < 20, `albums 热翻页应 < 20ms，实测 ${alHotMs.toFixed(2)}ms`)
  assert.ok(genresCold.total >= 8)
  assert.equal(genresHot.total, genresCold.total)
  assert.ok(gHotMs < 20, `genres 热查询应 < 20ms，实测 ${gHotMs.toFixed(2)}ms`)

  // 验证复用聚合缓存的 queryArtistStatsByNames
  const stats = queryArtistStatsByNames(['周杰伦', '陈奕迅'], { dirs: [musicRoot] })
  assert.equal(stats['周杰伦']?.trackCount, 1)
  assert.equal(stats['陈奕迅']?.trackCount, 1)

  // 写库后缓存自动失效
  const extraPath = path.join(subDirA, '缓存失效测试曲.flac')
  upsertCacheEntry(extraPath, Date.now(), 1000, {
    fileName: '缓存失效测试曲.flac',
    title: '缓存失效测试曲',
    artist: '新增唯一测试歌手XYZ',
    album: '新增唯一专辑XYZ',
    genre: '新增唯一风格XYZ',
  })
  const afterAdd = queryArtists({ dirs: [musicRoot], q: '新增唯一测试歌手XYZ' })
  assert.equal(afterAdd.total, 1)
  removeCachePaths([extraPath])
  const afterDel = queryArtists({ dirs: [musicRoot], q: '新增唯一测试歌手XYZ' })
  assert.equal(afterDel.total, 0)
})

test('4. download_tasks 索引、GET /api/download/summary 与分页 GET /api/download/list（含向后兼容）', async () => {
  const eqp = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM download_tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 50
  `).all('u-perf').map((r) => r.detail).join(' | ')
  console.log('[perf-eqp] download_tasks:', eqp)
  assert.match(eqp, /idx_download_tasks_user_created/i)

  const tSum0 = performance.now()
  const sumResp = await reqJson(baseUrl, '/api/download/summary')
  const sumMs = performance.now() - tSum0
  assert.equal(sumResp.status, 200)
  assert.equal(sumResp.json.ok, true)
  assert.equal(sumResp.json.counts.all, DOWNLOAD_TASK_TOTAL)
  // 首次 summary 触发 reconcileStaleDownloads，将 2 条无活跃句柄的孤儿 downloading 修正为 waiting
  assert.equal(sumResp.json.counts.downloading, 0)
  assert.equal(sumResp.json.counts.waiting, 7)
  assert.equal(sumResp.json.counts.paused, 5)
  assert.equal(sumResp.json.counts.error, 10)
  assert.equal(sumResp.json.counts.preview, 4)
  assert.equal(sumResp.json.counts.await, 3)
  assert.equal(sumResp.json.activeCount, 7)
  assert.equal(sumResp.json.pending.downgrade.length, 1)
  assert.equal(sumResp.json.pending.source.length, 1)
  assert.equal(sumResp.json.pending.exist.length, 1)

  // 验证 30s 节流生效：30s 内新增一条 downloading 状态不会被再次全表 reconcile
  db.prepare("UPDATE download_tasks SET status = 'downloading' WHERE id = 'dl_1'").run()
  const sumThrottled = await reqJson(baseUrl, '/api/download/summary')
  assert.equal(sumThrottled.json.counts.downloading, 1, '30s 节流期内不应重复全表 reconcileStaleDownloads')
  db.prepare("UPDATE download_tasks SET status = 'waiting' WHERE id = 'dl_1'").run()

  const tPage0 = performance.now()
  const pageResp = await reqJson(baseUrl, '/api/download/list?page=1&limit=50&slim=1')
  const pageMs = performance.now() - tPage0
  console.log(`[perf-download] 3,000 tasks -> summary=${sumMs.toFixed(2)}ms, paged+slim=${pageMs.toFixed(2)}ms`)
  assert.equal(pageResp.status, 200)
  assert.equal(pageResp.json.items.length, 50)
  assert.equal(pageResp.json.total, DOWNLOAD_TASK_TOTAL)
  assert.equal(pageResp.json.hasMore, true)
  assert.equal(pageResp.json.counts.all, DOWNLOAD_TASK_TOTAL)
  assert.equal(pageResp.json.items[0].meta.qualitys, undefined, 'slim=1 应剔除超大 qualitys 数组')

  const previewResp = await reqJson(baseUrl, '/api/download/list?status=preview&page=1&limit=20&slim=1')
  assert.equal(previewResp.status, 200)
  assert.equal(previewResp.json.total, 4)
  assert.equal(previewResp.json.items.length, 4)

  const awaitResp = await reqJson(baseUrl, '/api/download/list?status=await&page=1&limit=20&slim=1')
  assert.equal(awaitResp.status, 200)
  assert.equal(awaitResp.json.total, 3)
  assert.equal(awaitResp.json.items.length, 3)

  // 无参调用保持 100% 向后兼容返回全量数组
  const legacyResp = await reqJson(baseUrl, '/api/download/list')
  assert.equal(legacyResp.status, 200)
  assert.ok(Array.isArray(legacyResp.json))
  assert.equal(legacyResp.json.length, DOWNLOAD_TASK_TOTAL)
})

test('5. 文件管理 POST /api/tag/scan 索引分页、list-dir 批量查库与异步 scan-fake-flac 不阻塞事件循环', async () => {
  // 5.1 10.6 万行库下 POST /api/tag/scan 走 library_index 范围索引分页
  const tScan0 = performance.now()
  const scan1 = await reqJson(baseUrl, '/api/tag/scan', {
    method: 'POST',
    body: { dirPath: musicRoot, recursive: true, page: 1, limit: 50 },
  })
  const scan1Ms = performance.now() - tScan0
  const tScan2 = performance.now()
  const scan2 = await reqJson(baseUrl, '/api/tag/scan', {
    method: 'POST',
    body: { dirPath: musicRoot, recursive: true, page: 2, limit: 50 },
  })
  const scan2Ms = performance.now() - tScan2
  console.log(`[perf-tag-scan] 106,095 rows paged(50) fromIndex -> page1=${scan1Ms.toFixed(2)}ms, page2=${scan2Ms.toFixed(2)}ms`)
  assert.equal(scan1.status, 200)
  assert.equal(scan1.json.ok, true)
  assert.equal(scan1.json.fromIndex, true)
  assert.equal(scan1.json.total, TOTAL_TARGET_ROWS)
  assert.equal(scan1.json.data.length, 50)
  assert.equal(scan1.json.hasMore, true)
  assert.equal(scan2.status, 200)
  assert.equal(scan2.json.data.length, 50)
  assert.notEqual(scan2.json.data[0].filePath, scan1.json.data[0].filePath)

  // 5.2 非递归索引扫描仅返回根目录直属文件
  const nonRec = queryTagFilesFromIndex(musicRoot, { recursive: false, page: 1, limit: 50 })
  assert.equal(nonRec.total, 1)
  assert.equal(nonRec.items[0].filePath, realFiles.topLevel)

  // 5.3 POST /api/tag/list-dir 支持 dirsOnly 与批量 enrichFilesFromCache
  const dirsOnlyResp = await reqJson(baseUrl, '/api/tag/list-dir', {
    method: 'POST',
    body: { dirPath: musicRoot, dirsOnly: true },
  })
  assert.equal(dirsOnlyResp.status, 200)
  assert.ok(dirsOnlyResp.json.data.dirs.length >= 3)
  assert.equal(dirsOnlyResp.json.data.files.length, 0)

  const fullListResp = await reqJson(baseUrl, '/api/tag/list-dir', {
    method: 'POST',
    body: { dirPath: subDirA },
  })
  assert.equal(fullListResp.status, 200)
  const jay = fullListResp.json.data.files.find((f) => f.filePath === realFiles.early)
  assert.ok(jay)
  assert.equal(jay.album, '叶惠美')

  // 直接验证 enrichFilesFromCache 分块批量查询
  const enriched = enrichFilesFromCache([
    { filePath: realFiles.early, fileName: path.basename(realFiles.early) },
    { filePath: realFiles.after50k, fileName: path.basename(realFiles.after50k) },
  ])
  assert.equal(enriched[0].album, '叶惠美')
  assert.equal(enriched[1].album, '第二天堂')

  // 5.4 POST /api/library/scan-fake-flac 异步分片扫描准确检出假 FLAC 与过小 FLAC
  let timerTicks = 0
  const tickTimer = setInterval(() => { timerTicks += 1 }, 5)
  const fakeResp = await reqJson(baseUrl, '/api/library/scan-fake-flac', {
    method: 'POST',
    body: { dirPath: flacTestDir },
  })
  clearInterval(tickTimer)
  assert.equal(fakeResp.status, 200)
  assert.equal(fakeResp.json.ok, true)
  assert.equal(fakeResp.json.data.scanned, 3)
  assert.equal(fakeResp.json.data.fakeCount, 2)
  const fakePaths = fakeResp.json.data.files.map((f) => f.filePath).sort()
  assert.deepEqual(fakePaths, [flacSamples.fakeMp3Flac, flacSamples.tinyFlac].sort())
})

test('6. [LH-PERF-R1-P1-1] 空 scope 严格 fail-closed 与多角色/多目录隔离', async () => {
  // 6.1 buildScopeSqlFilter 对空数组与无效根必须返回恒假 1 = 0；仅明确传入文件系统根 `/` 时无前缀限制
  const emptySql = buildScopeSqlFilter([])
  assert.equal(emptySql.clause, '1 = 0')
  assert.deepEqual(emptySql.params, [])
  const emptyCount = db.prepare(`SELECT COUNT(*) AS n FROM library_index WHERE ${emptySql.clause}`).get(...emptySql.params)?.n
  assert.equal(emptyCount, 0)

  const invalidSql = buildScopeSqlFilter(['', '   ', null, undefined])
  assert.equal(invalidSql.clause, '1 = 0')
  assert.deepEqual(invalidSql.params, [])

  const fsRootSql = buildScopeSqlFilter(['/'])
  assert.equal(fsRootSql.clause, '')
  assert.deepEqual(fsRootSql.params, [])

  // 6.2 显式 roots: [] / 无效 roots 在 matchOnlineSongsInLibrary、findIndexedExistingForDownload、findIndexedFilesByAudioBase 全部 fail-closed
  const probeSongs = [
    { key: 's1', name: '晴天', singer: '周杰伦' },
    { key: 's2', name: '富士山下', singer: '陈奕迅' },
  ]
  const emptyMatch = matchOnlineSongsInLibrary(probeSongs, { roots: [] })
  assert.deepEqual(emptyMatch.matches, {})
  const invalidMatch = matchOnlineSongsInLibrary(probeSongs, { roots: ['', '   '] })
  assert.deepEqual(invalidMatch.matches, {})

  assert.deepEqual(findIndexedExistingForDownload({ name: '晴天', singer: '周杰伦' }, { roots: [] }), [])
  assert.deepEqual(
    findIndexedExistingForDownload(
      { name: '晴天', singer: '周杰伦' },
      { roots: [], indexRows: [{ file_path: realFiles.early, title: '晴天', artist: '周杰伦' }] },
    ),
    [],
  )
  assert.deepEqual(findIndexedFilesByAudioBase('周杰伦 - 晴天.flac', { roots: [] }), [])

  // 6.3 构造「有专属目录普通用户」「无曲库目录普通用户」「管理员/多目录用户」
  const personalDir = path.join(tmpRoot, 'user-personal-lib')
  const emptyPersonalDir = path.join(tmpRoot, 'user-empty-lib')
  fs.mkdirSync(personalDir, { recursive: true })
  fs.mkdirSync(emptyPersonalDir, { recursive: true })
  const personalTrack = path.join(personalDir, '个人歌手 - 专属歌.flac')
  fs.writeFileSync(personalTrack, Buffer.from('fLaC' + '0'.repeat(64)))
  upsertCacheEntry(personalTrack, Date.now(), 68, {
    fileName: path.basename(personalTrack),
    title: '专属歌',
    artist: '个人歌手',
    album: '个人专辑',
    format: 'flac',
  })

  try {
    db.prepare(`
      INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, 'test-hash', 'user')
    `).run('u-personal', 'u-personal')
    db.prepare(`
      INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, 'test-hash', 'user')
    `).run('u-empty', 'u-empty')

    // 有目录普通用户 u-personal：切 personal 后添加个人目录并移除自动拷贝的共享目录
    setPathsAccessPolicy('u-personal', 'personal')
    addPersonalMusicPath('u-personal', personalDir)
    removePersonalMusicPath('u-personal', musicRoot)
    setPersonalDownloadSavePath('u-personal', personalDir)

    const personalRes = matchOnlineSongsInLibrary([
      { key: 'own', name: '专属歌', singer: '个人歌手' },
      { key: 'shared', name: '晴天', singer: '周杰伦' },
      { key: 'sib', name: '十年', singer: '陈奕迅' },
    ], { userId: 'u-personal' })
    assert.equal(personalRes.matches.own?.path, personalTrack, '有目录普通用户应命中个人目录曲目')
    assert.equal(personalRes.matches.shared, undefined, '有目录普通用户不得泄露共享目录曲目')
    assert.equal(personalRes.matches.sib, undefined, '有目录普通用户不得泄露跨目录曲目')

    const personalDl = findIndexedExistingForDownload({ name: '晴天', singer: '周杰伦' }, { userId: 'u-personal' })
    assert.deepEqual(personalDl, [], '普通用户下载查重不得命中共享目录曲目')

    // 无曲库目录普通用户 u-empty：仅绑定空白个人目录，不得泄露任何共享曲库
    setPathsAccessPolicy('u-empty', 'personal')
    addPersonalMusicPath('u-empty', emptyPersonalDir)
    removePersonalMusicPath('u-empty', musicRoot)
    setPersonalDownloadSavePath('u-empty', emptyPersonalDir)

    const emptyUserRes = matchOnlineSongsInLibrary([
      { key: 'own', name: '专属歌', singer: '个人歌手' },
      { key: 'shared', name: '晴天', singer: '周杰伦' },
    ], { userId: 'u-empty' })
    assert.deepEqual(emptyUserRes.matches, {}, '无曲库普通用户必须严格隔离，不得泄露他人或共享目录')

    // 经真实 HTTP POST /api/library/match-online 验证普通用户隔离
    const httpUserRes = await reqJson(baseUrl, '/api/library/match-online', {
      method: 'POST',
      headers: { 'x-test-user-id': 'u-personal', 'x-test-user-role': 'user' },
      body: {
        songs: [
          { key: 'own', name: '专属歌', singer: '个人歌手' },
          { key: 'shared', name: '晴天', singer: '周杰伦' },
        ],
      },
    })
    assert.equal(httpUserRes.status, 200)
    assert.equal(httpUserRes.json.matches.own?.path, personalTrack)
    assert.equal(httpUserRes.json.matches.shared, undefined)

    // 管理员 / 多目录用户：同时覆盖 musicRoot + personalDir
    const multiRootRes = matchOnlineSongsInLibrary([
      { key: 'own', name: '专属歌', singer: '个人歌手' },
      { key: 'shared', name: '晴天', singer: '周杰伦' },
      { key: 'tail', name: '富士山下', singer: '陈奕迅' },
    ], { roots: [musicRoot, personalDir] })
    assert.equal(multiRootRes.matches.own?.path, personalTrack)
    assert.equal(multiRootRes.matches.shared?.path, realFiles.early)
    assert.equal(multiRootRes.matches.tail?.path, realFiles.atTail)
  } finally {
    removeCachePaths([personalTrack])
  }
})

test('7. [LH-PERF-R1-P1-2] tag.js 与 audioScan.js 符号链接 realpath 越界与环形防死循环', async () => {
  const outsideDir = path.join(tmpRoot, 'outside-secret')
  const symWorkDir = path.join(musicRoot, 'sym-security-suite')
  const insideTargetDir = path.join(musicRoot, 'sym-inside-target')
  const symlinkMusicTarget = path.join(tmpRoot, 'nas-real-mount')
  const symlinkMusicRoot = path.join(tmpRoot, 'nas-symlink-root')

  fs.mkdirSync(outsideDir, { recursive: true })
  fs.mkdirSync(symWorkDir, { recursive: true })
  fs.mkdirSync(insideTargetDir, { recursive: true })
  fs.mkdirSync(symlinkMusicTarget, { recursive: true })

  const outsideAudio = path.join(outsideDir, 'secret-outside.flac')
  const insideNormalAudio = path.join(symWorkDir, 'normal-inside.flac')
  const insideTargetAudio = path.join(insideTargetDir, 'target-inside.flac')
  const mountAudio = path.join(symlinkMusicTarget, 'mounted-track.flac')
  for (const fp of [outsideAudio, insideNormalAudio, insideTargetAudio, mountAudio]) {
    fs.writeFileSync(fp, Buffer.from('fLaC' + '0'.repeat(64)))
  }

  // ① 指向音乐库外的目录/文件 symlink
  const escapeDirLink = path.join(symWorkDir, 'escape-dir')
  const escapeFileLink = path.join(symWorkDir, 'escape-file.flac')
  fs.symlinkSync(outsideDir, escapeDirLink, 'dir')
  fs.symlinkSync(outsideAudio, escapeFileLink, 'file')

  // ② 目录环形 symlink（自环 + 指向祖先目录）
  const loopSelfLink = path.join(symWorkDir, 'loop-self')
  const loopParentLink = path.join(symWorkDir, 'loop-parent')
  fs.symlinkSync(symWorkDir, loopSelfLink, 'dir')
  fs.symlinkSync(musicRoot, loopParentLink, 'dir')

  // ③ 库内合法目录/文件 symlink
  const validDirLink = path.join(symWorkDir, 'valid-inside-dir-link')
  const validFileLink = path.join(symWorkDir, 'valid-inside-file-link.flac')
  fs.symlinkSync(insideTargetDir, validDirLink, 'dir')
  fs.symlinkSync(insideTargetAudio, validFileLink, 'file')

  // ④ 音乐库根目录本身是 symlink（模拟 NAS 挂载点软链）
  fs.symlinkSync(symlinkMusicTarget, symlinkMusicRoot, 'dir')
  addMusicPath(symlinkMusicRoot)

  // 7.1 assertMusicDirAccessAsync 必须拒绝直接访问指向库外的 symlink 目录
  const scanEscape = await reqJson(baseUrl, '/api/tag/scan', {
    method: 'POST',
    body: { dirPath: escapeDirLink, recursive: true, forceDisk: true },
  })
  assert.equal(scanEscape.status, 403, 'POST /api/tag/scan 必须拒绝 realpath 越界目录')

  const listEscape = await reqJson(baseUrl, '/api/tag/list-dir', {
    method: 'POST',
    body: { dirPath: escapeDirLink },
  })
  assert.equal(listEscape.status, 403, 'POST /api/tag/list-dir 必须拒绝 realpath 越界目录')

  const fakeFlacEscape = await reqJson(baseUrl, '/api/library/scan-fake-flac', {
    method: 'POST',
    body: { dirPath: escapeDirLink },
  })
  assert.equal(fakeFlacEscape.status, 403, 'POST /api/library/scan-fake-flac 必须拒绝 realpath 越界目录')

  // 7.2 list-dir 列出父目录时必须过滤越界 symlink（目录与文件），但允许合法库内 symlink
  const listParent = await reqJson(baseUrl, '/api/tag/list-dir', {
    method: 'POST',
    body: { dirPath: symWorkDir },
  })
  assert.equal(listParent.status, 200)
  const dirNames = listParent.json.data.dirs.map((d) => d.name)
  const fileNames = listParent.json.data.files.map((f) => f.fileName)
  assert.ok(!dirNames.includes('escape-dir'), 'list-dir 不得暴露越界目录 symlink')
  assert.ok(!fileNames.includes('escape-file.flac'), 'list-dir 不得暴露越界文件 symlink')
  assert.ok(dirNames.includes('valid-inside-dir-link'), 'list-dir 应保留库内合法目录 symlink')
  assert.ok(fileNames.includes('valid-inside-file-link.flac'), 'list-dir 应保留库内合法文件 symlink')

  // 7.3 异步/同步递归扫描器：跳过越界 symlink，遇到环形 symlink 正常终止且不打满 maxFiles
  const asyncFiles = await listAudioFilesAsync(symWorkDir, { maxFiles: 100, allowedRealRoots: [musicRoot] })
  const syncFiles = listAudioFiles(symWorkDir, { maxFiles: 100, allowedRealRoots: [musicRoot] })
  for (const [label, list] of [['async', asyncFiles], ['sync', syncFiles]]) {
    assert.ok(list.length < 100, `${label} 遇环形 symlink 必须正常终止而不打满 maxFiles (got ${list.length})`)
    assert.ok(list.includes(insideNormalAudio), `${label} 应包含正常库内音频`)
    assert.ok(list.includes(validFileLink), `${label} 应包含库内合法文件 symlink`)
    assert.ok(
      list.some((fp) => fp.endsWith('target-inside.flac')),
      `${label} 应正常遍历库内合法目录 symlink`,
    )
    assert.ok(
      !list.some((fp) => fp.includes('escape-dir') || fp.includes('escape-file') || fp.includes('secret-outside')),
      `${label} 严禁扫描或返回任何越界 symlink 路径`,
    )
    assert.equal(new Set(list).size, list.length, `${label} 返回路径不应因环或软链产生重复`)
  }

  // 同步 listDirEntries 同样拦截越界 symlink
  const syncListed = listDirEntries(symWorkDir, { allowedRealRoots: [musicRoot] })
  assert.ok(!syncListed.dirs.some((d) => d.name === 'escape-dir'))
  assert.ok(!syncListed.audioFiles.some((f) => f.includes('escape-file')))
  const asyncListed = await listDirEntriesAsync(symWorkDir, { allowedRealRoots: [musicRoot] })
  assert.ok(!asyncListed.dirs.some((d) => d.name === 'escape-dir'))
  assert.ok(!asyncListed.audioFiles.some((f) => f.includes('escape-file')))

  // 7.4 音乐库根目录本身为合法 symlink（如 NAS 挂载点）时，POST /api/tag/scan 正常放行
  const mountScan = await reqJson(baseUrl, '/api/tag/scan', {
    method: 'POST',
    body: { dirPath: symlinkMusicRoot, recursive: true, forceDisk: true },
  })
  assert.equal(mountScan.status, 200)
  assert.equal(mountScan.json.ok, true)
  assert.equal(mountScan.json.total, 1)
  assert.equal(mountScan.json.data[0].fileName, 'mounted-track.flac')

  // 清理测试创建的 symlink 目录，避免影响后续统计
  fs.rmSync(symWorkDir, { recursive: true, force: true })
  fs.rmSync(insideTargetDir, { recursive: true, force: true })
})

test('8. [LH-PERF-R1-P2-1] GET /api/download/summary 在极端积压下强制 LIMIT 200 且保持精确 counts', async () => {
  const burstUser = 'u-burst-limit'
  const bigQualitys = Array.from({ length: 20 }, (_, k) => ({ type: `q${k}`, size: '30MB' }))
  const insertDl = db.prepare(`
    INSERT INTO download_tasks (
      id, name, singer, source, album, interval, quality, file_path, status,
      progress, total_size, downloaded_size, meta, error, created_at, updated_at, user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const seedBurst = db.transaction(() => {
    const baseTs = 1710000000
    for (let i = 1; i <= 260; i += 1) {
      insertDl.run(
        `burst_w_${i}`, `等待歌曲_${i}`, '歌手W', 'wy', '专辑W', '03:00', 'flac', '',
        'waiting', 0, 0, 0, JSON.stringify({ qualitys: bigQualitys }), '', baseTs + i, baseTs + i, burstUser,
      )
    }
    for (let i = 1; i <= 250; i += 1) {
      insertDl.run(
        `burst_a_${i}`, `待确认歌曲_${i}`, '歌手A', 'wy', '专辑A', '03:00', 'flac', '',
        'await_confirm', 0, 0, 0,
        JSON.stringify({ qualitys: bigQualitys, downgradeOffer: { fromQuality: 'flac', toQuality: '320k' } }),
        '', baseTs + 500 + i, baseTs + 500 + i, burstUser,
      )
    }
  })
  seedBurst()

  try {
    const resp = await reqJson(baseUrl, '/api/download/summary', {
      headers: { 'x-test-user-id': burstUser, 'x-test-user-role': 'user' },
    })
    assert.equal(resp.status, 200)
    assert.equal(resp.json.ok, true)
    assert.equal(resp.json.counts.waiting, 260)
    assert.equal(resp.json.counts.await, 250)
    assert.equal(resp.json.counts.all, 510)
    // activeCount 必须基于准确聚合 counts，不被 activeTasks LIMIT 200 截断
    assert.equal(resp.json.activeCount, 260)
    assert.equal(resp.json.hasActive, true)
    assert.equal(resp.json.activeTasks.length, 200)
    assert.equal(resp.json.activeTasksTruncated, true)
    assert.equal(resp.json.pending.downgrade.length, 200)
    assert.equal(resp.json.pendingTruncated, true)
    assert.equal(resp.json.pending.downgrade[0].meta.qualitys, undefined, 'pending 列表应保持 slim 轻量字段')
  } finally {
    db.prepare('DELETE FROM download_tasks WHERE user_id = ?').run(burstUser)
  }
})

test('9. [LH-PERF-R1-P2-2] buildDirSqlFilter / prefixUpperBound 全边界与多连接原位 UPDATE 缓存失效', () => {
  // 9.1 prefixUpperBound 边界：POSIX `/` -> `0`、Windows `\` -> `]`、高码点 \uFFFF 进位与全 \uFFFF 无上界
  assert.equal(prefixUpperBound('/'), '0')
  assert.equal(prefixUpperBound('/music/'), '/music0')
  assert.equal(prefixUpperBound('C:\\Music\\'), 'C:\\Music]')
  assert.equal(prefixUpperBound('abc\uFFFF'), 'abd')
  assert.equal(prefixUpperBound('a\uFFFF\uFFFF'), 'b')
  assert.equal(prefixUpperBound('\uFFFF\uFFFF'), null)

  // 9.2 buildDirSqlFilter 根目录 /、尾斜杠等价去重、兄弟目录、大小写隔离、Windows 分隔符
  const rootFilter = buildDirSqlFilter(['/'], { pathImpl: path.posix })
  assert.ok(rootFilter)
  assert.deepEqual(rootFilter.params, ['/', '/', '0'])
  assert.ok('/music/a.flac' >= rootFilter.params[1] && '/music/a.flac' < rootFilter.params[2])

  const trailingFilter = buildDirSqlFilter(['/music/', '/music'], { pathImpl: path.posix })
  assert.ok(trailingFilter)
  assert.deepEqual(trailingFilter.params, ['/music', '/music/', '/music0'], '带尾斜杠应规范化并与无尾斜杠去重')
  const matchPosix = (fp) => fp === trailingFilter.params[0]
    || (fp >= trailingFilter.params[1] && fp < trailingFilter.params[2])
  assert.equal(matchPosix('/music/a.flac'), true)
  assert.equal(matchPosix('/music/sub/b.flac'), true)
  assert.equal(matchPosix('/music2/a.flac'), false, '兄弟目录 /music2 必须隔离')
  assert.equal(matchPosix('/music-alt/a.flac'), false, '兄弟目录 /music-alt 必须隔离')
  assert.equal(matchPosix('/music.bak/a.flac'), false, '兄弟目录 /music.bak 必须隔离')
  assert.equal(matchPosix('/music_1/a.flac'), false, '兄弟目录 /music_1 必须隔离')
  assert.equal(matchPosix('/Music/a.flac'), false, 'POSIX BINARY 排序下大小写不同目录必须隔离')

  const winFilter = buildDirSqlFilter(['C:\\Music\\', 'C:\\Music'], { pathImpl: path.win32 })
  assert.ok(winFilter)
  assert.deepEqual(winFilter.params, ['C:\\Music', 'C:\\Music\\', 'C:\\Music]'])
  const matchWin = (fp) => fp === winFilter.params[0]
    || (fp >= winFilter.params[1] && fp < winFilter.params[2])
  assert.equal(matchWin('C:\\Music\\song.flac'), true)
  assert.equal(matchWin('C:\\Music2\\song.flac'), false)
  assert.equal(matchWin('C:\\Music-alt\\song.flac'), false)
  assert.equal(matchWin('C:\\Music_1\\song.flac'), false)

  // 9.3 独立第二个 SQLite 连接对现有行执行原位 UPDATE（不改 COUNT / MAX(rowid) / MAX(mtime)），验证 PRAGMA data_version 触发缓存失效
  clearAllCachedTracksMemo()
  const beforeKey = getLibraryCacheVersionKey()
  const beforeMatch = matchOnlineSongsInLibrary(
    [{ key: 'inplace', name: '原位改名晴天', singer: '原位改名周杰伦' }],
    { roots: [musicRoot] },
  )
  assert.equal(beforeMatch.matches.inplace, undefined)
  const beforeArtist = queryArtists({ dirs: [musicRoot], q: '原位改名周杰伦' })
  assert.equal(beforeArtist.total, 0)
  // 顺便预热 getAllCachedTracks
  const beforeTracks = getAllCachedTracks([subDirA])
  assert.ok(beforeTracks.length > 0)

  const statsBefore = db.prepare(
    'SELECT COUNT(*) AS c, MAX(rowid) AS r, MAX(mtime) AS m FROM library_index',
  ).get()

  const dbPath = db.name || path.join(cfgDir, 'lx-music.db')
  const db2 = new Database(dbPath)
  try {
    // 原位修改 title / artist，不改 mtime、不增删行
    db2.prepare(
      "UPDATE library_index SET title = '原位改名晴天', artist = '原位改名周杰伦' WHERE file_path = ?",
    ).run(realFiles.early)

    const statsAfter = db.prepare(
      'SELECT COUNT(*) AS c, MAX(rowid) AS r, MAX(mtime) AS m FROM library_index',
    ).get()
    assert.deepEqual(statsAfter, statsBefore, '原位 UPDATE 不得改变 COUNT / MAX(rowid) / MAX(mtime)')

    const afterKey = getLibraryCacheVersionKey()
    assert.notEqual(afterKey, beforeKey, '独立连接原位 UPDATE 必须通过 PRAGMA data_version 引起 versionKey 变更')

    const afterMatch = matchOnlineSongsInLibrary(
      [{ key: 'inplace', name: '原位改名晴天', singer: '原位改名周杰伦' }],
      { roots: [musicRoot] },
    )
    assert.equal(afterMatch.matches.inplace?.path, realFiles.early, '内存 lookup 索引必须自动失效并命中原位更新后标题')

    const afterArtist = queryArtists({ dirs: [musicRoot], q: '原位改名周杰伦' })
    assert.equal(afterArtist.total, 1, '聚合缓存必须自动失效并查出原位更新后歌手')
  } finally {
    // 还原原位修改，保持库状态洁净
    db2.prepare(
      "UPDATE library_index SET title = '晴天', artist = '周杰伦' WHERE file_path = ?",
    ).run(realFiles.early)
    db2.close()
  }
})

test('10. [R2 P1] buildDiskIndex / buildDiskIndexAsync / organize(scope=dir) realpath 边界防护与合法软链库根兼容', async () => {
  const outsideR2 = path.join(tmpRoot, 'r2-outside')
  const outsideSong = path.join(outsideR2, 'secret-outside.flac')
  const evilLink = path.join(musicRoot, 'r2-evil-link')
  const legitDir = path.join(musicRoot, 'r2-legit-dir')
  const legitSong = path.join(legitDir, 'legit-ok.flac')
  const nestedEvilLink = path.join(legitDir, 'nested-evil')
  const organizeTarget = path.join(musicRoot, 'r2-organize-target')
  const realNasStorage = path.join(tmpRoot, 'r2-nas-real-storage')
  const nasTrack = path.join(realNasStorage, 'album', 'nas-track.flac')
  const nasEvilLink = path.join(realNasStorage, 'nas-evil-escape')
  const symlinkMusicRoot = path.join(tmpRoot, 'r2-nas-music-link')

  fs.mkdirSync(outsideR2, { recursive: true })
  fs.mkdirSync(legitDir, { recursive: true })
  fs.mkdirSync(organizeTarget, { recursive: true })
  fs.mkdirSync(path.dirname(nasTrack), { recursive: true })
  fs.writeFileSync(outsideSong, Buffer.from('fLaC' + 'x'.repeat(64)))
  fs.writeFileSync(legitSong, Buffer.from('fLaC' + 'y'.repeat(64)))
  fs.writeFileSync(nasTrack, Buffer.from('fLaC' + 'z'.repeat(64)))
  fs.symlinkSync(outsideR2, evilLink)
  fs.symlinkSync(outsideR2, nestedEvilLink)
  fs.symlinkSync(realNasStorage, symlinkMusicRoot)
  fs.symlinkSync(outsideR2, nasEvilLink)

  try {
    // 10.1 库内子目录 symlink 指向库外目录：buildDiskIndex / buildDiskIndexAsync 均拒绝索引库外文件（返回 0 条）
    const syncEvilMap = buildDiskIndex([evilLink])
    assert.equal(syncEvilMap.size, 0, 'buildDiskIndex 必须拒绝指向库外的子目录 symlink')
    const asyncEvilMap = await buildDiskIndexAsync([evilLink])
    assert.equal(asyncEvilMap.size, 0, 'buildDiskIndexAsync 必须拒绝指向库外的子目录 symlink')

    // 扫描合法父目录时，嵌套的库外 symlink 也必须被跳过，仅索引合法库内文件
    const syncLegitMap = buildDiskIndex([legitDir])
    assert.equal(syncLegitMap.size, 1, 'buildDiskIndex 扫描含嵌套越界 symlink 的父目录时仅能索引合法文件')
    assert.equal([...syncLegitMap.values()][0].filePath, legitSong)
    const asyncLegitMap = await buildDiskIndexAsync([legitDir])
    assert.equal(asyncLegitMap.size, 1, 'buildDiskIndexAsync 扫描含嵌套越界 symlink 的父目录时仅能索引合法文件')
    assert.equal([...asyncLegitMap.values()][0].filePath, legitSong)

    // 10.2 POST /api/library/organize (scope='dir') 拒绝指向库外的子目录 symlink（HTTP 400 且不触碰库外文件）
    const orgEvilRes = await reqJson(baseUrl, '/api/library/organize', {
      method: 'POST',
      body: {
        targetDir: organizeTarget,
        scope: 'dir',
        dir: evilLink,
      },
    })
    assert.equal(orgEvilRes.status, 400, `organize(scope=dir) 遇到越界 symlink 应返回 400，实际 ${orgEvilRes.status}`)
    assert.match(String(orgEvilRes.json.error || ''), /真实路径超出/)
    assert.equal(fs.existsSync(outsideSong), true, '库外文件不得被移动或删除')
    assert.deepEqual(fs.readdirSync(organizeTarget), [], '目标目录不应出现任何库外文件')

    // 传入合法父目录但内部含越界 symlink：仅整理合法库内文件，不触碰库外文件
    const orgLegitRes = await reqJson(baseUrl, '/api/library/organize', {
      method: 'POST',
      body: {
        targetDir: organizeTarget,
        scope: 'dir',
        dir: legitDir,
      },
    })
    assert.equal(orgLegitRes.status, 200)
    assert.equal(orgLegitRes.json.data?.moved, 1, '应仅整理 1 首合法库内文件')
    assert.equal(fs.existsSync(outsideSong), true, '库外文件不得被嵌套 symlink 拖入整理')

    // 10.3 合法软链音乐库根（配置根本身为 symlink）：buildDiskIndex / buildDiskIndexAsync 均正常扫描入库，且内部越界软链仍被跳过
    addMusicPath(symlinkMusicRoot)
    const syncNasMap = buildDiskIndex([symlinkMusicRoot])
    assert.equal(syncNasMap.size, 1, '合法软链音乐库根下 buildDiskIndex 应正常扫描合法音频且跳过内部越界 symlink')
    assert.ok(
      [...syncNasMap.values()][0].filePath.endsWith(path.join('album', 'nas-track.flac')),
      '应命中合法软链库根内歌曲',
    )
    const asyncNasMap = await buildDiskIndexAsync([symlinkMusicRoot])
    assert.equal(asyncNasMap.size, 1, '合法软链音乐库根下 buildDiskIndexAsync 应正常扫描合法音频且跳过内部越界 symlink')
    assert.ok(
      [...asyncNasMap.values()][0].filePath.endsWith(path.join('album', 'nas-track.flac')),
      'async 应命中合法软链库根内歌曲',
    )
  } finally {
    try { removeMusicPath(symlinkMusicRoot) } catch {}
    for (const p of [evilLink, nestedEvilLink, nasEvilLink, symlinkMusicRoot]) {
      try { fs.unlinkSync(p) } catch {}
    }
    for (const p of [outsideR2, legitDir, organizeTarget, realNasStorage]) {
      try { fs.rmSync(p, { recursive: true, force: true }) } catch {}
    }
  }
})
