import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import NodeID3 from 'node-id3'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh15-contracts-'))
const configDir = path.join(tmpRoot, 'config')
const musicDir = path.join(tmpRoot, 'music')
const downloadDir = path.join(tmpRoot, 'downloads')
const personalDir = path.join(tmpRoot, 'user-personal-music')
const outsideDir = path.join(tmpRoot, 'outside-secret')
for (const d of [configDir, musicDir, downloadDir, personalDir, outsideDir]) {
  fs.mkdirSync(d, { recursive: true })
}

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = downloadDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(configDir)

const { createUser, createSession } = await import('./auth.js')
const {
  addMusicPath,
  setDownloadSavePath,
  setPathsAccessPolicy,
  addPersonalMusicPath,
  removePersonalMusicPath,
} = await import('./filePaths.js')
const {
  getLibraryUserData,
  setLibraryUserData,
  setItemRating,
  MAX_USER_DATA_REVISION,
} = await import('./libraryUserData.js')
const {
  INTERNAL_SETTING_KEYS,
  USER_SETTING_KEYS,
  isUserSettingKey,
  getUserSettings,
  getMergedSettings,
} = await import('./userSettings.js')
const { libraryRouter } = await import('../routes/library.js')
const { settingsRouter, sanitizeSettings } = await import('../routes/settings.js')
const { requireAuth } = await import('../middleware/auth.js')
const {
  readMeta,
  readMetaLite,
  writeMeta,
  captureFileIdentity,
  probeAudioFormatFromFd,
} = await import('../meta.js')
const { parseId3v2RawFrames, validateWavStructure, convertId3v2FrameVersion } = await import('./wavTag.js')
const { writeM4aMeta } = await import('./m4aTag.js')
const { probeLocalFileQuality, probeLocalFileQualityFromFd } = await import('./downloadExist.js')
const { createPluginServices } = await import('../plugin/pluginServices.js')

addMusicPath(musicDir)
setDownloadSavePath(downloadDir)

const adminUser = createUser({
  username: 'lh15_admin',
  password: 'Password123!',
  role: 'admin',
})
const adminToken = createSession(adminUser.id).token

const personalUser = createUser({
  username: 'lh15_personal',
  password: 'Password123!',
  role: 'user',
})
setPathsAccessPolicy(personalUser.id, 'personal')
addPersonalMusicPath(personalUser.id, personalDir)
removePersonalMusicPath(personalUser.id, musicDir)

// 启动最小 HTTP 服务测真实 PUT /api/library/user-data 与 /api/settings 路由
const app = express()
app.use(express.json({ limit: '4mb' }))
app.use('/api/library', requireAuth, libraryRouter)
app.use('/api/settings', requireAuth, settingsRouter)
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
  try { getDB().close() } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

function makeSyncsafeUint32(value) {
  const b = Buffer.alloc(4)
  b[0] = (value >>> 21) & 0x7f
  b[1] = (value >>> 14) & 0x7f
  b[2] = (value >>> 7) & 0x7f
  b[3] = value & 0x7f
  return b
}

function makeId3v2Frame(id, payloadBuf, { major = 3 } = {}) {
  const header = Buffer.alloc(10)
  header.write(id, 0, 4, 'ascii')
  if (major === 4) {
    makeSyncsafeUint32(payloadBuf.length).copy(header, 4)
  } else {
    header.writeUInt32BE(payloadBuf.length, 4)
  }
  return Buffer.concat([header, payloadBuf])
}

function makeId3v2Tag(frames, { major = 3 } = {}) {
  const body = Buffer.concat(frames)
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 3, 'ascii')
  header[3] = major
  header[4] = 0
  header[5] = 0
  makeSyncsafeUint32(body.length).copy(header, 6)
  return Buffer.concat([header, body])
}

function makeRiffChunk(id, body) {
  const header = Buffer.alloc(8)
  header.write(id, 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  const pad = body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
  return Buffer.concat([header, body, pad])
}

function makeWavFileBuffer({
  sampleRate = 44100,
  bitsPerSample = 16,
  channels = 2,
  durationSec = 2,
  extraChunks = [],
  id3Buf = null,
} = {}) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const dataLen = Math.floor(byteRate * durationSec)

  const fmtBody = Buffer.alloc(16)
  fmtBody.writeUInt16LE(1, 0) // PCM
  fmtBody.writeUInt16LE(channels, 2)
  fmtBody.writeUInt32LE(sampleRate, 4)
  fmtBody.writeUInt32LE(byteRate, 8)
  fmtBody.writeUInt16LE(blockAlign, 12)
  fmtBody.writeUInt16LE(bitsPerSample, 14)

  const pcmData = Buffer.alloc(dataLen, 0x01)
  const chunks = [
    makeRiffChunk('fmt ', fmtBody),
    ...extraChunks,
    makeRiffChunk('data', pcmData),
  ]
  if (id3Buf) chunks.push(makeRiffChunk('id3 ', id3Buf))

  const body = Buffer.concat(chunks)
  const out = Buffer.alloc(12 + body.length)
  out.write('RIFF', 0, 4, 'ascii')
  out.writeUInt32LE(4 + body.length, 4)
  out.write('WAVE', 8, 4, 'ascii')
  body.copy(out, 12)
  return out
}

function makeValidFlacBuffer({ sampleRate = 96000, bitsPerSample = 24, durationSec = 180, totalBytes = 64 * 1024 } = {}) {
  const buf = Buffer.alloc(totalBytes, 0x22)
  buf.write('fLaC', 0, 'ascii')
  buf[4] = 0x80 // last block, STREAMINFO
  buf[5] = 0x00
  buf[6] = 0x00
  buf[7] = 0x22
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

function makeMp3Buffer(bitrateKbps = 128, frameCount = 40) {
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

function makeTinyPngBuffer() {
  // 1x1 valid PNG
  return Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de'
    + '0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  )
}

async function putUserData(body) {
  const res = await fetch(`${baseUrl}/api/library/user-data`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  return { status: res.status, json }
}

test('LS-R1-P1-6: PUT /api/library/user-data 同 baseRevision 附带旧 revision 强制递增，双客户端并发后者必得 409 且不覆盖先写', async () => {
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-init', name: '初始歌单', tracks: [] }],
    favorites: [{ id: 'fav-1', name: '晴天', singer: '周杰伦' }],
    revision: 5,
  })

  // 双客户端基于同一 baseRevision=5 并发提交；客户端 A 甚至误带上旧 revision=5
  const [resA, resB] = await Promise.all([
    putUserData({
      playlists: [{ id: 'pl-a', name: '客户端A歌单', tracks: [] }],
      baseRevision: 5,
      revision: 5,
    }),
    putUserData({
      playlists: [{ id: 'pl-b', name: '客户端B歌单', tracks: [] }],
      baseRevision: 5,
    }),
  ])

  const winners = [resA, resB].filter((r) => r.status === 200)
  const losers = [resA, resB].filter((r) => r.status === 409)
  assert.equal(winners.length, 1, '双客户端并发提交只能有一个成功')
  assert.equal(losers.length, 1, '后到者必须返回 409 REVISION_CONFLICT')

  const winner = winners[0]
  const loser = losers[0]
  assert.equal(winner.json.ok, true)
  assert.equal(winner.json.revision, 6, '即使请求同时带旧 revision=5，也必须强制推进为 serverRev + 1 = 6')
  assert.equal(loser.json.code, 'REVISION_CONFLICT')
  assert.equal(loser.json.serverRevision, 6)

  // 验证服务端数据未被后到者覆盖，且未提交的 favorites 完好保留
  const stored = getLibraryUserData(adminUser.id)
  assert.equal(stored.revision, 6)
  assert.equal(stored.playlists.length, 1)
  assert.equal(stored.playlists[0].id, winner.json.data.playlists[0].id)
  assert.equal(stored.favorites.length, 1)
  assert.equal(stored.favorites[0].name, '晴天')

  // 携带 baseRevision=6 但 revision < 6 或非法 revision -> 409 REVISION_CONFLICT
  const lowerRev = await putUserData({
    playlists: [{ id: 'pl-bad', name: '越旧版本', tracks: [] }],
    baseRevision: 6,
    revision: 4,
  })
  assert.equal(lowerRev.status, 409)
  assert.equal(lowerRev.json.code, 'REVISION_CONFLICT')
  assert.equal(getLibraryUserData(adminUser.id).revision, 6)

  const nanRev = await putUserData({
    playlists: [{ id: 'pl-nan', name: '非法版本', tracks: [] }],
    baseRevision: 6,
    revision: 'not-a-number',
  })
  assert.equal(nanRev.status, 409)
  assert.equal(nanRev.json.code, 'REVISION_CONFLICT')

  // 携带 baseRevision=6 且显式 revision=10 (> 6) -> 允许推进到 10
  const higherRev = await putUserData({
    playlists: [{ id: 'pl-10', name: '版本10歌单', tracks: [] }],
    baseRevision: 6,
    revision: 10,
  })
  assert.equal(higherRev.status, 200)
  assert.equal(higherRev.json.revision, 10)
  assert.equal(getLibraryUserData(adminUser.id).revision, 10)
})

test('LS-R1-P2-4: WAV 写标增量保留未知 ID3 帧（TRCK/TPOS/TXXX/PRIV/ReplayGain）与非 INFO RIFF 块，仅 clearPicture 清封面', async () => {
  const pngBuf = makeTinyPngBuffer()
  const baseId3 = NodeID3.create({
    title: '旧标题',
    artist: '旧歌手',
    album: '旧专辑',
    trackNumber: '3/12',
    partOfSet: '1/2',
    userDefinedText: [{ description: 'replaygain_track_gain', value: '-6.42 dB' }],
    image: {
      mime: 'image/png',
      type: { id: 3, name: 'front cover' },
      description: 'Cover',
      imageBuffer: pngBuf,
    },
  })
  // 在 NodeID3 生成的 ID3v2.3 中追加一个完全未知的 PRIV 帧
  const parsedBase = parseId3v2RawFrames(baseId3)
  assert.equal(parsedBase.ok, true)
  const privPayload = Buffer.from('com.example.replay\0custom-binary-bytes-1234', 'latin1')
  const privFrame = makeId3v2Frame('PRIV', privPayload, { major: 3 })
  const combinedId3 = makeId3v2Tag([...parsedBase.frames.map((f) => f.raw), privFrame], { major: 3 })

  // 附加一个自定义非 INFO RIFF 块（fact）
  const factBody = Buffer.alloc(4)
  factBody.writeUInt32LE(88200, 0)
  const factChunk = makeRiffChunk('fact', factBody)

  const wavPath = path.join(musicDir, 'wav-preserve-frames.wav')
  fs.writeFileSync(wavPath, makeWavFileBuffer({
    extraChunks: [factChunk],
    id3Buf: combinedId3,
  }))

  // 1) 仅更新 title / artist（不传 pic）-> 必须保留 TRCK / TPOS / TXXX / PRIV / APIC 与 fact 块
  await writeMeta(wavPath, { title: '新标题', artist: '周杰伦' }, {
    writeExternalLrc: false,
    requireVerifiedWavRead: true,
  })

  const afterBuf1 = fs.readFileSync(wavPath)
  assert.ok(afterBuf1.includes(Buffer.from('fact', 'ascii')), '非 INFO 的 fact RIFF 块必须保留')
  const id3Idx1 = afterBuf1.indexOf(Buffer.from('id3 ', 'ascii'))
  assert.ok(id3Idx1 > 0)
  const id3Size1 = afterBuf1.readUInt32LE(id3Idx1 + 4)
  const id3Body1 = afterBuf1.subarray(id3Idx1 + 8, id3Idx1 + 8 + id3Size1)
  const frames1 = parseId3v2RawFrames(id3Body1)
  assert.equal(frames1.ok, true)
  const frameIds1 = new Set(frames1.frames.map((f) => f.id))
  for (const keepId of ['TRCK', 'TPOS', 'TXXX', 'PRIV', 'APIC', 'TALB', 'TIT2', 'TPE1']) {
    assert.ok(frameIds1.has(keepId), `更新标题后必须保留帧 ${keepId}`)
  }
  const privKept = frames1.frames.find((f) => f.id === 'PRIV')
  assert.deepEqual(privKept.raw.subarray(10), privPayload, '未知 PRIV 帧负载必须逐字节保留')

  const parsedTags1 = NodeID3.read(id3Body1)
  assert.equal(parsedTags1.title, '新标题')
  assert.equal(parsedTags1.artist, '周杰伦')
  assert.equal(parsedTags1.album, '旧专辑')
  assert.equal(parsedTags1.trackNumber, '3/12')
  assert.equal(parsedTags1.partOfSet, '1/2')
  assert.equal(parsedTags1.userDefinedText?.[0]?.description, 'replaygain_track_gain')
  assert.equal(parsedTags1.userDefinedText?.[0]?.value, '-6.42 dB')
  assert.ok(parsedTags1.image?.imageBuffer?.length > 0, '未传 clearPicture 时必须保留原有封面')

  // 2) 显式 clearPicture: true -> 仅清除 APIC，继续保留其余未知帧
  await writeMeta(wavPath, { clearPicture: true }, {
    writeExternalLrc: false,
    requireVerifiedWavRead: true,
  })
  const afterBuf2 = fs.readFileSync(wavPath)
  const id3Idx2 = afterBuf2.indexOf(Buffer.from('id3 ', 'ascii'))
  const id3Size2 = afterBuf2.readUInt32LE(id3Idx2 + 4)
  const id3Body2 = afterBuf2.subarray(id3Idx2 + 8, id3Idx2 + 8 + id3Size2)
  const frames2 = parseId3v2RawFrames(id3Body2)
  assert.equal(frames2.ok, true)
  const frameIds2 = new Set(frames2.frames.map((f) => f.id))
  assert.equal(frameIds2.has('APIC'), false, 'clearPicture: true 必须移除 APIC 封面帧')
  for (const keepId of ['TRCK', 'TPOS', 'TXXX', 'PRIV', 'TIT2', 'TPE1']) {
    assert.ok(frameIds2.has(keepId), `清除封面后仍须保留帧 ${keepId}`)
  }

  // 3) ID3v2.4 未知帧（RVA2）同样逐字节保留
  const rva2Payload = Buffer.from('track\0\x00\x01\x02\x03', 'latin1')
  const v24Id3 = makeId3v2Tag([
    makeId3v2Frame('TIT2', Buffer.concat([Buffer.from([0x03]), Buffer.from('V24Old', 'utf8')]), { major: 4 }),
    makeId3v2Frame('RVA2', rva2Payload, { major: 4 }),
  ], { major: 4 })
  const wavV24Path = path.join(musicDir, 'wav-v24-preserve.wav')
  fs.writeFileSync(wavV24Path, makeWavFileBuffer({ id3Buf: v24Id3 }))
  await writeMeta(wavV24Path, { title: 'V24New', year: '2024' }, {
    writeExternalLrc: false,
    requireVerifiedWavRead: true,
  })
  const v24After = fs.readFileSync(wavV24Path)
  const v24Idx = v24After.indexOf(Buffer.from('id3 ', 'ascii'))
  const v24Size = v24After.readUInt32LE(v24Idx + 4)
  const v24Parsed = parseId3v2RawFrames(v24After.subarray(v24Idx + 8, v24Idx + 8 + v24Size))
  assert.equal(v24Parsed.ok, true)
  assert.equal(v24Parsed.major, 4)
  const rva2Kept = v24Parsed.frames.find((f) => f.id === 'RVA2')
  assert.ok(rva2Kept, 'ID3v2.4 的 RVA2 帧必须保留')
  assert.deepEqual(rva2Kept.raw.subarray(10), rva2Payload)
  assert.ok(v24Parsed.frames.some((f) => f.id === 'TDRC'), 'ID3v2.4 年份帧应写作 TDRC')
})

test('LS-R1-P2-4: WAV 损坏/截断或 ID3 块损坏时 readMeta 返回 probeOk: false 且 requireVerifiedWavRead: true 拒写', async () => {
  // 1) 截断 RIFF 的 WAV
  const truncatedWav = path.join(musicDir, 'broken-truncated.wav')
  const validBuf = makeWavFileBuffer({ durationSec: 1 })
  const truncBuf = validBuf.subarray(0, 60) // RIFF 声明长度远超实际文件长度
  fs.writeFileSync(truncatedWav, truncBuf)

  assert.equal(validateWavStructure(truncatedWav).ok, false)
  const metaTrunc = await readMeta(truncatedWav)
  assert.equal(metaTrunc.probeOk, false, '截断 WAV 的 readMeta 必须稳定返回 probeOk: false')
  const metaTruncLite = await readMetaLite(truncatedWav)
  assert.equal(metaTruncLite.probeOk, false)

  await assert.rejects(
    () => writeMeta(truncatedWav, { title: '不应写入' }, { requireVerifiedWavRead: true, writeExternalLrc: false }),
    (err) => err?.code === 'WAV_READ_UNVERIFIED',
  )
  assert.deepEqual(fs.readFileSync(truncatedWav), truncBuf, '拒写后原文件字节必须原样保留')

  // 2) RIFF 合法但 id3 块损坏的 WAV
  const badId3Buf = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x20BAD!truncated', 'latin1')
  const corruptId3Wav = path.join(musicDir, 'broken-id3.wav')
  const corruptId3WavBuf = makeWavFileBuffer({ id3Buf: badId3Buf })
  fs.writeFileSync(corruptId3Wav, corruptId3WavBuf)

  assert.equal(validateWavStructure(corruptId3Wav).ok, false)
  const metaBadId3 = await readMeta(corruptId3Wav)
  assert.equal(metaBadId3.probeOk, false, '含损坏 id3 块的 WAV 必须返回 probeOk: false')

  await assert.rejects(
    () => writeMeta(corruptId3Wav, { title: '不应覆盖旧ID3' }, { requireVerifiedWavRead: true, writeExternalLrc: false }),
    (err) => err?.code === 'WAV_READ_UNVERIFIED',
  )
  assert.deepEqual(fs.readFileSync(corruptId3Wav), corruptId3WavBuf, '损坏 ID3 块拒写后不得破坏原文件')
})

test('LS-R1-P1-3: writeMeta 与 pluginServices.writeAudioTags 写入前与提交点强复核（身份/符号链接/允许根目录）', async () => {
  const mp3Path = path.join(musicDir, 'bound-track.mp3')
  fs.writeFileSync(mp3Path, makeMp3Buffer(128, 30))
  const id0 = captureFileIdentity(mp3Path)

  // 1) 身份匹配 + 根目录合法 -> writeMeta 成功
  await writeMeta(mp3Path, { title: '身份匹配写入', artist: '林俊杰' }, {
    expectedIdentity: id0,
    allowedRoots: [musicDir],
    writeExternalLrc: false,
  })
  const after1 = await readMeta(mp3Path)
  assert.equal(after1.title, '身份匹配写入')

  // 2) 使用陈旧 expectedIdentity（size/ino/mtime 已变）-> 抛 FILE_CHANGED_TOCTOU
  const contentBeforeReject = fs.readFileSync(mp3Path)
  await assert.rejects(
    () => writeMeta(mp3Path, { title: '陈旧身份不应写入' }, {
      expectedIdentity: id0,
      allowedRoots: [musicDir],
      writeExternalLrc: false,
    }),
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )
  assert.deepEqual(fs.readFileSync(mp3Path), contentBeforeReject)

  // 3) 目标为符号链接 -> 抛 PATH_FORBIDDEN，且链接指向的原文件毫发无损
  const outsideFile = path.join(outsideDir, 'secret-target.mp3')
  const outsideBytes = makeMp3Buffer(128, 20)
  fs.writeFileSync(outsideFile, outsideBytes)
  const symlinkInMusic = path.join(musicDir, 'evil-link.mp3')
  fs.symlinkSync(outsideFile, symlinkInMusic)

  await assert.rejects(
    () => writeMeta(symlinkInMusic, { title: '软链写入' }, {
      allowedRoots: [musicDir],
      writeExternalLrc: false,
    }),
    (err) => err?.code === 'PATH_FORBIDDEN',
  )
  assert.deepEqual(fs.readFileSync(outsideFile), outsideBytes)

  // 4) 允许根目录越界 -> 抛 PATH_FORBIDDEN
  const outId = captureFileIdentity(outsideFile)
  await assert.rejects(
    () => writeMeta(outsideFile, { title: '越界写入' }, {
      expectedIdentity: outId,
      allowedRoots: [musicDir],
      writeExternalLrc: false,
    }),
    (err) => err?.code === 'PATH_FORBIDDEN',
  )

  // 5) 提交点 TOCTOU：FLAC 在异步封面转换窗口期间目标被替换成新文件 -> 提交点拦下 FILE_CHANGED_TOCTOU
  const flacPath = path.join(musicDir, 'toctou-flac.flac')
  fs.writeFileSync(flacPath, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 120 }))
  const flacId0 = captureFileIdentity(flacPath)
  const replacementBytes = makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 180 })
  const writePromise = writeMeta(flacPath, {
    title: 'TOCTOU测试',
    pic: `data:image/png;base64,${makeTinyPngBuffer().toString('base64')}`,
  }, {
    expectedIdentity: flacId0,
    allowedRoots: [musicDir],
    writeExternalLrc: false,
  })
  // 在 FLAC 写标异步 prepareFlacEmbedCover 期间立即替换原路径为不同 inode 的文件
  const swapTmp = path.join(musicDir, 'toctou-swap.tmp')
  fs.writeFileSync(swapTmp, replacementBytes)
  fs.renameSync(swapTmp, flacPath)
  await assert.rejects(
    () => writePromise,
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )
  assert.deepEqual(fs.readFileSync(flacPath), replacementBytes, '提交点拦截后不得覆盖并发替换的新文件')

  // 6) pluginServices.writeAudioTags 权限门控、边界防放宽与正常写入
  const readOnlySvc = createPluginServices({
    pluginId: 'test.ls',
    permissions: new Set(['library.read']),
  })
  await assert.rejects(
    () => readOnlySvc.writeAudioTags(adminUser.id, mp3Path, { title: '无权限' }),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'library.write',
  )

  const rwSvc = createPluginServices({
    pluginId: 'test.ls',
    permissions: new Set(['library.read', 'library.write']),
  })
  // 越界路径与试图通过 allowedRoots 放宽边界均抛 PATH_FORBIDDEN 且绝不回显越界路径
  await assert.rejects(
    () => rwSvc.writeAudioTags(adminUser.id, outsideFile, { title: '越界' }),
    (err) => err?.code === 'PATH_FORBIDDEN' && !String(err.message).includes(outsideDir),
  )
  await assert.rejects(
    () => rwSvc.writeAudioTags(adminUser.id, mp3Path, { title: '越权根' }, { allowedRoots: [outsideDir] }),
    (err) => err?.code === 'PATH_FORBIDDEN',
  )
  // 正常写入并携带最新身份
  const curId = captureFileIdentity(mp3Path)
  const writeRes = await rwSvc.writeAudioTags(adminUser.id, mp3Path, { title: '服务写入成功' }, {
    expectedIdentity: curId,
    allowedRoots: [musicDir],
  })
  assert.equal(writeRes.ok, true)
  assert.equal(writeRes.filePath, mp3Path)
  assert.ok(writeRes.identity && Number.isFinite(writeRes.identity.ino))
  assert.equal((await readMeta(mp3Path)).title, '服务写入成功')
})

test('LS-R1-P1-5: probeLocalFileQuality 补齐实测 duration，pluginServices.probeAudioFile 严格门控且绝不泄露越界路径', async () => {
  const hiresPath = path.join(musicDir, 'probe-hires.flac')
  fs.writeFileSync(hiresPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 210 }))
  const wavPath = path.join(musicDir, 'probe-pcm.wav')
  fs.writeFileSync(wavPath, makeWavFileBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 3 }))
  const brokenWavPath = path.join(musicDir, 'probe-broken.wav')
  fs.writeFileSync(brokenWavPath, makeWavFileBuffer({ durationSec: 1 }).subarray(0, 48))

  // 1) probeLocalFileQuality 返回完整实测字段（含 duration）
  const direct = await probeLocalFileQuality(hiresPath)
  assert.equal(direct.probeOk, true)
  assert.equal(direct.qualityVerified, true)
  assert.equal(direct.verifiedQuality, 'hires')
  assert.equal(direct.isVerifiedLossless, true)
  assert.equal(direct.sampleRate, 96000)
  assert.equal(direct.bitsPerSample, 24)
  assert.ok(Math.abs(direct.duration - 210) <= 1, `实测 duration 应接近 210s，实际=${direct.duration}`)
  assert.ok(direct.codec)

  // 2) pluginServices.probeAudioFile 权限门控
  const noPermSvc = createPluginServices({ pluginId: 'test.probe', permissions: new Set([]) })
  await assert.rejects(
    () => noPermSvc.probeAudioFile(adminUser.id, hiresPath),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'library.read',
  )

  const readSvc = createPluginServices({ pluginId: 'test.probe', permissions: new Set(['library.read']) })

  // 3) 合法文件返回完整实测字段与文件身份
  const probedFlac = await readSvc.probeAudioFile(adminUser.id, hiresPath)
  assert.equal(probedFlac.probeOk, true)
  assert.equal(probedFlac.qualityVerified, true)
  assert.equal(probedFlac.verifiedQuality, 'hires')
  assert.equal(probedFlac.isVerifiedLossless, true)
  assert.equal(probedFlac.sampleRate, 96000)
  assert.equal(probedFlac.bitsPerSample, 24)
  assert.ok(probedFlac.duration >= 209)
  assert.ok(probedFlac.identity && probedFlac.identity.size > 0)

  const probedWav = await readSvc.probeAudioFile(adminUser.id, wavPath)
  assert.equal(probedWav.probeOk, true)
  assert.equal(probedWav.qualityVerified, true)
  assert.equal(probedWav.verifiedQuality, 'flac')
  assert.equal(probedWav.isVerifiedLossless, true)
  assert.ok(probedWav.duration >= 2.5 && probedWav.duration <= 3.5)

  const probedBroken = await readSvc.probeAudioFile(adminUser.id, brokenWavPath)
  assert.equal(probedBroken.probeOk, false)
  assert.equal(probedBroken.qualityVerified, false)

  // 4) 越界文件、指向库外软链、跨用户专属文件均 fail-closed 抛 PATH_FORBIDDEN 且绝不泄露路径
  const secretFile = path.join(outsideDir, 'hidden-outside.flac')
  fs.writeFileSync(secretFile, makeValidFlacBuffer())
  const escapeLink = path.join(musicDir, 'escape-probe-link.flac')
  fs.symlinkSync(secretFile, escapeLink)
  const personalTrack = path.join(personalDir, 'private-user-song.flac')
  fs.writeFileSync(personalTrack, makeValidFlacBuffer())

  for (const forbidden of [
    secretFile,
    path.join(outsideDir, 'nonexistent-secret.flac'),
    escapeLink,
    personalTrack, // adminUser 未配置 personalDir，不得越权读取他人专属目录
  ]) {
    await assert.rejects(
      () => readSvc.probeAudioFile(adminUser.id, forbidden),
      (err) => err?.code === 'PATH_FORBIDDEN'
        && !String(err.message).includes(outsideDir)
        && !String(err.message).includes(personalDir),
    )
  }

  // personalUser 可以探测自己专属目录，但不能探测共享 musicDir（其 accessPolicy = 'personal'）
  const ownProbe = await readSvc.probeAudioFile(personalUser.id, personalTrack)
  assert.equal(ownProbe.probeOk, true)
  await assert.rejects(
    () => readSvc.probeAudioFile(personalUser.id, hiresPath),
    (err) => err?.code === 'PATH_FORBIDDEN',
  )
})

test('LH15-R1-P1-1: 受保护写标（通用 + M4A）renameSync 失败直接 fail-closed 终止并清理临时文件，严禁回退 copyFileSync', async () => {
  // 1) 通用受保护写标（MP3 + expectedIdentity/allowedRoots）：renameSync 失败时报错且不覆盖原文件、不遗留 .tmp
  const mp3Path = path.join(musicDir, 'strict-atomic-fail.mp3')
  const origMp3 = makeMp3Buffer(128, 25)
  fs.writeFileSync(mp3Path, origMp3)
  const id0 = captureFileIdentity(mp3Path)

  let renameCalls = 0
  let capturedSrcDir = ''
  let capturedDstDir = ''
  await assert.rejects(
    () => writeMeta(mp3Path, { title: '不应落盘' }, {
      expectedIdentity: id0,
      allowedRoots: [musicDir],
      writeExternalLrc: false,
      renameSyncImpl(src, dst) {
        renameCalls += 1
        capturedSrcDir = path.dirname(src)
        capturedDstDir = path.dirname(dst)
        throw Object.assign(new Error('simulated EXDEV'), { code: 'EXDEV' })
      },
    }),
    (err) => err?.code === 'ATOMIC_REPLACE_FAILED' && err?.originalCode === 'EXDEV',
  )
  assert.equal(renameCalls, 1)
  assert.equal(capturedSrcDir, fs.realpathSync(musicDir))
  assert.equal(capturedDstDir, fs.realpathSync(musicDir))
  assert.deepEqual(fs.readFileSync(mp3Path), origMp3, 'renameSync 失败后原文件不得被 copyFileSync 覆写')
  const leftoversMp3 = fs.readdirSync(musicDir).filter((f) => f.includes('strict-atomic-fail.mp3.lemon-tag'))
  assert.deepEqual(leftoversMp3, [], '失败后必须彻底清理暂存临时文件')

  // 2) M4A 受保护写标（strictAtomic: true）：renameSync 失败时 fail-closed 终止，不生成 .bak、不回退 copyFileSync
  const m4aPath = path.join(musicDir, 'strict-atomic-fail.m4a')
  const origM4a = Buffer.from('FAKE-M4A-ORIGINAL-BYTES-1234567890')
  fs.writeFileSync(m4aPath, origM4a)
  const realMusicDir = fs.realpathSync(musicDir)
  const realM4aPath = fs.realpathSync(m4aPath)
  let m4aSrcDir = ''
  let m4aDstDir = ''

  await assert.rejects(
    () => writeM4aMeta(m4aPath, { title: 'M4A新标题' }, {
      ffmpegBin: 'mock-ffmpeg',
      runFfmpegImpl: async (_bin, args) => {
        const outPath = args[args.length - 1]
        fs.writeFileSync(outPath, Buffer.from('FAKE-M4A-MODIFIED-BYTES-999999'))
      },
      strictAtomic: true,
      verifiedDir: realMusicDir,
      verifiedTarget: realM4aPath,
      renameSyncImpl(src, dst) {
        m4aSrcDir = path.dirname(src)
        m4aDstDir = path.dirname(dst)
        throw Object.assign(new Error('simulated EPERM'), { code: 'EPERM' })
      },
    }),
    (err) => err?.code === 'ATOMIC_REPLACE_FAILED' && err?.originalCode === 'EPERM',
  )
  assert.equal(m4aSrcDir, realMusicDir)
  assert.equal(m4aDstDir, realMusicDir)
  assert.deepEqual(fs.readFileSync(m4aPath), origM4a, 'M4A 受保护写入 renameSync 失败后不得被 copyFileSync 覆写')
  const leftoversM4a = fs.readdirSync(musicDir).filter((f) => f.includes('strict-atomic-fail.m4a.lemon-m4a'))
  assert.deepEqual(leftoversM4a, [], 'M4A 失败后不得遗留暂存文件或 .bak')
})

test('LH15-R1/R2-P1-2: probeAudioFile 全程直接消费已授权 O_NOFOLLOW fd（零按路径重开），并在替换/改写/删除/软链时 fail-closed 拒返回', async () => {
  // 0) 机制证明：打开 fd 后立即删除/替换原路径，底层 probeLocalFileQualityFromFd 与 probeAudioFormatFromFd 仍准确解析原 fd 字节（证明绝不按路径重开）
  const unlinkFlacPath = path.join(musicDir, 'probe-fd-only-unlinked.flac')
  fs.writeFileSync(unlinkFlacPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 205 }))
  const flacFd = fs.openSync(unlinkFlacPath, fs.constants.O_RDONLY)
  try {
    // 彻底删除原路径，并在同路径放一个截然不同的 44.1kHz/16bit 文件
    fs.unlinkSync(unlinkFlacPath)
    fs.writeFileSync(unlinkFlacPath, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 45 }))
    const fdOnlyProbed = await probeLocalFileQualityFromFd(flacFd, unlinkFlacPath)
    assert.equal(fdOnlyProbed.probeOk, true)
    assert.equal(fdOnlyProbed.sampleRate, 96000, '必须从原 fd 读取 96000Hz，绝不能按路径重开读到替换后的 44100Hz')
    assert.equal(fdOnlyProbed.bitsPerSample, 24)
    assert.equal(fdOnlyProbed.verifiedQuality, 'hires')
    assert.ok(Math.abs(fdOnlyProbed.duration - 205) <= 1)
  } finally {
    fs.closeSync(flacFd)
  }

  // WAV 同样脱离路径纯 fd 校验与解析（含删除原路径后 validateWavStructure({ fd })）
  const unlinkWavPath = path.join(musicDir, 'probe-fd-only-unlinked.wav')
  fs.writeFileSync(unlinkWavPath, makeWavFileBuffer({ sampleRate: 48000, bitsPerSample: 24, durationSec: 3 }))
  const wavFd = fs.openSync(unlinkWavPath, fs.constants.O_RDONLY)
  try {
    fs.unlinkSync(unlinkWavPath)
    const wavFmt = await probeAudioFormatFromFd(wavFd, unlinkWavPath)
    assert.equal(wavFmt.probeOk, true, '删除路径后 WAV 仍须经由同一 fd 通过结构校验与格式解析')
    assert.equal(wavFmt.sampleRate, 48000)
    assert.equal(wavFmt.bitsPerSample, 24)
    assert.ok(wavFmt.duration >= 2.5 && wavFmt.duration <= 3.5)
  } finally {
    fs.closeSync(wavFd)
  }

  // 1) 探测开始后先替换磁盘路径再经由已打开 ctx.fd 解析：验证解析读取的是原 fd 字节，且返回前复核截停抛 FILE_CHANGED_TOCTOU
  const replacePath = path.join(musicDir, 'probe-toctou-replace.flac')
  fs.writeFileSync(replacePath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 200 }))
  let observedFd = null
  let observedFromFd = null
  const swapSvc = createPluginServices({
    pluginId: 'test.probe.toctou',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      observedFd = ctx.fd
      // 模拟在打开 fd 之后、解析之前路径已被并发替换为完全不同的低音质文件
      const tmp = path.join(musicDir, 'probe-swap-new.tmp')
      fs.writeFileSync(tmp, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 60 }))
      fs.renameSync(tmp, replacePath)
      // 底层解析器消费已授权 fd，读到的必须是原 96kHz/24bit 文件字节
      observedFromFd = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, { size: ctx.size })
      return observedFromFd
    },
  })
  await assert.rejects(
    () => swapSvc.probeAudioFile(adminUser.id, replacePath),
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )
  assert.equal(typeof observedFd, 'number', 'probeFileImpl 必须收到已打开的 fd 句柄')
  assert.equal(observedFromFd?.sampleRate, 96000, '即使路径已被替换，fd 解析消费的仍是原授权句柄字节')
  assert.equal(observedFromFd?.bitsPerSample, 24)

  // 2) 探测期间文件被原地覆盖改写（同 inode，内容/大小/时间变更）-> FILE_CHANGED_TOCTOU
  const modifyPath = path.join(musicDir, 'probe-toctou-modify.flac')
  fs.writeFileSync(modifyPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 180, totalBytes: 64 * 1024 }))
  const modSvc = createPluginServices({
    pluginId: 'test.probe.mod',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      const res = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, { size: ctx.size })
      fs.writeFileSync(modifyPath, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 90, totalBytes: 65 * 1024 }))
      return res
    },
  })
  await assert.rejects(
    () => modSvc.probeAudioFile(adminUser.id, modifyPath),
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )

  // 3) 探测期间文件被删除（unlink）-> FILE_CHANGED_TOCTOU
  const delPath = path.join(musicDir, 'probe-toctou-delete.flac')
  fs.writeFileSync(delPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 170 }))
  const delSvc = createPluginServices({
    pluginId: 'test.probe.del',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      fs.unlinkSync(delPath)
      const res = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, { size: ctx.size })
      assert.equal(res.sampleRate, 96000, '路径删除后仍应仅通过 fd 读取字节')
      return res
    },
  })
  await assert.rejects(
    () => delSvc.probeAudioFile(adminUser.id, delPath),
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )

  // 4) 探测期间目标被替换为指向库外的符号链接 -> PATH_FORBIDDEN 且零路径泄露
  const symSwapPath = path.join(musicDir, 'probe-toctou-symlink.flac')
  fs.writeFileSync(symSwapPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 150 }))
  const outsideSecret = path.join(outsideDir, 'probe-secret-target.flac')
  fs.writeFileSync(outsideSecret, makeValidFlacBuffer())
  const symSvc = createPluginServices({
    pluginId: 'test.probe.sym',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      const res = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, { size: ctx.size })
      fs.unlinkSync(symSwapPath)
      fs.symlinkSync(outsideSecret, symSwapPath)
      return res
    },
  })
  await assert.rejects(
    () => symSvc.probeAudioFile(adminUser.id, symSwapPath),
    (err) => err?.code === 'PATH_FORBIDDEN' && !String(err.message).includes(outsideDir),
  )

  // 5) 库内软链直接调用 probeAudioFile -> fail-closed 抛 PATH_FORBIDDEN
  const normalTarget = path.join(musicDir, 'probe-normal-target.flac')
  fs.writeFileSync(normalTarget, makeValidFlacBuffer())
  const inRootLink = path.join(musicDir, 'probe-inroot-link.flac')
  fs.symlinkSync(normalTarget, inRootLink)
  const stdSvc = createPluginServices({ pluginId: 'test.probe.std', permissions: new Set(['library.read']) })
  await assert.rejects(
    () => stdSvc.probeAudioFile(adminUser.id, inRootLink),
    (err) => err?.code === 'PATH_FORBIDDEN',
  )
})

test('LH15-R1/R2-P1-1: user-data 读写统一闭区间 [0, MAX_USER_DATA_REVISION]，触顶原样读取并停止推进，历史损坏值迁移防旧 baseRevision=0 覆盖', async () => {
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-safe', name: '安全基线歌单', tracks: [] }],
    revision: 12,
  })

  // 1) 拒收越界/非法客户端 revision 与 baseRevision
  for (const badPayload of [
    { playlists: [], baseRevision: 12, revision: Number.MAX_SAFE_INTEGER },
    { playlists: [], baseRevision: 12, revision: 2 ** 53 },
    { playlists: [], baseRevision: 12, revision: 1e30 },
    { playlists: [], baseRevision: 12, revision: -1 },
    { playlists: [], baseRevision: 12, revision: 12.5 },
    { playlists: [], baseRevision: 12, revision: '9007199254740992' },
    { playlists: [], revision: 2 ** 53 },
    { playlists: [], revision: Number.MAX_SAFE_INTEGER },
    { playlists: [], baseRevision: 2 ** 53 },
    { playlists: [], baseRevision: Number.MAX_SAFE_INTEGER },
    { playlists: [], baseRevision: -5 },
  ]) {
    const res = await putUserData(badPayload)
    assert.equal(res.status, 409, `越界入参应被拒收: ${JSON.stringify(badPayload)}`)
    assert.equal(res.json.code, 'REVISION_CONFLICT')
    assert.equal(res.json.serverRevision, 12)
  }
  assert.equal(getLibraryUserData(adminUser.id).revision, 12, '越界请求不得篡改服务端 revision')

  // 2) LH15-R2-P1-1 核心回归：从 MAX_USER_DATA_REVISION - 1 推进到 MAX_USER_DATA_REVISION
  const beforeCeiling = MAX_USER_DATA_REVISION - 1 // 9007199254740989
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-pre-max', name: '触顶前歌单', tracks: [] }],
    revision: beforeCeiling,
  })
  assert.equal(getLibraryUserData(adminUser.id).revision, beforeCeiling)

  const reachCeiling = await putUserData({
    playlists: [{ id: 'pl-at-max', name: '恰好触顶歌单', tracks: [] }],
    baseRevision: beforeCeiling,
    revision: beforeCeiling,
  })
  assert.equal(reachCeiling.status, 200, '从 MAX_USER_DATA_REVISION - 1 推进到 MAX_USER_DATA_REVISION 必须成功')
  assert.equal(reachCeiling.json.revision, MAX_USER_DATA_REVISION)

  // 写入 MAX_USER_DATA_REVISION 后，后续 GET 必须原样返回 MAX_USER_DATA_REVISION，绝不重置为 0
  const getAtCeilingRes = await fetch(`${baseUrl}/api/library/user-data`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  const getAtCeilingJson = await getAtCeilingRes.json()
  assert.equal(getAtCeilingRes.status, 200)
  assert.equal(getAtCeilingJson.data.revision, MAX_USER_DATA_REVISION)
  assert.equal(getAtCeilingJson.data.playlists[0].id, 'pl-at-max')
  assert.equal(getLibraryUserData(adminUser.id).revision, MAX_USER_DATA_REVISION)

  // 旧客户端持 baseRevision=0 提交 -> 必须返回 409 REVISION_CONFLICT，绝不可覆盖刚保存的触顶歌单
  const staleZeroAtCeiling = await putUserData({
    playlists: [{ id: 'pl-stale-zero', name: '旧0覆盖', tracks: [] }],
    baseRevision: 0,
  })
  assert.equal(staleZeroAtCeiling.status, 409)
  assert.equal(staleZeroAtCeiling.json.code, 'REVISION_CONFLICT')
  assert.equal(staleZeroAtCeiling.json.serverRevision, MAX_USER_DATA_REVISION)

  // 持最新 baseRevision=MAX_USER_DATA_REVISION 继续推进 -> fail-closed 返回 409 REVISION_LIMIT_REACHED
  const pushPastCeiling = await putUserData({
    playlists: [{ id: 'pl-over-max', name: '越顶写入', tracks: [] }],
    baseRevision: MAX_USER_DATA_REVISION,
  })
  assert.equal(pushPastCeiling.status, 409)
  assert.equal(pushPastCeiling.json.code, 'REVISION_LIMIT_REACHED')
  assert.equal(pushPastCeiling.json.serverRevision, MAX_USER_DATA_REVISION)

  // 无 baseRevision 裸 PUT 触顶时同样停止推进返 409
  const bareAtCeiling = await putUserData({
    playlists: [{ id: 'pl-bare-over', name: '裸写越顶', tracks: [] }],
  })
  assert.equal(bareAtCeiling.status, 409)
  assert.equal(bareAtCeiling.json.code, 'REVISION_LIMIT_REACHED')
  assert.equal(bareAtCeiling.json.serverRevision, MAX_USER_DATA_REVISION)

  // 确认触顶歌单与版本完好无损
  const afterCeilingBlocks = getLibraryUserData(adminUser.id)
  assert.equal(afterCeilingBlocks.revision, MAX_USER_DATA_REVISION)
  assert.equal(afterCeilingBlocks.playlists[0].id, 'pl-at-max')

  // 3) 历史真正越界/损坏库值（2^53 / MAX_SAFE_INTEGER / 科学计数 / 负数 / 脏文本）：
  // 迁移到可区分的非零安全基线，旧客户端持 baseRevision=0 绝不可静默覆盖
  const db = getDB()
  for (const poisonedValue of [
    String(2 ** 53),
    String(Number.MAX_SAFE_INTEGER),
    '1e+30',
    '-99',
    'corrupted-rev',
  ]) {
    setLibraryUserData(adminUser.id, {
      playlists: [{ id: `pl-keep-${poisonedValue}`, name: '待保护歌单', tracks: [] }],
      revision: 1,
    })
    db.prepare(`
      INSERT INTO user_settings (user_id, key, value) VALUES (?, 'library.userDataRevision', ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `).run(adminUser.id, poisonedValue)

    // 未先 GET 的旧客户端直接带 baseRevision=0 试图覆盖 -> 必须 409 且绝不覆盖原歌单
    const staleZeroOnCorrupt = await putUserData({
      playlists: [{ id: 'pl-overwrite-attempt', name: '恶意或陈旧0覆盖', tracks: [] }],
      baseRevision: 0,
    })
    assert.equal(staleZeroOnCorrupt.status, 409, `损坏库值 ${poisonedValue} 绝不允许旧 baseRevision=0 静默覆盖`)
    assert.equal(staleZeroOnCorrupt.json.code, 'REVISION_CONFLICT')
    const migratedRev = staleZeroOnCorrupt.json.serverRevision
    assert.ok(
      Number.isSafeInteger(migratedRev) && migratedRev > 0 && migratedRev < MAX_USER_DATA_REVISION,
      `迁移基线必须为严格非零安全整数，实际=${migratedRev}`,
    )

    // 随后 GET 必须稳定读出同一持久化迁移基线，且原歌单毫发无损
    const getRes = await fetch(`${baseUrl}/api/library/user-data`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    const getJson = await getRes.json()
    assert.equal(getRes.status, 200)
    assert.equal(getJson.data.revision, migratedRev)
    assert.equal(getJson.data.playlists[0].id, `pl-keep-${poisonedValue}`)

    // 旧客户端携带越界 baseRevision 提交 -> 409 并返回迁移基线
    const staleOutOfRange = await putUserData({
      playlists: [{ id: 'pl-stale', name: '越界基线', tracks: [] }],
      baseRevision: 2 ** 53,
    })
    assert.equal(staleOutOfRange.status, 409)
    assert.equal(staleOutOfRange.json.serverRevision, migratedRev)

    // 双客户端基于新拉取的 migratedRev 并发提交 -> 1 成功推进至 migratedRev + 1，1 冲突 409
    const [r1, r2] = await Promise.all([
      putUserData({ playlists: [{ id: 'pl-heal-1', name: '恢复写1', tracks: [] }], baseRevision: migratedRev }),
      putUserData({ playlists: [{ id: 'pl-heal-2', name: '恢复写2', tracks: [] }], baseRevision: migratedRev }),
    ])
    const okList = [r1, r2].filter((r) => r.status === 200)
    const conflictList = [r1, r2].filter((r) => r.status === 409)
    assert.equal(okList.length, 1, `脏库值 ${poisonedValue} 恢复并发应仅成功 1 笔`)
    assert.equal(conflictList.length, 1, `脏库值 ${poisonedValue} 恢复并发后到者必得 409`)
    assert.equal(okList[0].json.revision, migratedRev + 1)
    assert.equal(conflictList[0].json.serverRevision, migratedRev + 1)

    // 确认 SQLite 已被永久自愈为 migratedRev + 1，且继续严格递增到 migratedRev + 2
    const rawRow = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
      .get(adminUser.id, 'library.userDataRevision')
    assert.equal(rawRow.value, String(migratedRev + 1))

    const nextWrite = await putUserData({
      playlists: [{ id: 'pl-heal-next', name: '继续推进', tracks: [] }],
      baseRevision: migratedRev + 1,
    })
    assert.equal(nextWrite.status, 200)
    assert.equal(nextWrite.json.revision, migratedRev + 2)
  }
})

test('LH15-R1-P2-1: 混合 v2.3 + v2.4 ID3 块 WAV（含 >=128B PRIV 帧）写标统一编码并通过重建校验，不可转换帧 fail-closed 拒写', async () => {
  // 1) 构造先 v2.3（TIT2 + 带 v2.3 status flag 0x80 的 TRCK）后 v2.4（200B PRIV + RVA2）的混合合法 WAV
  const v23Tit2 = makeId3v2Frame('TIT2', Buffer.concat([Buffer.from([0x00]), Buffer.from('OldMixedTitle', 'latin1')]), { major: 3 })
  const v23Trck = makeId3v2Frame('TRCK', Buffer.concat([Buffer.from([0x00]), Buffer.from('2/10', 'latin1')]), { major: 3 })
  v23Trck[8] = 0x80 // v2.3 tag alter preservation -> 转为 v2.4 应映射为 0x40
  const v23ChunkBody = makeId3v2Tag([v23Tit2, v23Trck], { major: 3 })

  // 200 字节 PRIV 负载（>= 128B，syncsafe [0,0,1,0x48] 与 UInt32BE [0,0,0,0xC8] 完全不同）
  const privPayload = Buffer.concat([
    Buffer.from('com.lemon.mixed.test\0', 'latin1'),
    Buffer.alloc(179, 0x5a),
  ])
  assert.equal(privPayload.length, 200)
  const v24Priv = makeId3v2Frame('PRIV', privPayload, { major: 4 })
  const rva2Payload = Buffer.from('album\0\x00\x10\x08\x01', 'latin1')
  const v24Rva2 = makeId3v2Frame('RVA2', rva2Payload, { major: 4 })
  const v24ChunkBody = makeId3v2Tag([v24Priv, v24Rva2], { major: 4 })

  const mixedWavPath = path.join(musicDir, 'mixed-v23-v24-priv.wav')
  const mixedWavBuf = makeWavFileBuffer({
    extraChunks: [makeRiffChunk('id3 ', v23ChunkBody)],
    id3Buf: v24ChunkBody,
  })
  fs.writeFileSync(mixedWavPath, mixedWavBuf)
  assert.equal(validateWavStructure(mixedWavPath).ok, true, '输入混合 v2.3/v2.4 WAV 必须通过严格结构校验')

  await writeMeta(mixedWavPath, { title: 'UnifiedNewTitle' }, {
    requireVerifiedWavRead: true,
    writeExternalLrc: false,
  })

  // 输出必须继续通过严格 WAV/ID3 结构校验，且所有帧统一为 ID3v2.4，PRIV 逐字节无损
  assert.equal(validateWavStructure(mixedWavPath).ok, true, '写标后的混合 WAV 必须通过严格结构校验')
  const afterBuf = fs.readFileSync(mixedWavPath)
  const id3Idx = afterBuf.indexOf(Buffer.from('id3 ', 'ascii'))
  assert.ok(id3Idx > 0)
  const id3Size = afterBuf.readUInt32LE(id3Idx + 4)
  const parsedAfter = parseId3v2RawFrames(afterBuf.subarray(id3Idx + 8, id3Idx + 8 + id3Size))
  assert.equal(parsedAfter.ok, true)
  assert.equal(parsedAfter.major, 4, '混合 v2.3/v2.4 合并应统一输出 ID3v2.4')

  const keptPriv = parsedAfter.frames.find((f) => f.id === 'PRIV')
  assert.ok(keptPriv, '200B PRIV 帧必须保留')
  assert.equal(keptPriv.size, 200)
  assert.deepEqual(keptPriv.raw.subarray(10), privPayload, 'PRIV 负载必须逐字节保留')

  const keptRva2 = parsedAfter.frames.find((f) => f.id === 'RVA2')
  assert.ok(keptRva2, 'v2.4 RVA2 帧必须保留')
  assert.deepEqual(keptRva2.raw.subarray(10), rva2Payload)

  const keptTrck = parsedAfter.frames.find((f) => f.id === 'TRCK')
  assert.ok(keptTrck, 'v2.3 TRCK 帧必须转换保留')
  assert.equal(keptTrck.raw[8], 0x40, 'v2.3 状态标志位 0x80 应映射为 v2.4 的 0x40')
  assert.equal(keptTrck.raw[9], 0x00)

  const readBack = await readMeta(mixedWavPath)
  assert.equal(readBack.probeOk, true)
  assert.equal(readBack.title, 'UnifiedNewTitle')

  // 2) 含不可无损转换帧（v2.3 格式标志位压缩/加密 flag1 != 0 或 v2.3 独有 EQUA）的混合 WAV -> fail-closed 拒写
  const badFlagFrame = makeId3v2Frame('TXXX', Buffer.concat([Buffer.from([0x00]), Buffer.from('k\0v', 'latin1')]), { major: 3 })
  badFlagFrame[9] = 0x80 // v2.3 compression flag
  const unconvertibleWavPath = path.join(musicDir, 'mixed-unconvertible.wav')
  const unconvertibleBuf = makeWavFileBuffer({
    extraChunks: [makeRiffChunk('id3 ', makeId3v2Tag([v23Tit2, badFlagFrame], { major: 3 }))],
    id3Buf: v24ChunkBody,
  })
  fs.writeFileSync(unconvertibleWavPath, unconvertibleBuf)

  await assert.rejects(
    () => writeMeta(unconvertibleWavPath, { title: '不应写入' }, {
      requireVerifiedWavRead: true,
      writeExternalLrc: false,
    }),
    (err) => err?.code === 'WAV_READ_UNVERIFIED',
  )
  assert.deepEqual(fs.readFileSync(unconvertibleWavPath), unconvertibleBuf, '不可无损转换拒写后原文件不得被改动')

  // 3) convertId3v2FrameVersion 直接验证 v2.4 -> v2.3 遇 UTF-8 帧或 RVA2 fail-closed 拒转
  const parsedV24 = parseId3v2RawFrames(v24ChunkBody)
  assert.equal(parsedV24.ok, true)
  const rva2Frame = parsedV24.frames.find((f) => f.id === 'RVA2')
  assert.throws(
    () => convertId3v2FrameVersion(rva2Frame, 4, 3),
    (err) => err?.code === 'WAV_READ_UNVERIFIED',
  )
})

test('LH15-R3-P1-1: 仅缺失版本行视为初始 0；空串/纯空白及损坏版本行迁移后立即返 409 且绝不于同事务或裸 PUT 覆盖原歌单', async () => {
  const db = getDB()

  // 1) 真正缺失版本行：视为初始版本 0，持 baseRevision=0 正常写入推进到 1
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-missing-row', name: '缺失版本行初始歌单', tracks: [] }],
  })
  db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key IN (?, ?)').run(
    adminUser.id,
    'library.userDataRevision',
    'library.userDataRevisionMigrationPending',
  )
  assert.equal(getLibraryUserData(adminUser.id).revision, 0, '缺失版本行必须视为初始版本 0')

  const initWrite = await putUserData({
    playlists: [{ id: 'pl-missing-row-v1', name: '初始推进', tracks: [] }],
    baseRevision: 0,
  })
  assert.equal(initWrite.status, 200)
  assert.equal(initWrite.json.revision, 1)

  // 2) 已存在的空字符串 / 纯空白版本行：视为损坏行，拒收 baseRevision=0 与裸 PUT，先返回新非零基线，携匹配 baseRevision 后才受理
  for (const blankVal of ['', ' ', '   \t\n  ']) {
    const keepId = `pl-keep-blank-${blankVal.length}`
    setLibraryUserData(adminUser.id, {
      playlists: [{ id: keepId, name: '待保护歌单（空串/空白行）', tracks: [] }],
      revision: 3,
    })
    db.prepare(`
      INSERT INTO user_settings (user_id, key, value) VALUES (?, 'library.userDataRevision', ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `).run(adminUser.id, blankVal)

    // 2a) 旧客户端持 baseRevision=0 试图覆盖 -> 必须 409 并迁移到非零安全基线，原歌单毫发无损
    const staleZero = await putUserData({
      playlists: [{ id: 'pl-blank-overwrite-zero', name: '非法0覆盖', tracks: [] }],
      baseRevision: 0,
    })
    assert.equal(staleZero.status, 409, `空/空白版本行 ${JSON.stringify(blankVal)} 绝不可接受 baseRevision=0`)
    assert.equal(staleZero.json.code, 'REVISION_CONFLICT')
    const migratedRev = staleZero.json.serverRevision
    assert.ok(
      Number.isSafeInteger(migratedRev) && migratedRev > 0 && migratedRev < MAX_USER_DATA_REVISION,
      `迁移基线必须为非零安全整数，实际=${migratedRev}`,
    )
    assert.equal(staleZero.json.data.playlists[0].id, keepId, '409 响应应返回完好原歌单')
    assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, keepId, '数据库原歌单不得被覆盖')

    // 2b) 迁移后在尚未携匹配 baseRevision 确认前，后续裸 PUT（无 baseRevision）仍必须 409 拒收
    const bareAfterMigrate = await putUserData({
      playlists: [{ id: 'pl-blank-overwrite-bare', name: '迁移后裸PUT覆盖', tracks: [] }],
    })
    assert.equal(bareAfterMigrate.status, 409, '迁移待确认期间裸 PUT 绝不可静默覆盖')
    assert.equal(bareAfterMigrate.json.code, 'REVISION_CONFLICT')
    assert.equal(bareAfterMigrate.json.serverRevision, migratedRev)
    assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, keepId)

    // 2c) 携带匹配的新 baseRevision 重试 -> 正常受理推进至 migratedRev + 1 并清除待确认标记
    const ackWrite = await putUserData({
      playlists: [{ id: `pl-blank-acked-${blankVal.length}`, name: '确认新基线后写入', tracks: [] }],
      baseRevision: migratedRev,
    })
    assert.equal(ackWrite.status, 200)
    assert.equal(ackWrite.json.revision, migratedRev + 1)
    assert.equal(ackWrite.json.data.playlists[0].id, `pl-blank-acked-${blankVal.length}`)
    const pendingLeft = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
      .get(adminUser.id, 'library.userDataRevisionMigrationPending')
    assert.equal(pendingLeft, undefined, '确认新基线写入成功后应清除待确认标记')
  }

  // 3) 非空损坏行与空串行在“首次直接裸 PUT（不带 baseRevision/revision）”时：
  //    必须在同一事务内仅完成 CAS 迁移并立即返 409，绝不覆盖原歌单
  for (const poisonedVal of ['', '  ', 'corrupted-rev', String(2 ** 53), '-42']) {
    const keepId = `pl-keep-bare-${poisonedVal || 'empty'}`
    setLibraryUserData(adminUser.id, {
      playlists: [{ id: keepId, name: '防首次裸PUT覆盖歌单', tracks: [] }],
      revision: 5,
    })
    db.prepare(`
      INSERT INTO user_settings (user_id, key, value) VALUES (?, 'library.userDataRevision', ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `).run(adminUser.id, poisonedVal)

    // 首次直接发不带 baseRevision/revision 的裸 PUT -> 必须 409 并返回迁移后非零基线，绝不覆盖原歌单
    const firstBarePut = await putUserData({
      playlists: [{ id: 'pl-bare-overwrite', name: '首次裸PUT试图覆盖', tracks: [] }],
    })
    assert.equal(firstBarePut.status, 409, `损坏行 ${JSON.stringify(poisonedVal)} 遇首次裸 PUT 必返 409`)
    assert.equal(firstBarePut.json.code, 'REVISION_CONFLICT')
    const migratedRev = firstBarePut.json.serverRevision
    assert.ok(Number.isSafeInteger(migratedRev) && migratedRev > 0 && migratedRev < MAX_USER_DATA_REVISION)
    assert.equal(firstBarePut.json.data.playlists[0].id, keepId)
    assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, keepId, '原歌单绝不可在迁移事务内被覆写')
    assert.equal(getLibraryUserData(adminUser.id).revision, migratedRev, 'SQLite 已原子持久化新基线')

    // 仅带新 revision 但不带 baseRevision 的 PUT 在待确认阶段同样拒收
    const revOnlyPut = await putUserData({
      playlists: [{ id: 'pl-rev-only-overwrite', name: '仅带revision覆盖', tracks: [] }],
      revision: migratedRev + 10,
    })
    assert.equal(revOnlyPut.status, 409)
    assert.equal(revOnlyPut.json.serverRevision, migratedRev)
    assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, keepId)

    // 携带匹配 baseRevision=migratedRev 重试 -> 成功推进
    const retryOk = await putUserData({
      playlists: [{ id: `pl-bare-recovered-${poisonedVal || 'empty'}`, name: '重试写入成功', tracks: [] }],
      baseRevision: migratedRev,
    })
    assert.equal(retryOk.status, 200)
    assert.equal(retryOk.json.revision, migratedRev + 1)
    assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, `pl-bare-recovered-${poisonedVal || 'empty'}`)
  }

  // 4) 先 GET 触发损坏行迁移，随后另一旧客户端发裸 PUT -> 仍必须 409 拒收，直到携匹配 baseRevision 写入
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-keep-after-get', name: 'GET迁移后待保护歌单', tracks: [] }],
    revision: 7,
  })
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, 'library.userDataRevision', 'bad-after-get')
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(adminUser.id)
  const getAfterCorrupt = await fetch(`${baseUrl}/api/library/user-data`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  const getAfterCorruptJson = await getAfterCorrupt.json()
  assert.equal(getAfterCorrupt.status, 200)
  const migratedByGet = getAfterCorruptJson.data.revision
  assert.ok(Number.isSafeInteger(migratedByGet) && migratedByGet > 0)

  const bareAfterGet = await putUserData({
    playlists: [{ id: 'pl-overwrite-after-get', name: 'GET后裸PUT覆盖', tracks: [] }],
  })
  assert.equal(bareAfterGet.status, 409, 'GET 迁移损坏行后，旧客户端裸 PUT 仍须返 409 防静默覆盖')
  assert.equal(bareAfterGet.json.serverRevision, migratedByGet)
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-keep-after-get')

  const ackAfterGet = await putUserData({
    playlists: [{ id: 'pl-acked-after-get', name: 'GET迁移后显式确认写入', tracks: [] }],
    baseRevision: migratedByGet,
  })
  assert.equal(ackAfterGet.status, 200)
  assert.equal(ackAfterGet.json.revision, migratedByGet + 1)
})

test('LH15-R3-P2-1: 强制走流式回退分支探测 fd 绝不关闭调用方句柄（无 EBADF），且 probeAudioFile 返回前身份复核正常工作', async () => {
  // 1) WAV 强制流式回退：打开 fd 后立即删除磁盘路径，仍准确解析音频且调用方 fd 保持打开可 fstatSync
  const fallbackWavPath = path.join(musicDir, 'probe-fallback-stream.wav')
  const wavBuf = makeWavFileBuffer({ sampleRate: 8000, bitsPerSample: 16, durationSec: 1 })
  fs.writeFileSync(fallbackWavPath, wavBuf)
  const wavFd = fs.openSync(fallbackWavPath, fs.constants.O_RDONLY)
  try {
    const preWavStat = fs.fstatSync(wavFd, { bigint: true })
    fs.unlinkSync(fallbackWavPath)
    const fmt = await probeAudioFormatFromFd(wavFd, fallbackWavPath, {
      size: Number(preWavStat.size),
      forceStreamFallback: true,
    })
    assert.equal(fmt.probeOk, true, '流式回退分支应准确解析 WAV')
    assert.equal(fmt.sampleRate, 8000)
    assert.equal(fmt.bitsPerSample, 16)
    assert.ok(fmt.duration >= 0.8 && fmt.duration <= 1.2)

    // 关键断言：流销毁后外部 fd 绝未被关闭，fstatSync 不得抛 EBADF
    const postWavStat = fs.fstatSync(wavFd, { bigint: true })
    assert.equal(postWavStat.ino, preWavStat.ino)
    assert.equal(postWavStat.size, preWavStat.size)
  } finally {
    fs.closeSync(wavFd)
  }

  // 2) FLAC 强制流式回退：打开 fd 后替换原路径，仍读原 fd 字节且 fd 保持打开
  const fallbackFlacPath = path.join(musicDir, 'probe-fallback-stream.flac')
  fs.writeFileSync(fallbackFlacPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 195 }))
  const flacFd = fs.openSync(fallbackFlacPath, fs.constants.O_RDONLY)
  try {
    const preFlacStat = fs.fstatSync(flacFd, { bigint: true })
    fs.unlinkSync(fallbackFlacPath)
    fs.writeFileSync(fallbackFlacPath, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 30 }))
    const probed = await probeLocalFileQualityFromFd(flacFd, fallbackFlacPath, {
      size: Number(preFlacStat.size),
      forceStreamFallback: true,
    })
    assert.equal(probed.probeOk, true)
    assert.equal(probed.sampleRate, 96000, '流式回退分支必须仅消费原 fd 字节，绝不按路径重开')
    assert.equal(probed.bitsPerSample, 24)
    assert.equal(probed.verifiedQuality, 'hires')

    const postFlacStat = fs.fstatSync(flacFd, { bigint: true })
    assert.equal(postFlacStat.ino, preFlacStat.ino)
    assert.equal(postFlacStat.size, preFlacStat.size)
  } finally {
    fs.closeSync(flacFd)
  }

  // 3) 端到端通过 pluginServices.probeAudioFile 强制进入流式回退分支：
  //    验证 pluginServices.js 返回前 postFstat = fs.fstatSync(fd) 正常通过（无 EBADF）
  const e2eWavPath = path.join(musicDir, 'probe-fallback-e2e.wav')
  fs.writeFileSync(e2eWavPath, makeWavFileBuffer({ sampleRate: 48000, bitsPerSample: 24, durationSec: 2 }))
  let fallbackInvoked = false
  const fallbackSvc = createPluginServices({
    pluginId: 'test.probe.fallback',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      fallbackInvoked = true
      const res = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, {
        size: ctx.size,
        forceStreamFallback: true,
      })
      // 回退流已销毁后，在返回给 probeAudioFile 前立即验证 fd 仍打开
      assert.equal(fs.fstatSync(ctx.fd, { bigint: true }).size, BigInt(ctx.size))
      return res
    },
  })
  const e2eRes = await fallbackSvc.probeAudioFile(adminUser.id, e2eWavPath)
  assert.equal(fallbackInvoked, true)
  assert.equal(e2eRes.probeOk, true)
  assert.equal(e2eRes.sampleRate, 48000)
  assert.equal(e2eRes.bitsPerSample, 24)
  assert.equal(e2eRes.isVerifiedLossless, true)
  assert.equal(e2eRes.verifiedQuality, 'hires')

  // 4) 流式回退分支期间路径被并发替换 -> 返回前身份复核仍正常触发 FILE_CHANGED_TOCTOU（而非 EBADF）
  const e2eToctouPath = path.join(musicDir, 'probe-fallback-toctou.flac')
  fs.writeFileSync(e2eToctouPath, makeValidFlacBuffer({ sampleRate: 96000, bitsPerSample: 24, durationSec: 180 }))
  const fallbackToctouSvc = createPluginServices({
    pluginId: 'test.probe.fallback.toctou',
    permissions: new Set(['library.read']),
    probeFileImpl: async (ctx) => {
      const res = await probeLocalFileQualityFromFd(ctx.fd, ctx.filePath, {
        size: ctx.size,
        forceStreamFallback: true,
      })
      const swapTmp = path.join(musicDir, 'probe-fallback-swap.tmp')
      fs.writeFileSync(swapTmp, makeValidFlacBuffer({ sampleRate: 44100, bitsPerSample: 16, durationSec: 60 }))
      fs.renameSync(swapTmp, e2eToctouPath)
      return res
    },
  })
  await assert.rejects(
    () => fallbackToctouSvc.probeAudioFile(adminUser.id, e2eToctouPath),
    (err) => err?.code === 'FILE_CHANGED_TOCTOU',
  )
})

test('LH15-R4-P1-1 & LH15-R4-OPT-1: setItemRating 等非乐观锁写入绝不提前清除迁移待确认标记，且内部标记从设置读取面完全隐藏', async () => {
  const db = getDB()
  const PENDING_KEY = 'library.userDataRevisionMigrationPending'

  // 1) 构造损坏版本行与既有歌单
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-rating-keep', name: '评分推进期必须保留的歌单', tracks: [] }],
    revision: 9,
  })
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, 'library.userDataRevision', 'corrupt-before-rating')
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(adminUser.id)

  // 2) 首次无版本 PUT -> 触发 CAS 迁移至非零基线并立即返 409，原歌单完好
  const firstBare = await putUserData({
    playlists: [],
  })
  assert.equal(firstBare.status, 409)
  assert.equal(firstBare.json.code, 'REVISION_CONFLICT')
  const migratedRev = firstBare.json.serverRevision
  assert.ok(Number.isSafeInteger(migratedRev) && migratedRev > 0 && migratedRev < MAX_USER_DATA_REVISION)
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-rating-keep')

  // 3) 验证 LH15-R4-OPT-1：内部待确认标记已登记进 INTERNAL_SETTING_KEYS，
  //    getUserSettings / getMergedSettings / sanitizeSettings / GET /api/settings 均不泄露，PUT /api/settings 拒绝篡改
  assert.equal(INTERNAL_SETTING_KEYS.has(PENDING_KEY), true)
  const rawPendingRow = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
    .get(adminUser.id, PENDING_KEY)
  assert.equal(rawPendingRow?.value, String(migratedRev), 'SQLite 中确实存在内部待确认标记')

  assert.equal(Object.prototype.hasOwnProperty.call(getUserSettings(adminUser.id), PENDING_KEY), false)
  assert.equal(Object.prototype.hasOwnProperty.call(getMergedSettings(adminUser.id), PENDING_KEY), false)
  assert.equal(
    Object.prototype.hasOwnProperty.call(sanitizeSettings({ [PENDING_KEY]: String(migratedRev) }), PENDING_KEY),
    false,
  )

  const getSettingsRes = await fetch(`${baseUrl}/api/settings`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  const getSettingsJson = await getSettingsRes.json()
  assert.equal(getSettingsRes.status, 200)
  assert.equal(Object.prototype.hasOwnProperty.call(getSettingsJson, PENDING_KEY), false, 'GET /api/settings 不得泄露内部待确认键')

  const putSettingsRes = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ [PENDING_KEY]: '' }),
  })
  const putSettingsJson = await putSettingsRes.json()
  assert.equal(putSettingsRes.status, 403, 'PUT /api/settings 必须 403 拒收内部待确认键')
  assert.equal(putSettingsJson.code, 'FORBIDDEN')
  assert.ok(Array.isArray(putSettingsJson.keys) && putSettingsJson.keys.includes(PENDING_KEY))
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY)?.value,
    String(migratedRev),
    '内部待确认键不得被 PUT /api/settings 篡改',
  )

  // 4) 核心复现场景（LH15-R4-P1-1）：在客户端尚未携带 baseRevision 确认前，setItemRating() 更新评分并推进版本
  setItemRating(adminUser.id, 'track-rating-1', 5)
  const afterRating = getLibraryUserData(adminUser.id)
  assert.equal(afterRating.revision, migratedRev + 1, 'setItemRating 正常推进版本 +1')
  assert.equal(afterRating.playlists[0].id, 'pl-rating-keep')
  assert.equal(afterRating.ratings[0]?.id, 'track-rating-1')
  assert.equal(afterRating.ratings[0]?.rating, 5)
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY)?.value,
    String(migratedRev + 1),
    'setItemRating 推进版本时必须同步保留待确认标记，绝不可提前清除',
  )

  // 5) 再次无版本 PUT（试图清空歌单）-> 仍必须返 409 REVISION_CONFLICT，原歌单毫发无损
  const bareAfterRating = await putUserData({
    playlists: [],
  })
  assert.equal(bareAfterRating.status, 409, '评分推进版本后无版本 PUT 仍须被 409 拦截')
  assert.equal(bareAfterRating.json.code, 'REVISION_CONFLICT')
  assert.equal(bareAfterRating.json.serverRevision, migratedRev + 1)
  assert.equal(bareAfterRating.json.data.playlists[0].id, 'pl-rating-keep')
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-rating-keep', '原歌单不得被无版本 PUT 清空')

  // 6) 携带过期的旧迁移基线 migratedRev -> 仍返 409 并告知最新 serverRevision = migratedRev + 1
  const staleMigratedBase = await putUserData({
    playlists: [{ id: 'pl-stale-base', name: '旧基线写入', tracks: [] }],
    baseRevision: migratedRev,
  })
  assert.equal(staleMigratedBase.status, 409)
  assert.equal(staleMigratedBase.json.serverRevision, migratedRev + 1)

  // 7) 携带匹配的最新 baseRevision = migratedRev + 1 提交 -> 确认成功推进至 migratedRev + 2 并清除待确认标记
  const ackAfterRating = await putUserData({
    playlists: [{ id: 'pl-rating-acked', name: '显式确认后更新歌单', tracks: [] }],
    baseRevision: migratedRev + 1,
  })
  assert.equal(ackAfterRating.status, 200)
  assert.equal(ackAfterRating.json.revision, migratedRev + 2)
  assert.equal(ackAfterRating.json.data.playlists[0].id, 'pl-rating-acked')
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY),
    undefined,
    '乐观锁携匹配 baseRevision 写入成功后必须清除待确认标记',
  )
})

test('LH15-R5-P1-1: PUT /api/settings 全角色 403 拒写版本号，且底层版本号与待确认标记失步后仍持续 409 直至匹配最新 baseRevision 确认清标', async () => {
  const db = getDB()
  const REV_KEY = 'library.userDataRevision'
  const PENDING_KEY = 'library.userDataRevisionMigrationPending'
  const personalToken = createSession(personalUser.id).token

  // 0) 版本键不得留在通用用户设置写入白名单中
  assert.equal(USER_SETTING_KEYS.has(REV_KEY), false)
  assert.equal(isUserSettingKey(REV_KEY), false)

  // 1) 构造损坏版本行与既有歌单，并触发迁移进入待确认态
  setLibraryUserData(adminUser.id, {
    playlists: [{ id: 'pl-r5-keep', name: '失步保护期必须保留的歌单', tracks: [] }],
    revision: 12,
  })
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, 'corrupt-r5')
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(adminUser.id, REV_KEY)

  const migratedBare = await putUserData({ playlists: [] })
  assert.equal(migratedBare.status, 409)
  assert.equal(migratedBare.json.code, 'REVISION_CONFLICT')
  const migratedRev = migratedBare.json.serverRevision
  assert.ok(Number.isSafeInteger(migratedRev) && migratedRev > 0 && migratedRev < MAX_USER_DATA_REVISION)
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-r5-keep')
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY)?.value,
    String(migratedRev),
  )

  // 2) PUT /api/settings 尝试经通用设置篡改 library.userDataRevision：管理员与普通用户一律 403 FORBIDDEN，版本号与待确认标记不变
  for (const [roleLabel, token] of [['admin', adminToken], ['user', personalToken]]) {
    const tamperRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        [REV_KEY]: String(migratedRev + 99),
      }),
    })
    const tamperJson = await tamperRes.json()
    assert.equal(tamperRes.status, 403, `${roleLabel} 经 PUT /api/settings 直写版本号必须返回 403`)
    assert.equal(tamperJson.code, 'FORBIDDEN')
    assert.deepEqual(tamperJson.keys, [REV_KEY])
    assert.match(String(tamperJson.error || ''), /\/api\/library\/user-data/)
  }

  // 混合合法设置键与 library.userDataRevision 时也必须整请求 403 原子拒绝
  const mixedRes = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      'ui.theme': 'amber-light-should-not-write',
      [REV_KEY]: String(migratedRev + 100),
    }),
  })
  const mixedJson = await mixedRes.json()
  assert.equal(mixedRes.status, 403)
  assert.equal(mixedJson.code, 'FORBIDDEN')
  assert.deepEqual(mixedJson.keys, [REV_KEY])
  assert.notEqual(getUserSettings(adminUser.id)['ui.theme'], 'amber-light-should-not-write')
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, REV_KEY)?.value,
    String(migratedRev),
  )
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY)?.value,
    String(migratedRev),
  )

  // 3) 即使底层直接将 library.userDataRevision 改写为与待确认标记不同的合法版本号（人为制造数值失步），
  //    只要待确认标记行存在，无版本 PUT / 仅带 revision 的 PUT / 旧基线 PUT 仍必须 409 拦截
  const desyncedRev = migratedRev + 50
  db.prepare(`
    UPDATE user_settings SET value = ? WHERE user_id = ? AND key = ?
  `).run(String(desyncedRev), adminUser.id, REV_KEY)
  assert.notEqual(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY)?.value,
    String(desyncedRev),
    '前置断言：版本号与待确认标记已人为失步',
  )

  const bareAfterDesync = await putUserData({ playlists: [] })
  assert.equal(bareAfterDesync.status, 409, '版本号失步后无版本 PUT 仍须被 409 拦截')
  assert.equal(bareAfterDesync.json.code, 'REVISION_CONFLICT')
  assert.equal(bareAfterDesync.json.serverRevision, desyncedRev)
  assert.equal(bareAfterDesync.json.data.playlists[0].id, 'pl-r5-keep')
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-r5-keep')

  const revOnlyAfterDesync = await putUserData({ playlists: [], revision: desyncedRev + 1 })
  assert.equal(revOnlyAfterDesync.status, 409, '版本号失步后仅携带 revision（无 baseRevision）仍须被 409 拦截')
  assert.equal(revOnlyAfterDesync.json.code, 'REVISION_CONFLICT')
  assert.equal(revOnlyAfterDesync.json.serverRevision, desyncedRev)
  assert.equal(getLibraryUserData(adminUser.id).playlists[0].id, 'pl-r5-keep')

  const staleBaseAfterDesync = await putUserData({
    playlists: [{ id: 'pl-r5-stale', name: '旧基线写入', tracks: [] }],
    baseRevision: migratedRev,
  })
  assert.equal(staleBaseAfterDesync.status, 409)
  assert.equal(staleBaseAfterDesync.json.code, 'REVISION_CONFLICT')
  assert.equal(staleBaseAfterDesync.json.serverRevision, desyncedRev)

  // 4) 仅携带匹配当前最新版本的 baseRevision = desyncedRev 提交成功，推进版本并清除待确认标记
  const ackAfterDesync = await putUserData({
    playlists: [{ id: 'pl-r5-acked', name: '失步后携最新 baseRevision 确认成功', tracks: [] }],
    baseRevision: desyncedRev,
  })
  assert.equal(ackAfterDesync.status, 200)
  assert.equal(ackAfterDesync.json.revision, desyncedRev + 1)
  assert.equal(ackAfterDesync.json.data.playlists[0].id, 'pl-r5-acked')
  assert.equal(
    db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(adminUser.id, PENDING_KEY),
    undefined,
    '携带最新匹配 baseRevision 写入成功后必须清除待确认标记',
  )

  // 5) 标记清除后，常规无版本 PUT 恢复正常放行
  const normalBareAfterAck = await putUserData({
    playlists: [{ id: 'pl-r5-post-ack', name: '清标后正常写入', tracks: [] }],
  })
  assert.equal(normalBareAfterAck.status, 200)
  assert.equal(normalBareAfterAck.json.data.playlists[0].id, 'pl-r5-post-ack')
})
