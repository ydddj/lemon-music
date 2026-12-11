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
const flacHires180Buf = makeValidFlacPayload({ sampleRate: 96000, bitsPerSample: 24, durationSec: 180 })
const fakeLosslessMp3Buf = makeMp3Buffer(128, 80)
const cdnHits = []

const cdnSrv = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, 'http://127.0.0.1')
  cdnHits.push(reqUrl.pathname)

  const body = reqUrl.pathname === '/short-60s.flac'
    ? flac60Buf
    : (reqUrl.pathname === '/hires-24-96.flac'
      ? flacHires180Buf
      : ((reqUrl.pathname === '/fake-lossless-mp3.flac' || reqUrl.pathname === '/race-downgrade-reject.flac')
        ? fakeLosslessMp3Buf
        : flac180Buf))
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
    if (String(rawUrl).includes('/race-downgrade-reject.flac')) {
      // 模拟入队时本地无旧文件，在 hires 失败降档前并发出现旧 128k MP3 与同后缀损坏假 FLAC
      const raceOldMp3 = path.join(downloadDir, '并发降档保旧 - 周杰伦.mp3')
      const raceOldFake = path.join(downloadDir, '并发降档保旧 - 周杰伦.flac')
      if (!fs.existsSync(raceOldMp3)) fs.writeFileSync(raceOldMp3, makeMp3Buffer(128, 4))
      if (!fs.existsSync(raceOldFake)) fs.writeFileSync(raceOldFake, Buffer.from('fLaC-race-before-downgrade-bytes'))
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
  const reqType = String(info?.type || '')
  if (sid === 'race_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/race-mp3.flac')
  if (sid === 'race_good_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/race-good-flac.flac')
  if (sid === 'short_ms_song' || sid === 'short_ms_10s_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/short-60s.flac')
  if (sid === 'lying_hires_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/lying-hires-16bit.flac')
  if (sid === 'real_hires_song') return Promise.resolve('http://127.0.0.1:${cdnPort}/hires-24-96.flac')
  if (sid === 'downgrade_mp3_song' || sid === 'downgrade_fake_flac_song') {
    if (reqType === 'hires') return Promise.resolve('http://127.0.0.1:${cdnPort}/fake-lossless-mp3.flac')
    return Promise.resolve('http://127.0.0.1:${cdnPort}/valid-180s.flac')
  }
  if (sid === 'downgrade_floor_reject_song') {
    if (reqType === 'master') return Promise.resolve('http://127.0.0.1:${cdnPort}/lying-master-16bit.flac')
    if (reqType === 'hires') return Promise.resolve('http://127.0.0.1:${cdnPort}/hires-24-96.flac')
    return Promise.resolve('http://127.0.0.1:${cdnPort}/valid-180s.flac')
  }
  if (sid === 'race_downgrade_song') {
    if (reqType === 'hires') return Promise.resolve('http://127.0.0.1:${cdnPort}/race-downgrade-reject.flac')
    return Promise.resolve('http://127.0.0.1:${cdnPort}/valid-180s.flac')
  }
  return Promise.resolve('http://127.0.0.1:${cdnPort}/valid-180s.flac')
})
globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, {
  sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'hires', 'master'] } }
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

  // 对照：若在第 2 处同名检查点前并发落盘了已达标的真 FLAC，带 batchId 的门槛升级任务直接复用并保留 completed 终态（CS-R4-P2-1）
  const raceGood = path.join(downloadDir, '暗号 - 周杰伦.flac')
  try { fs.unlinkSync(raceGood) } catch {}
  const hitsBefore = cdnHits.length
  const enqGood = await services.enqueueDownload(
    user.id,
    { songId: 'race_good_song', name: '暗号', singer: '周杰伦', source: 'wy' },
    {
      skipIfExists: true,
      skipOnlyIfMeetsFloor: true,
      quality: 'flac',
      qualityFloor: 'flac',
      qualityPolicy: 'floor',
      batchId: 'batch-race-good-reuse',
    },
  )
  assert.equal(enqGood.added.length, 1)
  const rowGood = await waitForTaskTerminal(enqGood.added[0])
  assert.equal(rowGood.status, 'completed', '带 batchId 的门槛升级复用任务应保留 completed 终态供续刷识别')
  assert.equal(rowGood.progress, 1)
  assert.equal(rowGood.file_path, raceGood)
  const rowGoodMeta = JSON.parse(rowGood.meta || '{}')
  assert.equal(rowGoodMeta.reusedExistingFile, true)
  assert.equal(rowGoodMeta.batchId, 'batch-race-good-reuse')
  assert.ok(fs.existsSync(raceGood))
  assert.equal(cdnHits.length, hitsBefore, '第 2 处检查点发现达标 FLAC 后不得继续下载 CDN')
})

test('CS-R4-P2-1: 带 batchId 的门槛升级整批复用保留 completed 终态，普通非门槛 skip 仍移出队列', async () => {
  setGlobalSettings({ 'download.existFileMode': 'skip' })
  const batchFlac = path.join(downloadDir, '简单爱 - 周杰伦.flac')
  fs.writeFileSync(batchFlac, flac180Buf)

  const hitsBefore = cdnHits.length
  const { added: batchAdded } = enqueueDownloadTasks(user.id, [{
    songId: 'batch_reuse_song',
    name: '简单爱',
    singer: '周杰伦',
    source: 'wy',
    quality: 'flac',
    preferredQuality: 'flac',
    qualityPolicy: 'floor',
    qualityFloor: 'flac',
    upgradeBelowFloor: true,
    batchId: 'chart-batch-all-reused',
  }], { broadcastAdded: false })
  assert.equal(batchAdded.length, 1)

  const batchRow = await waitForTaskTerminal(batchAdded[0])
  assert.equal(batchRow.status, 'completed')
  assert.equal(batchRow.progress, 1)
  assert.equal(batchRow.file_path, batchFlac)
  const batchMeta = JSON.parse(batchRow.meta || '{}')
  assert.equal(batchMeta.reusedExistingFile, true)
  assert.equal(batchMeta.batchId, 'chart-batch-all-reused')
  assert.equal(cdnHits.length, hitsBefore, '整批复用达标文件时应 0 次请求 CDN')

  // 对照：普通非门槛升级任务命中 skip 保持原移出队列行为
  const { added: normalAdded } = enqueueDownloadTasks(user.id, [{
    songId: 'normal_skip_song',
    name: '简单爱',
    singer: '周杰伦',
    source: 'wy',
    quality: 'flac',
    batchId: 'manual-normal-batch',
  }], { broadcastAdded: false })
  assert.equal(normalAdded.length, 1)
  const normalRow = await waitForTaskTerminal(normalAdded[0])
  assert.equal(normalRow.status, 'skipped_removed', '普通非门槛升级 skip 应保持原移出队列行为')
  assert.ok(fs.existsSync(batchFlac))
})

test('CS-R4-P1-3: 发布前实测门槛校验拦截「上游声明 hires 实返 16bit FLAC」，真 24bit/96kHz 正常落盘', async () => {
  setGlobalSettings({ 'download.existFileMode': 'skip' })
  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })

  // 1) 上游以 hires 档返回 16bit/44.1kHz 普通 FLAC：发布前必须拒绝落盘并标错
  const lyingDest = path.join(downloadDir, '虚标高解析 - 测试歌手.flac')
  try { fs.unlinkSync(lyingDest) } catch {}
  const enqLying = await services.enqueueDownload(
    user.id,
    { songId: 'lying_hires_song', name: '虚标高解析', singer: '测试歌手', source: 'wy' },
    { quality: 'hires', qualityFloor: 'hires', qualityPolicy: 'floor', skipOnlyIfMeetsFloor: true },
  )
  assert.equal(enqLying.added.length, 1)
  const lyingRow = await waitForTaskTerminal(enqLying.added[0])
  assert.equal(lyingRow.status, 'error', '实测 16bit FLAC 面对 hires 门槛不得落盘完成')
  assert.equal(lyingRow.file_path, null)
  assert.match(String(lyingRow.error || ''), /实测音质未达到门槛|无要求的音质/)
  assert.equal(fs.existsSync(lyingDest), false, '未达标暂存文件必须彻底清理，绝不发布至目标目录')

  // 2) 对照：上游返回真实 24bit/96kHz Hi-Res FLAC 时通过校验并成功落盘
  const realDest = path.join(downloadDir, '真高解析 - 测试歌手.flac')
  try { fs.unlinkSync(realDest) } catch {}
  const enqReal = await services.enqueueDownload(
    user.id,
    { songId: 'real_hires_song', name: '真高解析', singer: '测试歌手', source: 'wy' },
    { quality: 'hires', qualityFloor: 'hires', qualityPolicy: 'floor', skipOnlyIfMeetsFloor: true },
  )
  assert.equal(enqReal.added.length, 1)
  const realRow = await waitForTaskTerminal(enqReal.added[0])
  assert.equal(realRow.status, 'completed')
  assert.ok(realRow.file_path && fs.existsSync(realRow.file_path))
  const probedReal = await probeLocalFileQuality(realRow.file_path)
  assert.equal(probedReal.qualityVerified, true)
  assert.equal(probedReal.verifiedQuality, 'hires')
  assert.equal(probedReal.isVerifiedLossless, true)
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

test('CS-R5-P1-1: 门槛升级触发自动降档（hires→flac / master→hires）严禁删除或覆写原旧 MP3 与同后缀假 FLAC', async () => {
  setGlobalSettings({ 'download.existFileMode': 'skip' })
  const services = createPluginServices({
    pluginId: 'lemon.chart-sync',
    permissions: new Set(['library.read', 'download.enqueue']),
  })

  // 1) 已有旧 128k MP3 -> preferredQuality='hires', qualityFloor='flac' -> hires 候选被拒收 -> 自动降档 flac 达标落盘
  const oldMp3 = path.join(downloadDir, '降档保旧MP3 - 周杰伦.mp3')
  const oldMp3Bytes = makeMp3Buffer(128, 6)
  fs.writeFileSync(oldMp3, oldMp3Bytes)

  const enqMp3 = await services.enqueueDownload(
    user.id,
    {
      songId: 'downgrade_mp3_song',
      name: '降档保旧MP3',
      singer: '周杰伦',
      source: 'wy',
      qualitys: ['128k', '320k', 'flac', 'hires'],
    },
    {
      skipIfExists: true,
      skipOnlyIfMeetsFloor: true,
      quality: 'hires',
      qualityFloor: 'flac',
      qualityPolicy: 'floor',
    },
  )
  assert.equal(enqMp3.ok, true)
  assert.equal(enqMp3.existingBelowFloor, true)
  assert.equal(enqMp3.added.length, 1)

  const rowMp3 = await waitForTaskTerminal(enqMp3.added[0])
  assert.equal(rowMp3.status, 'completed')
  assert.equal(rowMp3.quality, 'flac')
  const metaMp3 = JSON.parse(rowMp3.meta || '{}')
  assert.equal(metaMp3.lastDowngrade?.from, 'hires')
  assert.equal(metaMp3.lastDowngrade?.to, 'flac')
  assert.ok(rowMp3.file_path && rowMp3.file_path.endsWith('.flac') && fs.existsSync(rowMp3.file_path))
  assert.ok(fs.existsSync(oldMp3), '自动降档清理绝不得删除原有 128k MP3')
  assert.deepEqual(fs.readFileSync(oldMp3), oldMp3Bytes, '原有 128k MP3 必须逐字节原样保留')
  const probedMp3New = await probeLocalFileQuality(rowMp3.file_path)
  assert.equal(probedMp3New.qualityVerified, true)
  assert.equal(probedMp3New.verifiedQuality, 'flac')

  // 2) 已有同后缀损坏假 FLAC -> preferredQuality='hires', qualityFloor='flac' -> hires 被拒收 -> 自动降档 flac 另存并存路径
  const oldFakeFlac = path.join(downloadDir, '降档保假FLAC - 周杰伦.flac')
  const oldFakeBytes = Buffer.from('fLaC-corrupted-original-bytes-do-not-delete')
  fs.writeFileSync(oldFakeFlac, oldFakeBytes)

  const enqFake = await services.enqueueDownload(
    user.id,
    {
      songId: 'downgrade_fake_flac_song',
      name: '降档保假FLAC',
      singer: '周杰伦',
      source: 'wy',
      qualitys: ['128k', '320k', 'flac', 'hires'],
    },
    {
      skipIfExists: true,
      skipOnlyIfMeetsFloor: true,
      quality: 'hires',
      qualityFloor: 'flac',
      qualityPolicy: 'floor',
    },
  )
  assert.equal(enqFake.ok, true)
  assert.equal(enqFake.existingBelowFloor, true)
  assert.equal(enqFake.added.length, 1)

  const rowFake = await waitForTaskTerminal(enqFake.added[0])
  assert.equal(rowFake.status, 'completed')
  assert.equal(rowFake.quality, 'flac')
  const metaFake = JSON.parse(rowFake.meta || '{}')
  assert.equal(metaFake.lastDowngrade?.from, 'hires')
  assert.equal(metaFake.lastDowngrade?.to, 'flac')
  assert.notEqual(rowFake.file_path, oldFakeFlac, '同后缀降档落盘必须走并存路径，绝不覆盖原文件')
  assert.match(path.basename(rowFake.file_path), /\[FLAC\]\.flac$/)
  assert.ok(fs.existsSync(rowFake.file_path))
  assert.ok(fs.existsSync(oldFakeFlac), '自动降档清理绝不得删除原同后缀损坏假 FLAC')
  assert.deepEqual(fs.readFileSync(oldFakeFlac), oldFakeBytes, '原同后缀损坏假 FLAC 必须逐字节原样保留')
  const probedFakeNew = await probeLocalFileQuality(rowFake.file_path)
  assert.equal(probedFakeNew.qualityVerified, true)
  assert.equal(probedFakeNew.verifiedQuality, 'flac')

  // 3) 已有旧 128k MP3 + 同后缀假 FLAC -> preferredQuality='master', qualityFloor='hires'
  //    master 候选返回 16bit FLAC 命中发布前实测拒收（QUALITY_FLOOR_NOT_MET）-> 自动降档 hires -> 24bit/96kHz 达标另存
  const dualOldMp3 = path.join(downloadDir, '降档实测拒收 - 周杰伦.mp3')
  const dualOldFakeFlac = path.join(downloadDir, '降档实测拒收 - 周杰伦.flac')
  const dualMp3Bytes = makeMp3Buffer(128, 5)
  const dualFakeBytes = Buffer.from('fLaC-dual-original-placeholder-bytes')
  fs.writeFileSync(dualOldMp3, dualMp3Bytes)
  fs.writeFileSync(dualOldFakeFlac, dualFakeBytes)

  const enqDual = await services.enqueueDownload(
    user.id,
    {
      songId: 'downgrade_floor_reject_song',
      name: '降档实测拒收',
      singer: '周杰伦',
      source: 'wy',
      qualitys: ['128k', '320k', 'flac', 'hires', 'master'],
    },
    {
      skipIfExists: true,
      skipOnlyIfMeetsFloor: true,
      quality: 'master',
      qualityFloor: 'hires',
      qualityPolicy: 'floor',
    },
  )
  assert.equal(enqDual.ok, true)
  assert.equal(enqDual.existingBelowFloor, true)
  assert.equal(enqDual.added.length, 1)

  const rowDual = await waitForTaskTerminal(enqDual.added[0])
  assert.equal(rowDual.status, 'completed')
  assert.equal(rowDual.quality, 'hires')
  const metaDual = JSON.parse(rowDual.meta || '{}')
  assert.equal(metaDual.lastDowngrade?.from, 'master')
  assert.equal(metaDual.lastDowngrade?.to, 'hires')
  assert.match(String(metaDual.lastDowngrade?.reason || ''), /实测音质未达到门槛/)
  assert.notEqual(rowDual.file_path, dualOldFakeFlac)
  assert.match(path.basename(rowDual.file_path), /\[Hi-Res\]\.flac$/)
  assert.ok(fs.existsSync(rowDual.file_path))
  assert.ok(fs.existsSync(dualOldMp3), '降档后原 128k MP3 必须保留')
  assert.ok(fs.existsSync(dualOldFakeFlac), '降档后原同后缀假 FLAC 必须保留')
  assert.deepEqual(fs.readFileSync(dualOldMp3), dualMp3Bytes, '原 128k MP3 字节必须完全不变')
  assert.deepEqual(fs.readFileSync(dualOldFakeFlac), dualFakeBytes, '原同后缀假 FLAC 字节必须完全不变')
  const probedDualNew = await probeLocalFileQuality(rowDual.file_path)
  assert.equal(probedDualNew.qualityVerified, true)
  assert.equal(probedDualNew.verifiedQuality, 'hires')
  assert.equal(probedDualNew.isVerifiedLossless, true)

  // 4) 入队时无旧文件，hires 降档前并发出现旧 MP3 + 同后缀假 FLAC -> 降档重跑仍不得误删或覆写并发旧文件
  const raceOldMp3 = path.join(downloadDir, '并发降档保旧 - 周杰伦.mp3')
  const raceOldFake = path.join(downloadDir, '并发降档保旧 - 周杰伦.flac')
  try { fs.unlinkSync(raceOldMp3) } catch {}
  try { fs.unlinkSync(raceOldFake) } catch {}

  const enqRaceDg = await services.enqueueDownload(
    user.id,
    {
      songId: 'race_downgrade_song',
      name: '并发降档保旧',
      singer: '周杰伦',
      source: 'wy',
      qualitys: ['128k', '320k', 'flac', 'hires'],
    },
    {
      skipIfExists: true,
      skipOnlyIfMeetsFloor: true,
      quality: 'hires',
      qualityFloor: 'flac',
      qualityPolicy: 'floor',
    },
  )
  assert.equal(enqRaceDg.ok, true)
  assert.equal(enqRaceDg.added.length, 1)

  const rowRaceDg = await waitForTaskTerminal(enqRaceDg.added[0])
  assert.equal(rowRaceDg.status, 'completed')
  assert.equal(rowRaceDg.quality, 'flac')
  const metaRaceDg = JSON.parse(rowRaceDg.meta || '{}')
  assert.equal(metaRaceDg.lastDowngrade?.from, 'hires')
  assert.equal(metaRaceDg.lastDowngrade?.to, 'flac')
  assert.notEqual(rowRaceDg.file_path, raceOldFake)
  assert.match(path.basename(rowRaceDg.file_path), /\[FLAC\]\.flac$/)
  assert.ok(fs.existsSync(raceOldMp3), '并发出现的旧 MP3 降档后必须保留')
  assert.ok(fs.existsSync(raceOldFake), '并发出现的同后缀假 FLAC 降档后必须保留')
  assert.deepEqual(fs.readFileSync(raceOldMp3), makeMp3Buffer(128, 4))
  assert.deepEqual(fs.readFileSync(raceOldFake), Buffer.from('fLaC-race-before-downgrade-bytes'))
  const probedRaceNew = await probeLocalFileQuality(rowRaceDg.file_path)
  assert.equal(probedRaceNew.qualityVerified, true)
  assert.equal(probedRaceNew.verifiedQuality, 'flac')
})
