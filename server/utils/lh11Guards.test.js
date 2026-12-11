import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { initDB, getDB } from '../db.js'
import { createUser } from './auth.js'
import { setGlobalSettings } from './userSettings.js'
import { addMusicPath } from './filePaths.js'
import { setGlobalDefaultSourceIds } from './activeSources.js'
import { loadSource, unloadSource } from '../sourceManager.js'
import { bindOnlineMedia, unbindOnlineMedia } from '../plugin/onlineMediaRegistry.js'
import { parseFilename, isTruePlaceholderTitledTrack } from './filenameParse.js'
import { isM4aNativeCoverMime, buildM4aFfmpegArgs, writeM4aMeta } from './m4aTag.js'
import {
  normalizeFolderAlbumHint,
  artistHintTokensFromPath,
  isMatchArtistAcceptable,
  mergeMatchMetaFillMissing,
} from './pathAlbumHint.js'
import { matchByArtistTitle } from './tagMatch.js'
import {
  evaluateDownloadedAudioIdentity,
  verifyDownloadedAudioFile,
} from './downloadAudioVerify.js'
import {
  inspectUpgradeTagFilenameConflict,
  scanLossyLibraryTracks,
} from './libraryQualityUpgrade.js'
import { tagRouter } from '../routes/tag.js'
import { qualityUpgradeRouter } from '../routes/qualityUpgrade.js'
import { assertPublicHttpUrl } from './safeHttpUrl.js'
import {
  initDownloadQueue,
  shutdownDownloadQueue,
  enqueueDownloadTasks,
  setDownloadUrlValidatorForTest,
} from '../routes/download.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh11-test-'))
const configDir = path.join(tmpRoot, 'config')
const musicRoot = path.join(tmpRoot, 'music')
const prevConfigPath = process.env.CONFIG_PATH
process.env.CONFIG_PATH = configDir

let testUser
let mediaServer
let mediaBaseUrl = ''
let apiServer
let apiBaseUrl = ''
let tagSearchCalls = []
let tagSearchMock = {}

/** 构造带真实 ID3v2.3 标签（TIT2 / TPE1 / TALB）的合法 MP3，供 music-metadata 真实解析 */
function makeMp3WithId3({ title = '', artist = '', album = '', payloadBytes = 24576 } = {}) {
  const frames = []
  const pushTextFrame = (frameId, text) => {
    if (!text) return
    // encoding 0x03 = UTF-8
    const textBuf = Buffer.from(String(text), 'utf8')
    const body = Buffer.concat([Buffer.from([0x03]), textBuf])
    const header = Buffer.alloc(10)
    header.write(frameId, 0, 4, 'ascii')
    header.writeUInt32BE(body.length, 4)
    frames.push(header, body)
  }
  pushTextFrame('TIT2', title)
  pushTextFrame('TPE1', artist)
  pushTextFrame('TALB', album)

  const framesBuf = Buffer.concat(frames)
  const size = framesBuf.length
  const id3Header = Buffer.alloc(10)
  id3Header.write('ID3', 0, 'ascii')
  id3Header[3] = 3 // v2.3
  id3Header[4] = 0
  id3Header[5] = 0
  // synchsafe 28-bit integer
  id3Header[6] = (size >> 21) & 0x7f
  id3Header[7] = (size >> 14) & 0x7f
  id3Header[8] = (size >> 7) & 0x7f
  id3Header[9] = size & 0x7f

  const audio = Buffer.alloc(payloadBytes, 0x55)
  audio[0] = 0xff
  audio[1] = 0xfb
  audio[2] = 0x90
  audio[3] = 0x00
  return Buffer.concat([id3Header, framesBuf, audio])
}

const wrongSongMp3 = makeMp3WithId3({ title: '未知', artist: '容祖儿', album: 'Joey' })
const goodTaglessMp3 = makeMp3WithId3({})

async function waitFor(predicate, timeoutMs = 8000, intervalMs = 25) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function buildSourceScript(name, audioPath) {
  return `
    /*!
     * @name ${name}
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ action }) => {
      if (action === 'musicUrl') {
        return Promise.resolve('${mediaBaseUrl}${audioPath}')
      }
      return Promise.reject(new Error('unsupported'))
    })
    send(EVENT_NAMES.inited, {
      sources: {
        tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
      },
    })
  `
}

async function postJson(route, body) {
  const resp = await fetch(`${apiBaseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await resp.json()
  return { status: resp.status, body: json }
}

test.before(async () => {
  fs.mkdirSync(musicRoot, { recursive: true })
  initDB(configDir)
  testUser = createUser({ username: 'lh11_tester', password: 'password123', role: 'admin' })

  await new Promise((resolve) => {
    mediaServer = http.createServer((req, res) => {
      if (req.url.startsWith('/wrong-song.mp3')) {
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(wrongSongMp3.length),
          'Accept-Ranges': 'bytes',
        })
        res.end(wrongSongMp3)
        return
      }
      if (req.url.startsWith('/good-song.mp3')) {
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(goodTaglessMp3.length),
          'Accept-Ranges': 'bytes',
        })
        res.end(goodTaglessMp3)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    mediaServer.listen(0, '127.0.0.1', () => {
      mediaBaseUrl = `http://127.0.0.1:${mediaServer.address().port}`
      setDownloadUrlValidatorForTest(async (raw) => {
        if (String(raw || '').startsWith(`${mediaBaseUrl}/`)) return new URL(raw)
        return assertPublicHttpUrl(raw)
      })
      resolve()
    })
  })

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: testUser.id, username: testUser.username, role: 'admin' }
    next()
  })
  app.use('/api/tag', tagRouter)
  app.use('/api/library/quality-upgrade', qualityUpgradeRouter)
  await new Promise((resolve) => {
    apiServer = app.listen(0, '127.0.0.1', () => {
      apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`
      resolve()
    })
  })

  bindOnlineMedia({
    AVAILABLE_SOURCES: {
      tx: { name: 'QQ音乐', key: 'tx' },
      wy: { name: '网易云音乐', key: 'wy' },
    },
    searchMusic: async (keyword, platform) => {
      tagSearchCalls.push({ keyword, platform })
      for (const [needle, list] of Object.entries(tagSearchMock)) {
        if (keyword.includes(needle)) return { list, total: list.length }
      }
      return { list: [], total: 0 }
    },
    getLyric: async () => ({ lyric: '' }),
    fetchAlbum: async () => null,
  })
})

test.after(async () => {
  shutdownDownloadQueue()
  setDownloadUrlValidatorForTest(null)
  unloadSource()
  unbindOnlineMedia()
  if (apiServer) await new Promise((resolve) => apiServer.close(resolve))
  if (mediaServer) await new Promise((resolve) => mediaServer.close(resolve))
  if (prevConfigPath === undefined) delete process.env.CONFIG_PATH
  else process.env.CONFIG_PATH = prevConfigPath
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('HOST-LH11-004: parseFilename 优先按主横杠切分，保护多歌手 _ 与 A-Lin 连字符，无横杠再回退 _', () => {
  const p1 = parseFilename('TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a')
  assert.equal(p1.artist, 'TF _ ING张子墨')
  assert.equal(p1.title, '要怎样才能把你忘记 (Remix)')

  const p2 = parseFilename('刘凤瑶 _ 曾一鸣 _ 张玮 _ 李琦 _ 派克特 - 越界.m4a')
  assert.equal(p2.artist, '刘凤瑶 _ 曾一鸣 _ 张玮 _ 李琦 _ 派克特')
  assert.equal(p2.title, '越界')

  const p3 = parseFilename('A-Lin - 给我一个理由忘记.flac')
  assert.equal(p3.artist, 'A-Lin')
  assert.equal(p3.title, '给我一个理由忘记')

  const p4 = parseFilename('A-Lin-给我一个理由忘记.flac')
  assert.equal(p4.artist, 'A-Lin')
  assert.equal(p4.title, '给我一个理由忘记')

  const p5 = parseFilename('周杰伦 - 晴天 (粤语).mp3')
  assert.equal(p5.artist, '周杰伦')
  assert.equal(p5.title, '晴天 (粤语)')

  const p6 = parseFilename('周杰伦_晴天.mp3')
  assert.equal(p6.artist, '周杰伦')
  assert.equal(p6.title, '晴天')

  // 真歌名即为「未知 / Unknown」判定
  assert.equal(
    isTruePlaceholderTitledTrack({ fileName: '容祖儿 - 未知.flac', title: '未知', artist: '容祖儿' }),
    true,
  )
  assert.equal(
    isTruePlaceholderTitledTrack({ fileName: '姜没 - Unknown.flac', title: 'Unknown', artist: '姜没' }),
    true,
  )
  assert.equal(
    isTruePlaceholderTitledTrack({
      fileName: 'TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a',
      title: '未知',
      artist: '容祖儿',
    }),
    false,
  )
})

test('HOST-LH11-003: M4A 写标签对 WebP/GIF 封面转码 -c:v mjpeg，失败降级仅写文字标签', async () => {
  assert.equal(isM4aNativeCoverMime('image/jpeg'), true)
  assert.equal(isM4aNativeCoverMime('image/png'), true)
  assert.equal(isM4aNativeCoverMime('image/webp'), false)
  assert.equal(isM4aNativeCoverMime('image/gif'), false)

  const jpegArgs = buildM4aFfmpegArgs({
    inputPath: '/in.m4a',
    metaFile: '/meta.txt',
    outFile: '/out.m4a',
    coverFile: '/cover.jpg',
    coverMime: 'image/jpeg',
  })
  assert.ok(jpegArgs.includes('-c:a') && jpegArgs.includes('-c:v'))
  assert.equal(jpegArgs[jpegArgs.indexOf('-c:v') + 1], 'copy')

  const webpArgs = buildM4aFfmpegArgs({
    inputPath: '/in.m4a',
    metaFile: '/meta.txt',
    outFile: '/out.m4a',
    coverFile: '/cover.webp',
    coverMime: 'image/webp',
  })
  assert.equal(webpArgs[webpArgs.indexOf('-c:a') + 1], 'copy')
  assert.equal(webpArgs[webpArgs.indexOf('-c:v') + 1], 'mjpeg')
  assert.equal(webpArgs[webpArgs.indexOf('-pix_fmt') + 1], 'yuvj420p')
  assert.ok(webpArgs.includes('-q:v') && webpArgs.includes('-frames:v'))

  // 模拟 WebP 封面字节头（RIFF....WEBP）
  const webpBuf = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1')
  const sampleM4a = path.join(tmpRoot, 'sample.m4a')
  fs.writeFileSync(sampleM4a, Buffer.from('mock-m4a-audio-bytes'))

  // (A) WebP 转码成功
  const callsA = []
  await writeM4aMeta(
    sampleM4a,
    { title: '要怎样才能把你忘记 (Remix)', artist: 'TF / ING张子墨', pic: webpBuf },
    {
      ffmpegBin: '/mock/ffmpeg',
      decodePicInput: (p) => p,
      runFfmpegImpl: async (_bin, args) => {
        callsA.push(args)
        const out = args[args.length - 1]
        fs.writeFileSync(out, Buffer.from('transcoded-m4a-with-mjpeg'))
      },
    },
  )
  assert.equal(callsA.length, 1)
  assert.equal(callsA[0][callsA[0].indexOf('-c:v') + 1], 'mjpeg')
  assert.equal(callsA[0][callsA[0].indexOf('-pix_fmt') + 1], 'yuvj420p')
  assert.equal(fs.readFileSync(sampleM4a, 'utf8'), 'transcoded-m4a-with-mjpeg')

  // (B1) 封面嵌入失败时，优先以 clearPic: false（-map 0 -c copy）保留已有旧封面并写入文字标签
  const callsB1 = []
  await writeM4aMeta(
    sampleM4a,
    { title: '要怎样才能把你忘记 (Remix)', artist: 'TF / ING张子墨', pic: webpBuf },
    {
      ffmpegBin: '/mock/ffmpeg',
      decodePicInput: (p) => p,
      runFfmpegImpl: async (_bin, args) => {
        callsB1.push(args)
        if (callsB1.length === 1) {
          throw new Error('Could not find tag for codec webp')
        }
        const out = args[args.length - 1]
        fs.writeFileSync(out, Buffer.from('fallback-preserve-existing-cover-m4a'))
      },
    },
  )
  assert.equal(callsB1.length, 2)
  assert.equal(callsB1[1][callsB1[1].indexOf('-map') + 1], '0', 'first fallback must preserve existing streams/cover')
  assert.equal(callsB1[1][callsB1[1].indexOf('-c') + 1], 'copy')
  assert.equal(fs.readFileSync(sampleM4a, 'utf8'), 'fallback-preserve-existing-cover-m4a')

  // (B2) 若保留原流仍失败（如原文件含损坏视频轨），再二级降级 clearPic: true（仅保留音轨写文字标签）
  const callsB2 = []
  await writeM4aMeta(
    sampleM4a,
    { title: '要怎样才能把你忘记 (Remix)', artist: 'TF / ING张子墨', pic: webpBuf },
    {
      ffmpegBin: '/mock/ffmpeg',
      decodePicInput: (p) => p,
      runFfmpegImpl: async (_bin, args) => {
        callsB2.push(args)
        if (callsB2.length <= 2) {
          throw new Error('Could not find tag for codec webp')
        }
        const out = args[args.length - 1]
        fs.writeFileSync(out, Buffer.from('fallback-text-only-m4a'))
      },
    },
  )
  assert.equal(callsB2.length, 3)
  assert.equal(callsB2[1][callsB2[1].indexOf('-map') + 1], '0')
  assert.equal(callsB2[2][callsB2[2].indexOf('-map') + 1], '0:a', 'second fallback must strip broken video stream')
  assert.equal(callsB2[2].includes('-c:v'), false)
  assert.equal(callsB2[2][callsB2[2].indexOf('-c:a') + 1], 'copy')
  assert.equal(fs.readFileSync(sampleM4a, 'utf8'), 'fallback-text-only-m4a')
})

test('HOST-LH11-002: 批量补标拒搜纯占位词、排除单字母/群星目录击穿、fillMissingOnly 覆盖占位词且保护真歌', async () => {
  // 1) pathAlbumHint 排除单字母首字母目录、群星与占位目录
  assert.equal(normalizeFolderAlbumHint('Q'), '')
  assert.equal(normalizeFolderAlbumHint('#'), '')
  assert.equal(normalizeFolderAlbumHint('群星 (Various Artists)'), '')
  assert.equal(normalizeFolderAlbumHint('Various Artists'), '')
  assert.equal(normalizeFolderAlbumHint('Unknown Album'), '')
  assert.equal(normalizeFolderAlbumHint('未知专辑'), '')
  assert.deepEqual(
    artistHintTokensFromPath('/music/Q/群星 (Various Artists)/Unknown Album/song.m4a'),
    [],
  )
  assert.deepEqual(
    artistHintTokensFromPath('/music/R/容祖儿/EP/容祖儿 - 未知.flac'),
    ['EP', '容祖儿'],
  )

  // 2) 禁止单 ASCII 字符 token 触发 includes 放行
  assert.equal(
    isMatchArtistAcceptable('Queen', 'q', '/music/Q/周杰伦/晴天.mp3'),
    false,
  )
  assert.equal(
    isMatchArtistAcceptable('容祖儿', 'TF / ING张子墨', '/music/Q/群星 (Various Artists)/要怎样才能把你忘记/a.m4a'),
    false,
  )

  // 3) mergeMatchMetaFillMissing 将占位词视为空值，保留真实非占位字段
  const merged = mergeMatchMetaFillMissing(
    { title: '未知', artist: 'Unknown Artist', album: 'Unknown Album', year: '2024' },
    { title: '要怎样才能把你忘记', artist: 'TF / ING张子墨', album: '单曲', year: '2020' },
  )
  assert.equal(merged.title, '要怎样才能把你忘记')
  assert.equal(merged.artist, 'TF / ING张子墨')
  assert.equal(merged.album, '单曲')
  assert.equal(merged.year, '2024')

  // 真歌名《未知》在 preserveTitle: true 下不被带版本后缀的在线标题覆盖
  const mergedTrueSong = mergeMatchMetaFillMissing(
    { title: '未知', artist: '容祖儿', album: 'EP' },
    { title: '未知 (Live)', artist: '容祖儿', album: 'EP', genre: 'Cantopop' },
    { preserveTitle: true },
  )
  assert.equal(mergedTrueSong.title, '未知')
  assert.equal(mergedTrueSong.genre, 'Cantopop')

  // 4) matchByArtistTitle 拒绝无有效歌手的纯占位标题盲搜，且默认拒绝空标题裸歌手盲搜
  tagSearchCalls = []
  tagSearchMock = {
    未知: [{ id: 'wy_joey', name: '未知', singer: '容祖儿', album: 'EP', source: 'wy' }],
    容祖儿: [{ id: 'wy_joey_rand', name: '挥着翅膀的女孩', singer: '容祖儿', album: '我的骄傲', source: 'wy' }],
  }
  const blindEmpty = await matchByArtistTitle('', '未知', 'wy')
  assert.deepEqual(blindEmpty, [])
  const blindArtistOnly = await matchByArtistTitle('容祖儿', '', 'wy')
  assert.deepEqual(blindArtistOnly, [])
  assert.equal(tagSearchCalls.length, 0, 'must not send search request for pure placeholder title or empty title')

  // 有真实歌手的真歌「容祖儿 - 未知」允许搜索，但绝不发裸词 "未知"
  const trueSong = await matchByArtistTitle('容祖儿', '未知', 'wy')
  assert.equal(trueSong.length, 1)
  assert.equal(trueSong[0].singer, '容祖儿')
  assert.equal(tagSearchCalls.some((c) => c.keyword === '未知'), false, 'must never query bare placeholder keyword')

  // 5) HTTP POST /api/tag/match-batch：
  //    - 错标「未知 / 容祖儿 / Joey」自动丢弃错标、信文件名匹配正确曲目
  //    - 真歌「容祖儿 - 未知.flac」即使在线返回「未知 (Live)」，fillMissingOnly 下仍保留真歌名「未知」
  //    - 01.flac 配「未知 / 容祖儿」直接跳过盲搜（rewriteAll false/true 均零搜索请求）
  //    - 纯歌名无歌手文件名（无横杠）在占位标题下正确回退使用 parsedTitle
  tagSearchCalls = []
  tagSearchMock = {
    要怎样才能把你忘记: [
      { id: 'wy_real', name: '要怎样才能把你忘记 (Remix)', singer: 'TF / ING张子墨', album: '要怎样才能把你忘记 (Remix)', source: 'wy' },
    ],
    未知: [
      { id: 'wy_joey', name: '未知 (Live)', singer: '容祖儿', album: 'EP', source: 'wy' },
    ],
    晴天: [
      { id: 'wy_sunny', name: '晴天', singer: '周杰伦', album: '叶惠美', source: 'wy' },
    ],
    容祖儿: [
      { id: 'wy_joey_rand', name: '挥着翅膀的女孩', singer: '容祖儿', album: '我的骄傲', source: 'wy' },
    ],
  }
  const corruptPath = path.join(musicRoot, 'Q', '群星 (Various Artists)', '要怎样才能把你忘记 (remix)', 'TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a')
  const truePath = path.join(musicRoot, 'R', '容祖儿', 'EP', '容祖儿 - 未知.flac')
  const trackNumPath = path.join(musicRoot, 'R', '容祖儿', 'EP', '01.flac')
  const pureTitlePath = path.join(musicRoot, 'Z', '周杰伦', '叶惠美', '晴天.mp3')
  const resp = await postJson('/api/tag/match-batch', {
    source: 'wy',
    fillMissingOnly: true,
    rejectForeignArtist: true,
    files: [
      {
        filePath: corruptPath,
        fileName: path.basename(corruptPath),
        title: '未知',
        artist: '容祖儿',
        album: 'Joey',
      },
      {
        filePath: truePath,
        fileName: path.basename(truePath),
        title: '未知',
        artist: '容祖儿',
        album: 'EP',
      },
      {
        filePath: trackNumPath,
        fileName: path.basename(trackNumPath),
        title: '未知',
        artist: '容祖儿',
      },
      {
        filePath: pureTitlePath,
        fileName: path.basename(pureTitlePath),
        title: '未知',
        artist: '周杰伦',
      },
    ],
  })
  assert.equal(resp.status, 200)
  assert.equal(resp.body.ok, true)
  const [corruptRes, trueRes, trackNumRes, pureTitleRes] = resp.body.data
  assert.equal(corruptRes.ok, true)
  assert.equal(corruptRes.meta.title, '要怎样才能把你忘记 (Remix)')
  assert.equal(corruptRes.meta.artist, 'TF / ING张子墨')
  assert.equal(trueRes.ok, true)
  assert.equal(trueRes.meta.title, '未知', 'fillMissingOnly with preserveTitle must keep true title 未知 instead of 未知 (Live)')
  assert.equal(trueRes.meta.artist, '容祖儿')
  assert.equal(trackNumRes.ok, false)
  assert.equal(trackNumRes.error, '缺少有效歌名，已跳过盲搜')
  assert.equal(pureTitleRes.ok, true)
  assert.equal(pureTitleRes.meta.title, '晴天')
  assert.equal(pureTitleRes.meta.artist, '周杰伦')
  assert.equal(tagSearchCalls.some((c) => c.keyword === '容祖儿'), false, 'must never issue bare-artist search for 01.flac')

  // rewriteAll: true 下对 01.flac（title: 未知, artist: 容祖儿）同样跳过盲搜且零上游请求
  tagSearchCalls = []
  const respRewriteTrackNum = await postJson('/api/tag/match-batch', {
    source: 'wy',
    rewriteAll: true,
    files: [
      {
        filePath: trackNumPath,
        fileName: path.basename(trackNumPath),
        title: '未知',
        artist: '容祖儿',
      },
    ],
  })
  assert.equal(respRewriteTrackNum.status, 200)
  assert.equal(respRewriteTrackNum.body.data[0].ok, false)
  assert.equal(respRewriteTrackNum.body.data[0].error, '缺少有效歌名，已跳过盲搜')
  assert.equal(tagSearchCalls.length, 0)
})

test('HOST-LH11-001: 下载期错曲校验拦住「未知/容祖儿」与严重偏长，真实队列自动换源落盘并保护原文件', async () => {
  // 1) 纯函数全场景校验
  const incidentErr = evaluateDownloadedAudioIdentity({
    expectedTitle: '要怎样才能把你忘记 (Remix)',
    expectedArtist: 'TF / ING张子墨',
    expectedSec: 186,
    embeddedTitle: '未知',
    embeddedArtist: '容祖儿',
    actualSec: 218.73,
  })
  assert.equal(incidentErr?.code, 'WRONG_AUDIO')

  // 真歌「容祖儿 - 未知」放行
  assert.equal(
    evaluateDownloadedAudioIdentity({
      expectedTitle: '未知',
      expectedArtist: '容祖儿',
      expectedSec: 218,
      embeddedTitle: '未知',
      embeddedArtist: '容祖儿',
      actualSec: 218.67,
    }),
    null,
  )

  // 无原标签正常时长放行；无原标签严重偏长拦截；Live 版合理浮动放行
  assert.equal(
    evaluateDownloadedAudioIdentity({
      expectedTitle: '晴天',
      expectedArtist: '周杰伦',
      expectedSec: 269,
      embeddedTitle: '',
      embeddedArtist: '',
      actualSec: 271,
    }),
    null,
  )
  assert.equal(
    evaluateDownloadedAudioIdentity({
      expectedTitle: '晴天',
      expectedArtist: '周杰伦',
      expectedSec: 186,
      embeddedTitle: '',
      embeddedArtist: '',
      actualSec: 320,
    })?.code,
    'WRONG_AUDIO',
  )
  assert.equal(
    evaluateDownloadedAudioIdentity({
      expectedTitle: '晴天 (Live)',
      expectedArtist: '周杰伦',
      expectedSec: 240,
      embeddedTitle: '',
      embeddedArtist: '',
      actualSec: 310,
    }),
    null,
  )
  assert.equal(
    evaluateDownloadedAudioIdentity({
      expectedTitle: '稻香',
      expectedArtist: '周杰伦',
      expectedSec: 223,
      embeddedTitle: '稻香 (专辑版)',
      embeddedArtist: '周杰倫',
      actualSec: 224,
    }),
    null,
  )

  // 验证真实文件 parseFile 读取 ID3v2.3 标签并拦截
  const badTmp = path.join(tmpRoot, 'bad_embedded.mp3')
  fs.writeFileSync(badTmp, wrongSongMp3)
  const fileErr = await verifyDownloadedAudioFile(badTmp, {
    title: '要怎样才能把你忘记 (Remix)',
    artist: 'TF / ING张子墨',
    expectedSec: 186,
    actualSec: 218.73,
  })
  assert.equal(fileErr?.code, 'WRONG_AUDIO')

  // 2) 真实下载队列 E2E：src_bad 返回自带「未知/容祖儿」的错曲 → 自动跳过并切换 src_good 完成下载
  const db = getDB()
  const badScript = buildSourceScript('BadWrongSongSource', '/wrong-song.mp3')
  const goodScript = buildSourceScript('GoodCleanSource', '/good-song.mp3')
  const sourcesJson = JSON.stringify({
    tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
  })
  db.prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES ('src_lh11_bad', 'BadWrongSongSource', '', ?, 'tester', '1.0.0', '', ?)
  `).run(badScript, sourcesJson)
  db.prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES ('src_lh11_good', 'GoodCleanSource', '', ?, 'tester', '1.0.0', '', ?)
  `).run(goodScript, sourcesJson)

  setGlobalDefaultSourceIds(['src_lh11_bad', 'src_lh11_good'])
  await loadSource('src_lh11_bad', badScript)
  await loadSource('src_lh11_good', goodScript)

  setGlobalSettings({
    'download.savePath': musicRoot,
    'download.savePathGroupBy': 'none',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'false',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
    'paths.music': JSON.stringify([musicRoot]),
  })
  db.prepare('DELETE FROM download_tasks').run()
  initDownloadQueue({ deferPump: false })

  const enqSwitch = enqueueDownloadTasks(testUser.id, [{
    name: '要怎样才能把你忘记 (Remix)',
    singer: 'TF / ING张子墨',
    source: 'tx',
    quality: '320k',
    songId: '749607030',
    interval: '03:06',
    sourceApiId: 'src_lh11_bad',
  }])
  const switchTaskId = enqSwitch.added[0]
  await waitFor(() => {
    const r = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(switchTaskId)
    return r?.status === 'completed'
  }, 8000)
  const switchRow = db.prepare('SELECT status, file_path, meta FROM download_tasks WHERE id = ?').get(switchTaskId)
  assert.equal(switchRow.status, 'completed')
  assert.ok(switchRow.file_path && fs.existsSync(switchRow.file_path))
  const switchMeta = JSON.parse(switchRow.meta || '{}')
  assert.equal(switchMeta.sourceApiId, 'src_lh11_good', 'must skip bad source and finish with good source')

  // 3) 仅剩坏源且为音质升级 replacePath：拒绝保存错曲，原文件 100% 保持不动
  setGlobalDefaultSourceIds(['src_lh11_bad'])
  const origFile = path.join(musicRoot, 'TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a')
  fs.writeFileSync(origFile, 'ORIGINAL-SAFE-AUDIO')
  const enqFail = enqueueDownloadTasks(testUser.id, [{
    name: '要怎样才能把你忘记 (Remix)',
    singer: 'TF / ING张子墨',
    source: 'tx',
    quality: '320k',
    songId: '749607031',
    interval: '03:06',
    replacePath: origFile,
    qualityPolicy: 'none',
    types: [{ type: '320k' }],
  }])
  const failTaskId = enqFail.added[0]
  await waitFor(() => {
    const r = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(failTaskId)
    return r && r.status !== 'waiting' && r.status !== 'downloading'
  }, 8000)
  const failRow = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get(failTaskId)
  assert.notEqual(failRow.status, 'completed')
  assert.match(failRow.error || '', /错曲|冲突/)
  assert.equal(fs.readFileSync(origFile, 'utf8'), 'ORIGINAL-SAFE-AUDIO')
})

test('HOST-LH11-005: 音质升级 3 类漏网拦截 + 真歌放行 + 扫描前置错标标注 + /start 二次复验防旁路', async () => {
  // 1) 3 类漏网拦截 + 真歌保护
  // (a) 歌手为空/占位但歌名与文件名冲突
  const cA = inspectUpgradeTagFilenameConflict({
    filePath: '/music/A/杨千嬅 - 痛苦的诠释.m4a',
    title: '心淡',
    artist: 'Unknown Artist',
  })
  assert.equal(cA.blocked, true)
  assert.equal(cA.code, 'TAG_FILENAME_CONFLICT')

  // (b) 歌手一致但歌名严重冲突
  const cB = inspectUpgradeTagFilenameConflict({
    filePath: '/music/R/容祖儿/容祖儿 - 挥着翅膀的女孩.m4a',
    title: '心淡',
    artist: '容祖儿',
  })
  assert.equal(cB.blocked, true)
  assert.equal(cB.code, 'TAG_FILENAME_CONFLICT')

  // (c) 无横杠文件名但歌名与文件名主干严重不符（同时不误杀纯数字 ID 文件名）
  const cC = inspectUpgradeTagFilenameConflict({
    filePath: '/music/要怎样才能把你忘记 (Remix).m4a',
    title: '心淡',
    artist: '容祖儿',
  })
  assert.equal(cC.blocked, true)
  assert.equal(cC.code, 'TAG_FILENAME_CONFLICT')

  const okNumeric = inspectUpgradeTagFilenameConflict({
    filePath: '/music/749607030.m4a',
    title: '要怎样才能把你忘记',
    artist: 'TF / ING张子墨',
  })
  assert.equal(okNumeric.blocked, false)

  // UUID 文件名不被 splitExplicitDashPair 误切导致误拦
  const okUuid = inspectUpgradeTagFilenameConflict({
    filePath: '/music/550e8400-e29b-41d4-a716-446655440000.mp3',
    title: '晴天',
    artist: '周杰伦',
  })
  assert.equal(okUuid.blocked, false)

  // 真歌《未知》/《Unknown》与文件名一致时放行
  const okJoeyTrue = inspectUpgradeTagFilenameConflict({
    filePath: '/music/R/容祖儿/EP/容祖儿 - 未知.flac',
    title: '未知',
    artist: '容祖儿',
  })
  assert.equal(okJoeyTrue.blocked, false)
  assert.equal(okJoeyTrue.effectiveTitle, '未知')
  assert.equal(okJoeyTrue.effectiveArtist, '容祖儿')

  const okUnknownTrue = inspectUpgradeTagFilenameConflict({
    filePath: '/music/J/姜没/Unknown/姜没 - Unknown.flac',
    title: 'Unknown',
    artist: '姜没',
  })
  assert.equal(okUnknownTrue.blocked, false)

  // 本案错标「未知 / 容祖儿」在 TF _ ING张子墨 文件上仍严格拦截
  const badIncident = inspectUpgradeTagFilenameConflict({
    filePath: '/music/Q/群星 (Various Artists)/要怎样才能把你忘记 (remix)/TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a',
    title: '未知',
    artist: '容祖儿',
  })
  assert.equal(badIncident.blocked, true)

  // 2) scanLossyLibraryTracks 前置检测错标、标注 tagConflict 与 tagConflictCount，并将错标项置顶
  const db = getDB()
  db.prepare('DELETE FROM library_index').run()
  addMusicPath(musicRoot)
  setGlobalSettings({
    'download.savePath': musicRoot,
  })
  const badTrackPath = path.join(musicRoot, 'Q', '群星 (Various Artists)', 'TF _ ING张子墨 - 要怎样才能把你忘记 (Remix).m4a')
  const goodTrackPath = path.join(musicRoot, 'Z', '周杰伦', '叶惠美', '周杰伦 - 晴天.m4a')
  fs.mkdirSync(path.dirname(badTrackPath), { recursive: true })
  fs.mkdirSync(path.dirname(goodTrackPath), { recursive: true })
  fs.writeFileSync(badTrackPath, 'mock-bad')
  fs.writeFileSync(goodTrackPath, 'mock-good')

  const upsertIndex = db.prepare(`
    INSERT OR REPLACE INTO library_index (file_path, mtime, size, meta_json, scanned_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  upsertIndex.run(
    goodTrackPath,
    Date.now(),
    1000,
    JSON.stringify({
      filePath: goodTrackPath,
      fileName: path.basename(goodTrackPath),
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      format: 'm4a',
      bitrate: 192,
      size: 1000,
    }),
    Math.floor(Date.now() / 1000),
  )
  upsertIndex.run(
    badTrackPath,
    Date.now(),
    1000,
    JSON.stringify({
      filePath: badTrackPath,
      fileName: path.basename(badTrackPath),
      title: '未知',
      artist: '容祖儿',
      album: 'Joey',
      format: 'm4a',
      bitrate: 191,
      size: 1000,
    }),
    Math.floor(Date.now() / 1000),
  )

  const scan = scanLossyLibraryTracks(testUser.id, { preferredQuality: 'flac', formatFilter: 'lossy' })
  assert.equal(scan.candidateCount, 2)
  assert.equal(scan.tagConflictCount, 1)
  assert.equal(scan.candidates[0].filePath, badTrackPath, 'conflicted track should be surfaced first')
  assert.equal(scan.candidates[0].tagConflict, true)
  assert.equal(scan.candidates[0].tagConflictCode, 'TAG_FILENAME_CONFLICT')
  assert.ok(scan.candidates[0].filenameHint.includes('要怎样才能把你忘记'))
  assert.equal(scan.candidates[1].tagConflict, false)

  // 3) POST /api/library/quality-upgrade/start 二次复验防旁路
  setGlobalDefaultSourceIds(['src_lh11_good'])
  db.prepare('DELETE FROM playlist_download_jobs').run()
  initDownloadQueue({ deferPump: true, bootTimeoutMs: 5000 })

  // 3a) 直接绕过 /match 下发错标曲目 → 400 TAG_FILENAME_CONFLICT
  const startBlockedTag = await postJson('/api/library/quality-upgrade/start', {
    preferredQuality: 'flac',
    matched: [{
      filePath: badTrackPath,
      title: '未知',
      artist: '容祖儿',
      targetQuality: 'flac',
      source: 'tx',
      onlineItem: { name: '未知', singer: '容祖儿', source: 'tx', songmid: 'm_joey' },
    }],
  })
  assert.equal(startBlockedTag.status, 400)
  assert.equal(startBlockedTag.body.code, 'TAG_FILENAME_CONFLICT')
  assert.equal(startBlockedTag.body.skipped?.length, 1)

  // 3b) 直接绕过 /match 下发歌手不符候选（周杰伦 vs 龙地瓜）→ 400 ARTIST_MISMATCH
  const startBlockedArtist = await postJson('/api/library/quality-upgrade/start', {
    preferredQuality: 'flac',
    matched: [{
      filePath: goodTrackPath,
      title: '晴天',
      artist: '周杰伦',
      targetQuality: 'flac',
      source: 'tx',
      onlineItem: { name: '晴天', singer: '龙地瓜', source: 'tx', songmid: 'm_wrong' },
    }],
  })
  assert.equal(startBlockedArtist.status, 400)
  assert.equal(startBlockedArtist.body.code, 'ARTIST_MISMATCH')

  // 3c) 混合提交（1 合法 + 1 错标）→ 仅放行合法 1 首，skippedCount === 1
  const startMixed = await postJson('/api/library/quality-upgrade/start', {
    preferredQuality: 'flac',
    matched: [
      {
        filePath: badTrackPath,
        title: '未知',
        artist: '容祖儿',
        targetQuality: 'flac',
        source: 'tx',
        onlineItem: { name: '未知', singer: '容祖儿', source: 'tx', songmid: 'm_joey' },
      },
      {
        filePath: goodTrackPath,
        title: '晴天',
        artist: '周杰伦',
        targetQuality: 'flac',
        source: 'tx',
        onlineItem: { name: '晴天', singer: '周杰伦', source: 'tx', songmid: 'm_jay' },
      },
    ],
  })
  assert.equal(startMixed.status, 200)
  assert.equal(startMixed.body.ok, true)
  assert.equal(startMixed.body.matchedCount, 1)
  assert.equal(startMixed.body.skippedCount, 1)
  assert.equal(startMixed.body.skipped[0].code, 'TAG_FILENAME_CONFLICT')

  // 3d) 未入索引文件伪造客户端 row.fileName 企图绕过真歌判定 → 仍按 path.basename(filePath) 拦截
  const unindexedPath = path.join(musicRoot, 'Q', '群星 (Various Artists)', 'TF _ ING张子墨 - 未入索引错标.m4a')
  fs.writeFileSync(unindexedPath, 'mock-unindexed')
  const startSpoofFileName = await postJson('/api/library/quality-upgrade/start', {
    preferredQuality: 'flac',
    matched: [{
      filePath: unindexedPath,
      fileName: '容祖儿 - 未知.m4a',
      title: '未知',
      artist: '容祖儿',
      targetQuality: 'flac',
      source: 'tx',
      onlineItem: { name: '未知', singer: '容祖儿', source: 'tx', songmid: 'm_joey' },
    }],
  })
  assert.equal(startSpoofFileName.status, 400)
  assert.equal(startSpoofFileName.body.code, 'TAG_FILENAME_CONFLICT')
})
