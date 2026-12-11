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
import {
  ACTIVE_SOURCE_KEY,
  SOURCE_POLICY_KEY,
  getGlobalActiveSourceIds,
  setGlobalDefaultSourceIds,
  getUserSourcePolicy,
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
import { playRouter } from '../routes/play.js'
import { searchRouter } from '../routes/search.js'
import { discoverRouter } from '../routes/discover.js'
import { backupRouter } from '../routes/backup.js'
import { subsonicRouter } from '../routes/subsonic.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-lh06-test-'))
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
  adminUser = createUser({ username: 'lh06_admin', password: 'password123', role: 'admin' })
  adminToken = createSession(adminUser.id).token
  memberA = createUser({ username: 'lh06_member_a', password: 'password123', role: 'user' })
  memberAToken = createSession(memberA.id).token
  memberB = createUser({ username: 'lh06_member_b', password: 'password123', role: 'user' })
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
    fetchToplists: async () => [],
  })
  registerCapabilities('test.lh06.online', {
    apiVersion: 1,
    capabilities: { playUrlResolve: {}, onlineSearch: {}, discover: {} },
  })

  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/source', requireAuth, sourceRouter)
  app.use('/api/settings', requireAuth, settingsRouter)
  app.use('/api/play', requireAuth, playRouter)
  app.use('/api/search', requireAuth, searchRouter)
  app.use('/api/discover', requireAuth, discoverRouter)
  app.use('/api/backup', requireAuth, backupRouter)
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
  unregisterPlugin('test.lh06.online')
  unbindOnlineMedia()
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('LH-06 #1: default 策略严格只读不写死 []，实时动态跟随全局默认变更', () => {
  const db = getDB()
  db.prepare('DELETE FROM user_settings WHERE user_id IN (?, ?) AND key IN (?, ?)')
    .run(memberA.id, memberB.id, ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)
  setGlobalDefaultSourceIds([])

  // 首次读取新用户时，全局为空 → 返回 []，且严禁向 user_settings 写入 '[]'
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), [])
  const rowAfterEmptyRead = db.prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(memberA.id, ACTIVE_SOURCE_KEY)
  assert.equal(rowAfterEmptyRead, undefined)

  // 管理员设置全员默认激活源后，未自定义用户立即动态可见，无需手动激活
  setGlobalDefaultSourceIds(['src_one', 'src_two'])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_two'])
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.equal(getUserSourceAccessSummary(memberA.id).isFollowingDefault, true)

  // 管理员再次调整全员默认，立即动态同步
  setGlobalDefaultSourceIds(['src_two'])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_two'])
  assert.deepEqual(listUserIdsUsingSource('src_two').includes(memberA.id), true)
})

test('LH-06 #2: custom 个人覆盖、reset-default 恢复、disabled 严格 fail-closed 与并集/移除清理', () => {
  setGlobalDefaultSourceIds(['src_one'])

  // memberA 个人操作自动切入 custom，不再受后续全局默认变更影响
  addActiveSourceId('src_three', memberA.id)
  assert.equal(getUserSourcePolicy(memberA.id), 'custom')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_three'])

  setGlobalDefaultSourceIds(['src_two'])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one', 'src_three'])
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), ['src_two'])

  // memberB 设为 disabled → 严格返回 []，即使人为写入遗留 source.active 也绝不生效
  setUserSourcePolicy(memberB.id, 'disabled')
  getDB().prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(memberB.id, ACTIVE_SOURCE_KEY, JSON.stringify(['src_three']))
  assert.equal(getUserSourcePolicy(memberB.id), 'disabled')
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), [])

  // union 仅包含全局默认 (src_two) + custom memberA (src_one, src_three)
  const union = new Set(getUnionActiveSourceIds())
  assert.equal(union.has('src_one'), true)
  assert.equal(union.has('src_two'), true)
  assert.equal(union.has('src_three'), true)
  assert.equal(isSourceActiveForAnyUser('src_three'), true)

  // memberA 恢复跟随默认后，仅剩 disabled 的 memberB 留有脏行 → union 与 isSourceActiveForAnyUser 必须彻底排除 src_three
  resetUserActiveSourcesToDefault(memberA.id)
  assert.equal(getUserSourcePolicy(memberA.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_two'])
  assert.equal(isSourceActiveForAnyUser('src_three'), false)
  assert.equal(getUnionActiveSourceIds().includes('src_three'), false)

  // removeActiveSourceIdFromAllUsers 同时移除全局默认与 custom 用户中的指定源
  saveActiveSourceIds(['src_one', 'src_two'], memberA.id)
  removeActiveSourceIdFromAllUsers('src_two')
  assert.deepEqual(getGlobalActiveSourceIds(), [])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), ['src_one'])
  assert.equal(removeActiveSourceId('src_one', memberA.id).length, 0)
})

test('LH-06 #3: 历史升级平滑迁移：管理员非空源升为全局默认、旧版写死 [] 恢复跟随、老自定义用户保留且不覆盖后续清空', () => {
  const db = getDB()
  // 模拟旧版升级前现场：
  // - settings['source.active'] = '[]'，无 source.defaultInitialized
  // - adminUser 有个人 ['src_one', 'src_two']（无 source.policy）
  // - memberA 被旧版惰性写死 '[]'（无 source.policy）
  // - memberB 有老自定义 ['src_three']（无 source.policy）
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
  // 3) 老自定义用户 memberB 保留原有 src_three 不丢失，且标记为 custom
  assert.equal(getUserSourcePolicy(memberB.id), 'custom')
  assert.deepEqual(getStoredActiveSourceIds(memberB.id), ['src_three'])

  // 4) 若管理员后续显式清空全员默认，再次重启迁移绝不重新覆写回非空
  setGlobalDefaultSourceIds([])
  migrateGlobalActiveSourcesToUsers()
  assert.deepEqual(getGlobalActiveSourceIds(), [])
  assert.deepEqual(getStoredActiveSourceIds(memberA.id), [])
})

test('LH-06 #4: HTTP 路由全链路：全局默认管理、沙箱同步、个人恢复默认、disabled 403 拦截与用户管理策略配置', async () => {
  unloadSource()
  // 重置所有用户策略为 default，全局默认为 []
  setGlobalDefaultSourceIds([])
  resetUserActiveSourcesToDefault(adminUser.id)
  resetUserActiveSourcesToDefault(memberA.id)
  resetUserActiveSourcesToDefault(memberB.id)

  // 1) 普通用户调用 PUT /api/source/default-active 返回 403
  const forbiddenDefault = await reqJson('PUT', '/api/source/default-active', memberAToken, { ids: ['src_one'] })
  assert.equal(forbiddenDefault.status, 403)

  // 2) 管理员传不存在的音源 ID 返回 400 SOURCE_NOT_FOUND
  const missingDefault = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_nonexistent'] })
  assert.equal(missingDefault.status, 400)
  assert.equal(missingDefault.json?.code, 'SOURCE_NOT_FOUND')

  // 3) 管理员设置全员默认 [src_one] → 沙箱自动加载 src_one，普通用户立即可见且可取链
  const setDef = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  assert.equal(setDef.status, 200)
  assert.deepEqual(setDef.json.ids, ['src_one'])
  assert.equal(getActiveSourceIds().includes('src_one'), true)

  // GET /api/source/list 保持返回数组（向后兼容），并带 isGlobalDefault 与 X-Lemon-Source-Policy
  const listArr = await reqJson('GET', '/api/source/list', memberAToken)
  assert.equal(listArr.status, 200)
  assert.equal(Array.isArray(listArr.json), true)
  assert.equal(listArr.headers.get('x-lemon-source-policy'), 'default')
  const oneInList = listArr.json.find((x) => x.id === 'src_one')
  assert.equal(oneInList?.active, true)
  assert.equal(oneInList?.isGlobalDefault, true)
  assert.equal('script' in oneInList, false)

  // GET /api/source/list?withMeta=1 与 GET /api/source/active 回传策略元数据且零源码泄露
  const listMeta = await reqJson('GET', '/api/source/list?withMeta=1', memberAToken)
  assert.equal(listMeta.status, 200)
  assert.equal(listMeta.json.sourcePolicy, 'default')
  assert.equal(listMeta.json.isFollowingDefault, true)
  assert.deepEqual(listMeta.json.globalDefaultIds, ['src_one'])

  const activeInfo = await reqJson('GET', '/api/source/active', memberAToken)
  assert.equal(activeInfo.status, 200)
  assert.equal(activeInfo.json.sourcePolicy, 'default')
  assert.equal(activeInfo.json.isFollowingDefault, true)
  assert.deepEqual(activeInfo.json.globalDefaultIds, ['src_one'])
  assert.deepEqual(activeInfo.json.ids, ['src_one'])

  // 4) 普通用户手动激活 src_two → 自动切为 custom 并加载 src_two；调用 /reset-default 恢复 default 并卸载无人的 src_two
  const actTwo = await reqJson('POST', '/api/source/activate/src_two', memberAToken)
  assert.equal(actTwo.status, 200)
  assert.equal(actTwo.json.sourcePolicy, 'custom')
  assert.deepEqual(actTwo.json.activeIds, ['src_one', 'src_two'])
  assert.equal(getActiveSourceIds().includes('src_two'), true)

  const resetA = await reqJson('POST', '/api/source/reset-default', memberAToken)
  assert.equal(resetA.status, 200)
  assert.equal(resetA.json.sourcePolicy, 'default')
  assert.equal(resetA.json.isFollowingDefault, true)
  assert.deepEqual(resetA.json.activeIds, ['src_one'])
  assert.equal(getActiveSourceIds().includes('src_two'), false)

  // 5) 管理员先激活 src_three，再一键 copyFromCurrent 同步为全员默认 → memberA 立即动态获得 [src_one, src_three]
  await reqJson('POST', '/api/source/activate/src_three', adminToken)
  const copyRes = await reqJson('PUT', '/api/source/default-active', adminToken, { copyFromCurrent: true })
  assert.equal(copyRes.status, 200)
  assert.deepEqual(copyRes.json.ids, ['src_one', 'src_three'])
  const memberAAfterCopy = await reqJson('GET', '/api/source/active', memberAToken)
  assert.deepEqual(memberAAfterCopy.json.ids, ['src_one', 'src_three'])

  // 6) 管理员通过用户管理接口将 memberB 设为 disabled → 严格 fail-closed
  const patchDisable = await reqJson('PATCH', `/api/auth/users/${memberB.id}`, adminToken, {
    sourcePolicy: 'disabled',
  })
  assert.equal(patchDisable.status, 200)
  assert.equal(patchDisable.json.user.sourcePolicy, 'disabled')
  assert.equal(patchDisable.json.user.activeSourceCount, 0)

  // disabled 用户所有激活/停用/重置/设置篡改/播放取链全部被拦截
  const disAct = await reqJson('POST', '/api/source/activate/src_one', memberBToken)
  assert.equal(disAct.status, 403)
  assert.equal(disAct.json?.code, 'SOURCE_POLICY_DISABLED')

  const disDeact = await reqJson('POST', '/api/source/deactivate/src_one', memberBToken)
  assert.equal(disDeact.status, 403)
  assert.equal(disDeact.json?.code, 'SOURCE_POLICY_DISABLED')

  const disBatch = await reqJson('POST', '/api/source/batch/activate', memberBToken, { ids: ['src_one'] })
  assert.equal(disBatch.status, 403)

  const disReset = await reqJson('POST', '/api/source/reset-default', memberBToken)
  assert.equal(disReset.status, 403)
  assert.equal(disReset.json?.code, 'SOURCE_POLICY_DISABLED')

  // PUT /api/settings 禁止普通用户篡改 source.policy 或 source.active
  const tamperPolicy = await reqJson('PUT', '/api/settings', memberBToken, { 'source.policy': 'default' })
  assert.equal(tamperPolicy.status, 403)
  const tamperActive = await reqJson('PUT', '/api/settings', memberBToken, { 'source.active': '["src_one"]' })
  assert.equal(tamperActive.status, 403)

  // disabled 用户读取 GET /api/settings 时 source.policy 必须为 disabled 且 source.active 权威回传 []
  const settingsB = await reqJson('GET', '/api/settings', memberBToken)
  assert.equal(settingsB.status, 200)
  assert.equal(settingsB.json['source.policy'], 'disabled')
  assert.equal(settingsB.json['source.active'], '[]')

  // disabled 用户播放取链严格失败（无激活音源）
  const playRes = await reqJson('POST', '/api/play/url', memberBToken, {
    source: 'tx',
    songId: 'disabled_check_1',
    quality: '128k',
  })
  assert.equal(playRes.status, 400)

  // 7) 管理员不能将管理员账号设为 disabled，也不能指定不存在的音源 ID
  const disableAdmin = await reqJson('PUT', `/api/auth/users/${adminUser.id}/source-policy`, adminToken, {
    sourcePolicy: 'disabled',
  })
  assert.equal(disableAdmin.status, 400)
  assert.equal(disableAdmin.json?.code, 'ADMIN_SOURCE_DISABLE_FORBIDDEN')

  const badCustom = await reqJson('PUT', `/api/auth/users/${memberB.id}/source-policy`, adminToken, {
    sourcePolicy: 'custom',
    sourceIds: ['src_does_not_exist'],
  })
  assert.equal(badCustom.status, 400)
  assert.equal(badCustom.json?.code, 'SOURCE_NOT_FOUND')

  // 8) 管理员为 memberB 独立指定 [src_two] → 自动加载沙箱 src_two，且用户列表准确展示策略与计数
  const setCustomB = await reqJson('PUT', `/api/auth/users/${memberB.id}/source-policy`, adminToken, {
    sourcePolicy: 'custom',
    sourceIds: ['src_two'],
  })
  assert.equal(setCustomB.status, 200)
  assert.equal(setCustomB.json.user.sourcePolicy, 'custom')
  assert.deepEqual(setCustomB.json.user.customSourceIds, ['src_two'])
  assert.equal(setCustomB.json.user.activeSourceCount, 1)
  assert.equal(getActiveSourceIds().includes('src_two'), true)

  const usersList = await reqJson('GET', '/api/auth/users', adminToken)
  assert.equal(usersList.status, 200)
  assert.deepEqual(usersList.json.globalDefaultSourceIds, ['src_one', 'src_three'])
  const listedA = usersList.json.users.find((u) => u.id === memberA.id)
  const listedB = usersList.json.users.find((u) => u.id === memberB.id)
  assert.equal(listedA.sourcePolicy, 'default')
  assert.equal(listedA.activeSourceCount, 2)
  assert.equal(listedB.sourcePolicy, 'custom')
  assert.deepEqual(listedB.customSourceIds, ['src_two'])
  assert.equal(listedB.activeSourceCount, 1)

  // 非管理员禁止访问 /api/auth/users
  const nonAdminUsers = await reqJson('GET', '/api/auth/users', memberAToken)
  assert.equal(nonAdminUsers.status, 403)

  // 9) 创建新用户时直接指定 sourcePolicy: 'custom' / 'disabled' 均正确生效，且非法 sourceIds 在建户前拦截
  const badCreate = await reqJson('POST', '/api/auth/users', adminToken, {
    username: 'lh06_bad_create',
    password: 'password123',
    role: 'user',
    sourcePolicy: 'custom',
    sourceIds: ['src_ghost_x'],
  })
  assert.equal(badCreate.status, 400)
  assert.equal(badCreate.json?.code, 'SOURCE_NOT_FOUND')

  const createdCustom = await reqJson('POST', '/api/auth/users', adminToken, {
    username: 'lh06_created_custom',
    password: 'password123',
    role: 'user',
    sourcePolicy: 'custom',
    sourceIds: ['src_one'],
  })
  assert.equal(createdCustom.status, 200)
  assert.equal(createdCustom.json.user.sourcePolicy, 'custom')
  assert.deepEqual(createdCustom.json.user.customSourceIds, ['src_one'])
  assert.equal(createdCustom.json.user.activeSourceCount, 1)
})

test('LH-06 #5 (HOST-LH06-001): disabled 策略在 getDisplaySources、搜索与发现路由全链路 fail-closed', async () => {
  // 确保全局默认有效（src_one 已加载）
  const setDef = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  assert.equal(setDef.status, 200)
  resetUserActiveSourcesToDefault(memberA.id)
  setUserSourcePolicy(memberB.id, 'disabled')

  // default 用户正常可见已激活平台
  const defaultSources = getDisplaySources(memberA.id)
  assert.ok(defaultSources.tx)
  assert.ok(defaultSources.wy)

  // disabled 用户 getDisplaySources 严格返回 {}，绝不回退 allAvailableSources()
  assert.deepEqual(getDisplaySources(memberB.id), {})

  // HTTP: GET /api/search/sources 返回 {}
  const searchSourcesDisabled = await reqJson('GET', '/api/search/sources', memberBToken)
  assert.equal(searchSourcesDisabled.status, 200)
  assert.deepEqual(searchSourcesDisabled.json?.sources, {})

  // HTTP: GET /api/search 与 /api/discover/toplists 对 disabled 用户严格返回 400 拦截
  const searchBlocked = await reqJson('GET', '/api/search?keyword=%E6%99%B4%E5%A4%A9&source=tx', memberBToken)
  assert.equal(searchBlocked.status, 400)

  const discoverBlocked = await reqJson('GET', '/api/discover/toplists?source=tx', memberBToken)
  assert.equal(discoverBlocked.status, 400)

  // 确认 default 用户在全局默认为空时，仍保持既有回退行为不破坏
  setGlobalDefaultSourceIds([])
  const fallbackDisplay = getDisplaySources(memberA.id)
  assert.ok(Object.keys(fallbackDisplay).length > 0)
  // 而 disabled 用户在全局默认为空时依旧严格为 {}
  assert.deepEqual(getDisplaySources(memberB.id), {})
})

test('LH-06 #6 (HOST-LH06-002): 堵住 PUT /api/settings、backup/import 与 Subsonic 用户管理 3 处策略与沙箱旁路', async () => {
  const db = getDB()
  // 1) PUT /api/settings 对所有角色（含管理员）一律拒接直写 source.policy 与 source.active
  const adminTamperPolicy = await reqJson('PUT', '/api/settings', adminToken, { 'source.policy': 'disabled' })
  assert.equal(adminTamperPolicy.status, 403)
  assert.equal(adminTamperPolicy.json?.code, 'FORBIDDEN')
  assert.deepEqual(adminTamperPolicy.json?.keys, ['source.policy'])
  assert.notEqual(getUserSourcePolicy(adminUser.id), 'disabled')

  const adminTamperActive = await reqJson('PUT', '/api/settings', adminToken, { 'source.active': '["src_three"]' })
  assert.equal(adminTamperActive.status, 403)
  assert.equal(adminTamperActive.json?.code, 'FORBIDDEN')
  assert.deepEqual(adminTamperActive.json?.keys, ['source.active'])

  // 2) POST /api/backup/import 跳过直接写入 source.active 与 source.policy，保留策略单一权威源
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
  const importedActiveRowA = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
    .get(memberA.id, ACTIVE_SOURCE_KEY)
  assert.equal(importedActiveRowA, undefined)
  const importedThemeA = db.prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = 'ui.theme'")
    .get(memberA.id)
  assert.equal(importedThemeA?.value, 'dark')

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
  const importedActiveRowB = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
    .get(memberB.id, ACTIVE_SOURCE_KEY)
  assert.equal(importedActiveRowB, undefined)

  // 3) Subsonic updateUser 将 disabled 普通用户提权为 admin 时自动解除 disabled -> default
  const subPromoteUser = createUser({ username: 'lh06_sub_promote', password: 'password123', role: 'user' })
  setUserSourcePolicy(subPromoteUser.id, 'disabled')
  assert.equal(getUserSourcePolicy(subPromoteUser.id), 'disabled')

  const subUpdateRes = await reqJson(
    'GET',
    `/rest/updateUser.view?f=json&v=1.16.1&c=lh06test&u=lh06_admin&p=password123&username=lh06_sub_promote&adminRole=true`,
    null,
  )
  assert.equal(subUpdateRes.status, 200)
  assert.equal(subUpdateRes.json?.['subsonic-response']?.status, 'ok')
  assert.equal(findUserById(subPromoteUser.id)?.role, 'admin')
  assert.equal(getUserSourcePolicy(subPromoteUser.id), 'default')
  assert.deepEqual(getStoredActiveSourceIds(subPromoteUser.id), ['src_one'])

  // 4) Subsonic deleteUser 删除独占 custom 音源用户后，自动触发 syncSourceSandboxes 卸载孤儿沙箱
  // 先确保 src_two 未被任何其他用户或全局默认占用
  await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one'] })
  resetUserActiveSourcesToDefault(adminUser.id)
  resetUserActiveSourcesToDefault(memberA.id)
  setUserSourcePolicy(memberB.id, 'disabled')

  const subCustomCreate = await reqJson('POST', '/api/auth/users', adminToken, {
    username: 'lh06_sub_custom_del',
    password: 'password123',
    role: 'user',
    sourcePolicy: 'custom',
    sourceIds: ['src_two'],
  })
  assert.equal(subCustomCreate.status, 200)
  assert.equal(getActiveSourceIds().includes('src_two'), true)

  const subDeleteRes = await reqJson(
    'GET',
    `/rest/deleteUser.view?f=json&v=1.16.1&c=lh06test&u=lh06_admin&p=password123&username=lh06_sub_custom_del`,
    null,
  )
  assert.equal(subDeleteRes.status, 200)
  assert.equal(subDeleteRes.json?.['subsonic-response']?.status, 'ok')
  assert.equal(getActiveSourceIds().includes('src_two'), false)
})

test('LH-06 #7 (HOST-LH06-003): refresh-meta 返回 isGlobalDefault 且空 user_apis 迁移不引入无效历史 ID', async () => {
  const db = getDB()
  const setDef = await reqJson('PUT', '/api/source/default-active', adminToken, { ids: ['src_one', 'src_three'] })
  assert.equal(setDef.status, 200)

  const refreshRes = await reqJson('POST', '/api/source/refresh-meta', adminToken)
  assert.equal(refreshRes.status, 200)
  assert.equal(Array.isArray(refreshRes.json), true)
  const itemOne = refreshRes.json.find((x) => x.id === 'src_one')
  const itemTwo = refreshRes.json.find((x) => x.id === 'src_two')
  const itemThree = refreshRes.json.find((x) => x.id === 'src_three')
  assert.equal(itemOne?.isGlobalDefault, true)
  assert.equal(itemTwo?.isGlobalDefault, false)
  assert.equal(itemThree?.isGlobalDefault, true)

  // 当 user_apis 为空时，migrateGlobalActiveSourcesToUsers 不得将历史残余无效 ID 迁入全局默认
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
