import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-download-exist-test-'))
const configDir = path.join(tmpRoot, 'config')
const downloadDir = path.join(tmpRoot, 'downloads')
const musicDir = path.join(tmpRoot, 'music')

for (const d of [configDir, downloadDir, musicDir]) {
  fs.mkdirSync(d, { recursive: true })
}

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = downloadDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(path.join(configDir, 'test.db'))

const { addMusicPath, setDownloadSavePath } = await import('./filePaths.js')
const { ensureLibraryCacheTable, normalizeAudioFileBaseKey } = await import('./libraryCache.js')
const {
  entryMatchesDownloadTask,
  findExistingSameNameFiles,
  inferQualityFromAudioMeta,
  isSameAudioBaseName,
  pickBestExistingFile,
  resolveTaskBaseName,
} = await import('./downloadExist.js')
const { qualityRank, isQualityWithinFloor } = await import('./downloadQuality.js')

addMusicPath(musicDir)
setDownloadSavePath(downloadDir)
ensureLibraryCacheTable()

function makeMp3Buffer(bitrateKbps = 128, frameCount = 4) {
  const idxMap = { 128: 9, 192: 11, 256: 13, 320: 14 }
  const brIdx = idxMap[bitrateKbps] ?? 9
  const frameLen = Math.floor((144 * bitrateKbps * 1000) / 44100)
  const frames = []
  for (let i = 0; i < frameCount; i += 1) {
    const buf = Buffer.alloc(frameLen, 0)
    buf[0] = 0xff
    buf[1] = 0xfb // MPEG1 Layer III, no CRC
    buf[2] = (brIdx << 4) | 0x00 // 44100Hz, no padding
    buf[3] = 0x00 // stereo
    frames.push(buf)
  }
  return Buffer.concat(frames)
}

function makeFlacBuffer({ sampleRate = 44100, bitsPerSample = 16, channels = 2, totalSamples = 441000 } = {}) {
  const header = Buffer.from('fLaC', 'ascii')
  const blockHead = Buffer.from([0x80, 0x00, 0x00, 0x22]) // last block, STREAMINFO (34 bytes)
  const info = Buffer.alloc(34, 0)
  info.writeUInt16BE(4096, 0)
  info.writeUInt16BE(4096, 2)
  const packed = (BigInt(sampleRate) << 44n)
    | (BigInt(channels - 1) << 41n)
    | (BigInt(bitsPerSample - 1) << 36n)
    | BigInt(totalSamples)
  info.writeBigUInt64BE(packed, 10)
  return Buffer.concat([header, blockHead, info])
}

test.after(() => {
  try { getDB().close() } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('CS-R2-002: entryMatchesDownloadTask 与 isSameAudioBaseName 准确命中正常命名并拒绝弱子串误杀', () => {
  const taskJay = { name: '晴天', singer: '周杰伦' }
  const baseJay = resolveTaskBaseName(taskJay)

  // 正例：常见命名、曲序号前缀、顺序颠倒、副本后缀、音质标签、繁简与杂文括号
  assert.equal(entryMatchesDownloadTask('晴天 - 周杰伦', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('周杰伦 - 晴天', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('01. 周杰伦 - 晴天', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('01. 晴天 - 周杰伦', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('晴天 - 周杰伦 (1)', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('晴天 - 周杰伦 [320K]', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('晴天 - 周杰倫', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('晴天 (国语) - 周杰伦', taskJay, baseJay), true)
  assert.equal(entryMatchesDownloadTask('周杰伦《晴天》', taskJay, baseJay), true)

  // 三字歌名 + 三字歌手（启发式方向平局时依赖 swapped 精确核对）
  const taskSimple = { name: '简单爱', singer: '周杰伦' }
  const baseSimple = resolveTaskBaseName(taskSimple, { 'download.fileName': '{album} - {name}' })
  assert.equal(entryMatchesDownloadTask('01. 简单爱 - 周杰伦', taskSimple, baseSimple), true)
  assert.equal(entryMatchesDownloadTask('01. 周杰伦 - 简单爱', taskSimple, baseSimple), true)

  // 反例：Live / Remix / 伴奏 / 纯音乐 / 衍生曲 / 短歌名子串一律不得误命中
  assert.equal(entryMatchesDownloadTask('晴天 (Live) - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天 (Remix) - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天 (伴奏) - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天 (纯音乐) - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天 (DJ版) - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('大晴天 - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天2 - 周杰伦', taskJay, baseJay), false)
  assert.equal(entryMatchesDownloadTask('晴天 (Part 2) - 周杰伦', taskJay, baseJay), false)

  // 反例：短歌名子串
  const taskShort = { name: '光', singer: '陈粒' }
  const baseShort = resolveTaskBaseName(taskShort)
  assert.equal(entryMatchesDownloadTask('星光大道 - 陈粒', taskShort, baseShort), false)
  assert.equal(entryMatchesDownloadTask('光 - 陈粒', taskShort, baseShort), true)

  // 反例：空歌手首段（如 `/周杰伦` 或空白歌手）绝不把空串当通配符误杀任意同名歌
  const taskLeadingSlash = { name: '晴天', singer: '/周杰伦' }
  const baseLeadingSlash = resolveTaskBaseName(taskLeadingSlash)
  assert.equal(entryMatchesDownloadTask('晴天 - 林俊杰', taskLeadingSlash, baseLeadingSlash), false)
  assert.equal(entryMatchesDownloadTask('晴天 (Live) - 林俊杰', taskLeadingSlash, baseLeadingSlash), false)

  const taskNoSinger = { name: '晴天', singer: '' }
  const baseNoSinger = resolveTaskBaseName(taskNoSinger)
  assert.equal(entryMatchesDownloadTask('晴天 - 周杰伦', taskNoSinger, baseNoSinger), false)

  // 含点号文件名不被 path.extname 误截断，防止 Mr. Lonely 误命中 Mr. Brightside
  assert.equal(isSameAudioBaseName('Mr. Lonely - Akon', 'Mr. Brightside - The Killers'), false)
  assert.equal(isSameAudioBaseName('Mr. Lonely - Akon', 'Mr. Lonely - Akon'), true)
  assert.equal(isSameAudioBaseName('01. 容祖儿 - 未知', '未知 - 容祖儿'), true)
})

test('CS-R2-002: findExistingSameNameFiles 在目录兜底与 library_index 索引双通道均拒绝弱子串误命中', () => {
  const realHit = path.join(downloadDir, '01. 周杰伦 - 稻香.flac')
  const liveFile = path.join(downloadDir, '稻香 (Live) - 周杰伦.flac')
  const remixFile = path.join(downloadDir, '稻香 (Remix) - 周杰伦.mp3')
  const instFile = path.join(downloadDir, '稻香 (伴奏) - 周杰伦.mp3')
  const derivFile = path.join(downloadDir, '秋日稻香 - 周杰伦.flac')

  // 额外放一组在 musicDir 深层子目录，专门验证 library_index 通道（不经过 downloadDir 一层目录扫描）
  const albumSubDir = path.join(musicDir, 'Jay', 'Album')
  fs.mkdirSync(albumSubDir, { recursive: true })
  const idxRealHit = path.join(albumSubDir, '02. 周杰伦 - 稻香 (国语).flac')
  const idxLiveFake = path.join(albumSubDir, '03. 周杰伦 - 稻香 (Live).flac')
  const idxDerivFake = path.join(albumSubDir, '04. 周杰伦 - 稻香回忆录.flac')

  const allFiles = [
    realHit,
    liveFile,
    remixFile,
    instFile,
    derivFile,
    idxRealHit,
    idxLiveFake,
    idxDerivFake,
  ]
  for (const fp of allFiles) {
    fs.writeFileSync(fp, makeFlacBuffer())
  }

  // 同时写入 library_index（模拟未入库 title 走索引 file_base 兜底通道）
  const db = getDB()
  const ins = db.prepare(`
    INSERT OR REPLACE INTO library_index (file_path, mtime, size, meta_json, title, artist, file_base, track_id)
    VALUES (?, ?, ?, '{}', '', '', ?, ?)
  `)
  for (const [idx, fp] of allFiles.entries()) {
    ins.run(fp, Date.now(), 64, normalizeAudioFileBaseKey(fp), `t_exist_${idx}`)
  }

  const hits = findExistingSameNameFiles({ name: '稻香', singer: '周杰伦' }, { __savePath: downloadDir })
  assert.deepEqual(hits.sort(), [realHit, idxRealHit].sort())
})

test('CS-R2-002: qualityRank 正确排布 192k 与大小写，pickBestExistingFile 精确探测真实音频档位', async () => {
  assert.equal(qualityRank('FLAC'), qualityRank('flac'))
  assert.ok(qualityRank('320k') < qualityRank('192k'))
  assert.ok(qualityRank('192k') < qualityRank('128k'))
  assert.equal(isQualityWithinFloor('192k', '128k'), true)
  assert.equal(isQualityWithinFloor('192k', '320k'), false)
  assert.equal(isQualityWithinFloor('192k', 'FLAC'), false)
  assert.equal(inferQualityFromAudioMeta({}, 'track.dsf').quality, 'hires')

  const mp3_128 = path.join(musicDir, 'q-128.mp3')
  const mp3_256 = path.join(musicDir, 'q-256.mp3')
  const mp3_320 = path.join(musicDir, 'q-320.mp3')
  const flac_16 = path.join(musicDir, 'q-flac.flac')
  const flac_hr = path.join(musicDir, 'q-hires.flac')

  fs.writeFileSync(mp3_128, makeMp3Buffer(128))
  fs.writeFileSync(mp3_256, makeMp3Buffer(256))
  fs.writeFileSync(mp3_320, makeMp3Buffer(320))
  fs.writeFileSync(flac_16, makeFlacBuffer({ sampleRate: 44100, bitsPerSample: 16 }))
  fs.writeFileSync(flac_hr, makeFlacBuffer({ sampleRate: 96000, bitsPerSample: 24 }))

  const lossyPicked = await pickBestExistingFile([mp3_128, mp3_256])
  assert.equal(lossyPicked.best.filePath, mp3_256)
  assert.equal(lossyPicked.best.quality, '192k')

  const mixedPicked = await pickBestExistingFile([mp3_128, mp3_320, flac_16, flac_hr])
  assert.equal(mixedPicked.best.filePath, flac_hr)
  assert.equal(mixedPicked.best.quality, 'hires')
  assert.deepEqual(
    mixedPicked.all.map((x) => x.quality),
    ['hires', 'flac', '320k', '128k'],
  )
})
