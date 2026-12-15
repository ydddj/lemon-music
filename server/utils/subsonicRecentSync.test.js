import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { mergeRecentPlaysLists } from './sameSong.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-subsonic-recent-'))
const configDir = path.join(tmpRoot, 'config')
const musicDir = path.join(tmpRoot, 'music')
const otherDir = path.join(tmpRoot, 'other-music')
for (const d of [configDir, musicDir, otherDir]) {
  fs.mkdirSync(d, { recursive: true })
}

process.env.CONFIG_PATH = configDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(configDir)

const { createUser } = await import('./auth.js')
const { ensureSubsonicApiKey } = await import('./subsonicAuth.js')
const { addMusicPath } = await import('./filePaths.js')
const { ensureLibraryCacheTable } = await import('./libraryCache.js')
const { getLibraryUserData, setLibraryUserData } = await import('./libraryUserData.js')
const { onlineTrackIdOf } = await import('./subsonicIds.js')
const { rememberOnlineSnapshot } = await import('./subsonicOnline.js')
const { subsonicRouter } = await import('../routes/subsonic.js')

addMusicPath(musicDir)
ensureLibraryCacheTable()

const user = createUser({
  username: 'recent_tester',
  password: 'Password123!',
  role: 'user',
})
const apiKey = ensureSubsonicApiKey(user.id)

const trackInDirPath = path.join(musicDir, 'Eason - Danche.flac')
const trackOutsideDirPath = path.join(otherDir, 'XiaoAQi - CongQianShuo.flac')
fs.writeFileSync(trackInDirPath, Buffer.from('fLaC'))
fs.writeFileSync(trackOutsideDirPath, Buffer.from('fLaC'))

const db = getDB()
const insertTrack = db.prepare(`
  INSERT INTO library_index (
    file_path, mtime, size, meta_json, has_picture, has_lyrics, track_id,
    title, artist, album_artist, album, year, genre, duration, format, track_no
  ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 2024, 'Pop', 240, 'flac', 1)
`)
insertTrack.run(
  trackInDirPath,
  Date.now(),
  1024,
  JSON.stringify({ title: '单车', artist: '陈奕迅', album: 'Shall We Dance', format: 'flac', duration: 240 }),
  'track-local-1',
  '单车',
  '陈奕迅',
  '陈奕迅',
  'Shall We Dance',
)
insertTrack.run(
  trackOutsideDirPath,
  Date.now(),
  1024,
  JSON.stringify({ title: '从前说', artist: '小阿七', album: '从前说', format: 'flac', duration: 250 }),
  'track-mapped-2',
  '从前说',
  '小阿七',
  '小阿七',
  '从前说',
)

const app = express()
app.use(express.json())
app.use('/rest', subsonicRouter)
const srv = http.createServer(app)
let baseUrl = ''

test.before(async () => {
  await new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${srv.address().port}`
      resolve()
    })
  })
})

test.after(async () => {
  await new Promise((resolve) => srv.close(resolve))
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

async function callSubsonic(action, query = {}) {
  const qs = new URLSearchParams({
    apiKey,
    v: '1.16.1',
    c: 'LMPlayerTest',
    f: 'json',
    ...query,
  })
  const res = await fetch(`${baseUrl}/rest/${action}.view?${qs.toString()}`)
  const json = await res.json()
  return json['subsonic-response']
}

test('mergeRecentPlaysLists preserves Subsonic scrobbles when merged with stale Web snapshot', () => {
  const serverRecent = [
    { trackId: 't-new', id: 't-new', name: '单车', artist: '陈奕迅', key: 'local:/music/danche.flac', playedAt: 2000 },
    { trackId: 't-old', id: 't-old', name: 'Despacito', singer: 'Luis Fonsi', key: 'local:/music/desp.flac', playedAt: 1000 },
  ]
  const staleWebRecent = [
    { trackId: 't-old', id: 't-old', name: 'Despacito', singer: 'Luis Fonsi', key: 'local:/music/desp.flac', playedAt: 1000 },
    { trackId: 't-web', id: 't-web', name: '晴天', singer: '周杰伦', key: 'wy:186016', playedAt: 1500 },
  ]
  const merged = mergeRecentPlaysLists(serverRecent, staleWebRecent, { limit: 200 })
  assert.deepEqual(merged.map((x) => x.name), ['单车', '晴天', 'Despacito'])
  assert.equal(merged[0].singer, '陈奕迅')
  assert.equal(merged[0].artist, '陈奕迅')
  assert.equal(merged[0].title, '单车')
})

test('mergeRecentPlaysLists deduplicates by trackId/localPath/identity and keeps latest playedAt', () => {
  const a = [
    { trackId: 'tid-1', name: '最后派对', artist: '陈奕迅', localPath: '/a/b.flac', playedAt: 5000 },
  ]
  const b = [
    { id: 'tid-1', name: '最后派对', singer: '陈奕迅', key: 'local:/a/b.flac', picUrl: 'http://img', playedAt: 3000 },
  ]
  const merged = mergeRecentPlaysLists(a, b, { limit: 10 })
  assert.equal(merged.length, 1)
  assert.equal(merged[0].playedAt, 5000)
  assert.equal(merged[0].picUrl, 'http://img')
})

test('scrobble writes local track, keeps >30 recentAts, advances timestamp revision, and resolves container fallback', async () => {
  const baseAts = Array.from({ length: 45 }, (_, i) => Date.now() - (50 - i) * 1000)
  setLibraryUserData(user.id, {
    recentPlays: [],
    playStats: [{
      trackId: 'track-local-1',
      id: 'track-local-1',
      key: `local:${trackInDirPath}`,
      name: '单车',
      singer: '陈奕迅',
      count: 45,
      playCount: 45,
      recentAts: baseAts,
      updatedAt: baseAts[baseAts.length - 1],
    }],
    revision: 100,
  })

  const beforeMs = Date.now()
  const r1 = await callSubsonic('scrobble', { id: 'track-local-1', submission: 'true' })
  assert.equal(r1.status, 'ok')

  const data1 = getLibraryUserData(user.id)
  assert.ok(data1.revision >= beforeMs, 'revision should catch up to wall-clock ms timestamp')
  assert.equal(data1.recentPlays[0].trackId, 'track-local-1')
  assert.equal(data1.recentPlays[0].singer, '陈奕迅')
  assert.equal(data1.recentPlays[0].title, '单车')
  assert.equal(data1.recentPlays[0].source, 'local')
  const stat1 = data1.playStats.find((s) => s.trackId === 'track-local-1')
  assert.equal(stat1.count, 46)
  assert.equal(stat1.recentAts.length, 46, 'should preserve >30 recentAts without truncating to 30')

  // 容器路径映射差异回退：track-mapped-2 不在 musicDir 内仍可通过 resolveLocalTrack 落库
  const r2 = await callSubsonic('scrobble', { id: 'track-mapped-2', submission: 'true' })
  assert.equal(r2.status, 'ok')
  const data2 = getLibraryUserData(user.id)
  assert.equal(data2.recentPlays[0].trackId, 'track-mapped-2')

  // submission=false 仅更新 nowPlaying，不写入 recentPlays 也不增加 playCount
  const prevCount = data2.playStats.find((s) => s.trackId === 'track-local-1').count
  const rNowPlaying = await callSubsonic('scrobble', { id: 'track-local-1', submission: 'false' })
  assert.equal(rNowPlaying.status, 'ok')
  const data3 = getLibraryUserData(user.id)
  assert.equal(data3.recentPlays[0].trackId, 'track-mapped-2')
  assert.equal(data3.playStats.find((s) => s.trackId === 'track-local-1').count, prevCount)
})

test('scrobble supports online search tracks (ol-...) and getRecentSongs returns them', async () => {
  const onlineKey = 'wy:186016'
  const onlineId = onlineTrackIdOf(onlineKey)
  rememberOnlineSnapshot(user.id, {
    key: onlineKey,
    name: '晴天',
    singer: '周杰伦',
    album: '叶惠美',
    source: 'wy',
    duration: 269,
    picUrl: 'https://example.com/qingtian.jpg',
  })

  const r = await callSubsonic('scrobble', { id: onlineId, submission: 'true' })
  assert.equal(r.status, 'ok')

  const data = getLibraryUserData(user.id)
  assert.equal(data.recentPlays[0].key, onlineKey)
  assert.equal(data.recentPlays[0].trackId, onlineId)
  assert.equal(data.recentPlays[0].name, '晴天')
  assert.equal(data.recentPlays[0].singer, '周杰伦')

  const recentResp = await callSubsonic('getRecentSongs', { size: '10' })
  assert.equal(recentResp.status, 'ok')
  const songs = recentResp.recentSongs?.song || []
  assert.equal(songs[0].id, onlineId)
  assert.equal(songs[0].title, '晴天')
  assert.equal(songs[0].artist, '周杰伦')
  assert.ok(songs.some((s) => s.id === 'track-local-1'))
  assert.ok(songs.some((s) => s.id === 'track-mapped-2'))
})
