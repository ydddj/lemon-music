import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-qfloor-worker-test-'))
const configDir = path.join(tmpRoot, 'config')
const downloadDir = path.join(tmpRoot, 'downloads')
const musicRoot = path.join(tmpRoot, 'music')
fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(downloadDir, { recursive: true })
fs.mkdirSync(musicRoot, { recursive: true })

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = downloadDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(configDir)

const { createUser } = await import('./auth.js')
const { setGlobalSettings } = await import('./userSettings.js')
const { addMusicPath, setDownloadSavePath } = await import('./filePaths.js')
const { setGlobalDefaultSourceIds } = await import('./activeSources.js')
const { loadSource, unloadSource } = await import('../sourceManager.js')
const { registerCapabilities, unregisterPlugin } = await import('../plugin/capabilityRegistry.js')
const { createPluginServices } = await import('../plugin/pluginServices.js')
const { probeLocalFileQuality } = await import('./downloadExist.js')
const {
  initDownloadQueue,
  markDownloadQueueBootReady,
  shutdownDownloadQueue,
  enqueueDownloadTasks,
  setDownloadUrlValidatorForTest,
} = await import('../routes/download.js')

addMusicPath(musicRoot)
setDownloadSavePath(downloadDir)
setGlobalSettings({
  'download.isEmbedPic': 'false',
  'download.isEmbedLyric': 'false',
  'download.isDownloadLrc': 'false',
  'download.isUseOtherSource': 'false',
  'download.fileName': '{name} - {singer}',
  'download.groupMode': 'flat',
  'download.concurrency': '1',
})

const user = createUser({
  username: 'qfloor_worker_user',
  password: 'Password123!',
  role: 'admin',
})

function makeMp3Buffer(bitrateKbps = 128, frameCount = 4) {
  const idxMap = { 128: 9, 192: 11, 256: 13, 320: 14 }
  const brIdx = idxMap[bitrateKbps] ?? 9
  const frameLen = Math.floor((144 * bitrateKbps * 1000) / 44100)
  const frames = []
  for (let i = 0; i < frameCount; i += 1) {
    const buf = Buffer.alloc(frameLen, 0)
    buf[0] = 0xff
    buf[1] = 0xfb
    buf[2] = (brIdx << 4) | 0x00
    buf[3] = 0x00
    frames.push(buf)
  }
  return Buffer.concat(frames)
}

function makeValidFlacPayload({ sampleRate = 44100, bitsPerSample = 16, durationSec = 180, totalBytes = 320 * 1024 } = {}) {
  const buf = Buffer.alloc(totalBytes, 0x11)
  buf.write('fLaC', 0, 'ascii')
  buf[4] = 0x80 // last metadata block, STREAMINFO
  buf[5] = 0x00
  buf[6] = 0x00
  buf[7] = 0x22 // 34 bytes
  buf.writeUInt16BE(4096, 8)
  buf.writeUInt16BE(4096, 10)
  const totalSamples = BigInt(Math.round(sampleRate * durationSec))
  const packed = (BigInt(sampleRate) << 44n)
    | (1n << 41n)
    | (BigInt(bitsPerSample - 1) << 36n)
    | totalSamples
  buf.writeBigUInt64BE(packed, 18)
  return buf
}

async function waitForTaskTerminal(taskId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = getDB().prepare('SELECT * FROM download_tasks WHERE id = ?').get(taskId)
    if (!row) {
      return { id: taskId, status: 'skipped_removed', file_path: '' }
    }
    if (['completed', 'error', 'await_exist', 'await_confirm', 'paused'].includes(row.status)) {
      return row
    }
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timed out waiting for task ${taskId}`)
}

const flac180Buf = makeValidFlacPayload({ durationSec: 180 })
const flac60Buf = makeValidFlacPayload({ durationSec: 60 })
const cdnHits = []

const cdnSrv = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, 'http://127.0.0.1')
  cdnHits.push(reqUrl.pathname)

  const body = reqUrl.pathname === '/short-60s.flac' ? flac60Buf : flac180Buf
  const range = req.headers.range
  if (range) {
    const m = String(range).match(/^bytes=(\d+)-(\d*)$/)
    if (m) {
      const start = Number(m[1])
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1
      const slice = body.subarray(start, end + 1)
      res.writeHead(206, {
        'Content-Type': 'audio/flac',
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
      })
      res.end(slice)
      return
    }
  }
  res.writeHead(200, {
    'Content-Type': 'audio/flac',
    'Content-Length': String(body.length),
  })
  res.end(body)
})

let cdnPort = 0

test.before(async () => {
  await new Promise((resolve) => {
    cdnSrv.listen(0, '127.0.0.1', () => {
      cdnPort = cdnSrv.address().port
      resolve()
    })
  })

  setDownloadUrlValidatorForTest(async (rawUrl) => {
    // 精准在取链完成之后、工作器第 2 处同名检查点（L2877）之前模拟并发落盘
    if (String(rawUrl).includes('/race-mp3.flac')) {
      const raceMp3 = path.join(downloadDir, '半岛铁盒 - 周杰伦.mp3')
      if (!fs.existsSync(raceMp3)) {
        fs.writeFileSync(raceMp3, makeMp3Buffer(128))
      }
    }
    if (String(rawUrl).includes('/race-good-flac.flac')) {
      const raceGood = path.join(downloadDir, '暗号 - 周杰伦.flac')
      if (!fs.existsSync(raceGood)) {
        fs.writeFileSync(raceGood, flac180Buf)
      }
    }
    return rawUrl
  })
  registerCapabilities('test.qfloor.worker.cap', {
    apiVersion: 1,
    capabilities: { onlineDownload: {} },
  })

  const mockSource = `/*!
 * @name QFloor Worker Source
 * @version 1.0.0
 */
globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, ({ info }) => {
  const sid = String(info?.musicInfo?.songId || '')
  if (sid === 'race_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/race-mp3.flac')
  if (sid === 'race_good_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/race-good-flac.flac')
  if (sid === 'short_ms_song' || sid === 'short_ms_10s_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/short-60s.flac')
  return Promise.resolve('http://127.0.0.1:${cdnPort}/valid-180s.flac')
})
globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, {
  sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] } }
})`
  await loadSource('qfloor_src', mockSource)
  setGlobalDefaultSourceIds(['qfloor_src'])
  initDownloadQueue({ deferPump: false })
  markDownloadQueueBootReady()
})

test.after(async () => {
  await shutdownDownloadQueue()
  setDownloadUrlValidatorForTest(null)
  unloadSource('qfloor_src')
  unregisterPlugin('test.qfloor.worker.cap')
  await new Promise((resolve) => cdnSrv.close(resolve))
  try { getDB().close() } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('CS-R3-P1-1: existFileMode=skip 时本地仅有 128k MP3，门槛升级任务真实落盘达标 FLAC 且保留原 MP3', async () => {
  setGlobalSettings({ 'download.existFileMode': 'skip' })
  const oldMp3 = path.join(downloadDir, '晴天 - 周杰伦.mp3')
  const oldBytes = makeMp3Buffer(128)
  fs.writeFileSync(oldMp3, oldBytes)

  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })
  const enq = await services.enqueueDownload(
    user.id,
    { songId: 'song_skip_mp3', name: '晴天', singer: '周杰伦', source: 'wy' },
    { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'flac', qualityPolicy: 'floor' },
  )
  assert.equal(enq.ok, true)
  assert.equal(enq.existingBelowFloor, true)
  assert.equal(enq.existingBestQuality, '128k')
  assert.equal(enq.added.length, 1)

  const row = await waitForTaskTerminal(enq.added[0])
  assert.equal(row.status, 'completed')
  assert.notEqual(row.file_path, oldMp3, '绝不得以旧 128k MP3 结案')
  assert.ok(row.file_path.endsWith('.flac'))
  assert.ok(fs.existsSync(row.file_path))
  assert.deepEqual(fs.readFileSync(oldMp3), oldBytes, '原 128k MP3 必须原样保留')

  const probedNew = await probeLocalFileQuality(row.file_path)
  assert.equal(probedNew.qualityVerified, true)
  assert.equal(probedNew.verifiedQuality, 'flac')
})

test('CS-R3-P1-1: existFileMode=ask 时本地仅有损坏假 FLAC（同后缀），工作器不挂起并按并存路径落盘真 FLAC', async () => {
  setGlobalSettings({ 'download.existFileMode': 'ask' })
  const fakeFlac = path.join(downloadDir, '轨迹 - 周杰伦.flac')
  const fakeBytes = Buffer.from('fLaC-broken-fake-file-bytes')
  fs.writeFileSync(fakeFlac, fakeBytes)

  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })
  const enq = await services.enqueueDownload(
    user.id,
    { songId: 'song_ask_fake_flac', name: '轨迹', singer: '周杰伦', source: 'wy' },
    { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'flac', qualityPolicy: 'floor' },
  )
  assert.equal(enq.ok, true)
  assert.equal(enq.existingBelowFloor, true)
  assert.equal(enq.existingQualityMatchStatus, 'unverified')
  assert.equal(enq.added.length, 1)

  const row = await waitForTaskTerminal(enq.added[0])
  assert.equal(row.status, 'completed', '不得因 existFileMode=ask 挂起为 await_exist')
  assert.notEqual(row.file_path, fakeFlac, '同后缀必须通过 allocateCoexistFilePath 另存')
  assert.match(path.basename(row.file_path), /\[FLAC\]\.flac$/)
  assert.ok(fs.existsSync(row.file_path))
  assert.deepEqual(fs.readFileSync(fakeFlac), fakeBytes, '原损坏假 FLAC 必须完好保留不覆写')

  const probedNew = await probeLocalFileQuality(row.file_path)
  assert.equal(probedNew.qualityVerified, true)
  assert.equal(probedNew.verifiedQuality, 'flac')
})

test('CS-R3-P1-1: 本地已有实测达标 FLAC 时，工作器直接跳过复用且 0 次下载 CDN', async () => {
  setGlobalSettings({ 'download.existFileMode': 'ask' })
  const goodFlac = path.join(downloadDir, '稻香 - 周杰伦.flac')
  fs.writeFileSync(goodFlac, flac180Buf)

  const hitsBefore = cdnHits.length
  const { added } = enqueueDownloadTasks(user.id, [{
    songId: 'song_already_flac',
    name: '稻香',
    singer: '周杰伦',
    source: 'wy',
    quality: 'flac',
    preferredQuality: 'flac',
    qualityPolicy: 'floor',
    qualityFloor: 'flac',
    upgradeBelowFloor: true,
  }], { broadcastAdded: false })
  assert.equal(added.length, 1)

  const row = await waitForTaskTerminal(added[0])
  assert.equal(row.status, 'skipped_removed', '已有实测达标 FLAC 时工作器应跳过并移出队列')
  assert.ok(fs.existsSync(goodFlac), '本地已有达标 FLAC 必须原样保留')
  assert.equal(cdnHits.length, hitsBefore, '已有实测达标 FLAC 时不得再次请求 CDN')
})

test('CS-R3-P1-1: 下载中途并发落盘低音质 MP3（命中工作器第 2 处同名检查点），仍保留原文件并落盘真 FLAC', async () => {
  setGlobalSettings({ 'download.existFileMode': 'ask' })
  const raceMp3 = path.join(downloadDir, '半岛铁盒 - 周杰伦.mp3')
  try { fs.unlinkSync(raceMp3) } catch {}

  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })
  const enq = await services.enqueueDownload(
    user.id,
    { songId: 'race_song', name: '半岛铁盒', singer: '周杰伦', source: 'wy' },
    { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'flac', qualityPolicy: 'floor' },
  )
  assert.equal(enq.added.length, 1)

  const row = await waitForTaskTerminal(enq.added[0])
  assert.equal(row.status, 'completed')
  assert.ok(fs.existsSync(raceMp3), '并发落盘的低音质 MP3 不得被删除')
  assert.ok(row.file_path.endsWith('.flac') && fs.existsSync(row.file_path))
  const probedNew = await probeLocalFileQuality(row.file_path)
  assert.equal(probedNew.qualityVerified, true)
  assert.equal(probedNew.verifiedQuality, 'flac')

  // 对照：若在第 2 处同名检查点前并发落盘了已达标的真 FLAC，工作器直接复用并跳过 CDN 下载
  const raceGood = path.join(downloadDir, '暗号 - 周杰伦.flac')
  try { fs.unlinkSync(raceGood) } catch {}
  const hitsBefore = cdnHits.length
  const enqGood = await services.enqueueDownload(
    user.id,
    { songId: 'race_good_song', name: '暗号', singer: '周杰伦', source: 'wy' },
    { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'flac', qualityPolicy: 'floor' },
  )
  assert.equal(enqGood.added.length, 1)
  const rowGood = await waitForTaskTerminal(enqGood.added[0])
  assert.equal(rowGood.status, 'skipped_removed')
  assert.ok(fs.existsSync(raceGood))
  assert.equal(cdnHits.length, hitsBefore, '第 2 处检查点发现达标 FLAC 后不得继续下载 CDN')
})

test('CS-R3-005: durationMs=8000 / 10000 走真实工作器不误算为 8000s/10000s，正常完成 60s 音频下载', async () => {
  setGlobalSettings({ 'download.existFileMode': 'skip' })
  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })
  for (const [songId, name, ms] of [
    ['short_ms_song', '短曲测试8s', 8000],
    ['short_ms_10s_song', '短曲测试10s', 10000],
  ]) {
    const enq = await services.enqueueDownload(
      user.id,
      { songId, name, singer: '测试歌手', source: 'wy', durationMs: ms },
      { quality: 'flac', qualityFloor: 'flac', qualityPolicy: 'floor' },
    )
    assert.equal(enq.added.length, 1)

    const row = await waitForTaskTerminal(enq.added[0])
    const savedMeta = JSON.parse(row.meta || '{}')
    assert.equal(savedMeta.durationMs, ms)
    assert.equal(savedMeta.duration, '')
    assert.equal(row.status, 'completed', `${ms}ms 应解析为 ${ms / 1000}s，不得误判 60s 音频为试听片段`)
    assert.ok(fs.existsSync(row.file_path))
  }
})
