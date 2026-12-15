import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { initDB, getDB } from '../db.js'
import { createUser, createSession, findUserById } from './auth.js'
import { getDisplaySources } from './displaySources.js'
import { getEnabledPlatforms, isPlatformEnabled } from './enabledPlatforms.js'
import {
  ACTIVE_SOURCE_KEY,
  SOURCE_POLICY_KEY,
  getGlobalActiveSourceIds,
  setGlobalDefaultSourceIds,
  getUserSourcePolicy,
  isUserSourceDisabled,
  getStoredActiveSourceIds,
  getUserSourceAccessSummary,
  saveActiveSourceIds,
  addActiveSourceId,
  removeActiveSourceId,
  resetUserActiveSourcesToDefault,
  setUserSourcePolicy,
  removeActiveSourceIdFromAllUsers,
  getUnionActiveSourceIds,
  isSourceActiveForAnyUser,
  listUserIdsUsingSource,
  migrateGlobalActiveSourcesToUsers,
} from './activeSources.js'
import { getActiveSourceIds, unloadSource } from '../sourceManager.js'
import { registerCapabilities, unregisterPlugin } from '../plugin/capabilityRegistry.js'
import { bindOnlineMedia, unbindOnlineMedia } from '../plugin/onlineMediaRegistry.js'
import { requireAuth } from '../middleware/auth.js'
import { sourceRouter } from '../routes/source.js'
import { authRouter } from '../routes/auth.js'
import { settingsRouter } from '../routes/settings.js'
import { playRouter, createPlayProxyHandler, rememberAllowedNonOnlineProxyUrl } from '../routes/play.js'
import { searchRouter } from '../routes/search.js'
import { discoverRouter } from '../routes/discover.js'
import { playlistRouter } from '../routes/playlist.js'
import { albumRouter } from '../routes/album.js'
import {
  downloadRouter,
  resolveDownloadUrl,
  streamToFile,
  abortUserDownloadsForSourceDisabled,
  runDownloadTaskForTest,
  setDownloadUrlValidatorForTest,
} from '../routes/download.js'
import { albumSyncRouter } from '../routes/albumSync.js'
import { qualityUpgradeRouter } from '../routes/qualityUpgrade.js'
import { pluginsRouter } from '../routes/plugins.js'
import { backupRouter } from '../routes/backup.js'
import { radioRouter } from '../routes/radio.js'
import { subsonicRouter } from '../routes/subsonic.js'
import { getPluginBootstrap } from '../plugin/pluginStore.js'
import { fetchTrackLyric, fetchTrackCover } from './trackMeta.js'
import { ensureRadioTables } from './radioStore.js'
import { upsertRadioBrowserStations } from './radioBrowserIndex.js'
import { ensurePodcastTables } from './podcastStore.js'
import { onlineMvIdOf } from './subsonicIds.js'
import {
  searchOnlineMvs,
  listOnlineMvs,
  getOnlineMvDetail,
  coverArtForOnlineMv,
  streamOnlineMv,
} from './subsonicMv.js'
import {
  searchOnlineCatalog,
  searchOnlinePlaylists,
  getOnlineAlbumDetail,
  getOnlinePlaylistDetail,
} from './subsonicOnline.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-source-policy-b-test-'))
const configDir = path.join(tmpRoot, 'config')

let server
let baseUrl = ''
let adminUser
let adminToken = ''
let memberA
let memberAToken = ''
let memberB
let memberBToken = ''

function buildMockSourceScript(name, prefix) {
  return `
    /*!
     * @name ${name}
     * @version 1.0.0
     */
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ action, info }) => {
      if (action === 'musicUrl') {
        return Promise.resolve('https://cdn.example.com/${prefix}/' + info.musicInfo.songId + '.mp3')
      }
      return Promise.reject(new Error('unsupported'))
    })
    send(EVENT_NAMES.inited, {
      sources: {
        tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
        wy: { name: '网易云', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
      },
    })
  `
}

function seedUserApi(id, name, prefix) {
  getDB().prepare(`
    INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
    VALUES (?, ?, '', ?, 'tester', '1.0.0', '', '{}')
  `).run(id, name, buildMockSourceScript(name, prefix))
}

async function reqJson(method, reqPath, token, body = undefined) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, headers: res.headers, json }
}

test.before(async () => {
  initDB(configDir)
  adminUser = createUser({ username: 'sp_admin', password: 'password123', role: 'admin' })
  adminToken = createSession(adminUser.id).token
  memberA = createUser({ username: 'sp_member_a', password: 'password123', role: 'user' })
  memberAToken = createSession(memberA.id).token
  memberB = createUser({ username: 'sp_member_b', password: 'password123', role: 'user' })
  memberBToken = createSession(memberB.id).token

  seedUserApi('src_one', 'SourceOne', 'one')
  seedUserApi('src_two', 'SourceTwo', 'two')
  seedUserApi('src_three', 'SourceThree', 'three')

  bindOnlineMedia({
    AVAILABLE_SOURCES: {
      tx: { name: 'QQ音乐', key: 'tx' },
      wy: { name: '网易云音乐', key: 'wy' },
    },
    searchMusic: async () => ({ list: [], total: 0 }),
    searchAlbums: async () => ({ list: [], total: 0 }),
    searchPlaylists: async () => ({ list: [], total: 0 }),
    fetchToplists: async () => [],
    fetchRecommendPlaylists: async () => ({ list: [], total: 0 }),
    fetchPlaylist: async () => ({ info: { name: 'P' }, list: [] }),
    fetchAlbum: async () => ({ info: { name: 'A' }, list: [] }),
  })
  registerCapabilities('test.sp.online', {
    apiVersion: 1,
    capabilities: {
      playUrlResolve: {},
      onlineSearch: {},
      discover: {},
      onlineDownload: {},
      sourceManage: {},
      onlineSubsonic: {},
      podcast: {},
    },
  })

  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/source', requireAuth, sourceRouter)
  app.use('/api/settings', requireAuth, settingsRouter)
  app.use('/api/play', requireAuth, playRouter)
  app.use('/api/search', requireAuth, searchRouter)
  app.use('/api/discover', requireAuth, discoverRouter)
  app.use('/api/playlist', requireAuth, playlistRouter)
  app.use('/api/album', requireAuth, albumRouter)
  app.use('/api/download', requireAuth, downloadRouter)
  app.use('/api/library/album-sync', requireAuth, albumSyncRouter)
  app.use('/api/library/quality-upgrade', requireAuth, qualityUpgradeRouter)
  app.use('/api/plugins', requireAuth, pluginsRouter)
  app.use('/api/backup', requireAuth, backupRouter)
  app.use('/api/radio', requireAuth, radioRouter)
  app.use('/rest', subsonicRouter)

  await new Promise((resolve) => {
    server = http.createServer(app)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
})

test.after(async () => {
  unloadSource()
  unregisterPlugin('test.sp.online')
  unbindOnlineMedia()
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('Plan B #1: default 策略严格只读不写死 []，管理员改全局默认全员立即生效', () => {
  const db = getDB()
  db.prepare('DELETE FROM user_settings WHERE user_id IN (?, ?) AND key IN (?, ?)')
    .run(memberA.id, memberB.id, ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)
  setGlobalDefaultSourceIds([])

  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), [])
  const rowAfterEmptyRead = db.prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(memberA.id, ACTIVE_SOURCE_KEY)
  assert.equal(rowAfterEmptyRead, undefined)

  // 管理员设置全员默认激活源后，所有 default 用户立即动态生效
  setGlobalDefaultSourceIds(['src_one', 'src_two'])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_two'])
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), ['src_one', 'src_two'])
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.equal(getUserSourceAccessSummary(memberA.id).isFollowingDefault, true)

  // 管理员通过 add/remove/save 直接维护全员默认，全员立即同步
  addActiveSourceId('src_three')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_two', 'src_three'])
  removeActiveSourceId('src_one')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_two', 'src_three'])
  assert.equal(listUserIdsUsingSource('src_two').includes(memberA.id), true)
  assert.equal(listUserIdsUsingSource('src_one').length, 0)
})

test('Plan B #2: 历史 custom 存量数据平滑回落 default，disabled 严格 fail-closed 且排除并集', () => {
  const db = getDB()
  setGlobalDefaultSourceIds(['src_one'])

  // 模拟存量数据库残留：memberA 有历史 source.policy = 'custom' + 个人 source.active = ['src_three']
  const upsert = db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `)
  upsert.run(memberA.id, SOURCE_POLICY_KEY, 'custom')
  upsert.run(memberA.id, ACTIVE_SOURCE_KEY, JSON.stringify(['src_three']))

  // 运行时与读取摘要一律平滑回落按 default 处理，跟随全员默认 ['src_one']，不报错、不丢失账号
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])
  const summaryA = getUserSourceAccessSummary(memberA.id)
  assert.equal(summaryA.sourcePolicy, 'default')
  assert.equal(summaryA.isFollowingDefault, true)
  assert.deepEqual(summaryA.customSourceIds, [])
  assert.deepEqual(summaryA.effectiveSourceIds, ['src_one'])

  // 并集仅包含全局默认 ['src_one']，不再把历史 custom 的 src_three 纳入加载并集
  assert.deepEqual(getUnionActiveSourceIds(), ['src_one'])
  assert.equal(isSourceActiveForAnyUser('src_three'), false)

  // setUserSourcePolicy 仅接受 default / disabled，传 custom 直接拒绝
  assert.throws(
    () => setUserSourcePolicy(memberA.id, 'custom'),
    (err) => err?.code === 'INVALID_SOURCE_POLICY',
  )

  // memberB 设为 disabled → 严格返回 []，即使人为写入遗留 source.active 也绝不生效
  setUserSourcePolicy(memberB.id, 'disabled')
  upsert.run(memberB.id, ACTIVE_SOURCE_KEY, JSON.stringify(['src_one']))
  assert.equal(getUserSourcePolicy(memberB.id), 'disabled')
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), [])
  assert.equal(listUserIdsUsingSource('src_one').includes(memberB.id), false)

  // removeActiveSourceIdFromAllUsers 同时移除全局默认与残留用户表中的指定源
  saveActiveSourceIds(['src_one', 'src_two'])
  removeActiveSourceIdFromAllUsers('src_two')
  assert.deepEqual(getGlobalActiveSourceIds(), ['src_one'])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), [])
})

test('Plan B #3: 历史升级平滑迁移：管理员非空源升为全局默认、旧版写死 [] 恢复、历史自定义用户平滑回落 default 且不覆写清空', () => {
  const db = getDB()
  db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(ACTIVE_SOURCE_KEY, 'source.defaultInitialized')
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(ACTIVE_SOURCE_KEY, '[]')
  db.prepare('DELETE FROM user_settings WHERE key IN (?, ?)').run(ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)

  const ins = db.prepare('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)')
  ins.run(adminUser.id, ACTIVE_SOURCE_KEY, JSON.stringify(['src_one', 'src_two']))
  ins.run(memberA.id, ACTIVE_SOURCE_KEY, '[]')
  ins.run(memberB.id, ACTIVE_SOURCE_KEY, JSON.stringify(['src_three']))

  migrateGlobalActiveSourcesToUsers()

  // 1) 全局默认已从管理员非空激活源平滑初始化
  assert.deepEqual(getGlobalActiveSourceIds(), ['src_one', 'src_two'])
  // 2) 被旧版写死 [] 的 memberA 恢复跟随全局默认
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_two'])
  // 3) 历史有个人 source.active 的 memberB 也平滑回落为 default（不写 custom），跟随全员默认
  assert.equal(getUserSourcePolicy(memberB.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), ['src_one', 'src_two'])
  const rawPolicyB = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
    .get(memberB.id, SOURCE_POLICY_KEY)
  assert.notEqual(rawPolicyB?.value, 'custom')

  // 4) 若管理员后续显式清空全员默认，再次重启迁移绝不重新覆写回非空
  setGlobalDefaultSourceIds([])
  migrateGlobalActiveSourcesToUsers()
  assert.deepEqual(getGlobalActiveSourceIds(), [])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), [])
})

test('Plan B #4: HTTP 路由权限收口：普通用户禁止改音源与切 custom，管理员切换全局默认全员立即生效', async () => {
  unloadSource()
  setGlobalDefaultSourceIds([])
  resetUserActiveSourcesToDefault(adminUser.id)
  resetUserActiveSourcesToDefault(memberA.id)
  resetUserActiveSourcesToDefault(memberB.id)

  // 1) 普通用户调用所有音源写接口一律 403 fail-closed
  const nonAdminDefaultPut = await reqJson('PUT', '/api/source/default-active', memberAToken, { ids: ['src_one'] })
  assert.equal(nonAdminDefaultPut.status, 403)

  const nonAdminAct = await reqJson('POST', '/api/source/activate/src_one', memberAToken)
  assert.equal(nonAdminAct.status, 403)

  const nonAdminDeact = await reqJson('POST', '/api/source/deactivate/src_one', memberAToken)
  assert.equal(nonAdminDeact.status, 403)

  const nonAdminDeactAll = await reqJson('POST', '/api/source/deactivate', memberAToken)
  assert.equal(nonAdminDeactAll.status, 403)

  const nonAdminBatchAct = await reqJson('POST', '/api/source/batch/activate', memberAToken, { ids: ['src_one'] })
  assert.equal(nonAdminBatchAct.status, 403)

  const nonAdminBatchDeact = await reqJson('POST', '/api/source/batch/deactivate', memberAToken, { ids: ['src_one'] })
  assert.equal(nonAdminBatchDeact.status, 403)

  const nonAdminReset = await reqJson('POST', '/api/source/reset-default', memberAToken)
  assert.equal(nonAdminReset.status, 403)

  // 2) 管理员传不存在的音源 ID 返回 400 SOURCE_NOT_FOUND
  const missingDefault = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_nonexistent'] })
  assert.equal(missingDefault.status, 400)
  assert.equal(missingDefault.json?.code, 'SOURCE_NOT_FOUND')

  // 3) 管理员激活 src_one → 直接写入全员默认并加载沙箱，普通用户立即可见
  const adminAct = await reqJson('POST', '/api/source/activate/src_one', adminToken)
  assert.equal(adminAct.status, 200)
  assert.equal(adminAct.json.sourcePolicy, 'default')
  assert.deepEqual(adminAct.json.activeIds, ['src_one'])
  assert.deepEqual(adminAct.json.globalDefaultIds, ['src_one'])
  assert.equal(getActiveSourceIds().includes('src_one'), true)

  const memberActive1 = await reqJson('GET', '/api/source/active', memberAToken)
  assert.equal(memberActive1.status, 200)
  assert.equal(memberActive1.json.sourcePolicy, 'default')
  assert.equal(memberActive1.json.isFollowingDefault, true)
  assert.deepEqual(memberActive1.json.ids, ['src_one'])

  // GET /api/source/list 保持返回数组兼容，且不含 script 源码
  const listArr = await reqJson('GET', '/api/source/list', memberAToken)
  assert.equal(listArr.status, 200)
  assert.equal(Array.isArray(listArr.json), true)
  assert.equal(listArr.headers.get('x-lemon-source-policy'), 'default')
  const oneInList = listArr.json.find((x) => x.id === 'src_one')
  assert.equal(oneInList?.active, true)
  assert.equal(oneInList?.isGlobalDefault, true)
  assert.equal('script' in oneInList, false)

  // 4) 管理员通过 PUT /api/source/default-active 切换全局默认 → 自动卸载旧源、加载新源，全员同步
  const setDef2 = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_two', 'src_three'] })
  assert.equal(setDef2.status, 200)
  assert.deepEqual(setDef2.json.ids, ['src_two', 'src_three'])
  assert.equal(getActiveSourceIds().includes('src_one'), false)
  assert.equal(getActiveSourceIds().includes('src_two'), true)
  assert.equal(getActiveSourceIds().includes('src_three'), true)

  const memberActive2 = await reqJson('GET', '/api/source/active', memberAToken)
  assert.deepEqual(memberActive2.json.ids, ['src_two', 'src_three'])

  // 5) 账号策略接口彻底拒绝 custom 与仅传 sourceIds，并禁止将管理员设为 disabled
  const badCustomPut = await reqJson('PUT', `/api/auth/users/${memberB.id}/source-policy`, adminToken, {
    sourcePolicy: 'custom',
    sourceIds: ['src_two'],
  })
  assert.equal(badCustomPut.status, 400)
  assert.equal(badCustomPut.json?.code, 'INVALID_SOURCE_POLICY')

  const badIdsOnlyPut = await reqJson('PUT', `/api/auth/users/${memberB.id}/source-policy`, adminToken, {
    sourceIds: ['src_two'],
  })
  assert.equal(badIdsOnlyPut.status, 400)
  assert.equal(badIdsOnlyPut.json?.code, 'INVALID_SOURCE_POLICY')

  const badCreateCustom = await reqJson('POST', '/api/auth/users', adminToken, {
    username: 'sp_bad_custom_user',
    password: 'password123',
    role: 'user',
    sourcePolicy: 'custom',
    sourceIds: ['src_two'],
  })
  assert.equal(badCreateCustom.status, 400)
  assert.equal(badCreateCustom.json?.code, 'INVALID_SOURCE_POLICY')

  const badPatchCustom = await reqJson('PATCH', `/api/auth/users/${memberB.id}`, adminToken, {
    sourcePolicy: 'custom',
  })
  assert.equal(badPatchCustom.status, 400)
  assert.equal(badPatchCustom.json?.code, 'INVALID_SOURCE_POLICY')

  const disableAdmin = await reqJson('PUT', `/api/auth/users/${adminUser.id}/source-policy`, adminToken, {
    sourcePolicy: 'disabled',
  })
  assert.equal(disableAdmin.status, 400)
  assert.equal(disableAdmin.json?.code, 'ADMIN_SOURCE_DISABLE_FORBIDDEN')

  // 普通用户不能调用 /api/auth/users/:id/source-policy
  const memberSelfPolicy = await reqJson('PUT', `/api/auth/users/${memberA.id}/source-policy`, memberAToken, {
    sourcePolicy: 'disabled',
  })
  assert.equal(memberSelfPolicy.status, 403)

  // 6) 创建用户支持 default / disabled；用户列表正确归一化存量 custom 为 default
  const createdDisabled = await reqJson('POST', '/api/auth/users', adminToken, {
    username: 'sp_created_disabled',
    password: 'password123',
    role: 'user',
    sourcePolicy: 'disabled',
  })
  assert.equal(createdDisabled.status, 200)
  assert.equal(createdDisabled.json.user.sourcePolicy, 'disabled')
  assert.equal(createdDisabled.json.user.activeSourceCount, 0)

  // 人为给 memberA 写入存量 custom 脏记录，GET /api/auth/users 必须平滑展示为 default
  getDB().prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(memberA.id, SOURCE_POLICY_KEY, 'custom')
  const usersList = await reqJson('GET', '/api/auth/users', adminToken)
  assert.equal(usersList.status, 200)
  const listedA = usersList.json.users.find((u) => u.id === memberA.id)
  assert.equal(listedA.sourcePolicy, 'default')
  assert.equal(listedA.activeSourceCount, 2)
  assert.deepEqual(listedA.customSourceIds, [])
})

test('Plan B #5: disabled 账号全链路 fail-closed（展示/平台/搜索/发现/歌单/专辑/播放/下载/音源请求/Subsonic/插件能力查询）', async () => {
  const setDef = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  assert.equal(setDef.status, 200)
  resetUserActiveSourcesToDefault(memberA.id)

  const patchDisable = await reqJson('PATCH', `/api/auth/users/${memberB.id}`, adminToken, {
    sourcePolicy: 'disabled',
  })
  assert.equal(patchDisable.status, 200)
  assert.equal(patchDisable.json.user.sourcePolicy, 'disabled')
  assert.equal(patchDisable.json.user.activeSourceCount, 0)

  // 1) 工具层：getDisplaySources / getEnabledPlatforms / isPlatformEnabled 一致阻断
  assert.ok(getDisplaySources(memberA.id).tx)
  assert.deepEqual(getDisplaySources(memberB.id), {})
  assert.deepEqual(getEnabledPlatforms(memberB.id), [])
  assert.equal(isPlatformEnabled(memberB.id, 'tx'), false)
  assert.equal(isPlatformEnabled(memberB.id, 'local'), true)

  // 2) source 列表/状态/写/请求接口
  const activeDisabled = await reqJson('GET', '/api/source/active', memberBToken)
  assert.equal(activeDisabled.status, 200)
  assert.equal(activeDisabled.json.sourcePolicy, 'disabled')
  assert.deepEqual(activeDisabled.json.ids, [])
  assert.deepEqual(activeDisabled.json.globalDefaultIds, [])

  const sourceReqBlocked = await reqJson('POST', '/api/source/request', memberBToken, {
    source: 'tx',
    action: 'musicUrl',
    info: { musicInfo: { songId: '1' } },
  })
  assert.equal(sourceReqBlocked.status, 403)
  assert.equal(sourceReqBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const disAct = await reqJson('POST', '/api/source/activate/src_one', memberBToken)
  assert.equal(disAct.status, 403)
  assert.equal(disAct.json?.code, 'SOURCE_POLICY_DISABLED')

  // 3) 搜索/发现/歌单/专辑路由全部 fail-closed
  const searchSourcesDisabled = await reqJson('GET', '/api/search/sources', memberBToken)
  assert.equal(searchSourcesDisabled.status, 200)
  assert.deepEqual(searchSourcesDisabled.json?.sources, {})

  const playlistSourcesDisabled = await reqJson('GET', '/api/playlist/sources', memberBToken)
  assert.equal(playlistSourcesDisabled.status, 200)
  assert.deepEqual(playlistSourcesDisabled.json?.sources, {})

  const searchBlocked = await reqJson('GET', '/api/search?keyword=%E6%99%B4%E5%A4%A9&source=tx', memberBToken)
  assert.equal(searchBlocked.status, 403)
  assert.equal(searchBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const discoverBlocked = await reqJson('GET', '/api/discover/toplists?source=tx', memberBToken)
  assert.equal(discoverBlocked.status, 403)
  assert.equal(discoverBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const playlistBlocked = await reqJson('GET', '/api/playlist/recommend?source=tx', memberBToken)
  assert.equal(playlistBlocked.status, 403)
  assert.equal(playlistBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const albumBlocked = await reqJson('GET', '/api/album/search?keyword=test&source=tx', memberBToken)
  assert.equal(albumBlocked.status, 403)
  assert.equal(albumBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  // 4) 播放/下载/专辑同步/音质升级全链路 403 SOURCE_POLICY_DISABLED
  const playBlocked = await reqJson('POST', '/api/play/url', memberBToken, {
    source: 'tx',
    songId: 'disabled_check_1',
    quality: '128k',
  })
  assert.equal(playBlocked.status, 403)
  assert.equal(playBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const downloadAddBlocked = await reqJson('POST', '/api/download/add', memberBToken, {
    tasks: [{ name: '晴天', singer: '周杰伦', source: 'tx', songId: '1' }],
  })
  assert.equal(downloadAddBlocked.status, 403)
  assert.equal(downloadAddBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const downloadJobBlocked = await reqJson('POST', '/api/download/playlist-job', memberBToken, {
    playlistId: 'p1',
    tasks: [{ name: '晴天', singer: '周杰伦', source: 'tx', songId: '1' }],
  })
  assert.equal(downloadJobBlocked.status, 403)
  assert.equal(downloadJobBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const albumSyncBlocked = await reqJson('POST', '/api/library/album-sync/preview', memberBToken, {
    artist: '周杰伦',
    album: '叶惠美',
  })
  assert.equal(albumSyncBlocked.status, 403)
  assert.equal(albumSyncBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  const qualityMatchBlocked = await reqJson('POST', '/api/library/quality-upgrade/match', memberBToken, {
    tracks: [],
  })
  assert.equal(qualityMatchBlocked.status, 403)
  assert.equal(qualityMatchBlocked.json?.code, 'SOURCE_POLICY_DISABLED')

  // 5) 插件能力查询 GET /api/plugins/bootstrap 按角色与策略一致裁剪
  const bootAdmin = await reqJson('GET', '/api/plugins/bootstrap', adminToken)
  assert.equal(bootAdmin.status, 200)
  assert.equal(bootAdmin.json?.data?.flags?.hasSourceManage, true)
  assert.equal(bootAdmin.json?.data?.flags?.hasOnlineSearch, true)
  assert.equal(bootAdmin.json?.data?.flags?.onlineDisabled, false)

  const bootMemberDefault = await reqJson('GET', '/api/plugins/bootstrap', memberAToken)
  assert.equal(bootMemberDefault.status, 200)
  assert.equal(bootMemberDefault.json?.data?.flags?.hasSourceManage, false)
  assert.equal(bootMemberDefault.json?.data?.flags?.hasOnlineSearch, true)
  assert.equal(bootMemberDefault.json?.data?.flags?.hasDiscover, true)
  assert.equal(bootMemberDefault.json?.data?.flags?.hasPlayUrl, true)
  assert.equal(bootMemberDefault.json?.data?.flags?.hasAnyOnline, true)
  assert.equal(bootMemberDefault.json?.data?.flags?.onlineDisabled, false)

  const bootMemberDisabled = await reqJson('GET', '/api/plugins/bootstrap', memberBToken)
  assert.equal(bootMemberDisabled.status, 200)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasSourceManage, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasOnlineSearch, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasDiscover, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasPlayUrl, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasOnlineDownload, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasOnlineSubsonic, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasAnyOnline, false)
  assert.equal(bootMemberDisabled.json?.data?.flags?.onlineDisabled, true)
  assert.equal(bootMemberDisabled.json?.data?.flags?.sourcePolicy, 'disabled')
  // 非在线能力（如播客）不受误伤
  assert.equal(bootMemberDisabled.json?.data?.flags?.hasPodcast, true)
  assert.equal(bootMemberDisabled.json?.data?.registry?.capabilities?.includes('onlineSearch'), false)

  // 6) Subsonic 在线搜索/歌单/专辑对 disabled 用户严格返回空/null（即使显式指定 source=tx）
  const subPlaylists = await searchOnlinePlaylists(memberB.id, '周杰伦', { source: 'tx' })
  assert.deepEqual(subPlaylists, [])
  const subCatalog = await searchOnlineCatalog(memberB.id, '周杰伦', { songLimit: 5, albumLimit: 5, artistLimit: 5 })
  assert.deepEqual(subCatalog, { song: [], album: [], artist: [] })
  assert.equal(await getOnlinePlaylistDetail(memberB.id, 'op-tx-123'), null)
  assert.equal(await getOnlineAlbumDetail(memberB.id, 'oa-tx-123'), null)

  // 7) 管理员恢复 memberB 为 default 后，立即恢复跟随全员默认可用
  const restoreB = await reqJson('PUT', `/api/auth/users/${memberB.id}/source-policy`, adminToken, {
    sourcePolicy: 'default',
  })
  assert.equal(restoreB.status, 200)
  assert.equal(restoreB.json.user.sourcePolicy, 'default')
  assert.equal(restoreB.json.user.activeSourceCount, 1)
  assert.ok(getDisplaySources(memberB.id).tx)
})

test('Plan B #6: 堵住 PUT /api/settings、backup/import 与 Subsonic 提权旁路，并验证 refresh-meta 与空库迁移安全', async () => {
  const db = getDB()
  // 1) PUT /api/settings 对所有角色（含管理员）一律拒接直写 source.policy 与 source.active
  const adminTamperPolicy = await reqJson('PUT', '/api/settings', adminToken, { 'source.policy': 'disabled' })
  assert.equal(adminTamperPolicy.status, 403)
  assert.equal(adminTamperPolicy.json?.code, 'FORBIDDEN')
  assert.deepEqual(adminTamperPolicy.json?.keys, ['source.policy'])
  assert.notEqual(getUserSourcePolicy(adminUser.id), 'disabled')

  const memberTamperActive = await reqJson('PUT', '/api/settings', memberAToken, { 'source.active': '["src_three"]' })
  assert.equal(memberTamperActive.status, 403)
  assert.equal(memberTamperActive.json?.code, 'FORBIDDEN')

  // 2) POST /api/backup/import 跳过直接写入 source.active 与 source.policy
  const setDef = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  assert.equal(setDef.status, 200)
  db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key IN (?, ?)')
    .run(memberA.id, ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)
  setUserSourcePolicy(memberB.id, 'disabled')

  const importDefault = await reqJson('POST', '/api/backup/import', memberAToken, {
    mode: 'merge',
    data: {
      settings: {
        'ui.theme': 'dark',
        'source.active': '["src_two"]',
        'source.policy': 'custom',
      },
    },
  })
  assert.equal(importDefault.status, 200)
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])

  const importDisabled = await reqJson('POST', '/api/backup/import', memberBToken, {
    mode: 'merge',
    data: {
      settings: {
        'source.active': '["src_one"]',
        'source.policy': 'default',
      },
    },
  })
  assert.equal(importDisabled.status, 200)
  assert.equal(getUserSourcePolicy(memberB.id), 'disabled')
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), [])

  // 3) GET /api/settings 权威回传策略与生效源
  const settingsB = await reqJson('GET', '/api/settings', memberBToken)
  assert.equal(settingsB.status, 200)
  assert.equal(settingsB.json['source.policy'], 'disabled')
  assert.equal(settingsB.json['source.active'], '[]')

  // 4) Subsonic updateUser 将 disabled 普通用户提权为 admin 时自动解除 disabled -> default
  const subPromoteUser = createUser({ username: 'sp_sub_promote', password: 'password123', role: 'user' })
  setUserSourcePolicy(subPromoteUser.id, 'disabled')
  assert.equal(getUserSourcePolicy(subPromoteUser.id), 'disabled')

  const subUpdateRes = await reqJson(
    'GET',
    `/rest/updateUser.view?f=json&v=1.16.1&c=sptest&u=sp_admin&p=password123&username=sp_sub_promote&adminRole=true`,
    null,
  )
  assert.equal(subUpdateRes.status, 200)
  assert.equal(subUpdateRes.json?.['subsonic-response']?.status, 'ok')
  assert.equal(findUserById(subPromoteUser.id)?.role, 'admin')
  assert.equal(getUserSourcePolicy(subPromoteUser.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(subPromoteUser.id), ['src_one'])

  // 5) refresh-meta 返回 isGlobalDefault 且空 user_apis 迁移不引入无效历史 ID
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one', 'src_three'] })
  const refreshRes = await reqJson('POST', '/api/source/refresh-meta', adminToken)
  assert.equal(refreshRes.status, 200)
  assert.equal(refreshRes.json.find((x) => x.id === 'src_one')?.isGlobalDefault, true)
  assert.equal(refreshRes.json.find((x) => x.id === 'src_two')?.isGlobalDefault, false)
  assert.equal(refreshRes.json.find((x) => x.id === 'src_three')?.isGlobalDefault, true)

  const savedApis = db.prepare('SELECT * FROM user_apis').all()
  try {
    db.prepare('DELETE FROM user_apis').run()
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(ACTIVE_SOURCE_KEY, 'source.defaultInitialized')
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(ACTIVE_SOURCE_KEY, '[]')
    db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key IN (?, ?)')
      .run(adminUser.id, ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)
    db.prepare('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)')
      .run(adminUser.id, ACTIVE_SOURCE_KEY, JSON.stringify(['legacy_ghost_source']))

    migrateGlobalActiveSourcesToUsers()
    assert.deepEqual(getGlobalActiveSourceIds(), [])
  } finally {
    const restore = db.prepare(`
      INSERT OR REPLACE INTO user_apis (id, name, description, script, author, version, homepage, sources)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const row of savedApis) {
      restore.run(row.id, row.name, row.description, row.script, row.author, row.version, row.homepage, row.sources)
    }
  }
})

test('Plan B #7 (SRC-POLICY-001): play.js 媒体代理与 Subsonic MV 对 disabled 账号全入口 fail-closed 拦截且不误伤合法播客/电台', async () => {
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  setUserSourcePolicy(memberB.id, 'disabled')
  setUserSourcePolicy(memberA.id, 'default')

  // 1) HTTP 路由：disabled 账号直接打 /api/play/proxy（在线源、空 source、以及伪造 source=radio|podcast）一律 403 SOURCE_POLICY_DISABLED
  for (const qs of [
    'url=https%3A%2F%2Fcdn.example.com%2Fsong.mp3&source=tx',
    'url=https%3A%2F%2Fcdn.example.com%2Fsong.mp3',
    'url=https%3A%2F%2Fcdn.example.com%2Fforged.mp3&source=radio',
    'url=https%3A%2F%2Fcdn.example.com%2Fforged.mp3&source=podcast',
  ]) {
    const res = await reqJson('GET', `/api/play/proxy?${qs}`, memberBToken)
    assert.equal(res.status, 403, `expected 403 for disabled proxy query: ${qs}`)
    assert.equal(res.json?.code, 'SOURCE_POLICY_DISABLED')
  }

  // 2) 合法经服务端签发登记的播客/电台代理地址对 disabled 账号正常放行（通过受控 mock handler 验证进入上游流而不是 403）
  let upstreamCalled = 0
  const allowedRadioUrl = 'https://radio.example.com/live.mp3'
  rememberAllowedNonOnlineProxyUrl(memberB.id, 'radio', allowedRadioUrl)
  const handler = createPlayProxyHandler({
    isAllowedUrlFn: () => true,
    assertUrlFn: async (u) => new URL(u),
    resolveRedirectsFn: async (u) => u,
    hasCapabilityFn: (cap) => cap === 'radio' || cap === 'podcast',
    getStreamFn: () => {
      upstreamCalled += 1
      const listeners = new Map()
      return {
        on(ev, fn) { listeners.set(ev, fn); return this },
        pipe() {
          const onHeader = listeners.get('header')
          if (onHeader) onHeader(200, { 'content-type': 'audio/mpeg' })
          const onDone = listeners.get('done')
          if (onDone) onDone()
        },
        resume() {},
      }
    },
  })
  const makeMockRes = () => {
    const out = { statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false, destroyed: false }
    out.setHeader = (k, v) => { out.headers[k.toLowerCase()] = v }
    out.status = (code) => { out.statusCode = code; return out }
    out.json = (obj) => { out.body = obj; out.headersSent = true; out.writableEnded = true; return out }
    out.end = () => { out.headersSent = true; out.writableEnded = true; return out }
    out.on = () => out
    return out
  }
  const radioReq = { method: 'GET', originalUrl: '/api/play/proxy', query: { url: allowedRadioUrl, source: 'radio' }, headers: {}, user: memberB, on: () => {} }
  const radioRes = makeMockRes()
  await handler(radioReq, radioRes)
  assert.equal(radioRes.statusCode, 200)
  assert.equal(upstreamCalled, 1)

  // 未登记的在线源 URL 经同一个 handler 依然返回 403 SOURCE_POLICY_DISABLED 且绝不调上游
  const onlineReq = { method: 'GET', originalUrl: '/api/play/proxy', query: { url: 'https://cdn.example.com/a.mp3', source: 'tx' }, headers: {}, user: memberB, on: () => {} }
  const onlineRes = makeMockRes()
  await handler(onlineReq, onlineRes)
  assert.equal(onlineRes.statusCode, 403)
  assert.equal(onlineRes.body?.code, 'SOURCE_POLICY_DISABLED')
  assert.equal(upstreamCalled, 1)

  // 3) Subsonic MV 服务函数对 disabled 账号全入口拦截
  const sampleMvId = onlineMvIdOf('tx', '998877')
  await assert.rejects(
    () => searchOnlineMvs(memberB.id, '晴天'),
    (e) => e?.code === 50 && e?.reasonCode === 'SOURCE_POLICY_DISABLED',
  )
  const mvListDisabled = await listOnlineMvs(memberB.id, { size: 10 })
  assert.deepEqual(mvListDisabled.video, [])
  assert.equal(mvListDisabled.count, 0)
  await assert.rejects(
    () => getOnlineMvDetail(memberB.id, sampleMvId),
    (e) => e?.code === 50 && e?.reasonCode === 'SOURCE_POLICY_DISABLED',
  )
  assert.equal(await coverArtForOnlineMv(memberB.id, sampleMvId, 300), null)
  const streamMvRes = await streamOnlineMv({ user: memberB, headers: {} }, makeMockRes(), sampleMvId)
  assert.equal(streamMvRes.ok, false)
  assert.equal(streamMvRes.code, 50)
  assert.equal(streamMvRes.reasonCode, 'SOURCE_POLICY_DISABLED')

  // 4) Subsonic HTTP 路由级验真：disabled 账号访问 getVideos/searchOnlineMvs/getVideoInfo/getOnlineMv/stream?id=om-…
  const subAuthB = 'f=json&v=1.16.1&c=sptest&u=sp_member_b&p=password123'
  const rGetVideos = await reqJson('GET', `/rest/getVideos.view?${subAuthB}`, null)
  assert.equal(rGetVideos.status, 200)
  assert.equal(rGetVideos.json?.['subsonic-response']?.status, 'ok')
  assert.deepEqual(rGetVideos.json?.['subsonic-response']?.videos?.video, [])
  assert.equal(rGetVideos.json?.['subsonic-response']?.videos?.pluginReady, false)

  for (const ep of [
    `/rest/searchOnlineMvs.view?${subAuthB}&query=test`,
    `/rest/getVideoInfo.view?${subAuthB}&id=${encodeURIComponent(sampleMvId)}`,
    `/rest/getOnlineMv.view?${subAuthB}&id=${encodeURIComponent(sampleMvId)}`,
    `/rest/stream.view?${subAuthB}&id=${encodeURIComponent(sampleMvId)}`,
  ]) {
    const r = await reqJson('GET', ep, null)
    assert.equal(r.status, 200, `expected Subsonic envelope 200 for ${ep}`)
    assert.equal(r.json?.['subsonic-response']?.status, 'failed')
    assert.equal(r.json?.['subsonic-response']?.error?.code, 50)
  }
})

test('Plan B #8 (SRC-POLICY-002): trackMeta.js 对 disabled 账号阻断 SDK/外部在线元数据补全并完整保留本地歌词', async () => {
  setUserSourcePolicy(memberB.id, 'disabled')
  setUserSourcePolicy(memberA.id, 'default')

  let sdkLyricCalls = 0
  let sdkSearchCalls = 0
  let sdkCoverCalls = 0
  bindOnlineMedia({
    AVAILABLE_SOURCES: { tx: { name: 'QQ音乐' }, wy: { name: '网易云' }, kg: { name: '酷狗' } },
    searchMusic: async () => {
      sdkSearchCalls += 1
      return { list: [{ source: 'wy', songId: '1', name: '晴天', singer: '周杰伦', picUrl: 'https://cdn.example.com/a.jpg' }] }
    },
    getLyric: async () => {
      sdkLyricCalls += 1
      return { lyric: '[00:01.00]在线歌词', tlyric: '', rlyric: '', ylyric: '' }
    },
    kgResolveAlbumCover: async () => {
      sdkCoverCalls += 1
      return 'https://cdn.example.com/kg.jpg'
    },
  })

  try {
    // disabled 账号调用 fetchTrackLyric / fetchTrackCover 直接返回空，零 SDK/外部调用
    const disLrc = await fetchTrackLyric({
      source: 'wy',
      songId: '12345',
      musicInfo: { name: '晴天', singer: '周杰伦', source: 'wy', songId: '12345' },
      preferWords: true,
      userId: memberB.id,
    })
    assert.equal(disLrc, null)

    const disCoverUrl = await fetchTrackCover({
      source: 'kg',
      musicInfo: { name: '晴天', singer: '周杰伦', source: 'kg', albumId: 'alb1' },
      asBuffer: false,
      userId: memberB.id,
    })
    assert.equal(disCoverUrl, '')

    const disCoverBuf = await fetchTrackCover({
      source: 'wy',
      musicInfo: { name: '晴天', singer: '周杰伦', source: 'wy', songId: '12345' },
      asBuffer: true,
      userId: memberB.id,
    })
    assert.equal(disCoverBuf, null)
    assert.equal(sdkLyricCalls, 0)
    assert.equal(sdkSearchCalls, 0)
    assert.equal(sdkCoverCalls, 0)

    // HTTP /api/play/lyric：disabled 账号自带本地嵌入歌词时完整原样保留，不外呼 SDK
    const localLrcRes = await reqJson('POST', '/api/play/lyric', memberBToken, {
      source: 'local',
      name: '本地歌曲',
      singer: '本地歌手',
      lyric: '[00:00.00]本地嵌入歌词',
      preferWords: true,
    })
    assert.equal(localLrcRes.status, 200)
    assert.equal(localLrcRes.json?.ok, true)
    assert.equal(localLrcRes.json?.lyric, '[00:00.00]本地嵌入歌词')
    assert.equal(sdkLyricCalls, 0)
    assert.equal(sdkSearchCalls, 0)

    // HTTP /api/play/cover：disabled 账号不走在线封面推导/补全
    const coverRes = await reqJson('POST', '/api/play/cover', memberBToken, {
      source: 'wy',
      songId: '12345',
      name: '晴天',
      singer: '周杰伦',
    })
    assert.equal(coverRes.status, 200)
    assert.equal(coverRes.json?.url, '')
    assert.equal(sdkCoverCalls, 0)
    assert.equal(sdkSearchCalls, 0)

    // 对照组：default 账号正常走 SDK 获取歌词
    const okLrc = await fetchTrackLyric({
      source: 'wy',
      songId: '12345',
      musicInfo: { name: '晴天', singer: '周杰伦', source: 'wy', songId: '12345' },
      preferWords: false,
      userId: memberA.id,
    })
    assert.equal(okLrc?.lyric, '[00:01.00]在线歌词')
    assert.equal(sdkLyricCalls, 1)
  } finally {
    unbindOnlineMedia()
  }
})

test('Plan B #9 (SRC-POLICY-003): download.js 取链期间与流传输中撤权实时中止并彻底清理临时文件', async () => {
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  setUserSourcePolicy(memberA.id, 'default')

  // 子场景 A1：取链挂起期间管理员撤权（AbortController 即时中断，不等待慢上游返回）
  const resolveAbort = new AbortController()
  let finishSlowResolve = null
  const slowResolvePromise = resolveDownloadUrl(
    'tx',
    '128k',
    { songId: 'slow-1', name: 'Slow Song', singer: 'Artist' },
    {},
    {},
    memberA.id,
    {
      signal: resolveAbort.signal,
      assertUrlFn: async (u) => new URL(u),
      requestSourceFn: () => new Promise((resolve) => {
        finishSlowResolve = () => resolve({ data: 'https://cdn.example.com/slow.mp3', sourceId: 'src_one' })
      }),
    },
  )
  await new Promise((r) => setTimeout(r, 20))
  setUserSourcePolicy(memberA.id, 'disabled')
  resolveAbort.abort(Object.assign(new Error('管理员已禁用当前账号的在线音源权限，下载任务已中止'), { status: 403, code: 'SOURCE_POLICY_DISABLED' }))
  await assert.rejects(
    () => slowResolvePromise,
    (e) => e?.code === 'SOURCE_POLICY_DISABLED',
  )
  if (finishSlowResolve) finishSlowResolve()

  // 子场景 A2：取链期间未传 abort，但取链返回瞬间账号已变 disabled → 返回后二次复核拒绝
  setUserSourcePolicy(memberA.id, 'default')
  await assert.rejects(
    () => resolveDownloadUrl(
      'tx',
      '128k',
      { songId: 'race-2', name: 'Race Song', singer: 'Artist' },
      {},
      {},
      memberA.id,
      {
        assertUrlFn: async (u) => new URL(u),
        requestSourceFn: async () => {
          setUserSourcePolicy(memberA.id, 'disabled')
          return { data: 'https://cdn.example.com/race.mp3', sourceId: 'src_one' }
        },
      },
    ),
    (e) => e?.code === 'SOURCE_POLICY_DISABLED',
  )

  // 子场景 B：流传输中收到首块并落盘 .part 后，管理员调用 setUserSourcePolicy(memberA.id, 'disabled') 实时中止并清理 .part
  setUserSourcePolicy(memberA.id, 'default')
  let firstChunkFlushed
  const firstChunkReady = new Promise((resolve) => { firstChunkFlushed = resolve })
  let keepAliveTimer = null
  const slowStreamServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(1024 * 64),
    })
    res.write(Buffer.alloc(4096, 0x41), () => {
      firstChunkFlushed()
    })
    keepAliveTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        try { res.write(Buffer.alloc(512, 0x42)) } catch {}
      }
    }, 50)
    res.on('close', () => {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer)
        keepAliveTimer = null
      }
    })
  })
  await new Promise((resolve) => slowStreamServer.listen(0, '127.0.0.1', resolve))
  const streamPort = slowStreamServer.address().port
  const streamUrl = `http://127.0.0.1:${streamPort}/audio.mp3`

  const partPath = path.join(tmpRoot, 'live-revoke-test.part')
  const db = getDB()
  const taskId = 'dl_live_revoke_task_1'

  setDownloadUrlValidatorForTest(async (u) => new URL(u))
  try {
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Live Revoke', 'Tester', 'Album', 'tx', '128k', 'downloading', 0, ?)
    `).run(taskId, memberA.id, JSON.stringify({ songId: 'mid_live_1', source: 'tx' }))

    // 1) 直接验证 streamToFile 在途收到撤权信号后立即拒绝且清理 .part
    const streamAbort = new AbortController()
    const streamPromise = streamToFile(streamUrl, partPath, taskId, streamAbort, '128k', 'tx', {
      assertUrlFn: async (u) => new URL(u),
      userId: memberA.id,
    })
    await firstChunkReady
    // 稍微等待磁盘落入首块
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(fs.existsSync(partPath), true, '首块应已写入 .part')

    // 管理员禁用账号并触发 abort
    setUserSourcePolicy(memberA.id, 'disabled')
    streamAbort.abort(Object.assign(new Error('管理员已禁用当前账号的在线音源权限，下载任务已中止'), { status: 403, code: 'SOURCE_POLICY_DISABLED' }))

    await assert.rejects(
      () => streamPromise,
      (e) => e?.code === 'SOURCE_POLICY_DISABLED',
    )
    // 等待 writer close 事件收尾
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(fs.existsSync(partPath), false, '撤权中止后 .part 半成品必须被彻底清理')

    // 2) 验证队列内等待任务 + runDownloadTaskForTest 在 setUserSourcePolicy('disabled') 自动联动后标记为 error 且不留临时文件
    setUserSourcePolicy(memberA.id, 'default')
    const waitingId = 'dl_waiting_revoke_task_2'
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Queued Song', 'Tester', 'Album', 'tx', '128k', 'waiting', 0, ?)
    `).run(waitingId, memberA.id, JSON.stringify({ songId: 'mid_wait_2', source: 'tx' }))

    const runningId = 'dl_running_revoke_task_3'
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Running Song', 'Tester', 'Album', 'tx', '128k', 'downloading', 0, ?)
    `).run(runningId, memberA.id, JSON.stringify({ songId: 'mid_run_3', source: 'tx' }))

    // 管理员调用 setUserSourcePolicy('disabled') 自动触发 onUserSourcePolicyChanged -> abortUserDownloadsForSourceDisabled
    setUserSourcePolicy(memberA.id, 'disabled')
    const waitRow = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get(waitingId)
    assert.equal(waitRow?.status, 'error')
    assert.match(String(waitRow?.error || ''), /禁用.*在线音源/)

    // 即使已有任务对象刚进入 runDownloadTaskForTest，入口立刻识别撤权并标 error
    const runRowInput = db.prepare('SELECT * FROM download_tasks WHERE id = ?').get(runningId)
    await runDownloadTaskForTest(runRowInput, { 'download.savePath': tmpRoot })
    const runRowAfter = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get(runningId)
    assert.equal(runRowAfter?.status, 'error')
    assert.match(String(runRowAfter?.error || ''), /禁用.*在线音源/)

    // 手动显式调用 abortUserDownloadsForSourceDisabled 幂等无异常
    const summary = abortUserDownloadsForSourceDisabled(memberA.id)
    assert.equal(summary.abortedActive, 0)
  } finally {
    setDownloadUrlValidatorForTest(null)
    if (keepAliveTimer) clearInterval(keepAliveTimer)
    try { slowStreamServer.closeAllConnections?.() } catch {}
    await new Promise((resolve) => slowStreamServer.close(resolve))
    try { fs.rmSync(partPath, { force: true }) } catch {}
    setUserSourcePolicy(memberA.id, 'default')
  }
})

test('Plan B #10 (SRC-POLICY-004): pluginStore.getPluginBootstrap 读取策略异常时按 fail-closed 收紧在线能力', () => {
  const boot = getPluginBootstrap(memberA, {
    getUserSourcePolicyFn: () => {
      throw new Error('simulated sqlite read failure')
    },
  })
  assert.equal(boot.flags.sourcePolicy, 'disabled')
  assert.equal(boot.flags.onlineDisabled, true)
  assert.equal(boot.flags.hasAnyOnline, false)
  assert.equal(boot.flags.hasOnlineSearch, false)
  assert.equal(boot.flags.hasDiscover, false)
  assert.equal(boot.flags.hasPlayUrl, false)
  assert.equal(boot.flags.hasOnlineDownload, false)
  assert.equal(boot.flags.hasSourceManage, false)
  assert.equal(boot.flags.hasOnlineSubsonic, false)
  for (const cap of ['onlineSearch', 'discover', 'playUrlResolve', 'onlineDownload', 'sourceManage', 'onlineSubsonic']) {
    assert.equal(boot.registry.capabilities.includes(cap), false, `异常 fail-closed 应剥离能力 ${cap}`)
  }

  // 非法策略返回值同样按 fail-closed 收紧，不回退 default
  const invalidBoot = getPluginBootstrap(memberA, {
    getUserSourcePolicyFn: () => 'unexpected_value',
  })
  assert.equal(invalidBoot.flags.sourcePolicy, 'disabled')
  assert.equal(invalidBoot.flags.onlineDisabled, true)
  assert.equal(invalidBoot.flags.hasAnyOnline, false)
})

test('Plan B #11 (SRC-POLICY-001 R3): 电台未登记公共 URL 无法经签发接口绕过 disabled 代理门控，已登记电台/播客正常放行', async () => {
  registerCapabilities('test.sp.radio.r3', {
    apiVersion: 1,
    capabilities: {
      radio: {},
    },
  })
  ensureRadioTables()
  ensurePodcastTables()
  const db = getDB()

  const makeMockRes = () => {
    const out = { statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false, destroyed: false }
    out.setHeader = (k, v) => { out.headers[k.toLowerCase()] = v }
    out.status = (code) => { out.statusCode = code; return out }
    out.json = (obj) => { out.body = obj; out.headersSent = true; out.writableEnded = true; return out }
    out.end = () => { out.headersSent = true; out.writableEnded = true; return out }
    out.on = () => out
    return out
  }

  let upstreamCalls = 0
  const proxyHandler = createPlayProxyHandler({
    isAllowedUrlFn: () => true,
    assertUrlFn: async (u) => new URL(u),
    resolveRedirectsFn: async (u) => u,
    hasCapabilityFn: (cap) => cap === 'radio' || cap === 'podcast',
    getStreamFn: () => {
      upstreamCalls += 1
      const listeners = new Map()
      return {
        on(ev, fn) { listeners.set(ev, fn); return this },
        pipe() {
          const onHeader = listeners.get('header')
          if (onHeader) onHeader(200, { 'content-type': 'audio/mpeg' })
          const onDone = listeners.get('done')
          if (onDone) onDone()
        },
        resume() {},
      }
    },
  })

  try {
    setUserSourcePolicy(memberB.id, 'disabled')
    setUserSourcePolicy(memberA.id, 'default')

    // 1) 负例：disabled 账号携带未登记公共 URL 走真实签发入口 POST /api/play/url → 直接 403 SOURCE_POLICY_DISABLED
    const unregUrl = 'https://8.8.8.8/unregistered-bypass-audio.mp3'
    const signDenied = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      streamUrl: unregUrl,
    })
    assert.equal(signDenied.status, 403)
    assert.equal(signDenied.json?.code, 'SOURCE_POLICY_DISABLED')

    const signDeniedByUrl = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      url: 'https://1.1.1.1/another-unregistered.mp3',
    })
    assert.equal(signDeniedByUrl.status, 403)
    assert.equal(signDeniedByUrl.json?.code, 'SOURCE_POLICY_DISABLED')

    // 紧接着直接请求 /api/play/proxy?source=radio&url=... 同样返回 403 SOURCE_POLICY_DISABLED
    const proxyDenied = await reqJson(
      'GET',
      `/api/play/proxy?url=${encodeURIComponent(unregUrl)}&source=radio`,
      memberBToken,
    )
    assert.equal(proxyDenied.status, 403)
    assert.equal(proxyDenied.json?.code, 'SOURCE_POLICY_DISABLED')

    // 2) 负例：default 账号签发未登记直链后被管理员切为 disabled，原签发代理 URL 绝不进入白名单，访问 proxy 仍 403
    const unregDefaultUrl = 'https://8.8.8.8/default-unregistered-stream.mp3'
    const defaultSign = await reqJson('POST', '/api/play/url', memberAToken, {
      source: 'radio',
      streamUrl: unregDefaultUrl,
    })
    assert.equal(defaultSign.status, 200)
    assert.match(String(defaultSign.json?.url || ''), /\/api\/play\/proxy\?/)

    setUserSourcePolicy(memberA.id, 'disabled')
    const parsedProxyUrl = new URL(defaultSign.json.url, baseUrl)
    const afterDisableProxy = await reqJson(
      'GET',
      `${parsedProxyUrl.pathname}?url=${encodeURIComponent(parsedProxyUrl.searchParams.get('url'))}&source=radio`,
      memberAToken,
    )
    assert.equal(afterDisableProxy.status, 403)
    assert.equal(afterDisableProxy.json?.code, 'SOURCE_POLICY_DISABLED')
    assert.equal(upstreamCalls, 0)

    // 3) 正向：服务端公共电台目录索引中已登记频道 → disabled 账号可走真实签发入口并经代理放行
    const catalogUuid = 'rb-r3-verified-uuid-1'
    const catalogUrl = 'https://8.8.8.8/public-catalog-radio.mp3'
    upsertRadioBrowserStations([{
      stationuuid: catalogUuid,
      name: 'Verified Public Radio',
      url: catalogUrl,
      countrycode: 'CN',
      votes: 100,
    }])
    const catalogSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: catalogUuid,
    })
    assert.equal(catalogSign.status, 200)
    assert.equal(catalogSign.json?.radio, true)
    const catProxyParsed = new URL(catalogSign.json.url, baseUrl)
    assert.equal(catProxyParsed.searchParams.get('url'), catalogUrl)

    const catRes = makeMockRes()
    await proxyHandler({
      method: 'GET',
      originalUrl: '/api/play/proxy',
      query: { url: catProxyParsed.searchParams.get('url'), source: 'radio' },
      headers: {},
      user: memberB,
      on: () => {},
    }, catRes)
    assert.equal(catRes.statusCode, 200)
    assert.equal(upstreamCalls, 1)

    // 4) 正向：用户收藏的公共目录电台（URL 未篡改且命中 radio_browser_index）→ disabled 账号可走真实签发入口并经代理放行
    const savedStationId = 'st-r3-saved-1'
    const savedStationUrl = 'https://8.8.8.8/saved-catalog-station.mp3'
    upsertRadioBrowserStations([{
      stationuuid: 'rb-r3-saved-catalog-uuid',
      name: 'Saved Catalog FM',
      url: savedStationUrl,
      countrycode: 'CN',
      votes: 88,
    }])
    db.prepare(`
      INSERT OR REPLACE INTO radio_stations (id, user_id, name, url, source, external_id)
      VALUES (?, ?, 'Saved Catalog FM', ?, 'radio-browser', 'rb-r3-saved-catalog-uuid')
    `).run(savedStationId, memberB.id, savedStationUrl)

    const savedSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: savedStationId,
    })
    assert.equal(savedSign.status, 200)
    const savedProxyParsed = new URL(savedSign.json.url, baseUrl)
    const savedRes = makeMockRes()
    await proxyHandler({
      method: 'GET',
      originalUrl: '/api/play/proxy',
      query: { url: savedProxyParsed.searchParams.get('url'), source: 'radio' },
      headers: {},
      user: memberB,
      on: () => {},
    }, savedRes)
    assert.equal(savedRes.statusCode, 200)
    assert.equal(upstreamCalls, 2)

    // 5) 正向：已订阅播客剧集 → disabled 账号可走真实签发入口并经代理放行
    const feedId = 'pod-feed-r3-1'
    const epId = 'pod-ep-r3-1'
    const epUrl = 'https://8.8.8.8/subscribed-episode.mp3'
    db.prepare(`
      INSERT OR REPLACE INTO podcast_feeds (id, user_id, url, title)
      VALUES (?, ?, 'https://8.8.8.8/feed.xml', 'Tech Pod')
    `).run(feedId, memberB.id)
    db.prepare(`
      INSERT OR REPLACE INTO podcast_episodes (id, feed_id, guid, title, audio_url)
      VALUES (?, ?, 'guid-r3-1', 'Episode 1', ?)
    `).run(epId, feedId, epUrl)

    const podSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'podcast',
      podcastEpisodeId: epId,
    })
    assert.equal(podSign.status, 200)
    assert.equal(podSign.json?.podcast, true)
    const podProxyParsed = new URL(podSign.json.url, baseUrl)
    const podRes = makeMockRes()
    await proxyHandler({
      method: 'GET',
      originalUrl: '/api/play/proxy',
      query: { url: podProxyParsed.searchParams.get('url'), source: 'podcast' },
      headers: {},
      user: memberB,
      on: () => {},
    }, podRes)
    assert.equal(podRes.statusCode, 200)
    assert.equal(upstreamCalls, 3)
  } finally {
    unregisterPlugin('test.sp.radio.r3')
    setUserSourcePolicy(memberA.id, 'default')
    setUserSourcePolicy(memberB.id, 'disabled')
  }
})

test('Plan B #12 (SRC-POLICY-003 R3): 远程时长探测挂起与暂存校验期间撤权均及时中止、标错且彻底清理临时文件', async () => {
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  const db = getDB()
  const saveDir = path.join(tmpRoot, 'dl-r3-save')
  fs.mkdirSync(saveDir, { recursive: true })

  // 1) 远程时长探测挂起期间撤权
  let probeRequestStarted
  const probeEntered = new Promise((resolve) => { probeRequestStarted = resolve })
  const pendingProbeSockets = new Set()
  const probeHangServer = http.createServer((req, res) => {
    pendingProbeSockets.add(req.socket)
    req.socket.on('close', () => pendingProbeSockets.delete(req.socket))
    probeRequestStarted()
    // 故意不返回响应头/数据，模拟慢远程时长探测挂起
    void res
  })
  await new Promise((resolve) => probeHangServer.listen(0, '127.0.0.1', resolve))
  const probePort = probeHangServer.address().port
  const probeHangUrl = `http://127.0.0.1:${probePort}/slow-probe.mp3`

  // 2) 暂存校验期间撤权用的快速音频服务（完整下完进入 staging 目录）
  const audioPayload = Buffer.concat([
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    Buffer.alloc(4096, 0x55),
  ])
  const fastAudioServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audioPayload.length),
    })
    res.end(audioPayload)
  })
  await new Promise((resolve) => fastAudioServer.listen(0, '127.0.0.1', resolve))
  const audioPort = fastAudioServer.address().port
  const fastAudioUrl = `http://127.0.0.1:${audioPort}/staged-track.mp3`

  setDownloadUrlValidatorForTest(async (u) => new URL(u))
  try {
    // 场景 A：远程时长探测挂起期间管理员撤权
    setUserSourcePolicy(memberA.id, 'default')
    const probeTaskId = 'dl_r3_probe_hang_1'
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Probe Hang Song', 'Tester', 'AlbumA', 'tx', '128k', 'downloading', 0, ?)
    `).run(probeTaskId, memberA.id, JSON.stringify({ songId: 'mid_probe_1', source: 'tx', duration: 200 }))
    const probeTaskRow = db.prepare('SELECT * FROM download_tasks WHERE id = ?').get(probeTaskId)

    const t0 = Date.now()
    const probeRunPromise = runDownloadTaskForTest(
      probeTaskRow,
      { 'download.savePath': saveDir, 'download.fileName': '歌名 - 歌手' },
      new AbortController(),
      {
        resolveDownloadUrlFn: async () => ({ url: probeHangUrl, sourceInfo: { sourceId: 'src_one' } }),
      },
    )
    await probeEntered
    // 管理员在远程时长探测挂起瞬间撤销在线源权限
    setUserSourcePolicy(memberA.id, 'disabled')
    await probeRunPromise
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 4000, `远程时长探测应随撤权立即中止而非苦等超时，实际耗时 ${elapsedMs}ms`)

    const probeAfter = db.prepare('SELECT status, error, file_path FROM download_tasks WHERE id = ?').get(probeTaskId)
    assert.equal(probeAfter?.status, 'error', '探测期撤权任务必须统一标为 error，绝不可滞留 downloading')
    assert.match(String(probeAfter?.error || ''), /禁用.*在线音源/)
    assert.equal(fs.readdirSync(saveDir).length, 0, '探测期撤权不得落盘任何成品')

    // 场景 B：暂存文件时长校验（probeFileDurationSeconds）挂起期间撤权
    setUserSourcePolicy(memberA.id, 'default')
    const stageDurTaskId = 'dl_r3_stage_dur_2'
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Staged Dur Song', 'Tester', 'AlbumB', 'tx', '128k', 'downloading', 0, ?)
    `).run(stageDurTaskId, memberA.id, JSON.stringify({ songId: 'mid_stage_2', source: 'tx', duration: 200 }))
    const stageDurRow = db.prepare('SELECT * FROM download_tasks WHERE id = ?').get(stageDurTaskId)

    let capturedStagedPath1 = ''
    let stageDurEnteredResolve
    const stageDurEntered = new Promise((resolve) => { stageDurEnteredResolve = resolve })
    let releaseStageDurHang = null
    const stageDurRun = runDownloadTaskForTest(
      stageDurRow,
      { 'download.savePath': saveDir, 'download.fileName': '歌名 - 歌手' },
      new AbortController(),
      {
        resolveDownloadUrlFn: async () => ({ url: fastAudioUrl, sourceInfo: { sourceId: 'src_one' } }),
        probeRemoteDurationFn: async () => 200,
        probeFileDurationFn: (stagedPath) => {
          capturedStagedPath1 = stagedPath
          stageDurEnteredResolve()
          return new Promise((resolve) => {
            releaseStageDurHang = () => resolve(200)
          })
        },
      },
    )
    await stageDurEntered
    assert.ok(capturedStagedPath1 && fs.existsSync(capturedStagedPath1), '进入暂存校验时暂存文件应已真实落盘')
    const stagingDir1 = path.dirname(capturedStagedPath1)

    setUserSourcePolicy(memberA.id, 'disabled')
    await stageDurRun
    if (releaseStageDurHang) releaseStageDurHang()

    const stageDurAfter = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get(stageDurTaskId)
    assert.equal(stageDurAfter?.status, 'error', '暂存时长校验期撤权必须统一标为 error')
    assert.match(String(stageDurAfter?.error || ''), /禁用.*在线音源/)
    assert.equal(fs.existsSync(capturedStagedPath1), false, '暂存音频文件必须被彻底清理')
    assert.equal(fs.existsSync(stagingDir1), false, '暂存目录必须被彻底清理')
    assert.equal(fs.readdirSync(saveDir).length, 0, '撤权后不得发布成品到下载目录')

    // 场景 C：暂存音质门槛校验（probeLocalFileQuality）挂起期间撤权
    setUserSourcePolicy(memberA.id, 'default')
    const stageQualTaskId = 'dl_r3_stage_qual_3'
    db.prepare(`
      INSERT OR REPLACE INTO download_tasks (id, user_id, name, singer, album, source, quality, status, progress, meta)
      VALUES (?, ?, 'Staged Quality Song', 'Tester', 'AlbumC', 'tx', '320k', 'downloading', 0, ?)
    `).run(
      stageQualTaskId,
      memberA.id,
      JSON.stringify({ songId: 'mid_stage_3', source: 'tx', duration: 200, qualityPolicy: 'floor', qualityFloor: '320k' }),
    )
    const stageQualRow = db.prepare('SELECT * FROM download_tasks WHERE id = ?').get(stageQualTaskId)

    let capturedStagedPath2 = ''
    let stageQualEnteredResolve
    const stageQualEntered = new Promise((resolve) => { stageQualEnteredResolve = resolve })
    let releaseStageQualHang = null
    const stageQualRun = runDownloadTaskForTest(
      stageQualRow,
      { 'download.savePath': saveDir, 'download.fileName': '歌名 - 歌手' },
      new AbortController(),
      {
        resolveDownloadUrlFn: async () => ({ url: fastAudioUrl, sourceInfo: { sourceId: 'src_one' } }),
        probeRemoteDurationFn: async () => 200,
        probeFileDurationFn: async () => 200,
        verifyDownloadedAudioFn: async () => null,
        probeLocalQualityFn: (stagedPath) => {
          capturedStagedPath2 = stagedPath
          stageQualEnteredResolve()
          return new Promise((resolve) => {
            releaseStageQualHang = () => resolve({ qualityVerified: true, verifiedQuality: '320k', isLossless: false })
          })
        },
      },
    )
    await stageQualEntered
    assert.ok(capturedStagedPath2 && fs.existsSync(capturedStagedPath2), '进入音质门槛校验时暂存文件应已真实落盘')
    const stagingDir2 = path.dirname(capturedStagedPath2)

    setUserSourcePolicy(memberA.id, 'disabled')
    await stageQualRun
    if (releaseStageQualHang) releaseStageQualHang()

    const stageQualAfter = db.prepare('SELECT status, error FROM download_tasks WHERE id = ?').get(stageQualTaskId)
    assert.equal(stageQualAfter?.status, 'error', '暂存音质校验期撤权必须统一标为 error')
    assert.match(String(stageQualAfter?.error || ''), /禁用.*在线音源/)
    assert.equal(fs.existsSync(capturedStagedPath2), false, '音质校验期撤权必须清理暂存文件')
    assert.equal(fs.existsSync(stagingDir2), false, '音质校验期撤权必须清理暂存目录')
    assert.equal(fs.readdirSync(saveDir).length, 0, '撤权后不得发布成品到下载目录')
  } finally {
    setDownloadUrlValidatorForTest(null)
    for (const sock of pendingProbeSockets) {
      try { sock.destroy() } catch {}
    }
    try { probeHangServer.closeAllConnections?.() } catch {}
    try { fastAudioServer.closeAllConnections?.() } catch {}
    await new Promise((resolve) => probeHangServer.close(resolve))
    await new Promise((resolve) => fastAudioServer.close(resolve))
    try { fs.rmSync(saveDir, { recursive: true, force: true }) } catch {}
    setUserSourcePolicy(memberA.id, 'default')
  }
})

test('Plan B #13 (SRC-POLICY-004 R3): 数据库未知/损坏原始策略值按 fail-closed 收紧，缺省与历史 custom 保持 default 兼容', async () => {
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  const db = getDB()
  bindOnlineMedia({
    AVAILABLE_SOURCES: {
      tx: { name: 'QQ音乐', key: 'tx' },
      wy: { name: '网易云音乐', key: 'wy' },
    },
    searchMusic: async () => ({ list: [], total: 0 }),
  })

  try {
    // 1) 直接向数据库写入损坏/未知原始策略值 → activeSources、在线接口与生产 pluginStore.getPluginBootstrap 全部 fail-closed 收紧
    for (const badRaw of ['corrupted_policy', 'unknown_xxx', 'enabled']) {
      db.prepare(`
        INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
      `).run(memberA.id, SOURCE_POLICY_KEY, badRaw)

      assert.equal(getUserSourcePolicy(memberA.id), 'disabled', `未知策略 ${badRaw} 必须 fail-closed 返回 disabled`)
      assert.equal(isUserSourceDisabled(memberA.id), true)
      assert.deepEqual(getStoredActiveSourceIds(memberA.id), [])
      const summary = getUserSourceAccessSummary(memberA.id)
      assert.equal(summary.sourcePolicy, 'disabled')
      assert.equal(summary.isFollowingDefault, false)
      assert.deepEqual(summary.effectiveSourceIds, [])

      // 生产 getPluginBootstrap（不注入 mock getter）真实走 activeSources.getUserSourcePolicy 收紧全部在线能力
      const boot = getPluginBootstrap(memberA)
      assert.equal(boot.flags.sourcePolicy, 'disabled')
      assert.equal(boot.flags.onlineDisabled, true)
      assert.equal(boot.flags.hasAnyOnline, false)
      assert.equal(boot.flags.hasOnlineSearch, false)
      assert.equal(boot.flags.hasDiscover, false)
      assert.equal(boot.flags.hasPlayUrl, false)
      assert.equal(boot.flags.hasOnlineDownload, false)
      assert.equal(boot.flags.hasSourceManage, false)
      assert.equal(boot.flags.hasOnlineSubsonic, false)

      // 在线 HTTP 接口全部按 403 SOURCE_POLICY_DISABLED 拦截
      const searchRes = await reqJson('GET', '/api/search?keyword=test&source=tx', memberAToken)
      assert.equal(searchRes.status, 403)
      assert.equal(searchRes.json?.code, 'SOURCE_POLICY_DISABLED')

      const proxyRes = await reqJson(
        'GET',
        '/api/play/proxy?url=https%3A%2F%2Fcdn.example.com%2Ftrack.mp3&source=tx',
        memberAToken,
      )
      assert.equal(proxyRes.status, 403)
      assert.equal(proxyRes.json?.code, 'SOURCE_POLICY_DISABLED')
    }

    // 2) 对照组：未设置（null）、空串 '' 以及历史存量 'custom' 均平滑兼容为 'default'
    db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key = ?').run(memberA.id, SOURCE_POLICY_KEY)
    assert.equal(getUserSourcePolicy(memberA.id), 'default')
    assert.equal(isUserSourceDisabled(memberA.id), false)
    assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])
    assert.equal(getPluginBootstrap(memberA).flags.sourcePolicy, 'default')
    assert.equal(getPluginBootstrap(memberA).flags.onlineDisabled, false)

    for (const compatRaw of ['', '   ', 'custom', 'CUSTOM', 'default']) {
      db.prepare(`
        INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
      `).run(memberA.id, SOURCE_POLICY_KEY, compatRaw)

      assert.equal(getUserSourcePolicy(memberA.id), 'default', `兼容值 "${compatRaw}" 应平滑解释为 default`)
      assert.equal(isUserSourceDisabled(memberA.id), false)
      assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])
      const okBoot = getPluginBootstrap(memberA)
      assert.equal(okBoot.flags.sourcePolicy, 'default')
      assert.equal(okBoot.flags.onlineDisabled, false)
      assert.equal(okBoot.flags.hasAnyOnline, true)

      const okSearch = await reqJson('GET', '/api/search?keyword=test&source=tx', memberAToken)
      assert.equal(okSearch.status, 200)
    }
  } finally {
    unbindOnlineMedia()
    setUserSourcePolicy(memberA.id, 'default')
  }
})

test('Plan B #14 (SRC-POLICY-001 R4): 个人收藏电台自填/改址绝不豁免 disabled 门控，仅公共目录索引验真匹配才放行', async () => {
  ensureRadioTables()
  registerCapabilities('test.sp.radio.r4', {
    apiVersion: 1,
    capabilities: { radio: {} },
  })

  let upstreamCalls = 0
  const proxyHandler = createPlayProxyHandler({
    isAllowedUrlFn: () => true,
    assertUrlFn: async (u) => new URL(u),
    resolveRedirectsFn: async (u) => u,
    getStreamFn: () => {
      upstreamCalls += 1
      const handlers = {}
      const fakeStream = {
        on(ev, fn) {
          handlers[ev] = fn
          if (ev === 'response') {
            queueMicrotask(() => {
              fn({ statusCode: 200, headers: { 'content-type': 'audio/mpeg' } })
              handlers.end?.()
            })
          }
          return fakeStream
        },
        pipe(dest) {
          dest.end()
          return dest
        },
        destroy() {},
      }
      return fakeStream
    },
  })

  function makeMockRes() {
    return {
      statusCode: 200,
      headersSent: false,
      headers: {},
      body: null,
      status(code) { this.statusCode = code; return this },
      json(payload) { this.body = payload; this.headersSent = true; return this },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v },
      writeHead(code, hdrs = {}) {
        this.statusCode = code
        Object.assign(this.headers, hdrs)
        this.headersSent = true
      },
      on() { return this },
      end() { this.headersSent = true },
    }
  }

  try {
    setUserSourcePolicy(memberB.id, 'disabled')
    setUserSourcePolicy(memberA.id, 'default')

    // 1) disabled 账号经 POST /api/radio/stations 写入未登记外部 URL，调 POST /api/play/url 与 GET /api/play/proxy 均被拒 403 SOURCE_POLICY_DISABLED
    const customUrl = 'https://8.8.8.8/r4-user-custom-bypass.mp3'
    const addCustom = await reqJson('POST', '/api/radio/stations', memberBToken, {
      name: 'User Custom Bypass FM',
      url: customUrl,
      source: 'user',
    })
    assert.equal(addCustom.status, 200)
    const customStationId = addCustom.json?.data?.id
    assert.ok(customStationId)

    const customSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: customStationId,
    })
    assert.equal(customSign.status, 403)
    assert.equal(customSign.json?.code, 'SOURCE_POLICY_DISABLED')

    const customProxy = await reqJson(
      'GET',
      `/api/play/proxy?url=${encodeURIComponent(customUrl)}&source=radio`,
      memberBToken,
    )
    assert.equal(customProxy.status, 403)
    assert.equal(customProxy.json?.code, 'SOURCE_POLICY_DISABLED')

    // 即使客户端在 POST /api/radio/stations 时伪造 source='radio-browser' 与合法 externalId 但填未登记 URL，也必须被拒 403
    const validCatalogUuid = 'rb-r4-legit-catalog-uuid-1'
    const validCatalogUrl = 'https://8.8.8.8/r4-legit-catalog-stream.mp3'
    upsertRadioBrowserStations([{
      stationuuid: validCatalogUuid,
      name: 'R4 Legit Public FM',
      url: validCatalogUrl,
      countrycode: 'CN',
      votes: 120,
    }])

    const spoofedUrl = 'https://8.8.8.8/r4-spoofed-external-id.mp3'
    const addSpoofed = await reqJson('POST', '/api/radio/stations', memberBToken, {
      name: 'Spoofed Catalog FM',
      url: spoofedUrl,
      source: 'radio-browser',
      externalId: validCatalogUuid,
    })
    assert.equal(addSpoofed.status, 200)
    const spoofedSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: addSpoofed.json?.data?.id,
    })
    assert.equal(spoofedSign.status, 403)
    assert.equal(spoofedSign.json?.code, 'SOURCE_POLICY_DISABLED')

    // 2) 用户先收藏合法公共目录电台，再经 PATCH /api/radio/stations/:id 改址为外部 URL（保留原 externalId），disabled 下签发与代理均被拒 403
    const addLegit = await reqJson('POST', '/api/radio/stations', memberBToken, {
      name: 'R4 Legit Public FM',
      url: validCatalogUrl,
      source: 'radio-browser',
      externalId: validCatalogUuid,
    })
    assert.equal(addLegit.status, 200)
    const legitStationId = addLegit.json?.data?.id
    assert.equal(addLegit.json?.data?.externalId, validCatalogUuid)

    // 先验证未篡改前合法公共目录收藏在 disabled 下正常放行（场景 4）
    const legitSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: legitStationId,
    })
    assert.equal(legitSign.status, 200)
    assert.equal(legitSign.json?.radio, true)
    const legitProxyParsed = new URL(legitSign.json.url, baseUrl)
    assert.equal(legitProxyParsed.searchParams.get('url'), validCatalogUrl)

    const legitRes = makeMockRes()
    await proxyHandler({
      method: 'GET',
      originalUrl: '/api/play/proxy',
      query: { url: legitProxyParsed.searchParams.get('url'), source: 'radio' },
      headers: {},
      user: memberB,
      on: () => {},
    }, legitRes)
    assert.equal(legitRes.statusCode, 200)
    assert.equal(upstreamCalls, 1)

    // 再经 PATCH 改址为未登记外部 URL（保留原 externalId）→ 立即按 403 SOURCE_POLICY_DISABLED 拒绝
    const tamperedUrl = 'https://8.8.8.8/r4-patched-evil-audio.mp3'
    const patched = await reqJson('PATCH', `/api/radio/stations/${encodeURIComponent(legitStationId)}`, memberBToken, {
      url: tamperedUrl,
    })
    assert.equal(patched.status, 200)
    assert.equal(patched.json?.data?.url, tamperedUrl)
    assert.equal(patched.json?.data?.externalId, validCatalogUuid, 'PATCH 改址后原 externalId 仍在记录中')

    const tamperedSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: legitStationId,
    })
    assert.equal(tamperedSign.status, 403)
    assert.equal(tamperedSign.json?.code, 'SOURCE_POLICY_DISABLED')

    const tamperedProxy = await reqJson(
      'GET',
      `/api/play/proxy?url=${encodeURIComponent(tamperedUrl)}&source=radio`,
      memberBToken,
    )
    assert.equal(tamperedProxy.status, 403)
    assert.equal(tamperedProxy.json?.code, 'SOURCE_POLICY_DISABLED')

    // 3) default 态播放个人自定义电台收藏后切换为 disabled，再用签发出的代理 URL 访问 /api/play/proxy 被拒 403
    const memberACustomUrl = 'https://8.8.8.8/r4-default-custom-favorite.mp3'
    const addMemberACustom = await reqJson('POST', '/api/radio/stations', memberAToken, {
      name: 'Default User Custom FM',
      url: memberACustomUrl,
      source: 'user',
    })
    assert.equal(addMemberACustom.status, 200)
    const memberACustomId = addMemberACustom.json?.data?.id
    assert.ok(memberACustomId)

    const defaultCustomSign = await reqJson('POST', '/api/play/url', memberAToken, {
      source: 'radio',
      radioStationId: memberACustomId,
    })
    assert.equal(defaultCustomSign.status, 200, 'default 账号应保持兼容正常播放个人自定义电台收藏')
    assert.match(String(defaultCustomSign.json?.url || ''), /\/api\/play\/proxy\?/)

    setUserSourcePolicy(memberA.id, 'disabled')
    const defaultCustomParsed = new URL(defaultCustomSign.json.url, baseUrl)
    const afterDisableCustomProxy = await reqJson(
      'GET',
      `${defaultCustomParsed.pathname}?url=${encodeURIComponent(defaultCustomParsed.searchParams.get('url'))}&source=radio`,
      memberAToken,
    )
    assert.equal(afterDisableCustomProxy.status, 403)
    assert.equal(afterDisableCustomProxy.json?.code, 'SOURCE_POLICY_DISABLED')

    // 4-extra) 根路径 URL 规范化兼容（索引无末尾斜杠，addStation 规范化带末尾斜杠）在 disabled 下零误伤
    const rootUuid = 'rb-r4-root-url-uuid'
    const rootIndexUrl = 'https://8.8.8.8:8000'
    upsertRadioBrowserStations([{
      stationuuid: rootUuid,
      name: 'R4 Root Path Public FM',
      url: rootIndexUrl,
      countrycode: 'CN',
      votes: 95,
    }])
    const addRootLegit = await reqJson('POST', '/api/radio/stations', memberBToken, {
      name: 'R4 Root Path Public FM',
      url: rootIndexUrl,
      source: 'radio-browser',
      externalId: rootUuid,
    })
    assert.equal(addRootLegit.status, 200)
    assert.equal(addRootLegit.json?.data?.url, 'https://8.8.8.8:8000/')

    const rootSign = await reqJson('POST', '/api/play/url', memberBToken, {
      source: 'radio',
      radioStationId: addRootLegit.json?.data?.id,
    })
    assert.equal(rootSign.status, 200)
    const rootProxyParsed = new URL(rootSign.json.url, baseUrl)
    const rootRes = makeMockRes()
    await proxyHandler({
      method: 'GET',
      originalUrl: '/api/play/proxy',
      query: { url: rootProxyParsed.searchParams.get('url'), source: 'radio' },
      headers: {},
      user: memberB,
      on: () => {},
    }, rootRes)
    assert.equal(rootRes.statusCode, 200)
    assert.equal(upstreamCalls, 2)
  } finally {
    unregisterPlugin('test.sp.radio.r4')
    setUserSourcePolicy(memberA.id, 'default')
    setUserSourcePolicy(memberB.id, 'disabled')
  }
})
