import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh08-'))
const configDir = path.join(tmpRoot, 'config')
const musicDir = path.join(tmpRoot, 'music')
const otherMusicDir = path.join(tmpRoot, 'music-out')
const downloadsDir = path.join(tmpRoot, 'downloads')
const outsideDir = path.join(tmpRoot, 'outside')

fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(musicDir, { recursive: true })
fs.mkdirSync(otherMusicDir, { recursive: true })
fs.mkdirSync(downloadsDir, { recursive: true })
fs.mkdirSync(outsideDir, { recursive: true })

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = downloadsDir
process.env.MUSIC_PATHS = [musicDir, otherMusicDir].join(',')

const { initDB, getDB } = await import('../db.js')
const { upsertCacheEntry, queryArtists, clearAllCachedTracksMemo } = await import('./libraryCache.js')
const { libraryRouter } = await import('../routes/library.js')

initDB(configDir)
const db = getDB()
db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
  'music.paths',
  JSON.stringify([musicDir, otherMusicDir]),
)
db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
  'download.savePath',
  downloadsDir,
)

let server = null
let baseUrl = ''

function buildId3v24Frame(id, text) {
  const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(String(text || ''), 'utf8')])
  const size = payload.length
  const header = Buffer.alloc(10)
  header.write(id, 0, 4, 'ascii')
  // ID3v2.4 synchsafe integer
  header[4] = (size >> 21) & 0x7f
  header[5] = (size >> 14) & 0x7f
  header[6] = (size >> 7) & 0x7f
  header[7] = size & 0x7f
  return Buffer.concat([header, payload])
}

function buildMinimalTaggedMp3({ title = '', artist = '', album = '' } = {}) {
  const frames = []
  if (title) frames.push(buildId3v24Frame('TIT2', title))
  if (artist) frames.push(buildId3v24Frame('TPE1', artist))
  if (album) frames.push(buildId3v24Frame('TALB', album))
  const body = Buffer.concat(frames)
  const size = body.length
  const tagHeader = Buffer.from([
    0x49, 0x44, 0x33, // "ID3"
    0x04, 0x00,       // v2.4.0
    0x00,             // flags
    (size >> 21) & 0x7f,
    (size >> 14) & 0x7f,
    (size >> 7) & 0x7f,
    size & 0x7f,
  ])
  // Minimal MPEG1 Layer3 silent frame header + padding so music-metadata recognizes MP3
  const mpegFrame = Buffer.alloc(417, 0)
  mpegFrame[0] = 0xff
  mpegFrame[1] = 0xfb
  mpegFrame[2] = 0x90
  mpegFrame[3] = 0x00
  return Buffer.concat([tagHeader, body, mpegFrame])
}

function writeDummyAudio(filePath, meta = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, buildMinimalTaggedMp3(meta))
  return fs.statSync(filePath)
}

function seedTrack(filePath, meta) {
  const st = writeDummyAudio(filePath, meta)
  upsertCacheEntry(filePath, st.mtimeMs, st.size, {
    fileName: path.basename(filePath),
    ...meta,
  })
  clearAllCachedTracksMemo()
}

test.before(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 'admin-1', username: 'admin', role: 'admin' }
    next()
  })
  app.use('/api/library', libraryRouter)

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
})

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('queryArtists 与 GET /api/library/artists：initialCounts、totalAll、initial 筛选与拼音排序', async () => {
  const artistsDir = path.join(otherMusicDir, 'seed-artists')
  seedTrack(path.join(artistsDir, 'jay-1.mp3'), { title: '晴天', artist: '周杰伦', album: '叶惠美' })
  seedTrack(path.join(artistsDir, 'jay-2.mp3'), { title: '七里香', artist: '周杰伦', album: '七里香' })
  seedTrack(path.join(artistsDir, 'shan.mp3'), { title: '纯妹妹', artist: '单依纯', album: '纯妹妹' })
  seedTrack(path.join(artistsDir, 'sun.mp3'), { title: '天黑黑', artist: '孙燕姿', album: '孙燕姿' })
  seedTrack(path.join(artistsDir, 'deng.mp3'), { title: '泡沫', artist: '邓紫棋', album: 'Xposed' })
  seedTrack(path.join(artistsDir, 'adele.mp3'), { title: 'Hello', artist: 'Adele', album: '25' })
  seedTrack(path.join(artistsDir, 'num.mp3'), { title: '我难过', artist: '5566', album: '1st Album' })
  seedTrack(path.join(artistsDir, 'jp.mp3'), { title: 'Marigold', artist: 'あいみょん', album: 'Momentary' })
  seedTrack(path.join(artistsDir, 'collab.mp3'), { title: '千里之外', artist: '周杰伦 / 费玉清', album: '依然范特西' })

  // 1. sort=name：A–Z 在前、# 在后；多音姓「单依纯」排在 S 组（在 D 之后、Z 之前）
  const byName = queryArtists({ dirs: [artistsDir], sort: 'name', page: 1, limit: 50 })
  assert.equal(byName.totalAll, 9)
  assert.equal(byName.total, 9)
  assert.equal(byName.initialCounts.A, 1)
  assert.equal(byName.initialCounts.D, 1)
  assert.equal(byName.initialCounts.F, 1)
  assert.equal(byName.initialCounts.Q, 1) // 群星 (Various Artists)
  assert.equal(byName.initialCounts.S, 2) // 单依纯 + 孙燕姿
  assert.equal(byName.initialCounts.Z, 1) // 周杰伦
  assert.equal(byName.initialCounts['#'], 2) // 5566 + あいみょん
  assert.equal(byName.initialCounts.B, 0)

  const initialsOrder = byName.items.map((a) => a.initial)
  assert.deepEqual(initialsOrder, ['A', 'D', 'F', 'Q', 'S', 'S', 'Z', '#', '#'])

  const idxDeng = byName.items.findIndex((a) => a.name === '邓紫棋')
  const idxShan = byName.items.findIndex((a) => a.name === '单依纯')
  const idxJay = byName.items.findIndex((a) => a.name === '周杰伦')
  const idxNum = byName.items.findIndex((a) => a.name === '5566')
  assert.ok(idxDeng < idxShan && idxShan < idxJay && idxJay < idxNum)

  // 2. initial 筛选（含小写规范化）时，initialCounts 与 totalAll 仍反映筛选前全量
  const onlyS = queryArtists({ dirs: [artistsDir], initial: 's', sort: 'name' })
  assert.equal(onlyS.totalAll, 9)
  assert.equal(onlyS.total, 2)
  assert.equal(onlyS.initialCounts.Z, 1)
  assert.deepEqual(onlyS.items.map((a) => a.name).sort(), ['单依纯', '孙燕姿'].sort())

  // 3. HTTP GET /api/library/artists 透传 initial=%23（#）并返回 initialCounts + totalAll
  const res = await fetch(`${baseUrl}/api/library/artists?initial=%23&sort=name`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.total, 2)
  assert.equal(body.totalAll, 9)
  assert.equal(body.initialCounts['#'], 2)
  assert.equal(body.initialCounts.S, 2)
  assert.deepEqual(body.data.map((a) => a.name).sort(), ['5566', 'あいみょん'].sort())

  // 4. 非法 initial 忽略筛选，返回全量
  const invalidRes = queryArtists({ dirs: [artistsDir], initial: 'INVALID', sort: 'count' })
  assert.equal(invalidRes.total, 9)
  assert.equal(invalidRes.items[0].name, '群星 (Various Artists)')
})

test('POST /api/library/organize：groupByInitial 支持同库原地重排、已到位跳过、默认兼容与防越界', async () => {
  const jayOld = path.join(musicDir, '周杰伦', '七里香', '晴天.mp3')
  const shanOld = path.join(musicDir, '散装', '纯妹妹.mp3')
  const numOld = path.join(musicDir, '散装', '我难过.mp3')

  seedTrack(jayOld, { title: '晴天', artist: '周杰伦', album: '七里香' })
  seedTrack(shanOld, { title: '纯妹妹', artist: '单依纯', album: '纯妹妹' })
  seedTrack(numOld, { title: '我难过', artist: '5566', album: '一光年' })

  // 1. 默认 groupByInitial=false：已在 targetDir 内的文件按旧行为跳过
  const resDefault = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: musicDir,
      scope: 'files',
      filePaths: [jayOld],
    }),
  })
  assert.equal(resDefault.status, 200)
  const bodyDefault = await resDefault.json()
  assert.equal(bodyDefault.data.moved, 0)
  assert.equal(bodyDefault.data.skipped, 1)
  assert.equal(fs.existsSync(jayOld), true)

  // 2. 开启 groupByInitial=true：允许在同一受控曲库根下按首字母重排并清理空旧目录
  const resInitial = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: musicDir,
      scope: 'files',
      filePaths: [jayOld, shanOld, numOld],
      artistMode: 'primary',
      groupByInitial: true,
    }),
  })
  assert.equal(resInitial.status, 200)
  const bodyInitial = await resInitial.json()
  assert.equal(bodyInitial.data.moved, 3)
  assert.equal(bodyInitial.data.failed, 0)
  assert.equal(bodyInitial.data.skipped, 0)

  const jayExpected = path.join(musicDir, 'Z', '周杰伦', '七里香', '晴天.mp3')
  const shanExpected = path.join(musicDir, 'S', '单依纯', '纯妹妹', '纯妹妹.mp3')
  const numExpected = path.join(musicDir, '#', '5566', '一光年', '我难过.mp3')
  assert.equal(fs.existsSync(jayExpected), true)
  assert.equal(fs.existsSync(shanExpected), true)
  assert.equal(fs.existsSync(numExpected), true)
  assert.equal(fs.existsSync(jayOld), false)
  // 空旧源目录被清理，曲库根目录保持完好
  assert.equal(fs.existsSync(path.join(musicDir, '周杰伦')), false)
  assert.equal(fs.existsSync(path.join(musicDir, '散装')), false)
  assert.equal(fs.existsSync(musicDir), true)

  // 3. 再次对已到位文件执行 groupByInitial=true：原地跳过不重命名也不自覆盖
  const resAgain = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: musicDir,
      scope: 'files',
      filePaths: [jayExpected, shanExpected, numExpected],
      artistMode: 'primary',
      groupByInitial: true,
    }),
  })
  assert.equal(resAgain.status, 200)
  const bodyAgain = await resAgain.json()
  assert.equal(bodyAgain.data.moved, 0)
  assert.equal(bodyAgain.data.skipped, 3)
  assert.equal(fs.existsSync(jayExpected), true)

  // 4. 目标目录越出受控根时被 assertOrganizeTargetAllowed 拦截
  const resOutside = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: outsideDir,
      scope: 'files',
      filePaths: [jayExpected],
      groupByInitial: true,
    }),
  })
  assert.equal(resOutside.status, 500)
  const bodyOutside = await resOutside.json()
  assert.match(bodyOutside.error, /音乐库或下载目录内/)

  // 5. 目标目录内存在指向受控根外部的符号链接时拒绝落盘，防止越界迁移
  const symlinkInitial = path.join(musicDir, 'L')
  fs.symlinkSync(outsideDir, symlinkInitial)
  const linOld = path.join(musicDir, '散装2', '江南.mp3')
  seedTrack(linOld, { title: '江南', artist: '林俊杰', album: '第二天堂' })
  const resSymlink = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: musicDir,
      scope: 'files',
      filePaths: [linOld],
      groupByInitial: true,
    }),
  })
  assert.equal(resSymlink.status, 200)
  const bodySymlink = await resSymlink.json()
  assert.equal(bodySymlink.data.moved, 0)
  assert.equal(bodySymlink.data.failed, 1)
  assert.equal(fs.existsSync(linOld), true)
  assert.equal(fs.existsSync(path.join(outsideDir, '林俊杰')), false)
  fs.unlinkSync(symlinkInitial)

  // 6. targetDir 自身或其尚不存在子路径的已存在祖先是指向外部的符号链接时，必须在 mkdirSync 前拒绝
  const escapeTargetLink = path.join(musicDir, 'escape_target')
  fs.symlinkSync(outsideDir, escapeTargetLink)
  const nestedEscapeTarget = path.join(escapeTargetLink, 'should_not_exist_dir')
  const resTargetSymlink = await fetch(`${baseUrl}/api/library/organize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetDir: nestedEscapeTarget,
      scope: 'files',
      filePaths: [linOld],
      groupByInitial: true,
    }),
  })
  assert.equal(resTargetSymlink.status, 500)
  const bodyTargetSymlink = await resTargetSymlink.json()
  assert.match(bodyTargetSymlink.error, /符号链接/)
  assert.equal(fs.existsSync(path.join(outsideDir, 'should_not_exist_dir')), false)
  assert.equal(fs.existsSync(linOld), true)
  fs.unlinkSync(escapeTargetLink)
})
