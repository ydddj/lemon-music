import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import express from 'express'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-plugin-access-test-'))
const configDir = path.join(tmpRoot, 'config')
fs.mkdirSync(configDir, { recursive: true })

process.env.CONFIG_PATH = configDir
process.env.LEMON_NATIVE = '1'

const { initDB } = await import('../db.js')
initDB(path.join(configDir, 'test.db'))

const { createSession, createUser } = await import('../utils/auth.js')
const { AUTH_COOKIE } = await import('../utils/authCookie.js')
const { apiRouter } = await import('../routes/index.js')
const { readPluginManifest } = await import('./loader.js')
const {
  enablePlugin,
  getEffectivePluginAccess,
  getPluginBootstrap,
  importPluginZip,
  listPluginCatalog,
  setPluginAccessOverride,
  uninstallPlugin,
} = await import('./pluginStore.js')
const { getPluginStatePath } = await import('./pluginPaths.js')
const { emitPluginEvent, subscribePluginEvent, unsubscribePluginEvents } = await import('./eventBus.js')
const { setLibraryUserData } = await import('../utils/libraryUserData.js')
const { syncPluginRoutesToRouter } = await import('../../src/utils/pluginRouteSync.js')

const adminUser = createUser({
  username: 'accadmin',
  password: 'Password123!',
  displayName: 'Admin',
  role: 'admin',
})
const normalUser = createUser({
  username: 'accuser',
  password: 'Password123!',
  displayName: 'NormalUser',
  role: 'user',
})
const adminSession = createSession(adminUser.id, true)
const userSession = createSession(normalUser.id, true)

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function createZipFile(filename, files) {
  const localParts = []
  const cdParts = []
  let offset = 0

  for (const [relPath, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(relPath.replace(/\\/g, '/'), 'utf8')
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const dataBuf = zlib.deflateRawSync(rawBuf)
    const crc = crc32(rawBuf)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, dataBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(dataBuf.length, 20)
    cd.writeUInt32LE(rawBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    cdParts.push(cd, nameBuf)

    offset += local.length + nameBuf.length + dataBuf.length
  }

  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  const zipPath = path.join(tmpRoot, filename)
  fs.writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]))
  return zipPath
}

function makeTestPluginZip(id, { access, capability, routePath, navName, assetContent = 'export function definePage() {}' }) {
  const manifest = {
    id,
    name: navName || id,
    version: '1.0.0',
    description: `test plugin ${id}`,
    engines: { lemonPlugin: 1 },
    main: 'index.js',
    permissions: ['routes', 'ui.routes', 'events.play', 'events.library'],
    contributes: { capabilities: [capability] },
  }
  if (access !== undefined) manifest.access = access

  const entryCode = `
import { Router } from 'express'

export async function activate(api) {
  api.registerCapabilities({
    apiVersion: 1,
    capabilities: { ${JSON.stringify(capability)}: { ok: true } },
  })
  const router = Router()
  router.get('/ping', (req, res) => {
    res.json({ ok: true, pluginId: api.pluginId, userRole: req.user?.role || '' })
  })
  api.registerHttpRouter(router)
  api.registerUi({
    nav: [{ id: '${id}-nav', name: ${JSON.stringify(navName || id)}, path: ${JSON.stringify(routePath)}, order: 10 }],
    routes: [{ name: 'Home', path: ${JSON.stringify(routePath)}, entry: 'web/page.js', styleEntry: 'web/style.css', order: 10 }],
  })
}
`
  return createZipFile(`${id}.zip`, {
    'lemon-plugin.json': JSON.stringify(manifest, null, 2),
    'index.js': entryCode,
    'web/page.js': assetContent,
    'web/style.css': '.demo { color: inherit; }',
  })
}

const app = express()
app.use(express.json())
app.use('/api', apiRouter)

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s))
})
const baseUrl = `http://127.0.0.1:${server.address().port}`

async function httpJson(urlPath, { method = 'GET', token = '', cookieToken = '', body } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (cookieToken) headers.Cookie = `${AUTH_COOKIE}=${encodeURIComponent(cookieToken)}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, text, json }
}

function createMockRouter(initialRoutes = []) {
  const map = new Map()
  const removedLog = []
  for (const r of initialRoutes) {
    if (r.name) map.set(r.name, { ...r })
  }
  return {
    removedLog,
    getRoutes: () => [...map.values()],
    hasRoute: (name) => map.has(name),
    addRoute: (record) => { map.set(record.name, record) },
    removeRoute: (name) => {
      removedLog.push(name)
      map.delete(name)
    },
  }
}

test.after(async () => {
  await new Promise((resolve) => server.close(resolve))
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('清单 access 字段解析：缺省为 all、支持 admin/all、非法值拒绝且内置预置默认为 all', () => {
  const makeDir = (name, manifestObj) => {
    const dir = path.join(tmpRoot, `manifest-${name}`)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'lemon-plugin.json'), JSON.stringify(manifestObj))
    return dir
  }
  const base = {
    id: 'test.manifest.check',
    name: 'Test',
    version: '1.0.0',
    engines: { lemonPlugin: 1 },
    main: 'index.js',
    permissions: [],
    contributes: { capabilities: ['demoCap'] },
  }

  assert.equal(readPluginManifest(makeDir('default', base)).access, 'all')
  assert.equal(readPluginManifest(makeDir('admin', { ...base, access: 'admin' })).access, 'admin')
  assert.equal(readPluginManifest(makeDir('all', { ...base, access: 'all' })).access, 'all')

  assert.throws(
    () => readPluginManifest(makeDir('bad-str', { ...base, access: 'superuser' })),
    (err) => err?.code === 'MANIFEST_INVALID',
  )
  assert.throws(
    () => readPluginManifest(makeDir('bad-num', { ...base, access: 123 })),
    (err) => err?.code === 'MANIFEST_INVALID',
  )

  const catalog = listPluginCatalog()
  for (const presetId of ['lemon.podcast', 'lemon.radio']) {
    const preset = catalog.plugins.find((p) => p.id === presetId)
    assert.ok(preset, `应包含内置预置插件 ${presetId}`)
    assert.equal(preset.defaultAccess, 'all')
    assert.equal(preset.accessOverride, null)
    assert.equal(preset.effectiveAccess, 'all')
  }
})

test('四层 fail-closed 拦截：bootstrap、ext、assets 与 PUT /api/plugins/access 实时覆盖及卸载清理', async () => {
  const adminPluginId = 'test.admin.tool'
  const publicPluginId = 'test.public.tool'

  await importPluginZip(makeTestPluginZip(adminPluginId, {
    access: 'admin',
    capability: 'mv',
    routePath: '/admin-tool',
    navName: '管理员工具',
    assetContent: 'export function definePage() { return { name: "AdminTool" } }',
  }))
  await importPluginZip(makeTestPluginZip(publicPluginId, {
    capability: 'publicDemo',
    routePath: '/public-tool',
    navName: '公共工具',
    assetContent: 'export function definePage() { return { name: "PublicTool" } }',
  }))

  // 1. GET /api/plugins 返回 defaultAccess/accessOverride/effectiveAccess，且普通用户看不到 admin 插件
  const adminList = await httpJson('/api/plugins', { token: adminSession.token })
  assert.equal(adminList.status, 200)
  const adminEntry = adminList.json.data.plugins.find((p) => p.id === adminPluginId)
  const publicEntry = adminList.json.data.plugins.find((p) => p.id === publicPluginId)
  assert.equal(adminEntry.defaultAccess, 'admin')
  assert.equal(adminEntry.accessOverride, null)
  assert.equal(adminEntry.effectiveAccess, 'admin')
  assert.equal(publicEntry.defaultAccess, 'all')
  assert.equal(publicEntry.accessOverride, null)
  assert.equal(publicEntry.effectiveAccess, 'all')

  const userList = await httpJson('/api/plugins', { token: userSession.token })
  assert.equal(userList.status, 200)
  assert.equal(userList.json.data.plugins.some((p) => p.id === adminPluginId), false)
  assert.equal(userList.json.data.plugins.some((p) => p.id === publicPluginId), true)
  assert.equal(userList.json.data.capabilities.includes('mv'), false)
  assert.equal(userList.json.data.capabilities.includes('publicDemo'), true)

  // 2. 第一层：GET /api/plugins/bootstrap 管理员全可见 vs 普通用户完全过滤
  const adminBoot = await httpJson('/api/plugins/bootstrap', { token: adminSession.token })
  assert.equal(adminBoot.status, 200)
  assert.equal(adminBoot.json.data.ui.nav.some((n) => n.pluginId === adminPluginId), true)
  assert.equal(adminBoot.json.data.ui.routes.some((r) => r.pluginId === adminPluginId), true)
  assert.equal(adminBoot.json.data.capabilities.includes('mv'), true)
  assert.equal(adminBoot.json.data.registry.details.some((d) => d.pluginId === adminPluginId), true)
  assert.equal(adminBoot.json.data.flags.hasMv, true)

  const userBoot = await httpJson('/api/plugins/bootstrap', { token: userSession.token })
  assert.equal(userBoot.status, 200)
  assert.equal(userBoot.json.data.plugins.some((p) => p.id === adminPluginId), false)
  assert.equal(userBoot.json.data.ui.nav.some((n) => n.pluginId === adminPluginId), false)
  assert.equal(userBoot.json.data.ui.routes.some((r) => r.pluginId === adminPluginId), false)
  assert.equal(userBoot.json.data.capabilities.includes('mv'), false)
  assert.equal(userBoot.json.data.registry.capabilities.includes('mv'), false)
  assert.equal(userBoot.json.data.registry.details.some((d) => d.pluginId === adminPluginId), false)
  assert.equal(userBoot.json.data.flags.hasMv, false)
  // 公共插件对普通用户保持正常可见
  assert.equal(userBoot.json.data.ui.nav.some((n) => n.pluginId === publicPluginId), true)
  assert.equal(userBoot.json.data.ui.routes.some((r) => r.pluginId === publicPluginId), true)
  assert.equal(userBoot.json.data.capabilities.includes('publicDemo'), true)
  // 无 user 时的 getPluginBootstrap 必须 fail-closed
  const anonBoot = getPluginBootstrap()
  assert.equal(anonBoot.ui.nav.some((n) => n.pluginId === adminPluginId), false)
  assert.equal(anonBoot.capabilities.includes('mv'), false)

  // 3. 第二层：/api/plugins/ext/:pluginId/* 管理员 200 vs 普通用户 403
  const adminExt = await httpJson(`/api/plugins/ext/${adminPluginId}/ping`, { token: adminSession.token })
  assert.equal(adminExt.status, 200)
  assert.equal(adminExt.json.ok, true)

  const userExt = await httpJson(`/api/plugins/ext/${adminPluginId}/ping`, { token: userSession.token })
  assert.equal(userExt.status, 403)
  assert.equal(userExt.json.code, 'PLUGIN_ADMIN_ONLY')

  const userPublicExt = await httpJson(`/api/plugins/ext/${publicPluginId}/ping`, { token: userSession.token })
  assert.equal(userPublicExt.status, 200)

  // 4. 第三层：/api/plugins/assets/:pluginId/*relPath 管理员 200（Cookie/Bearer）vs 普通用户/匿名 403
  const adminAssetCookie = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`, { cookieToken: adminSession.token })
  assert.equal(adminAssetCookie.status, 200)
  assert.match(adminAssetCookie.text, /AdminTool/)
  assert.match(String(adminAssetCookie.headers.get('cache-control') || ''), /no-store/)

  const adminAssetBearer = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`, { token: adminSession.token })
  assert.equal(adminAssetBearer.status, 200)

  const userAssetCookie = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`, { cookieToken: userSession.token })
  assert.equal(userAssetCookie.status, 403)
  assert.equal(userAssetCookie.json.code, 'PLUGIN_ADMIN_ONLY')

  const userAssetBearer = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`, { token: userSession.token })
  assert.equal(userAssetBearer.status, 403)
  assert.equal(userAssetBearer.json.code, 'PLUGIN_ADMIN_ONLY')

  const anonAsset = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`)
  assert.equal(anonAsset.status, 403)
  assert.equal(anonAsset.json.code, 'PLUGIN_ADMIN_ONLY')

  // all 插件静态资源保持兼容（匿名 / 普通用户均可加载）
  const anonPublicAsset = await httpJson(`/api/plugins/assets/${publicPluginId}/web/page.js`)
  assert.equal(anonPublicAsset.status, 200)
  assert.match(anonPublicAsset.text, /PublicTool/)

  // 5. PUT /api/plugins/access 鉴权与实时策略覆盖
  const userSetAccess = await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: userSession.token,
    body: { id: adminPluginId, access: 'all' },
  })
  assert.equal(userSetAccess.status, 403)

  const badAccess = await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: adminSession.token,
    body: { id: adminPluginId, access: 'owner' },
  })
  assert.equal(badAccess.status, 400)

  const missingPlugin = await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: adminSession.token,
    body: { id: 'test.not.installed', access: 'admin' },
  })
  assert.equal(missingPlugin.status, 404)

  // 管理员覆盖 adminPlugin 为 all -> 立即生效无需重启
  const openRes = await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: adminSession.token,
    body: { id: adminPluginId, access: 'all' },
  })
  assert.equal(openRes.status, 200)
  const openedItem = openRes.json.data.plugins.find((p) => p.id === adminPluginId)
  assert.equal(openedItem.defaultAccess, 'admin')
  assert.equal(openedItem.accessOverride, 'all')
  assert.equal(openedItem.effectiveAccess, 'all')

  const userExtAfterOpen = await httpJson(`/api/plugins/ext/${adminPluginId}/ping`, { token: userSession.token })
  assert.equal(userExtAfterOpen.status, 200)
  const userAssetAfterOpen = await httpJson(`/api/plugins/assets/${adminPluginId}/web/page.js`, { cookieToken: userSession.token })
  assert.equal(userAssetAfterOpen.status, 200)
  const userBootAfterOpen = await httpJson('/api/plugins/bootstrap', { token: userSession.token })
  assert.equal(userBootAfterOpen.json.data.ui.nav.some((n) => n.pluginId === adminPluginId), true)

  // 管理员恢复 default -> 立即重新收紧为 admin
  const resetRes = await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: adminSession.token,
    body: { id: adminPluginId, access: 'default' },
  })
  assert.equal(resetRes.status, 200)
  const resetItem = resetRes.json.data.plugins.find((p) => p.id === adminPluginId)
  assert.equal(resetItem.accessOverride, null)
  assert.equal(resetItem.effectiveAccess, 'admin')
  assert.equal((await httpJson(`/api/plugins/ext/${adminPluginId}/ping`, { token: userSession.token })).status, 403)

  // 6. 覆盖持久化 + 卸载时清理 accessOverrides 残留
  await httpJson('/api/plugins/access', {
    method: 'PUT',
    token: adminSession.token,
    body: { id: publicPluginId, access: 'admin' },
  })
  assert.equal(getEffectivePluginAccess(publicPluginId), 'admin')
  const stateBeforeUninstall = JSON.parse(fs.readFileSync(getPluginStatePath(), 'utf8'))
  assert.equal(stateBeforeUninstall.accessOverrides[publicPluginId], 'admin')

  await uninstallPlugin(publicPluginId)
  const stateAfterUninstall = JSON.parse(fs.readFileSync(getPluginStatePath(), 'utf8'))
  assert.equal(Object.prototype.hasOwnProperty.call(stateAfterUninstall.accessOverrides || {}, publicPluginId), false)

  await uninstallPlugin(adminPluginId)
})

test('第四层：事件总线 play.resolved 与 library.favorites.changed 非管理员隔离与动态策略切换', async () => {
  const adminPluginId = 'test.admin.events'
  const publicPluginId = 'test.public.events'

  await importPluginZip(makeTestPluginZip(adminPluginId, {
    access: 'admin',
    capability: 'adminEvtCap',
    routePath: '/admin-evt',
    navName: '管理事件插件',
  }))
  await importPluginZip(makeTestPluginZip(publicPluginId, {
    access: 'all',
    capability: 'publicEvtCap',
    routePath: '/public-evt',
    navName: '公共事件插件',
  }))

  const adminEvents = []
  const publicEvents = []

  subscribePluginEvent(adminPluginId, new Set(['events.play', 'events.library']), 'play.resolved', (p) => {
    adminEvents.push({ type: 'play.resolved', userId: p.userId })
  })
  subscribePluginEvent(adminPluginId, new Set(['events.play', 'events.library']), 'library.favorites.changed', (p) => {
    adminEvents.push({ type: 'library.favorites.changed', userId: p.userId })
  })
  subscribePluginEvent(publicPluginId, new Set(['events.play', 'events.library']), 'play.resolved', (p) => {
    publicEvents.push({ type: 'play.resolved', userId: p.userId })
  })
  subscribePluginEvent(publicPluginId, new Set(['events.play', 'events.library']), 'library.favorites.changed', (p) => {
    publicEvents.push({ type: 'library.favorites.changed', userId: p.userId })
  })

  try {
    // 1. 普通用户触发 play.resolved：仅 all 插件收到，admin 插件跳过
    await emitPluginEvent('play.resolved', {
      userId: normalUser.id,
      track: { name: '普通用户试听', singer: '歌手A', source: 'wy' },
      quality: '320k',
      local: false,
      resolvedAt: Date.now(),
    })
    assert.equal(adminEvents.length, 0, '普通用户 play.resolved 不得触发 admin 插件')
    assert.equal(publicEvents.length, 1, '普通用户 play.resolved 应正常触发 all 插件')

    // 2. 普通用户通过 setLibraryUserData 触发 library.favorites.changed：仅 all 插件收到，admin 插件跳过
    setLibraryUserData(normalUser.id, {
      favorites: [{ id: 'song-u1', name: '普通收藏曲', singer: '歌手B', source: 'wy' }],
    }, { origin: 'user' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(adminEvents.length, 0, '普通用户 library.favorites.changed 不得触发 admin 插件')
    assert.equal(publicEvents.length, 2, '普通用户 library.favorites.changed 应正常触发 all 插件')

    // 3. 管理员触发 play.resolved 与 library.favorites.changed：两插件均正常收到
    await emitPluginEvent('play.resolved', {
      userId: adminUser.id,
      track: { name: '管理员试听', singer: '歌手C', source: 'wy' },
      quality: 'flac',
      local: false,
      resolvedAt: Date.now(),
    })
    setLibraryUserData(adminUser.id, {
      favorites: [{ id: 'song-a1', name: '管理员收藏曲', singer: '歌手D', source: 'wy' }],
    }, { origin: 'user' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(adminEvents.length, 2, '管理员事件应正常触发 admin 插件')
    assert.equal(publicEvents.length, 4)

    // 4. 无 userId 的纯系统事件：admin 插件保持正常收到；未知 userId：fail-closed 跳过
    await emitPluginEvent('play.resolved', {
      track: { name: '系统后台事件', singer: '系统', source: 'local' },
      local: true,
      resolvedAt: Date.now(),
    })
    assert.equal(adminEvents.length, 3, '无用户上下文的系统事件应正常派发给 admin 插件')

    await emitPluginEvent('play.resolved', {
      userId: 'non-existent-user-id',
      track: { name: '幽灵用户事件', singer: '未知', source: 'wy' },
      local: false,
      resolvedAt: Date.now(),
    })
    assert.equal(adminEvents.length, 3, '未知 userId 必须 fail-closed 跳过 admin 插件')

    // 5. 管理员将 admin 插件策略改为 all 后，普通用户事件立即恢复触发
    setPluginAccessOverride(adminPluginId, 'all')
    await emitPluginEvent('play.resolved', {
      userId: normalUser.id,
      track: { name: '放开后的试听', singer: '歌手E', source: 'wy' },
      quality: '320k',
      local: false,
      resolvedAt: Date.now(),
    })
    assert.equal(adminEvents.length, 4, '策略改为 all 后普通用户事件应恢复触发')

    // 恢复 default 后再次隔离
    setPluginAccessOverride(adminPluginId, 'default')
    await emitPluginEvent('play.resolved', {
      userId: normalUser.id,
      track: { name: '收紧后的试听', singer: '歌手F', source: 'wy' },
      quality: '320k',
      local: false,
      resolvedAt: Date.now(),
    })
    assert.equal(adminEvents.length, 4, '恢复 default 后普通用户事件应再次被隔离')
  } finally {
    unsubscribePluginEvents(adminPluginId)
    unsubscribePluginEvents(publicPluginId)
    await uninstallPlugin(adminPluginId)
    await uninstallPlugin(publicPluginId)
  }
})

test('前端路由同步与管理 UI 契约：权限收紧/切号移除旧插件路由且管理页立即刷新', () => {
  const mockRouter = createMockRouter([
    { name: 'Login', path: '/login' },
    { name: 'Library', path: '/library' },
    { name: 'PluginStore', path: '/plugins' },
  ])
  const state = { dynamicNames: new Set(), lastSignature: '' }

  // 管理员登录态：同时挂载 admin 插件路由与 all 插件路由
  syncPluginRoutesToRouter(
    mockRouter,
    [
      { pluginId: 'lemon.chart-sync', name: 'Home', path: '/chart-sync', entry: 'web/page.js' },
      { pluginId: 'community.mv', name: 'MvHome', path: '/mv', entry: 'web/mv.js' },
    ],
    state,
    (row, safeName) => ({ name: safeName, path: row.path }),
  )
  assert.equal(mockRouter.hasRoute('plugin:lemon.chart-sync:Home'), true)
  assert.equal(mockRouter.hasRoute('plugin:community.mv:MvHome'), true)

  // 权限收紧或切换为普通用户后，bootstrap 不再包含 lemon.chart-sync：旧路由必须被干净移除
  syncPluginRoutesToRouter(
    mockRouter,
    [
      { pluginId: 'community.mv', name: 'MvHome', path: '/mv', entry: 'web/mv.js' },
    ],
    state,
    (row, safeName) => ({ name: safeName, path: row.path }),
  )
  assert.equal(mockRouter.hasRoute('plugin:lemon.chart-sync:Home'), false)
  assert.equal(mockRouter.removedLog.includes('plugin:lemon.chart-sync:Home'), true)
  assert.equal(mockRouter.hasRoute('plugin:community.mv:MvHome'), true)
  assert.equal(mockRouter.hasRoute('Library'), true)

  // 登出清空所有动态插件路由
  syncPluginRoutesToRouter(mockRouter, [], state, (row, safeName) => ({ name: safeName, path: row.path }))
  assert.equal(mockRouter.hasRoute('plugin:community.mv:MvHome'), false)
  assert.equal(mockRouter.hasRoute('Library'), true)
  assert.equal(mockRouter.hasRoute('PluginStore'), true)

  // 源码契约核验：管理页调用 setAccess + applyCatalog(loadPluginUi({ force: true }))，App.vue 切号/登出清理插件 UI 状态
  const storeVue = fs.readFileSync(path.resolve('src/views/PluginStore.vue'), 'utf8')
  const appVue = fs.readFileSync(path.resolve('src/App.vue'), 'utf8')
  const pluginUiSrc = fs.readFileSync(path.resolve('src/stores/pluginUi.js'), 'utf8')
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.setAccess\(/)
  assert.match(appVue, /resetPluginUiState\(\)/)
  assert.match(appVue, /loadPluginUi\(\{\s*force:\s*true\s*\}\)/)
  assert.match(pluginUiSrc, /export\s+function\s+resetPluginUiState\s*\(/)
})

test('能力型插件设为仅管理员后，宿主 requirePluginCapability 同步拦截普通用户并放行管理员', async () => {
  await enablePlugin('lemon.radio')
  try {
    // 默认 all：普通用户可访问 /api/radio/stations
    const before = await httpJson('/api/radio/stations', { token: userSession.token })
    assert.equal(before.status, 200)

    // 管理员覆盖为 admin：普通用户 403 PLUGIN_ADMIN_ONLY，管理员仍 200
    const setRes = await httpJson('/api/plugins/access', {
      method: 'PUT',
      token: adminSession.token,
      body: { id: 'lemon.radio', access: 'admin' },
    })
    assert.equal(setRes.status, 200)

    const userDenied = await httpJson('/api/radio/stations', { token: userSession.token })
    assert.equal(userDenied.status, 403)
    assert.equal(userDenied.json.code, 'PLUGIN_ADMIN_ONLY')

    const adminAllowed = await httpJson('/api/radio/stations', { token: adminSession.token })
    assert.equal(adminAllowed.status, 200)

    // 恢复 default 后普通用户恢复访问
    await httpJson('/api/plugins/access', {
      method: 'PUT',
      token: adminSession.token,
      body: { id: 'lemon.radio', access: 'default' },
    })
    const afterReset = await httpJson('/api/radio/stations', { token: userSession.token })
    assert.equal(afterReset.status, 200)
  } finally {
    setPluginAccessOverride('lemon.radio', 'default')
  }
})
