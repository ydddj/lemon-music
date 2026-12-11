import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { initDB, getDB } from '../db.js'
import { createUser } from './auth.js'
import { setGlobalSettings } from './userSettings.js'
import { setGlobalDefaultSourceIds } from './activeSources.js'
import { loadSource, unloadSource } from '../sourceManager.js'
import { bindOnlineMedia, unbindOnlineMedia } from '../plugin/onlineMediaRegistry.js'
import {
  inspectUpgradeTagFilenameConflict,
  isArtistConsistentForUpgrade,
  matchQualityUpgradeTracks,
  buildUpgradeDownloadTasks,
} from './libraryQualityUpgrade.js'
import {
  trackNameArtistScore,
  findCrossPlatformMatch,
  findNextCrossPlatformMatch,
} from './crossPlatformMatch.js'
import {
  isPathInPlaceholderDir,
  resolveUpgradeReplaceTarget,
  cleanupEmptyPlaceholderDirs,
} from './downloadPath.js'
import { allocateCoexistFilePath } from './downloadExist.js'
import { continuePlaylistDownloadJob } from './playlistDownloadJob.js'
import { assertPublicHttpUrl } from './safeHttpUrl.js'
import {
  initDownloadQueue,
  shutdownDownloadQueue,
  enqueueDownloadTasks,
  setDownloadUrlValidatorForTest,
} from '../routes/download.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh09-test-'))
const configDir = path.join(tmpRoot, 'config')
const musicRoot = path.join(tmpRoot, 'music')
const outsideDir = path.join(tmpRoot, 'outside')
const prevConfigPath = process.env.CONFIG_PATH
process.env.CONFIG_PATH = configDir

let testUser
let searchCalls = []
let mockSearchResults = {}
let mockPlatformSearchResults = {}
let mediaServer
let mediaBaseUrl = ''
let lyricBarrierCount = 0
let lyricBarrierRelease = null
let lyricBarrierPromise = null

function makeFakeMp3Payload(totalBytes = 32768) {
  const buf = Buffer.alloc(totalBytes, 0x55)
  buf.write('ID3', 0, 'ascii')
  buf[3] = 3
  buf[10] = 0xff
  buf[11] = 0xfb
  buf[12] = 0x90
  buf[13] = 0x00
  return buf
}

const fakeMp3 = makeFakeMp3Payload(32768)

async function waitFor(predicate, timeoutMs = 8000, intervalMs = 25) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function buildMockSourceScript(baseUrl) {
  return `
    /*!
     * @name MockUpgradeSource
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ source, action, info }) => {
      if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
      const sid = String(info?.musicInfo?.songId || info?.musicInfo?.songmid || '')
      if (source === 'tx' && sid.startsWith('fail_tx_')) {
        return Promise.reject(new Error('HTTP 404 tx unavailable'))
      }
      return Promise.resolve('${baseUrl}/audio/' + source + '/' + (sid || 'mock') + '.mp3')
    })
    send(EVENT_NAMES.inited, {
      sources: {
        tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
        wy: { name: '网易云音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
      },
    })
  `
}

test.before(async () => {
  fs.mkdirSync(musicRoot, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  initDB(configDir)
  testUser = createUser({ username: 'lh09_tester', password: 'password123', role: 'admin' })

  await new Promise((resolve) => {
    mediaServer = http.createServer((req, res) => {
      if (req.url.startsWith('/audio/')) {
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(fakeMp3.length),
          'Accept-Ranges': 'bytes',
        })
        res.end(fakeMp3)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    mediaServer.listen(0, '127.0.0.1', () => {
      const addr = mediaServer.address()
      mediaBaseUrl = `http://127.0.0.1:${addr.port}`
      setDownloadUrlValidatorForTest(async (raw) => {
        if (String(raw || '').startsWith(`${mediaBaseUrl}/`)) return new URL(raw)
        return assertPublicHttpUrl(raw)
      })
      resolve()
    })
  })

  const script = buildMockSourceScript(mediaBaseUrl)
  const sourcesJson = JSON.stringify({
    tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
    wy: { name: '网易云音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
  })
  getDB().prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES ('src_lh09', 'MockUpgradeSource', '', ?, 'tester', '1.0.0', '', ?)
  `).run(script, sourcesJson)
  setGlobalDefaultSourceIds(['src_lh09'])
  await loadSource('src_lh09', script)

  bindOnlineMedia({
    AVAILABLE_SOURCES: {
      tx: { name: 'QQ音乐', key: 'tx' },
      wy: { name: '网易云音乐', key: 'wy' },
    },
    getLyric: async () => {
      if (lyricBarrierPromise) {
        lyricBarrierCount += 1
        if (lyricBarrierCount >= 2 && lyricBarrierRelease) {
          lyricBarrierRelease()
        }
        await lyricBarrierPromise
      }
      return { lyric: '[00:00.00]mock lyric' }
    },
    searchMusic: async (keyword, platform, page, limit, opts = {}) => {
      searchCalls.push({ keyword, platform, allowedSourceIds: opts?.allowedSourceIds || null })
      const byPlat = mockPlatformSearchResults[platform]
      if (byPlat) {
        for (const [needle, list] of Object.entries(byPlat)) {
          if (keyword.includes(needle)) return { list, total: list.length }
        }
        return { list: [], total: 0 }
      }
      for (const [needle, list] of Object.entries(mockSearchResults)) {
        if (keyword.includes(needle)) return { list, total: list.length }
      }
      return { list: [], total: 0 }
    },
  })
})

test.after(async () => {
  shutdownDownloadQueue()
  setDownloadUrlValidatorForTest(null)
  unloadSource()
  unbindOnlineMedia()
  if (mediaServer) {
    await new Promise((resolve) => mediaServer.close(resolve))
  }
  if (prevConfigPath === undefined) delete process.env.CONFIG_PATH
  else process.env.CONFIG_PATH = prevConfigPath
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('LH-09 #1: inspectUpgradeTagFilenameConflict 拦截占位标题与显式「歌手 - 歌名」双冲突，放行合理差异', () => {
  // 1) 真实事故：标签 title="未知"、artist="容祖儿"，文件名 "杨千嬅 - 痛苦的诠释.m4a"
  const c1 = inspectUpgradeTagFilenameConflict({
    filePath: '/music/R/容祖儿/EP/杨千嬅 - 痛苦的诠释.m4a',
    title: '未知',
    artist: '容祖儿',
  })
  assert.equal(c1.blocked, true)
  assert.equal(c1.code, 'TAG_FILENAME_CONFLICT')
  assert.match(c1.reason, /占位词.*疑似错标/)

  // 2) 真实事故：多歌手下划线分隔 + 占位标题 "未知"
  const c2 = inspectUpgradeTagFilenameConflict({
    filePath: '/music/R/容祖儿/EP/刘凤瑶 _ 曾一鸣 _ 张玮 _ 李琦 _ 派克特 - 越界.m4a',
    title: '未知',
    artist: '容祖儿',
  })
  assert.equal(c2.blocked, true)
  assert.equal(c2.code, 'TAG_FILENAME_CONFLICT')

  // 3) 英文/音轨号占位标题：Unknown / Unknown Title / Track 03
  for (const placeholderTitle of ['Unknown', 'Unknown Title', 'Track 03', '未知曲目']) {
    const res = inspectUpgradeTagFilenameConflict({
      filePath: '/music/A/歌手/专辑/周杰伦 - 晴天.m4a',
      title: placeholderTitle,
      artist: '周杰伦',
    })
    assert.equal(res.blocked, true, `should block placeholder title: ${placeholderTitle}`)
  }

  // 4) 非占位标签与显式「歌手 - 歌名」同时严重冲突（歌手与歌名均不匹配）
  const c4 = inspectUpgradeTagFilenameConflict({
    filePath: '/music/R/容祖儿/EP/杨千嬅 - 痛苦的诠释.m4a',
    title: '心淡',
    artist: '容祖儿',
  })
  assert.equal(c4.blocked, true)
  assert.equal(c4.code, 'TAG_FILENAME_CONFLICT')
  assert.match(c4.reason, /冲突.*疑似错标/)

  // 5) 倒序「歌名 - 歌手」不误伤
  const okSwap = inspectUpgradeTagFilenameConflict({
    filePath: '/music/Z/周杰伦/叶惠美/晴天 - 周杰伦.mp3',
    title: '晴天',
    artist: '周杰伦',
  })
  assert.equal(okSwap.blocked, false)
  assert.equal(okSwap.effectiveTitle, '晴天')
  assert.equal(okSwap.effectiveArtist, '周杰伦')

  // 6) 简繁体、标点与常见括号后缀差异不误伤
  const okVariant = inspectUpgradeTagFilenameConflict({
    filePath: '/music/Z/周杰伦/魔杰座/周杰倫 - 稻香 (Live版).m4a',
    title: '稻香',
    artist: '周杰伦',
  })
  assert.equal(okVariant.blocked, false)

  // 7) 多歌手下划线与斜杠分隔不误伤
  const okMultiArtist = inspectUpgradeTagFilenameConflict({
    filePath: '/music/L/刘凤瑶/单曲/刘凤瑶 _ 曾一鸣 _ 张玮 _ 李琦 _ 派克特 - 越界.m4a',
    title: '越界',
    artist: '刘凤瑶 / 曾一鸣',
  })
  assert.equal(okMultiArtist.blocked, false)

  // 8) 序号前缀文件名（01 - 晴天.mp3）不误伤
  const okTrackIndex = inspectUpgradeTagFilenameConflict({
    filePath: '/music/Z/周杰伦/叶惠美/01 - 晴天.mp3',
    title: '晴天',
    artist: '周杰伦',
  })
  assert.equal(okTrackIndex.blocked, false)

  // 9) 标签标题正常且与文件名一致、但标签歌手为 Unknown Artist：放行并清洗/采用文件名真实歌手
  const okPlaceholderArtist = inspectUpgradeTagFilenameConflict({
    filePath: '/music/U/Unknown Artist/Unknown Album/陈珊妮 - 点绛唇.m4a',
    title: '点绛唇',
    artist: 'Unknown Artist',
  })
  assert.equal(okPlaceholderArtist.blocked, false)
  assert.equal(okPlaceholderArtist.effectiveTitle, '点绛唇')
  assert.equal(okPlaceholderArtist.effectiveArtist, '陈珊妮')
})

test('LH-09 #2: 候选歌手一致性护栏拦截同名翻唱/无关歌手（屁悦 vs 龙地瓜），并正确命中同歌手候选', async () => {
  // 单元测试：isArtistConsistentForUpgrade
  assert.equal(isArtistConsistentForUpgrade('屁悦', '龙地瓜'), false)
  assert.equal(isArtistConsistentForUpgrade('屁悦', '屁悦'), true)
  assert.equal(isArtistConsistentForUpgrade('周杰伦', '周杰倫'), true)
  assert.equal(isArtistConsistentForUpgrade('周杰伦', '周杰伦 (Jay Chou)'), true)
  assert.equal(isArtistConsistentForUpgrade('庄心妍;祁隆', '庄心妍 / 祁隆'), true)
  assert.equal(isArtistConsistentForUpgrade('周杰伦', '翻唱周杰伦的网络歌手合集'), false)

  // trackNameArtistScore(requireArtistMatch: true) 拒绝无关歌手
  assert.equal(
    trackNameArtistScore(
      { name: '孤独本是常态（伤感版）', singer: '龙地瓜' },
      '孤独本是常态',
      '屁悦',
      { requireArtistMatch: true },
    ),
    0,
  )
  assert.ok(
    trackNameArtistScore(
      { name: '孤独本是常态', singer: '屁悦' },
      '孤独本是常态',
      '屁悦',
      { requireArtistMatch: true },
    ) >= 140,
  )

  // 场景 A：在线搜索仅返回「龙地瓜 - 孤独本是常态（伤感版）」→ matchQualityUpgradeTracks 必须拦截归入 unmatched
  searchCalls = []
  mockSearchResults = {
    孤独本是常态: [
      {
        id: 'tx_wrong_1',
        songmid: 'tx_wrong_1',
        name: '孤独本是常态（伤感版）',
        singer: '龙地瓜',
        album: '伤感翻唱',
        source: 'tx',
        types: [{ type: 'flac' }],
      },
    ],
  }

  const resBlocked = await matchQualityUpgradeTracks({
    tracks: [
      {
        filePath: path.join(musicRoot, 'P/屁悦/我忘了你/屁悦 - 孤独本是常态.m4a'),
        title: '孤独本是常态',
        artist: '屁悦',
        localQuality: '320k',
      },
      {
        filePath: path.join(musicRoot, 'R/容祖儿/EP/杨千嬅 - 痛苦的诠释.m4a'),
        title: '未知',
        artist: '容祖儿',
        localQuality: '320k',
      },
    ],
    preferredQuality: 'flac',
    userId: testUser.id,
  })
  assert.equal(resBlocked.matched.length, 0)
  assert.equal(resBlocked.unmatched.length, 2)

  const pyRow = resBlocked.unmatched.find((u) => u.title === '孤独本是常态')
  assert.equal(pyRow?.code, 'ARTIST_MISMATCH')
  assert.match(pyRow?.reason || '', /歌手.*不一致.*防串歌/)

  const joeyRow = resBlocked.unmatched.find((u) => u.title === '未知')
  assert.equal(joeyRow?.code, 'TAG_FILENAME_CONFLICT')
  // 确认被前置拦截的错标文件根本没有发出在线搜索请求
  assert.equal(searchCalls.some((c) => c.keyword.includes('未知')), false)

  // 场景 B：搜索结果同时包含「龙地瓜」排在第 1 位与「屁悦」排在第 2 位 → 自动跳过龙地瓜，精准命中屁悦
  mockSearchResults = {
    孤独本是常态: [
      {
        id: 'tx_wrong_1',
        songmid: 'tx_wrong_1',
        name: '孤独本是常态（伤感版）',
        singer: '龙地瓜',
        album: '伤感翻唱',
        source: 'tx',
        types: [{ type: 'flac' }],
      },
      {
        id: 'tx_right_1',
        songmid: 'tx_right_1',
        name: '孤独本是常态',
        singer: '屁悦',
        album: '我忘了你',
        source: 'tx',
        types: [{ type: 'flac' }],
      },
    ],
  }
  const resMatched = await matchQualityUpgradeTracks({
    tracks: [
      {
        filePath: path.join(musicRoot, 'P/屁悦/我忘了你/屁悦 - 孤独本是常态.m4a'),
        title: '孤独本是常态',
        artist: '屁悦',
        localQuality: '320k',
      },
    ],
    preferredQuality: 'flac',
    userId: testUser.id,
  })
  assert.equal(resMatched.matched.length, 1)
  assert.equal(resMatched.matched[0].onlineItem.singer, '屁悦')
  assert.equal(resMatched.matched[0].onlineItem.songmid, 'tx_right_1')

  // buildUpgradeDownloadTasks 不透传占位歌手/专辑
  const tasks = buildUpgradeDownloadTasks([
    {
      filePath: path.join(musicRoot, 'U/Unknown Artist/Unknown Album/陈珊妮 - 点绛唇.m4a'),
      title: '点绛唇',
      artist: 'Unknown Artist',
      targetQuality: 'flac',
      source: 'tx',
      onlineItem: { name: '点绛唇', singer: '陈珊妮', album: 'Unknown Album', source: 'tx', songmid: 'm1' },
    },
  ])
  assert.equal(tasks[0].singer, '陈珊妮')
  assert.equal(tasks[0].album, '')

  // findCrossPlatformMatch 显式传 diagnostics 记录不匹配次数
  const diag = { artistMismatchCount: 0 }
  mockSearchResults = {
    孤独本是常态: [
      { id: 'x', name: '孤独本是常态', singer: '龙地瓜', source: 'tx', types: [{ type: 'flac' }] },
    ],
  }
  const noHit = await findCrossPlatformMatch({
    name: '孤独本是常态',
    artist: '屁悦',
    platform: 'tx',
    requireArtistMatch: true,
    diagnostics: diag,
  })
  assert.equal(noHit, null)
  assert.ok(diag.artistMismatchCount >= 1)
})

test('LH-09 #3: 占位目录升级自动归位（剥离音质升级目录、防覆盖、防符号链接越界、安全清理空占位目录）', () => {
  const placeholderFile = path.join(musicRoot, 'U', 'Unknown Artist', 'Unknown Album', '陈珊妮 - 点绛唇.m4a')
  fs.mkdirSync(path.dirname(placeholderFile), { recursive: true })
  fs.writeFileSync(placeholderFile, 'mock-m4a-data')

  const check = isPathInPlaceholderDir(placeholderFile, [musicRoot])
  assert.equal(check.inPlaceholder, true)
  assert.equal(check.mediaRoot, path.resolve(musicRoot))
  assert.deepEqual(check.matchedSegments, ['Unknown Artist', 'Unknown Album'])

  // 1) 开启 initial-artist-album 且已有真实歌手+专辑 → 归位至 C/陈珊妮/拜金小姐 2005/（绝不含「音质升级」）
  const relocated = resolveUpgradeReplaceTarget({
    replacePath: placeholderFile,
    task: {
      name: '点绛唇',
      singer: '陈珊妮',
      album: '拜金小姐 2005',
      listName: '音质升级',
    },
    meta: { replacePath: placeholderFile, listName: '音质升级' },
    settings: { 'download.savePathGroupBy': 'initial-artist-album' },
    ext: '.flac',
    savePath: musicRoot,
    musicPaths: [musicRoot],
  })
  assert.equal(relocated.relocated, true)
  assert.equal(
    relocated.filePath,
    path.join(musicRoot, 'C', '陈珊妮', '拜金小姐 2005', '陈珊妮 - 点绛唇.flac'),
  )
  assert.equal(relocated.filePath.includes('音质升级'), false)

  // 2) 未开启分组（none）→ 保持原地替换不移动
  const noGroup = resolveUpgradeReplaceTarget({
    replacePath: placeholderFile,
    task: { name: '点绛唇', singer: '陈珊妮', album: '拜金小姐 2005', listName: '音质升级' },
    settings: { 'download.savePathGroupBy': 'none' },
    ext: '.flac',
    savePath: musicRoot,
    musicPaths: [musicRoot],
  })
  assert.equal(noGroup.relocated, false)
  assert.equal(noGroup.filePath, path.join(path.dirname(placeholderFile), '陈珊妮 - 点绛唇.flac'))

  // 3) 非占位正常目录 → 保持原地替换不移动
  const normalFile = path.join(musicRoot, 'Z', '周杰伦', '叶惠美', '周杰伦 - 晴天.m4a')
  const stayNormal = resolveUpgradeReplaceTarget({
    replacePath: normalFile,
    task: { name: '晴天', singer: '周杰伦', album: '叶惠美', listName: '音质升级' },
    settings: { 'download.savePathGroupBy': 'initial-artist-album' },
    ext: '.flac',
    savePath: musicRoot,
    musicPaths: [musicRoot],
  })
  assert.equal(stayNormal.relocated, false)
  assert.equal(stayNormal.filePath, path.join(musicRoot, 'Z', '周杰伦', '叶惠美', '周杰伦 - 晴天.flac'))

  // 4) 中文占位目录（未知歌手 / 未知专辑）同样自动归位
  const zhPlaceholder = path.join(musicRoot, '未知歌手', '未知专辑', '林俊杰 - 江南.m4a')
  const zhRelocated = resolveUpgradeReplaceTarget({
    replacePath: zhPlaceholder,
    task: { name: '江南', singer: '林俊杰', album: '第二天堂', listName: '音质升级' },
    settings: { 'download.savePathGroupBy': 'initial-artist-album' },
    ext: '.flac',
    savePath: musicRoot,
    musicPaths: [musicRoot],
  })
  assert.equal(zhRelocated.relocated, true)
  assert.equal(zhRelocated.filePath, path.join(musicRoot, 'L', '林俊杰', '第二天堂', '林俊杰 - 江南.flac'))

  // 5) 防覆盖保护：若目标目录已存在同名文件，allocateCoexistFilePath 生成并存路径不覆盖原文件
  fs.mkdirSync(path.dirname(relocated.filePath), { recursive: true })
  fs.writeFileSync(relocated.filePath, 'existing-different-duration-track')
  const safePath = allocateCoexistFilePath(relocated.filePath, 'flac')
  assert.notEqual(safePath, relocated.filePath)
  assert.equal(fs.readFileSync(relocated.filePath, 'utf8'), 'existing-different-duration-track')

  // 6) 符号链接越界保护：若目标首字母目录指向曲库外目录，拒绝归位
  const evilInitial = path.join(musicRoot, 'X')
  fs.symlinkSync(outsideDir, evilInitial)
  const symlinkBlocked = resolveUpgradeReplaceTarget({
    replacePath: placeholderFile,
    task: { name: '星晴', singer: '徐佳莹', album: '测试专辑' },
    settings: { 'download.savePathGroupBy': 'initial-artist-album' },
    ext: '.flac',
    savePath: musicRoot,
    musicPaths: [musicRoot],
  })
  assert.equal(symlinkBlocked.relocated, false)
  fs.unlinkSync(evilInitial)

  // 7) 空占位目录清理：移除旧文件后，逐级清理空占位目录且不越界删除兄弟目录或 musicRoot
  const siblingDir = path.join(musicRoot, 'U', 'U2')
  fs.mkdirSync(siblingDir, { recursive: true })
  fs.writeFileSync(path.join(siblingDir, 'keep.flac'), 'keep')

  fs.unlinkSync(placeholderFile)
  const removedWithSibling = cleanupEmptyPlaceholderDirs(path.dirname(placeholderFile), musicRoot)
  assert.equal(removedWithSibling.length, 2) // Unknown Album + Unknown Artist
  assert.equal(fs.existsSync(path.join(musicRoot, 'U', 'Unknown Artist')), false)
  assert.equal(fs.existsSync(path.join(musicRoot, 'U')), true)
  assert.equal(fs.existsSync(path.join(siblingDir, 'keep.flac')), true)

  // 再清空 U2 后，U 也可被安全清理，但绝不删除 musicRoot 本身
  fs.unlinkSync(path.join(siblingDir, 'keep.flac'))
  const removedToRoot = cleanupEmptyPlaceholderDirs(siblingDir, musicRoot)
  assert.equal(removedToRoot.length, 2) // U2 + U
  assert.equal(fs.existsSync(path.join(musicRoot, 'U')), false)
  assert.equal(fs.existsSync(musicRoot), true)

  // 符号链接占位目录绝不误删
  const linkHolder = path.join(musicRoot, 'Unknown')
  fs.symlinkSync(outsideDir, linkHolder)
  const removedLink = cleanupEmptyPlaceholderDirs(linkHolder, musicRoot)
  assert.equal(removedLink.length, 0)
  assert.equal(fs.existsSync(outsideDir), true)
  fs.unlinkSync(linkHolder)
})

test('LH-09 #4 (HOST-LH09-001 & P2): 下载期跨平台补源强制歌手一致防串歌 + matched 保留提取歌手 + 队列未就绪防误改状态', async () => {
  const db = getDB()

  // P2-3b: 下载队列尚未初始化时 continuePlaylistDownloadJob 前置抛错且不篡改 paused 状态
  db.exec(`
    CREATE TABLE IF NOT EXISTS playlist_download_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      playlist_id TEXT DEFAULT '',
      playlist_name TEXT DEFAULT '',
      batch_size INTEGER NOT NULL DEFAULT 10,
      interval_hours REAL NOT NULL DEFAULT 24,
      cursor INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      next_run_at INTEGER NOT NULL DEFAULT 0,
      save_list_folder INTEGER NOT NULL DEFAULT 0,
      preferred_quality TEXT DEFAULT '',
      strategy TEXT DEFAULT 'cascade',
      floor_quality TEXT DEFAULT '',
      tasks_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.prepare(`
    INSERT OR REPLACE INTO playlist_download_jobs
      (id, user_id, playlist_name, cursor, total, status, tasks_json, created_at, updated_at)
    VALUES ('pldl_not_ready', ?, '测试歌单', 0, 1, 'paused', '[{"name":"晴天"}]', 1, 1)
  `).run(testUser.id)
  assert.throws(
    () => continuePlaylistDownloadJob(testUser.id, 'pldl_not_ready'),
    /下载队列未就绪/,
  )
  const jobAfter = db.prepare("SELECT status FROM playlist_download_jobs WHERE id = 'pldl_not_ready'").get()
  assert.equal(jobAfter.status, 'paused')

  // P2-3a: 标签歌手为 Unknown Artist 但文件名含真实歌手、且 onlineItem.singer 为空时，matched 保留文件名提取的真实歌手
  mockPlatformSearchResults = {}
  mockSearchResults = {
    点绛唇: [
      { id: 'tx_c1', songmid: 'tx_c1', name: '点绛唇', singer: '陈珊妮', source: 'tx', types: [{ type: 'flac' }] },
    ],
  }
  const matchRes = await matchQualityUpgradeTracks({
    tracks: [
      {
        filePath: path.join(musicRoot, 'U/Unknown Artist/Unknown Album/陈珊妮 - 点绛唇.m4a'),
        title: '点绛唇',
        artist: 'Unknown Artist',
        localQuality: '320k',
      },
    ],
    preferredQuality: 'flac',
    userId: testUser.id,
  })
  assert.equal(matchRes.matched.length, 1)
  assert.equal(matchRes.matched[0].artist, '陈珊妮')

  // HOST-LH09-001 (A): findNextCrossPlatformMatch 透传 requireArtistMatch 与 allowedSourceIds
  searchCalls = []
  mockPlatformSearchResults = {
    wy: {
      孤独本是常态: [
        { id: 'wy_wrong', songmid: 'wy_wrong', name: '孤独本是常态（伤感版）', singer: '龙地瓜', source: 'wy', types: [{ type: '320k' }] },
      ],
    },
  }
  const blockedCross = await findNextCrossPlatformMatch({
    name: '孤独本是常态',
    singer: '屁悦',
    userId: testUser.id,
    excludePlatforms: ['tx'],
    sourceId: 'src_lh09',
    requireArtistMatch: true,
  })
  assert.equal(blockedCross, null)
  assert.ok(searchCalls.some((c) => c.platform === 'wy' && Array.isArray(c.allowedSourceIds) && c.allowedSourceIds.includes('src_lh09')))

  // HOST-LH09-001 (B): 真实下载链路音质升级：tx 失败切 wy，若 wy 仅返回「龙地瓜」必须拦截绝不覆盖原文件
  setGlobalSettings({
    'download.savePath': musicRoot,
    'download.savePathGroupBy': 'initial-artist-album',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'false',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'true',
    'download.maxConcurrent': '2',
    'paths.music': JSON.stringify([musicRoot]),
  })
  db.prepare('DELETE FROM download_tasks').run()
  initDownloadQueue({ deferPump: false })

  const origFile1 = path.join(musicRoot, 'P', '屁悦', '我忘了你', '屁悦 - 孤独本是常态.mp3')
  fs.mkdirSync(path.dirname(origFile1), { recursive: true })
  fs.writeFileSync(origFile1, 'ORIGINAL-PIYUE-TRACK-DATA')

  const enqBlocked = enqueueDownloadTasks(testUser.id, [
    {
      name: '孤独本是常态',
      singer: '屁悦',
      album: '我忘了你',
      source: 'tx',
      quality: '320k',
      songId: 'fail_tx_1',
      replacePath: origFile1,
      qualityPolicy: 'none',
      types: [{ type: '320k' }],
    },
  ])
  const taskBlockedId = enqBlocked.added[0]
  await waitFor(() => {
    const r = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(taskBlockedId)
    return r && r.status !== 'waiting' && r.status !== 'downloading'
  }, 6000)
  const taskBlockedRow = db.prepare('SELECT status, source FROM download_tasks WHERE id = ?').get(taskBlockedId)
  assert.notEqual(taskBlockedRow.status, 'completed', 'unrelated artist cover must not complete upgrade')
  assert.equal(taskBlockedRow.source, 'tx', 'must not switch platform to unrelated artist')
  assert.equal(fs.readFileSync(origFile1, 'utf8'), 'ORIGINAL-PIYUE-TRACK-DATA', 'original file must remain untouched')

  // HOST-LH09-001 (C): 当 wy 返回同歌手「屁悦」时，允许跨平台补源成功升级
  mockPlatformSearchResults = {
    wy: {
      孤独本是常态: [
        { id: 'wy_wrong', songmid: 'wy_wrong', name: '孤独本是常态（伤感版）', singer: '龙地瓜', source: 'wy', types: [{ type: '320k' }] },
        { id: 'wy_right', songmid: 'wy_right', name: '孤独本是常态', singer: '屁悦', album: '我忘了你', source: 'wy', types: [{ type: '320k' }] },
      ],
    },
  }
  const origFile2 = path.join(musicRoot, 'P', '屁悦', '我忘了你', '屁悦 - 孤独本是常态2.mp3')
  fs.writeFileSync(origFile2, 'ORIGINAL-PIYUE-TRACK-2')
  const enqOk = enqueueDownloadTasks(testUser.id, [
    {
      name: '孤独本是常态',
      singer: '屁悦',
      album: '我忘了你',
      source: 'tx',
      quality: '320k',
      songId: 'fail_tx_2',
      replacePath: origFile2,
      qualityPolicy: 'none',
      types: [{ type: '320k' }],
    },
  ])
  const taskOkId = enqOk.added[0]
  await waitFor(() => {
    const r = db.prepare('SELECT status FROM download_tasks WHERE id = ?').get(taskOkId)
    return r?.status === 'completed'
  }, 6000)
  const taskOkRow = db.prepare('SELECT status, source, file_path FROM download_tasks WHERE id = ?').get(taskOkId)
  assert.equal(taskOkRow.status, 'completed')
  assert.equal(taskOkRow.source, 'wy')
  assert.ok(taskOkRow.file_path && fs.existsSync(taskOkRow.file_path))
  assert.ok(fs.statSync(taskOkRow.file_path).size >= fakeMp3.length)
})

test('LH-09 #5 (P2 TOCTOU): 两条并发占位目录归位指向同一目标文件名，写标签期间同步防覆盖校验保护互不覆盖', async () => {
  const db = getDB()
  db.prepare('DELETE FROM download_tasks').run()
  mockPlatformSearchResults = {}

  // 使用 2-party barrier 确保两条并发任务同时卡在 await writeMetaIfNeeded() 内部，100% 复现发布前 TOCTOU 窗口
  lyricBarrierCount = 0
  lyricBarrierPromise = new Promise((resolve) => {
    lyricBarrierRelease = resolve
  })

  setGlobalSettings({
    'download.savePath': musicRoot,
    'download.savePathGroupBy': 'initial-artist-album',
    'download.isEmbedPic': 'false',
    'download.isEmbedLyric': 'true',
    'download.isDownloadLrc': 'false',
    'download.isUseOtherSource': 'false',
    'download.maxConcurrent': '2',
    'paths.music': JSON.stringify([musicRoot]),
  })
  initDownloadQueue({ deferPump: false })

  const ph1 = path.join(musicRoot, 'U', 'Unknown Artist', 'Unknown Album', '陈珊妮 - 点绛唇.m4a')
  const ph2 = path.join(musicRoot, 'U', 'Unknown', '未知专辑', '陈珊妮 - 点绛唇.m4a')
  fs.mkdirSync(path.dirname(ph1), { recursive: true })
  fs.mkdirSync(path.dirname(ph2), { recursive: true })
  fs.writeFileSync(ph1, 'placeholder-src-1')
  fs.writeFileSync(ph2, 'placeholder-src-2')

  // 确保规范目标目录初始为空
  const targetDir = path.join(musicRoot, 'C', '陈珊妮', '并发归位测试专辑')
  fs.rmSync(targetDir, { recursive: true, force: true })

  const enq = enqueueDownloadTasks(testUser.id, [
    {
      name: '点绛唇',
      singer: '陈珊妮',
      album: '并发归位测试专辑',
      source: 'tx',
      quality: '320k',
      songId: 'ok_toctou_1',
      replacePath: ph1,
      listName: '音质升级',
    },
    {
      name: '点绛唇',
      singer: '陈珊妮',
      album: '并发归位测试专辑',
      source: 'tx',
      quality: '320k',
      songId: 'ok_toctou_2',
      replacePath: ph2,
      listName: '音质升级',
    },
  ])
  assert.equal(enq.added.length, 2)

  await waitFor(() => {
    const done = db.prepare("SELECT COUNT(*) AS c FROM download_tasks WHERE status = 'completed'").get().c
    return done === 2
  }, 8000)
  lyricBarrierPromise = null
  lyricBarrierRelease = null

  assert.equal(lyricBarrierCount, 2, 'both concurrent tasks must have reached writeMetaIfNeeded barrier')
  const rows = db.prepare('SELECT id, file_path FROM download_tasks ORDER BY id').all()
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].file_path, rows[1].file_path, 'concurrent placeholder relocations must not overwrite each other')
  assert.equal(fs.existsSync(rows[0].file_path), true)
  assert.equal(fs.existsSync(rows[1].file_path), true)
  assert.equal(fs.existsSync(ph1), false)
  assert.equal(fs.existsSync(ph2), false)
})
