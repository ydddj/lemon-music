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
const { getLibraryUserData, setLibraryUserData } = await import('./libraryUserData.js')
const { libraryRouter } = await import('../routes/library.js')
const { requireAuth } = await import('../middleware/auth.js')
const {
  readMeta,
  readMetaLite,
  writeMeta,
  captureFileIdentity,
} = await import('../meta.js')
const { parseId3v2RawFrames, validateWavStructure } = await import('./wavTag.js')
const { probeLocalFileQuality } = await import('./downloadExist.js')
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

// 启动最小 HTTP 服务测真实 PUT /api/library/user-data 路由
const app = express()
app.use(express.json({ limit: '4mb' }))
app.use('/api/library', requireAuth, libraryRouter)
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
