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
  evaluateVerifiedQualityFloor,
  findExistingSameNameFiles,
  inferQualityFromAudioMeta,
  inferVerifiedAudioQuality,
  isSameAudioBaseName,
  pickBestExistingFile,
  probeLocalFileQuality,
  resolveTaskBaseName,
} = await import('./downloadExist.js')
const { qualityRank, isQualityWithinFloor } = await import('./downloadQuality.js')
const { detectPreviewClip, resolveExpectedDurationSeconds } = await import('./audioDuration.js')
const { parseTrackDurationSec } = await import('../../shared/songIdentity.js')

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

test('CS-R3-P1-2: 严格实测达标证据拆分（16bit WAV 不误判 hires、高码率 AAC 不误判 atmos、假 FLAC 判 unverified）', async () => {
  const makeWav = ({ sampleRate = 44100, bitsPerSample = 16, channels = 2, dataLen = 4096 } = {}) => {
    const buf = Buffer.alloc(44 + dataLen, 0)
    buf.write('RIFF', 0)
    buf.writeUInt32LE(36 + dataLen, 4)
    buf.write('WAVE', 8)
    buf.write('fmt ', 12)
    buf.writeUInt32LE(16, 16)
    buf.writeUInt16LE(1, 20)
    buf.writeUInt16LE(channels, 22)
    buf.writeUInt32LE(sampleRate, 24)
    buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28)
    buf.writeUInt16LE(channels * (bitsPerSample / 8), 32)
    buf.writeUInt16LE(bitsPerSample, 34)
    buf.write('data', 36)
    buf.writeUInt32LE(dataLen, 40)
    return buf
  }

  // 1. 16bit/44.1kHz WAV -> verifiedQuality='flac'，满足 flac 但不满足 hires
  const wav16Path = path.join(musicDir, 'strict-wav16.wav')
  const wav24Path = path.join(musicDir, 'strict-wav24-96.wav')
  const fakeFlacPath = path.join(musicDir, 'strict-fake.flac')
  const spoofedMp3AsFlac = path.join(musicDir, 'strict-mp3-as-flac.flac')
  const real320Path = path.join(musicDir, 'strict-320.mp3')

  fs.writeFileSync(wav16Path, makeWav({ sampleRate: 44100, bitsPerSample: 16 }))
  fs.writeFileSync(wav24Path, makeWav({ sampleRate: 96000, bitsPerSample: 24 }))
  fs.writeFileSync(fakeFlacPath, Buffer.from('fLaC-corrupted-not-real-audio'))
  fs.writeFileSync(spoofedMp3AsFlac, makeMp3Buffer(128))
  fs.writeFileSync(real320Path, makeMp3Buffer(320))

  const probedWav16 = await probeLocalFileQuality(wav16Path)
  assert.equal(probedWav16.qualityVerified, true)
  assert.equal(probedWav16.verifiedQuality, 'flac')
  assert.equal(probedWav16.isVerifiedLossless, true)
  assert.equal(evaluateVerifiedQualityFloor(probedWav16, 'flac').meetsQualityFloor, true)
  assert.equal(evaluateVerifiedQualityFloor(probedWav16, 'flac').qualityMatchStatus, 'verified_meet')
  assert.equal(evaluateVerifiedQualityFloor(probedWav16, 'hires').meetsQualityFloor, false)
  assert.equal(evaluateVerifiedQualityFloor(probedWav16, 'hires').qualityMatchStatus, 'verified_below')

  const probedWav24 = await probeLocalFileQuality(wav24Path)
  assert.equal(probedWav24.qualityVerified, true)
  assert.equal(probedWav24.verifiedQuality, 'hires')
  assert.equal(evaluateVerifiedQualityFloor(probedWav24, 'hires').meetsQualityFloor, true)

  // 2. 损坏假 .flac：绝不凭扩展名判无损，返回 unverified
  const probedFake = await probeLocalFileQuality(fakeFlacPath)
  assert.equal(probedFake.probeOk, false)
  assert.equal(probedFake.qualityVerified, false)
  assert.equal(probedFake.verifiedQuality, '')
  assert.equal(probedFake.isVerifiedLossless, false)
  const fakeEval = evaluateVerifiedQualityFloor(probedFake, 'flac')
  assert.equal(fakeEval.meetsQualityFloor, false)
  assert.equal(fakeEval.qualityMatchStatus, 'unverified')

  // 3. 改后缀 128k MP3 伪装为 .flac：绝不判无损
  const probedSpoof = await probeLocalFileQuality(spoofedMp3AsFlac)
  assert.equal(probedSpoof.isVerifiedLossless, false)
  assert.equal(evaluateVerifiedQualityFloor(probedSpoof, 'flac').meetsQualityFloor, false)

  // 4. 高码率普通 AAC（>= 700kbps，非 ALAC / 非 Atmos JOC）最高归 320k，不判 atmos/无损
  const highBitrateAac = inferVerifiedAudioQuality({
    probeOk: true,
    codec: 'MPEG-4/AAC',
    container: 'M4A/mp42/isom',
    lossless: false,
    bitrate: 820000,
    sampleRate: 48000,
    bitsPerSample: 0,
  })
  assert.equal(highBitrateAac.qualityVerified, true)
  assert.equal(highBitrateAac.verifiedQuality, '320k')
  assert.equal(highBitrateAac.isLossless, false)

  // 显式 Atmos JOC 仍可识别
  const atmosJoc = inferVerifiedAudioQuality({
    probeOk: true,
    codec: 'E-AC-3 JOC',
    container: 'MP4',
    lossless: false,
    bitrate: 768000,
    sampleRate: 48000,
  })
  assert.equal(atmosJoc.qualityVerified, true)
  assert.equal(atmosJoc.verifiedQuality, 'atmos')

  // 5. pickBestExistingFile 优先已实测文件高于未验证的假 .flac
  const picked = await pickBestExistingFile([fakeFlacPath, real320Path])
  assert.equal(picked.best.filePath, real320Path)
  assert.equal(picked.best.qualityVerified, true)
  assert.equal(picked.best.verifiedQuality, '320k')
})

test('CS-R4-P1-2: 无损底线独立校验编码无损性，拦截有损 Atmos 绕过 flac/flac24bit/hires/master', () => {
  const lossyAtmos = inferVerifiedAudioQuality({
    probeOk: true,
    codec: 'E-AC-3 JOC',
    container: 'MP4',
    lossless: false,
    bitrate: 768000,
    sampleRate: 48000,
  })
  assert.equal(lossyAtmos.qualityVerified, true)
  assert.equal(lossyAtmos.verifiedQuality, 'atmos')
  assert.equal(lossyAtmos.isLossless, false)

  for (const losslessFloor of ['flac', 'flac24bit', 'hires', 'master']) {
    const res = evaluateVerifiedQualityFloor(lossyAtmos, losslessFloor)
    assert.equal(res.qualityVerified, true)
    assert.equal(res.verifiedQuality, 'atmos')
    assert.equal(res.isLossless, false)
    assert.equal(res.meetsQualityFloor, false, `有损 Atmos 不得通过无损底线 ${losslessFloor}`)
    assert.equal(res.qualityMatchStatus, 'verified_below')
  }

  for (const allowedFloor of ['atmos', '320k', '192k', '128k']) {
    const res = evaluateVerifiedQualityFloor(lossyAtmos, allowedFloor)
    assert.equal(res.meetsQualityFloor, true, `有损 Atmos 面对 ${allowedFloor} 应正常通过`)
    assert.equal(res.qualityMatchStatus, 'verified_meet')
  }

  assert.equal(evaluateVerifiedQualityFloor(lossyAtmos, 'atmos_plus').meetsQualityFloor, false)

  // 真无损 Atmos（如 TrueHD Atmos，lossless=true）可满足 flac/hires，不满足 master
  const losslessAtmos = inferVerifiedAudioQuality({
    probeOk: true,
    codec: 'MLP FBA 16-ch Atmos',
    container: 'MP4',
    lossless: true,
    bitrate: 3200000,
    sampleRate: 48000,
  })
  assert.equal(losslessAtmos.isLossless, true)
  assert.equal(evaluateVerifiedQualityFloor(losslessAtmos, 'flac').meetsQualityFloor, true)
  assert.equal(evaluateVerifiedQualityFloor(losslessAtmos, 'hires').meetsQualityFloor, true)
  assert.equal(evaluateVerifiedQualityFloor(losslessAtmos, 'master').meetsQualityFloor, false)
})

test('CS-R3-005: 显式 durationMs 精确按毫秒换算秒，8000ms/10000ms 不误算为 8000s/10000s', () => {
  assert.equal(resolveExpectedDurationSeconds({ durationMs: 8000 }), 8)
  assert.equal(resolveExpectedDurationSeconds({ durationMs: 10000 }), 10)
  assert.equal(resolveExpectedDurationSeconds({ durationMs: 226000 }), 226)
  assert.equal(resolveExpectedDurationSeconds({ durationMs: 8000, duration: 999 }), 8)
  assert.equal(resolveExpectedDurationSeconds({ interval: '03:46' }), 226)
  assert.equal(parseTrackDurationSec({ durationMs: 8000 }), 8)
  assert.equal(parseTrackDurationSec({ durationMs: 10000 }), 10)

  // 60s 音频对照 8000ms (8s) 或 10000ms (10s) 绝不误判为试听片段
  assert.equal(
    detectPreviewClip(60, resolveExpectedDurationSeconds({ durationMs: 8000 }), { forDownload: true }),
    null,
  )
  assert.equal(
    detectPreviewClip(60, resolveExpectedDurationSeconds({ durationMs: 10000 }), { forDownload: true }),
    null,
  )
})

test('CS-R3-OPT-1 & CS-R4-OPT-1: library_index 元数据与文件名通道均将用户目录范围前置至 SQL WHERE', () => {
  const otherDir = path.join(tmpRoot, 'other-user-dir')
  fs.mkdirSync(otherDir, { recursive: true })
  const db = getDB()
  const ins = db.prepare(`
    INSERT OR REPLACE INTO library_index (file_path, mtime, size, meta_json, title, artist, file_base, track_id)
    VALUES (?, ?, ?, '{}', ?, ?, ?, ?)
  `)
  // 1) 文件名兜底通道：先插 110 条其他目录匹配行（超过旧 LIMIT 80）
  for (let i = 0; i < 110; i += 1) {
    const fp = path.join(otherDir, `周杰伦 - 七里香 (${i}).flac`)
    ins.run(fp, Date.now(), 64, '', '', normalizeAudioFileBaseKey(fp), `opt1_other_${i}`)
  }
  const realTarget = path.join(musicDir, '05. 周杰伦 - 七里香 (国语).flac')
  fs.writeFileSync(realTarget, makeFlacBuffer())
  ins.run(realTarget, Date.now(), 64, '', '', normalizeAudioFileBaseKey(realTarget), 'opt1_real_target')

  const hits = findExistingSameNameFiles({ name: '七里香', singer: '周杰伦' }, { __savePath: downloadDir })
  assert.ok(hits.includes(realTarget), '文件名兜底通道不应被其他目录超过 80 条记录挤出')
  assert.ok(hits.every((p) => !p.startsWith(otherDir)), '不得泄漏其他目录路径')

  // 2) 元数据身份通道：先插 60 条其他目录同名同歌手行（超过单次匹配上限 50），再插合法目录行
  for (let i = 0; i < 60; i += 1) {
    const fp = path.join(otherDir, `meta_only_${i}.flac`)
    ins.run(fp, Date.now(), 64, '龙卷风', '周杰伦', normalizeAudioFileBaseKey(fp), `opt1_meta_other_${i}`)
  }
  const realMetaTarget = path.join(musicDir, 'track_09_opaque_name.flac')
  fs.writeFileSync(realMetaTarget, makeFlacBuffer())
  ins.run(realMetaTarget, Date.now(), 64, '龙卷风', '周杰伦', normalizeAudioFileBaseKey(realMetaTarget), 'opt1_meta_real')

  const metaHits = findExistingSameNameFiles({ name: '龙卷风', singer: '周杰伦' }, { __savePath: downloadDir })
  assert.ok(metaHits.includes(realMetaTarget), '元数据通道 SQL 前置目录范围后不应被其他目录 60 条记录挤出 50 上限')
  assert.ok(metaHits.every((p) => !p.startsWith(otherDir)), '元数据通道不得泄漏其他目录路径')
})
