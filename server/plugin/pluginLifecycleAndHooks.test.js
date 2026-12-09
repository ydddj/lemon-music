import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import express from 'express'

// 在加载宿主模块前准备隔离临时环境，避免污染任何真实配置/库
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-plugin-hooks-test-'))
const configDir = path.join(tmpRoot, 'config')
const sharedDownloadDir = path.join(tmpRoot, 'downloads-shared')
const sharedMusicDir = path.join(tmpRoot, 'music-shared')
const personalMusicDirA = path.join(tmpRoot, 'music-user-a')
const personalDownloadDirA = path.join(tmpRoot, 'downloads-user-a')
const personalMusicDirB = path.join(tmpRoot, 'music-user-b')
const personalDownloadDirB = path.join(tmpRoot, 'downloads-user-b')

for (const d of [
  configDir,
  sharedDownloadDir,
  sharedMusicDir,
  personalMusicDirA,
  personalDownloadDirA,
  personalMusicDirB,
  personalDownloadDirB,
]) {
  fs.mkdirSync(d, { recursive: true })
}

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = sharedDownloadDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(path.join(configDir, 'test.db'))

const { createUser } = await import('../utils/auth.js')
const { setDownloadAllowed } = await import('../utils/downloadPermission.js')
const {
  addMusicPath,
  addPersonalMusicPath,
  setDownloadSavePath,
  setPathsAccessPolicy,
  setPersonalDownloadSavePath,
} = await import('../utils/filePaths.js')
const {
  registerCapabilities,
  unregisterPlugin,
  hasCapability,
} = await import('./capabilityRegistry.js')
const { getPluginHttpRouter } = await import('./httpRegistry.js')
const {
  activatePluginDir,
  deactivatePluginModule,
  isPluginActive,
} = await import('./loader.js')
const {
  bootPlugins,
  disablePlugin,
  enablePlugin,
  importPluginZip,
  uninstallPlugin,
} = await import('./pluginStore.js')
const { getPluginStatePath } = await import('./pluginPaths.js')
const {
  emitPluginEvent,
  getPluginEventListenerCount,
  hasPluginEventListeners,
  subscribePluginEvent,
  unsubscribePluginEvents,
} = await import('./eventBus.js')
const { createPluginServices } = await import('./pluginServices.js')
const { setLibraryUserData } = await import('../utils/libraryUserData.js')
const { playRouter, buildPlayResolvedPayload } = await import('../routes/play.js')
const { saveActiveSourceIds } = await import('../utils/activeSources.js')
const { loadSource, unloadSource } = await import('../sourceManager.js')
const {
  normalizePluginRouteName,
  syncPluginRoutesToRouter,
} = await import('../../src/utils/pluginRouteSync.js')

// 构造合法的最小标准 zip（仅 STORE method=0，兼容 unzipWithNode）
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

function createZipBuffer(files) {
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
    local.writeUInt16LE(8, 8) // deflate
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

  return Buffer.concat([...localParts, cdBuf, eocd])
}

function writeTestZip(name, files) {
  const zipPath = path.join(tmpRoot, name)
  fs.writeFileSync(zipPath, createZipBuffer(files))
  return zipPath
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function createMockRouter(initialRoutes = []) {
  const map = new Map()
  for (const r of initialRoutes) {
    map.set(r.name || r.path, { ...r })
  }
  const removedLog = []
  return {
    removedLog,
    getRoutes() {
      return [...map.values()]
    },
    hasRoute(name) {
      return map.has(name)
    },
    addRoute(record) {
      map.set(record.name || record.path, { ...record })
    },
    removeRoute(name) {
      removedLog.push(name)
      map.delete(name)
    },
  }
}

// 准备测试用户与基础目录设置
addMusicPath(sharedMusicDir)
setDownloadSavePath(sharedDownloadDir)

const adminUser = createUser({
  username: 'hook_admin',
  password: 'Password123!',
  role: 'admin',
})
const userA = createUser({
  username: 'hook_user_a',
  password: 'Password123!',
  role: 'user',
})
const userB = createUser({
  username: 'hook_user_b',
  password: 'Password123!',
  role: 'user',
})

// 为 A / B 配置 personal 隔离目录，验证查重与路径策略隔离
setPathsAccessPolicy(userA.id, 'personal')
setPersonalDownloadSavePath(userA.id, personalDownloadDirA, { enable: true })
addPersonalMusicPath(userA.id, personalMusicDirA)

setPathsAccessPolicy(userB.id, 'personal')
setPersonalDownloadSavePath(userB.id, personalDownloadDirB, { enable: true })
addPersonalMusicPath(userB.id, personalMusicDirB)

test.after(() => {
  try {
    getDB().close()
  } catch {}
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {}
})

test('BUG-007: deactivate 在原实例执行并停止定时器，覆盖升级先停旧再启新，bootPlugins({ force }) 生效', async () => {
  globalThis.__lemonLifecycleLog = []
  globalThis.__lemonTimerTicks = { v1: 0, v2: 0 }

  const pluginId = 'test.lifecycle.timer'
  const v1Zip = writeTestZip('timer-v1.zip', {
    'lemon-plugin.json': JSON.stringify({
      id: pluginId,
      name: 'Timer Plugin',
      version: '1.0.0',
      engines: { lemonPlugin: 1 },
      main: 'index.js',
      permissions: ['routes', 'events.play'],
      contributes: { capabilities: ['testTimerCap'] },
    }),
    'package.json': JSON.stringify({ type: 'module', private: true }),
    'index.js': `
      import { Router } from 'express'
      let timer = null
      const instanceTag = 'v1-' + Math.random().toString(36).slice(2, 6)
      globalThis.__lemonLifecycleLog.push('module-load:v1')
      export async function activate(api) {
        globalThis.__lemonLifecycleLog.push('activate:' + instanceTag)
        // 先注册 router 与事件，再 registerCapabilities，验证不会互相误删
        const router = Router()
        router.get('/ping', (_req, res) => res.json({ version: '1.0.0' }))
        api.registerHttpRouter(router)
        api.on('play.resolved', () => {})
        api.registerCapabilities({ apiVersion: 1, capabilities: { testTimerCap: { v: 1 } } })
        timer = setInterval(() => {
          globalThis.__lemonTimerTicks.v1 += 1
        }, 15)
      }
      export async function deactivate(ctx) {
        globalThis.__lemonLifecycleLog.push('deactivate:' + instanceTag + ':plugin=' + (ctx?.pluginId || ''))
        if (timer) {
          clearInterval(timer)
          timer = null
        }
      }
    `,
  })

  const v2Zip = writeTestZip('timer-v2.zip', {
    'lemon-plugin.json': JSON.stringify({
      id: pluginId,
      name: 'Timer Plugin',
      version: '2.0.0',
      engines: { lemonPlugin: 1 },
      main: 'index.js',
      permissions: ['routes', 'events.play'],
      contributes: { capabilities: ['testTimerCap'] },
    }),
    'package.json': JSON.stringify({ type: 'module', private: true }),
    'index.js': `
      let timer = null
      const instanceTag = 'v2-' + Math.random().toString(36).slice(2, 6)
      globalThis.__lemonLifecycleLog.push('module-load:v2')
      export async function activate(api) {
        globalThis.__lemonLifecycleLog.push('activate:' + instanceTag)
        api.on('play.resolved', () => {})
        api.registerCapabilities({ apiVersion: 1, capabilities: { testTimerCap: { v: 2 } } })
        timer = setInterval(() => {
          globalThis.__lemonTimerTicks.v2 += 1
        }, 15)
      }
      export async function deactivate(ctx) {
        globalThis.__lemonLifecycleLog.push('deactivate:' + instanceTag + ':plugin=' + (ctx?.pluginId || ''))
        if (timer) {
          clearInterval(timer)
          timer = null
        }
      }
    `,
  })

  // 1. 导入 v1：验证 router/events/cap 全部保留且定时器工作
  await importPluginZip(v1Zip)
  assert.equal(isPluginActive(pluginId), true)
  assert.equal(hasCapability('testTimerCap'), true)
  assert.ok(getPluginHttpRouter(pluginId), 'registerCapabilities 不应误删同插件已注册的 HTTP 路由')
  assert.equal(getPluginEventListenerCount('play.resolved', pluginId), 1)

  await delay(50)
  assert.ok(globalThis.__lemonTimerTicks.v1 >= 1, 'v1 定时器应已开始触发')

  // 2. 停用 v1：应在原实例上执行 deactivate（module-load:v1 仅出现 1 次）且定时器彻底停止
  await disablePlugin(pluginId)
  assert.equal(isPluginActive(pluginId), false)
  assert.equal(hasCapability('testTimerCap'), false)
  assert.equal(getPluginEventListenerCount('play.resolved', pluginId), 0)

  const v1TicksAfterDisable = globalThis.__lemonTimerTicks.v1
  await delay(55)
  assert.equal(globalThis.__lemonTimerTicks.v1, v1TicksAfterDisable, '停用后 v1 定时器不得再触发')

  const v1ModuleLoads = globalThis.__lemonLifecycleLog.filter((x) => x === 'module-load:v1')
  assert.equal(v1ModuleLoads.length, 1, '停用时绝不得重新 import 加载新模块实例')

  // 验证 activate 与 deactivate 是同一个 instanceTag
  const actEntry = globalThis.__lemonLifecycleLog.find((x) => x.startsWith('activate:v1-'))
  const deactEntry = globalThis.__lemonLifecycleLog.find((x) => x.startsWith('deactivate:v1-'))
  assert.ok(actEntry && deactEntry)
  const tag = actEntry.slice('activate:'.length)
  assert.equal(deactEntry, `deactivate:${tag}:plugin=${pluginId}`)

  // 3. 重新启用 v1，然后用 v2 覆盖升级：必须先停 v1 原实例再启 v2
  globalThis.__lemonLifecycleLog = []
  globalThis.__lemonTimerTicks = { v1: 0, v2: 0 }
  await enablePlugin(pluginId)
  await delay(40)
  assert.ok(globalThis.__lemonTimerTicks.v1 >= 1)

  await importPluginZip(v2Zip)
  const v1TicksAtUpgrade = globalThis.__lemonTimerTicks.v1
  await delay(55)
  assert.equal(globalThis.__lemonTimerTicks.v1, v1TicksAtUpgrade, '覆盖升级后旧版 v1 定时器必须已停止')
  assert.ok(globalThis.__lemonTimerTicks.v2 >= 1, '新版 v2 定时器应已启动')

  const idxDeactV1 = globalThis.__lemonLifecycleLog.findIndex((x) => x.startsWith('deactivate:v1-'))
  const idxActV2 = globalThis.__lemonLifecycleLog.findIndex((x) => x.startsWith('activate:v2-'))
  assert.ok(idxDeactV1 >= 0 && idxActV2 > idxDeactV1, '覆盖升级必须顺序执行旧 deactivate -> 新 activate')

  // 4. bootPlugins({ force: true }) 验证：修改 state 移除插件后，非 force 走缓存，force 会停用下线插件
  await bootPlugins() // 初始化首次 bootPromise
  const statePath = getPluginStatePath()
  const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  rawState.enabled = rawState.enabled.filter((x) => x !== pluginId)
  fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2))

  await bootPlugins() // 默认命中缓存，仍处于激活态
  assert.equal(isPluginActive(pluginId), true)

  await bootPlugins({ force: true }) // 强制重引导后应停用已从 state 移除的插件
  assert.equal(isPluginActive(pluginId), false)
  const v2TicksAfterForceBoot = globalThis.__lemonTimerTicks.v2
  await delay(55)
  assert.equal(globalThis.__lemonTimerTicks.v2, v2TicksAfterForceBoot, 'force boot 停用后 v2 定时器必须停止')

  await uninstallPlugin(pluginId)
  delete globalThis.__lemonLifecycleLog
  delete globalThis.__lemonTimerTicks
})

test('BUG-007: activate 中途抛错自动回滚清理注册项', async () => {
  const dir = path.join(tmpRoot, 'broken-plugin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'lemon-plugin.json'), JSON.stringify({
    id: 'test.broken.rollback',
    name: 'Broken Plugin',
    version: '1.0.0',
    engines: { lemonPlugin: 1 },
    main: 'index.js',
    permissions: ['routes', 'events.play'],
    contributes: { capabilities: ['brokenCap'] },
  }))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  fs.writeFileSync(path.join(dir, 'index.js'), `
    import { Router } from 'express'
    export async function activate(api) {
      api.registerHttpRouter(Router())
      api.on('play.resolved', () => {})
      throw new Error('boom during activate')
    }
  `)

  await assert.rejects(() => activatePluginDir(dir), /boom during activate/)
  assert.equal(isPluginActive('test.broken.rollback'), false)
  assert.equal(getPluginHttpRouter('test.broken.rollback'), null)
  assert.equal(getPluginEventListenerCount('play.resolved', 'test.broken.rollback'), 0)
})

test('BUG-007: 前端 syncPluginRoutesToRouter 强制 plugin:${pluginId}: 前缀并保护宿主保留路由与路径', () => {
  const mockRouter = createMockRouter([
    { name: 'Login', path: '/login' },
    { name: 'Library', path: '/library' },
    { name: 'Settings', path: '/settings' },
    { name: 'PluginStore', path: '/plugins' },
  ])
  const state = { dynamicNames: new Set(), lastSignature: '' }

  const registered = syncPluginRoutesToRouter(
    mockRouter,
    [
      // 试图用宿主核心路由名 Library（路径不同）-> 应被隔离加上 plugin:<id>: 前缀，不删宿主 Library
      { pluginId: 'com.evil.demo', name: 'Library', path: '/evil-page', entry: 'web/page.js' },
      // 试图覆盖宿主保留路径 /settings -> 必须被拒绝
      { pluginId: 'com.evil.demo', name: 'HijackSettings', path: '/settings', entry: 'web/hijack.js' },
      // 试图覆盖根路径 / -> 必须被拒绝
      { pluginId: 'com.evil.demo', name: 'HijackRoot', path: '/', entry: 'web/root.js' },
      // 合法插件路由（已带前缀）
      { pluginId: 'lemon.ai-recommend', name: 'plugin:lemon.ai-recommend:home', path: '/ai-recommend', entry: 'web/page.js' },
    ],
    state,
    (row, safeName) => ({ name: safeName, path: row.path }),
  )

  assert.equal(normalizePluginRouteName('com.demo', 'Home'), 'plugin:com.demo:Home')
  assert.equal(normalizePluginRouteName('com.demo', 'plugin:com.demo:Home'), 'plugin:com.demo:Home')

  // 宿主核心路由完全不受破坏，且从未被 removeRoute
  assert.equal(mockRouter.hasRoute('Library'), true)
  assert.equal(mockRouter.hasRoute('Settings'), true)
  assert.equal(mockRouter.hasRoute('Login'), true)
  assert.equal(mockRouter.hasRoute('PluginStore'), true)
  assert.equal(mockRouter.removedLog.includes('Library'), false)
  assert.equal(mockRouter.removedLog.includes('Settings'), false)

  // 插件路由均带 plugin:${pluginId}: 前缀，非法宿主路径被拦截
  assert.equal(registered.length, 2)
  assert.equal(mockRouter.hasRoute('plugin:com.evil.demo:Library'), true)
  assert.equal(mockRouter.hasRoute('plugin:lemon.ai-recommend:home'), true)
  assert.equal(mockRouter.hasRoute('plugin:com.evil.demo:HijackSettings'), false)
  assert.equal(mockRouter.hasRoute('plugin:com.evil.demo:HijackRoot'), false)

  // 卸载插件后清空动态路由，宿主保留路由依然完好
  syncPluginRoutesToRouter(mockRouter, [], state, (row, safeName) => ({ name: safeName, path: row.path }))
  assert.equal(mockRouter.hasRoute('plugin:com.evil.demo:Library'), false)
  assert.equal(mockRouter.hasRoute('plugin:lemon.ai-recommend:home'), false)
  assert.equal(mockRouter.hasRoute('Library'), true)
  assert.equal(mockRouter.hasRoute('Settings'), true)
})

test('BUG-008: PluginStore.vue 状态变更统一强制刷新 loadPluginUi({ force: true }) 且 plugins.js 支持 force 穿透 TTL', () => {
  const storeVue = fs.readFileSync(path.resolve('src/views/PluginStore.vue'), 'utf8')
  const pluginUiSrc = fs.readFileSync(path.resolve('src/stores/pluginUi.js'), 'utf8')
  const pluginsStoreSrc = fs.readFileSync(path.resolve('src/stores/plugins.js'), 'utf8')

  assert.match(storeVue, /import\s*\{\s*loadPluginUi\s*\}\s*from\s*'\.\.\/stores\/pluginUi\.js'/)
  assert.match(storeVue, /await\s+loadPluginUi\(\{\s*force:\s*true\s*\}\)/)
  assert.doesNotMatch(storeVue, /refreshPluginBootstrap\(\s*\)/, 'PluginStore.vue 不得再调用无 force 的 refreshPluginBootstrap()')
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.enable/)
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.disable/)
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.uninstall/)
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.importZip/)
  assert.match(storeVue, /await\s+applyCatalog\(await\s+api\.plugins\.installOnline/)

  assert.match(pluginUiSrc, /export\s+async\s+function\s+loadPluginUi\s*\(\{\s*force\s*=\s*false\s*\}\s*=\s*\{\}\)/)
  assert.match(pluginUiSrc, /await\s+refreshPluginBootstrap\(\{\s*force\s*\}\)/)
  assert.match(pluginUiSrc, /syncPluginUiRoutes\(\)/)
  assert.match(pluginsStoreSrc, /if\s*\(!force\s*&&\s*loading\)\s*return\s+loading/)
})

test('事件总线: 权限门控、异步错误隔离、payload 克隆隔离与 unregisterPlugin 自动解绑', async () => {
  // 1. 权限不足或未知事件被拒
  assert.throws(
    () => subscribePluginEvent('p.noperm', new Set([]), 'play.resolved', () => {}),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'events.play',
  )
  assert.throws(
    () => subscribePluginEvent('p.noperm', new Set(['events.play']), 'library.favorites.changed', () => {}),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'events.library',
  )
  assert.throws(
    () => subscribePluginEvent('p.noperm', new Set(['events.play', 'events.library']), 'unknown.event', () => {}),
    (err) => err?.code === 'UNKNOWN_PLUGIN_EVENT',
  )

  // 2. 异步错误隔离与 payload 篡改隔离
  const received = []
  let syncAfterEmit = false
  subscribePluginEvent('p.bad.sync', new Set(['events.play']), 'play.resolved', (payload) => {
    payload.track.name = 'TAMPERED'
    throw new Error('sync crash')
  })
  subscribePluginEvent('p.bad.async', new Set(['events.play']), 'play.resolved', async () => {
    throw new Error('async rejection')
  })
  const unsubGood = subscribePluginEvent('p.good', new Set(['events.play']), 'play.resolved', (payload) => {
    received.push({ syncAfterEmit, payload })
  })

  const emitPromise = emitPluginEvent('play.resolved', {
    userId: userA.id,
    track: { name: '晴天', singer: '周杰伦', source: 'wy' },
    quality: 'flac',
    mimeType: 'audio/flac',
    local: false,
    resolvedAt: 123456,
  })
  syncAfterEmit = true
  await emitPromise

  assert.equal(received.length, 1, '前两个监听器异常不得影响第三个监听器')
  assert.equal(received[0].syncAfterEmit, true, '派发必须为异步微任务，绝不阻塞主链路同步执行')
  assert.equal(received[0].payload.track.name, '晴天', '监听器修改 payload 不得污染其他监听器')

  // 3. 手动 unsubscribe 与 unregisterPlugin 自动解绑
  unsubGood()
  assert.equal(getPluginEventListenerCount('play.resolved', 'p.good'), 0)

  unregisterPlugin('p.bad.sync')
  unregisterPlugin('p.bad.async')
  assert.equal(hasPluginEventListeners('play.resolved'), false)
})

test('play.resolved: POST /api/play/url 成功返回后异步触发且严格不包含 ticket/token/cookie 或带鉴权参数 URL', async () => {
  const sampleAudio = path.join(personalMusicDirA, '晴天 - 周杰伦.flac')
  fs.writeFileSync(sampleAudio, Buffer.from('fLaC-mock-audio-bytes'))

  const captured = []
  const unsub = subscribePluginEvent('p.play.watcher', new Set(['events.play']), 'play.resolved', (payload) => {
    captured.push(payload)
  })

  try {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      req.user = { id: userA.id, role: 'user' }
      req.authToken = 'SUPER_SECRET_SESSION_TOKEN_999'
      next()
    })
    app.use('/api/play', playRouter)

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      const port = server.address().port
      const resp = await fetch(`http://127.0.0.1:${port}/api/play/url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          localPath: sampleAudio,
          name: '晴天',
          singer: '周杰伦',
          album: '叶惠美',
          source: 'local',
          picUrl: '/api/tag/cover?path=a.flac&ticket=LEAK_TICKET_123&token=LEAK_TOKEN_456&cookie=SID',
        }),
      })
      const json = await resp.json()
      assert.equal(resp.status, 200)
      assert.equal(json.ok, true)

      await delay(30)
      assert.equal(captured.length, 1)
      const ev = captured[0]
      assert.equal(ev.userId, userA.id)
      assert.equal(ev.local, true)
      assert.equal(ev.mimeType, 'audio/flac')
      assert.equal(ev.track.name, '晴天')
      assert.equal(ev.track.singer, '周杰伦')
      assert.equal(typeof ev.resolvedAt, 'number')

      const serialized = JSON.stringify(ev)
      assert.equal('url' in ev, false, '事件载荷不得包含播放 url 字段')
      assert.doesNotMatch(serialized, /SUPER_SECRET_SESSION_TOKEN_999|LEAK_TICKET_123|LEAK_TOKEN_456|ticket=|token=|cookie=/i)
    } finally {
      await new Promise((r) => server.close(r))
    }

    // 额外验证在线流 payload 构造也剥离了上游签名 URL 与封面内嵌凭据
    const onlinePayload = buildPlayResolvedPayload(
      {
        user: { id: userA.id },
        body: {
          songId: '12345',
          source: 'wy',
          name: '七里香',
          singer: '周杰伦',
          quality: 'flac',
          picUrl: 'https://alice:SUPER_PASS_777@img.example.com/a.jpg?token=SECRET_IMG_TOKEN&w=300',
        },
      },
      {
        rel: '/api/play/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsong.flac%3Fticket%3DABC&source=wy',
        extra: {},
      },
    )
    assert.equal(onlinePayload.local, false)
    assert.equal(onlinePayload.quality, 'flac')
    assert.equal(onlinePayload.mimeType, 'audio/flac')
    assert.equal(onlinePayload.track.picUrl, 'https://img.example.com/a.jpg?w=300')
    assert.doesNotMatch(
      JSON.stringify(onlinePayload),
      /alice|SUPER_PASS_777|SECRET_IMG_TOKEN|cdn\.example\.com|ticket=|token=/i,
    )

    // 协议相对 URL 同样剥离内嵌凭据与敏感查询参数
    const protoRelPayload = buildPlayResolvedPayload(
      {
        user: { id: userA.id },
        body: {
          songId: '12346',
          source: 'wy',
          name: '东风破',
          singer: '周杰伦',
          picUrl: '//bob:PASS_888@img.example.com/b.jpg?ticket=LEAK_PROTO&size=200',
        },
      },
      { rel: '', extra: {} },
    )
    assert.equal(protoRelPayload.track.picUrl, 'https://img.example.com/b.jpg?size=200')
    assert.doesNotMatch(JSON.stringify(protoRelPayload), /bob|PASS_888|LEAK_PROTO|ticket=/i)
  } finally {
    unsub()
  }
})

test('library.favorites.changed: 按需计算 diff、透传 origin (user/subsonic/backup) 且剥离敏感字段', async () => {
  const events = []
  const unsub = subscribePluginEvent('p.fav.watcher', new Set(['events.library']), 'library.favorites.changed', (payload) => {
    events.push(payload)
  })

  try {
    // 1. 用户新增收藏 -> origin: 'user'（同时验证 picUrl/img 敏感查询参数、扩展字段与嵌套对象剥离）
    setLibraryUserData(userA.id, {
      favorites: [
        {
          id: 'wy:1',
          name: '稻香',
          singer: '周杰伦',
          source: 'wy',
          token: 'SHOULD_STRIP',
          ticket: 'NO_LEAK',
          accessToken: 'ACCESS_SHOULD_STRIP',
          password: 'PWD_SHOULD_STRIP',
          apiKey: 'APIKEY_SHOULD_STRIP',
          secret: 'SECRET_SHOULD_STRIP',
          meta: {
            accessToken: 'NESTED_ACCESS',
            refreshToken: 'NESTED_REFRESH',
            note: 'ok',
          },
          picUrl: 'https://favuser:FAV_PASS_999@img.example.com/c.jpg?token=FAV_IMG_TOKEN&access_token=AT123&jwt=JWT999&w=200',
          img: '/api/tag/cover?path=a.flac&ticket=FAV_REL_TICKET&cookie=SID123&sid=S1',
        },
      ],
    }, { origin: 'user' })
    await delay(25)
    assert.equal(events.length, 1)
    assert.equal(events[0].userId, userA.id)
    assert.equal(events[0].origin, 'user')
    assert.equal(events[0].added.length, 1)
    assert.equal(events[0].removed.length, 0)
    assert.equal(events[0].added[0].name, '稻香')
    assert.equal('token' in events[0].added[0], false)
    assert.equal('ticket' in events[0].added[0], false)
    assert.equal('accessToken' in events[0].added[0], false)
    assert.equal('password' in events[0].added[0], false)
    assert.equal('apiKey' in events[0].added[0], false)
    assert.equal('secret' in events[0].added[0], false)
    assert.equal(events[0].added[0].meta?.note, 'ok')
    assert.equal('accessToken' in (events[0].added[0].meta || {}), false)
    assert.equal('refreshToken' in (events[0].added[0].meta || {}), false)
    assert.equal(events[0].added[0].picUrl, 'https://img.example.com/c.jpg?w=200')
    assert.equal(events[0].added[0].img, '/api/tag/cover?path=a.flac')
    assert.doesNotMatch(
      JSON.stringify(events[0]),
      /favuser|FAV_PASS_999|FAV_IMG_TOKEN|FAV_REL_TICKET|SID123|SHOULD_STRIP|NO_LEAK|ACCESS_SHOULD_STRIP|PWD_SHOULD_STRIP|APIKEY_SHOULD_STRIP|SECRET_SHOULD_STRIP|NESTED_ACCESS|NESTED_REFRESH|AT123|JWT999/i,
    )

    // 2. 相同列表再次写入 -> 无 diff，不应触发事件
    setLibraryUserData(userA.id, {
      favorites: [
        { id: 'wy:1', name: '稻香', singer: '周杰伦', source: 'wy' },
      ],
    }, { origin: 'user' })
    await delay(25)
    assert.equal(events.length, 1)

    // 3. Subsonic 新增收藏 -> origin: 'subsonic'
    setLibraryUserData(userA.id, {
      favorites: [
        { id: 'wy:1', name: '稻香', singer: '周杰伦', source: 'wy' },
        { id: 'wy:2', name: '夜曲', singer: '周杰伦', source: 'wy' },
      ],
    }, { origin: 'subsonic' })
    await delay(25)
    assert.equal(events.length, 2)
    assert.equal(events[1].origin, 'subsonic')
    assert.deepEqual(events[1].added.map((x) => x.name), ['夜曲'])
    assert.equal(events[1].removed.length, 0)

    // 4. 备份恢复替换 -> origin: 'backup'（便于插件过滤跳过）
    setLibraryUserData(userA.id, {
      favorites: [
        { id: 'wy:3', name: '青花瓷', singer: '周杰伦', source: 'wy' },
      ],
    }, { origin: 'backup' })
    await delay(25)
    assert.equal(events.length, 3)
    assert.equal(events[2].origin, 'backup')
    assert.deepEqual(events[2].added.map((x) => x.name), ['青花瓷'])
    assert.deepEqual(events[2].removed.map((x) => x.name).sort(), ['夜曲', '稻香'])
  } finally {
    unsub()
  }
})

test('api.services: 权限门控、用户目录查重隔离与下载入队策略边界', async () => {
  // 在用户 A 的专属下载目录准备一首已存在的曲目
  const existingTrackFile = path.join(personalDownloadDirA, '花海 - 周杰伦.flac')
  fs.writeFileSync(existingTrackFile, Buffer.from('fLaC-existing'))

  // 1. 无权限服务拒绝调用
  const noPermServices = createPluginServices({ pluginId: 'p.no.perm', permissions: new Set([]) })
  await assert.rejects(
    () => noPermServices.checkTrackExistsInLibrary(userA.id, { name: '花海', singer: '周杰伦' }),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'library.read',
  )
  await assert.rejects(
    () => noPermServices.enqueueDownload(userA.id, { name: '晴天', singer: '周杰伦', source: 'wy' }),
    (err) => err?.code === 'PERMISSION_DENIED' && err?.permission === 'download.enqueue',
  )

  // 2. checkTrackExistsInLibrary: 用户隔离与无效 userId 拦截
  const enqueuedCalls = []
  const fullServices = createPluginServices({
    pluginId: 'p.tee.save',
    permissions: new Set(['library.read', 'download.enqueue']),
    enqueueImpl: (uid, tasks, opts) => {
      enqueuedCalls.push({ uid, tasks, opts })
      return { added: ['dl_mock_1'], skipped: 0 }
    },
  })

  await assert.rejects(
    () => fullServices.checkTrackExistsInLibrary('non_existent_user', { name: '花海', singer: '周杰伦' }),
    (err) => err?.code === 'USER_NOT_FOUND',
  )

  const hitA = await fullServices.checkTrackExistsInLibrary(userA.id, { name: '花海', singer: '周杰伦' })
  assert.equal(hitA.exists, true)
  assert.equal(hitA.files.includes(existingTrackFile), true)

  const hitB = await fullServices.checkTrackExistsInLibrary(userB.id, { name: '花海', singer: '周杰伦' })
  assert.equal(hitB.exists, false, '用户 B 绝不得查到用户 A 专属目录里的曲目')

  // 3. enqueueDownload 门控：缺 onlineDownload 能力拒绝
  unregisterPlugin('test.online.dl.cap')
  await assert.rejects(
    () => fullServices.enqueueDownload(userA.id, { name: '兰亭序', singer: '周杰伦', source: 'wy' }),
    (err) => err?.code === 'PLUGIN_CAPABILITY_DISABLED' && err?.capabilityId === 'onlineDownload',
  )

  // 注册 onlineDownload 能力
  registerCapabilities('test.online.dl.cap', {
    apiVersion: 1,
    capabilities: { onlineDownload: {} },
  })

  try {
    // 4. 用户被禁下载时拒绝
    setDownloadAllowed(userA.id, false)
    await assert.rejects(
      () => fullServices.enqueueDownload(userA.id, { name: '兰亭序', singer: '周杰伦', source: 'wy' }),
      (err) => err?.code === 'DOWNLOAD_FORBIDDEN',
    )
    setDownloadAllowed(userA.id, true)

    // 5. 无激活音源时拒绝
    await assert.rejects(
      () => fullServices.enqueueDownload(userA.id, { name: '兰亭序', singer: '周杰伦', source: 'wy' }),
      (err) => err?.code === 'NO_ACTIVE_SOURCE',
    )

    // 加载一个最小测试音源脚本并激活
    const testScript = `/*!
 * @name Test Source
 * @version 1.0.0
 */
globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, () => Promise.resolve('https://example.com/a.mp3'))
globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, {
  sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] } }
})`
    await loadSource('test_src_1', testScript)
    saveActiveSourceIds(['test_src_1'])
    saveActiveSourceIds(['test_src_1'], userA.id)
    saveActiveSourceIds(['test_src_1'], adminUser.id)

    // 6. 路径策略与目录穿越边界拦截
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy' },
        { savePath: personalDownloadDirB },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy' },
        { savePath: '/etc' },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy' },
        { listName: '../../escape' },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy', replacePath: path.join(personalDownloadDirB, 'x.mp3') },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )
    // 即使 replacePath 位于当前用户自己的合法下载目录内，也必须一律禁止（防 download.js 重新激活 forceOverwrite）
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy', replacePath: existingTrackFile },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )
    await assert.rejects(
      () => fullServices.enqueueDownload(
        userA.id,
        { name: '兰亭序', singer: '周杰伦', source: 'wy' },
        { replacePath: existingTrackFile },
      ),
      (err) => err?.code === 'DOWNLOAD_PATH_FORBIDDEN',
    )

    // 7. skipIfExists 去重短路
    const skippedRes = await fullServices.enqueueDownload(
      userA.id,
      { name: '花海', singer: '周杰伦', source: 'wy' },
      { skipIfExists: true },
    )
    assert.equal(skippedRes.ok, true)
    assert.equal(skippedRes.skipped, 1)
    assert.equal(skippedRes.reason, 'already_exists')
    assert.equal(enqueuedCalls.length, 0)

    // 8. 合法入队：受控策略透传、forceOverwrite 强制 false
    const okRes = await fullServices.enqueueDownload(
      userA.id,
      {
        songId: '9988',
        name: '兰亭序',
        singer: '周杰伦',
        album: '魔杰座',
        source: 'wy',
        forceOverwrite: true, // 插件试图强覆写，必须被宿主洗成 false
      },
      { quality: 'flac', listName: '边听边存' },
    )
    assert.equal(okRes.ok, true)
    assert.deepEqual(okRes.added, ['dl_mock_1'])
    assert.equal(okRes.pathPolicy, 'personal')
    assert.equal(okRes.pathMode, 'personal')
    assert.equal(enqueuedCalls.length, 1)
    assert.equal(enqueuedCalls[0].uid, userA.id)
    assert.equal(enqueuedCalls[0].tasks[0].replacePath, '')
    assert.equal(enqueuedCalls[0].tasks[0].forceOverwrite, false)
    assert.equal(enqueuedCalls[0].tasks[0].listName, '边听边存')
    assert.equal(enqueuedCalls[0].tasks[0].batchId, 'plugin:p.tee.save')

    // 管理员即使 download.allowed 设置为 false 仍允许下载（对齐 isDownloadAllowedForUser）
    setDownloadAllowed(adminUser.id, false)
    const adminRes = await fullServices.enqueueDownload(
      adminUser.id,
      { songId: '9989', name: '以父之名', singer: '周杰伦', source: 'wy' },
    )
    assert.equal(adminRes.ok, true)
  } finally {
    unloadSource('test_src_1')
    unregisterPlugin('test.online.dl.cap')
    unsubscribePluginEvents('p.tee.save')
  }
})

test('activate(api) 端到端集成: api.on 与 api.services 按 manifest.permissions 严格门控并随停用解绑', async () => {
  globalThis.__lemonE2eCaptured = []
  const dir = path.join(tmpRoot, 'e2e-hooks-plugin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'lemon-plugin.json'), JSON.stringify({
    id: 'test.e2e.hooks',
    name: 'E2E Hooks Plugin',
    version: '1.0.0',
    engines: { lemonPlugin: 1 },
    main: 'index.js',
    // 仅授予 events.library + library.read，不授予 events.play 与 download.enqueue
    permissions: ['events.library', 'library.read'],
    contributes: { capabilities: ['testE2eHooksCap'] },
  }))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  fs.writeFileSync(path.join(dir, 'index.js'), `
    export async function activate(api) {
      api.registerCapabilities({ apiVersion: 1, capabilities: { testE2eHooksCap: { ok: true } } })
      // 未授权 events.play 应抛 PERMISSION_DENIED
      let playDeniedCode = ''
      try { api.on('play.resolved', () => {}) } catch (e) { playDeniedCode = e?.code || '' }
      // 未授权 download.enqueue 应抛 PERMISSION_DENIED
      let dlDeniedCode = ''
      try { await api.services.enqueueDownload('u', { name: 'a', source: 'wy' }) } catch (e) { dlDeniedCode = e?.code || '' }
      globalThis.__lemonE2eCaptured.push({ playDeniedCode, dlDeniedCode, servicesFrozen: Object.isFrozen(api.services) })
      api.on('library.favorites.changed', (ev) => {
        globalThis.__lemonE2eCaptured.push({ event: 'fav', origin: ev.origin, addedCount: ev.added.length })
      })
    }
  `)

  try {
    await activatePluginDir(dir)
    assert.equal(globalThis.__lemonE2eCaptured.length, 1)
    assert.equal(globalThis.__lemonE2eCaptured[0].playDeniedCode, 'PERMISSION_DENIED')
    assert.equal(globalThis.__lemonE2eCaptured[0].dlDeniedCode, 'PERMISSION_DENIED')
    assert.equal(globalThis.__lemonE2eCaptured[0].servicesFrozen, true)
    assert.equal(getPluginEventListenerCount('library.favorites.changed', 'test.e2e.hooks'), 1)

    await deactivatePluginModule(dir, 'test.e2e.hooks')
    assert.equal(getPluginEventListenerCount('library.favorites.changed', 'test.e2e.hooks'), 0)
  } finally {
    await deactivatePluginModule(dir, 'test.e2e.hooks')
    delete globalThis.__lemonE2eCaptured
  }
})

test('uiRegistry: 服务端拒绝插件登记宿主保留路径与路由名', async () => {
  const {
    registerPluginUi,
    unregisterPluginUi,
    getPluginUiSnapshot,
  } = await import('./uiRegistry.js')

  registerPluginUi('test.ui.guard', {
    nav: [
      { id: 'bad-lib', name: '抢曲库', path: '/library' },
      { id: 'ok-mv', name: 'MV', path: '/mv' },
    ],
    routes: [
      { name: 'Settings', path: '/settings', entry: 'web/bad.js' },
      { name: 'Library', path: '/plugin-ok', entry: 'web/bad2.js' },
      { name: 'MvHome', path: '/mv', entry: 'web/mv.js' },
      { name: 'PodcastClash', path: '/podcasts/demo', entry: 'web/p.js' },
    ],
  })

  try {
    const snap = getPluginUiSnapshot()
    const mine = {
      nav: snap.nav.filter((n) => n.pluginId === 'test.ui.guard'),
      routes: snap.routes.filter((r) => r.pluginId === 'test.ui.guard'),
    }
    assert.deepEqual(mine.nav.map((n) => n.path), ['/mv'])
    assert.deepEqual(mine.routes.map((r) => r.path), ['/mv'])
    assert.deepEqual(mine.routes.map((r) => r.name), ['MvHome'])
  } finally {
    unregisterPluginUi('test.ui.guard')
  }
})

test('onlineCatalog: 自定义商店地址拒绝回环/私网/云元数据 SSRF 地址', async () => {
  const { addPluginStoreCatalog, fetchAndValidateStoreCatalog } = await import('./onlineCatalog.js')
  const blockedUrls = [
    'http://127.0.0.1:8080/catalog.json',
    'http://localhost/catalog.json',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.201/catalog.json',
    'http://192.168.1.1/catalog.json',
    'http://[::1]/catalog.json',
  ]
  for (const badUrl of blockedUrls) {
    await assert.rejects(
      () => addPluginStoreCatalog({ name: 'bad', url: badUrl }),
      (err) => err?.code === 'INVALID_STORE_URL',
      `addPluginStoreCatalog must reject ${badUrl}`,
    )
    await assert.rejects(
      () => fetchAndValidateStoreCatalog(badUrl),
      (err) => err?.code === 'INVALID_STORE_URL',
      `fetchAndValidateStoreCatalog must reject ${badUrl}`,
    )
  }
})

test('CS-R2-002: api.services 音质证据、skipOnlyIfMeetsFloor 放行/跳过、跨用户隔离与 durationMs 透传', async () => {
  const makeMp3 = (bitrateKbps = 128, frameCount = 4) => {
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
  const makeFlac = ({ sampleRate = 44100, bitsPerSample = 16, channels = 2, totalSamples = 441000 } = {}) => {
    const header = Buffer.from('fLaC', 'ascii')
    const blockHead = Buffer.from([0x80, 0x00, 0x00, 0x22])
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

  // 在用户 A 目录构造各类真实本地音频样本
  const lossy128Path = path.join(personalDownloadDirA, '夜曲 - 周杰伦.mp3')
  fs.writeFileSync(lossy128Path, makeMp3(128))

  const unknownMp3Path = path.join(personalDownloadDirA, '枫 - 周杰伦.mp3')
  fs.writeFileSync(unknownMp3Path, Buffer.from('not-a-valid-mp3-header'))

  const mixed320Path = path.join(personalDownloadDirA, '发如雪 - 周杰伦.mp3')
  const mixedFlacPath = path.join(personalDownloadDirA, '发如雪 - 周杰伦.flac')
  fs.writeFileSync(mixed320Path, makeMp3(320))
  fs.writeFileSync(mixedFlacPath, makeFlac({ sampleRate: 44100, bitsPerSample: 16 }))

  // 仅 Live 版本（不得被原曲误命中）
  const liveOnlyPath = path.join(personalDownloadDirA, '搁浅 (Live) - 周杰伦.flac')
  fs.writeFileSync(liveOnlyPath, makeFlac())

  // 同曲超过 5 个副本文件，验证 matchedFiles 截断为前 5 条且全部过用户目录边界
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(
      path.join(personalDownloadDirA, `珊瑚海 - 周杰伦 (${i}).mp3`),
      makeMp3(i === 6 ? 320 : 128),
    )
  }

  const enqueuedCalls = []
  const services = createPluginServices({
    pluginId: 'p.chart.sync',
    permissions: new Set(['library.read', 'download.enqueue']),
    enqueueImpl: (uid, tasks, opts) => {
      enqueuedCalls.push({ uid, tasks, opts })
      return { added: [`dl_cs_${enqueuedCalls.length}`], skipped: 0 }
    },
  })

  // 1. 默认调用保持旧契约字段，不额外附带音质探测结果
  const legacyHit = await services.checkTrackExistsInLibrary(userA.id, { name: '夜曲', singer: '周杰伦' })
  assert.equal(legacyHit.exists, true)
  assert.equal(legacyHit.count, 1)
  assert.equal('bestFile' in legacyHit, false)
  assert.equal('matchedFiles' in legacyHit, false)

  // 2. includeQuality=true（无 floor）：返回音质证据且 meetsQualityFloor 为 null
  const qNoFloor = await services.checkTrackExistsInLibrary(userA.id, {
    name: '夜曲',
    singer: '周杰伦',
    includeQuality: true,
  })
  assert.equal(qNoFloor.exists, true)
  assert.equal(qNoFloor.bestQuality, '128k')
  assert.equal(qNoFloor.isLossless, false)
  assert.equal(qNoFloor.meetsQualityFloor, null)
  assert.equal(qNoFloor.bestFile?.filePath, lossy128Path)
  assert.equal(qNoFloor.bestFile?.format, 'mp3')
  assert.equal(qNoFloor.matchedFiles.length, 1)

  // 3. 有损 128k 对照 flac / 320k / 128k 底线
  const q128VsFlac = await services.checkTrackExistsInLibrary(userA.id, {
    name: '夜曲',
    singer: '周杰伦',
    qualityFloor: 'FLAC',
  })
  assert.equal(q128VsFlac.qualityVerified, true)
  assert.equal(q128VsFlac.verifiedQuality, '128k')
  assert.equal(q128VsFlac.bestQuality, '128k')
  assert.equal(q128VsFlac.isLossless, false)
  assert.equal(q128VsFlac.meetsQualityFloor, false)
  assert.equal(q128VsFlac.qualityMatchStatus, 'verified_below')

  const q128Vs128 = await services.checkTrackExistsInLibrary(userA.id, {
    name: '夜曲',
    singer: '周杰伦',
    qualityFloor: '128k',
  })
  assert.equal(q128Vs128.qualityVerified, true)
  assert.equal(q128Vs128.meetsQualityFloor, true)
  assert.equal(q128Vs128.qualityMatchStatus, 'verified_meet')

  // 4. 探测失败的未知码率 MP3 与损坏假 FLAC：严格判 unverified，绝不盲判达标
  const qUnknownVsFlac = await services.checkTrackExistsInLibrary(userA.id, {
    name: '枫',
    singer: '周杰伦',
    qualityFloor: 'flac',
  })
  assert.equal(qUnknownVsFlac.qualityVerified, false)
  assert.equal(qUnknownVsFlac.verifiedQuality, '')
  assert.equal(qUnknownVsFlac.bestQuality, '')
  assert.equal(qUnknownVsFlac.isLossless, false)
  assert.equal(qUnknownVsFlac.meetsQualityFloor, false)
  assert.equal(qUnknownVsFlac.qualityMatchStatus, 'unverified')

  const qUnknownVs128 = await services.checkTrackExistsInLibrary(userA.id, {
    name: '枫',
    singer: '周杰伦',
    qualityFloor: '128k',
  })
  assert.equal(qUnknownVs128.qualityVerified, false)
  assert.equal(qUnknownVs128.meetsQualityFloor, false)
  assert.equal(qUnknownVs128.qualityMatchStatus, 'unverified')

  const fakeFlacFile = path.join(personalDownloadDirA, '轨迹 - 周杰伦.flac')
  fs.writeFileSync(fakeFlacFile, Buffer.from('fLaC-invalid-header-bytes'))
  const qFakeFlac = await services.checkTrackExistsInLibrary(userA.id, {
    name: '轨迹',
    singer: '周杰伦',
    qualityFloor: 'flac',
  })
  assert.equal(qFakeFlac.exists, true)
  assert.equal(qFakeFlac.qualityVerified, false)
  assert.equal(qFakeFlac.verifiedQuality, '')
  assert.equal(qFakeFlac.isLossless, false)
  assert.equal(qFakeFlac.meetsQualityFloor, false)
  assert.equal(qFakeFlac.qualityMatchStatus, 'unverified')

  // 5. 混合 320k + FLAC：择优为 FLAC，满足 flac 底线但不满足 hires 底线
  const qMixedFlac = await services.checkTrackExistsInLibrary(userA.id, {
    name: '发如雪',
    singer: '周杰伦',
    qualityFloor: 'flac',
  })
  assert.equal(qMixedFlac.bestFile?.filePath, mixedFlacPath)
  assert.equal(qMixedFlac.qualityVerified, true)
  assert.equal(qMixedFlac.verifiedQuality, 'flac')
  assert.equal(qMixedFlac.bestQuality, 'flac')
  assert.equal(qMixedFlac.isLossless, true)
  assert.equal(qMixedFlac.meetsQualityFloor, true)
  assert.equal(qMixedFlac.qualityMatchStatus, 'verified_meet')

  const qMixedHires = await services.checkTrackExistsInLibrary(userA.id, {
    name: '发如雪',
    singer: '周杰伦',
    qualityFloor: 'hires',
  })
  assert.equal(qMixedHires.meetsQualityFloor, false)
  assert.equal(qMixedHires.qualityMatchStatus, 'verified_below')

  // 6. Live 版本不被原曲误命中
  const qLiveMiss = await services.checkTrackExistsInLibrary(userA.id, {
    name: '搁浅',
    singer: '周杰伦',
    includeQuality: true,
    qualityFloor: 'flac',
  })
  assert.equal(qLiveMiss.exists, false)
  assert.equal(qLiveMiss.bestFile, null)
  assert.equal(qLiveMiss.meetsQualityFloor, false)

  // 7. matchedFiles 截断为最多 5 条且按音质择优排序；跨用户完全隔离
  const qMany = await services.checkTrackExistsInLibrary(userA.id, {
    name: '珊瑚海',
    singer: '周杰伦',
    includeQuality: true,
  })
  assert.equal(qMany.count, 6)
  assert.equal(qMany.matchedFiles.length, 5)
  assert.equal(qMany.bestQuality, '320k')
  assert.equal(qMany.matchedFiles[0].quality, '320k')
  assert.ok(qMany.matchedFiles.every((f) => f.filePath.startsWith(personalDownloadDirA)))

  const qUserBMiss = await services.checkTrackExistsInLibrary(userB.id, {
    name: '发如雪',
    singer: '周杰伦',
    includeQuality: true,
    qualityFloor: 'flac',
  })
  assert.equal(qUserBMiss.exists, false)
  assert.equal(qUserBMiss.bestFile, null)
  assert.equal(qUserBMiss.bestQuality, '')
  assert.equal(qUserBMiss.isLossless, false)
  assert.equal(qUserBMiss.meetsQualityFloor, false)
  assert.deepEqual(qUserBMiss.matchedFiles, [])

  // 8. enqueueDownload: skipIfExists / skipOnlyIfMeetsFloor / durationMs 透传
  registerCapabilities('test.cs.r2.cap', {
    apiVersion: 1,
    capabilities: { onlineDownload: {} },
  })
  const testScript = `/*!
 * @name Test Source CS-R2
 * @version 1.0.0
 */
globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, () => Promise.resolve('https://example.com/a.mp3'))
globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, {
  sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] } }
})`
  await loadSource('test_src_csr2', testScript)
  saveActiveSourceIds(['test_src_csr2'])
  saveActiveSourceIds(['test_src_csr2'], userA.id)

  try {
    // 8a. 仅 skipIfExists=true（兼容旧语义）：即使本地仅 128k 也直接短路跳过
    const skipLegacy = await services.enqueueDownload(
      userA.id,
      { name: '夜曲', singer: '周杰伦', source: 'wy', durationMs: 226000 },
      { skipIfExists: true, quality: 'flac', qualityFloor: 'flac' },
    )
    assert.equal(skipLegacy.skipped, 1)
    assert.equal(skipLegacy.reason, 'already_exists')
    assert.equal(enqueuedCalls.length, 0)

    // 8b. skipIfExists=true + skipOnlyIfMeetsFloor=true 但无有效 floor：回退默认跳过
    const skipNoFloor = await services.enqueueDownload(
      userA.id,
      { name: '夜曲', singer: '周杰伦', source: 'wy' },
      { skipIfExists: true, skipOnlyIfMeetsFloor: true, qualityFloor: 'invalid_tier' },
    )
    assert.equal(skipNoFloor.skipped, 1)
    assert.equal(skipNoFloor.reason, 'already_exists')
    assert.equal(enqueuedCalls.length, 0)

    // 8c. 本地仅 128k + skipOnlyIfMeetsFloor=true + qualityFloor='flac' -> 放行入队、透传 upgradeBelowFloor 与显式 durationMs
    const allowUpgrade = await services.enqueueDownload(
      userA.id,
      { name: '夜曲', singer: '周杰伦', source: 'wy', durationMs: 8000, forceOverwrite: true },
      { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'FLAC', qualityPolicy: 'floor' },
    )
    assert.equal(allowUpgrade.ok, true)
    assert.equal(allowUpgrade.added.length, 1)
    assert.equal(allowUpgrade.existingBelowFloor, true)
    assert.equal(allowUpgrade.existingBestQuality, '128k')
    assert.equal(allowUpgrade.existingQualityMatchStatus, 'verified_below')
    assert.equal(enqueuedCalls.length, 1)
    assert.equal(enqueuedCalls[0].tasks[0].duration, '', '不得把 durationMs 盲复制到歧义 duration 字段')
    assert.equal(enqueuedCalls[0].tasks[0].durationMs, 8000)
    assert.equal(enqueuedCalls[0].tasks[0].qualityFloor, 'flac')
    assert.equal(enqueuedCalls[0].tasks[0].upgradeBelowFloor, true)
    assert.equal(enqueuedCalls[0].tasks[0].replacePath, '')
    assert.equal(enqueuedCalls[0].tasks[0].forceOverwrite, false)

    // 8d. 本地同时存在 320k MP3 与实测 FLAC + skipOnlyIfMeetsFloor=true + qualityFloor='flac' -> 短路跳过并绑定达标文件路径（CS-R4-P1-1）
    const skipMeets = await services.enqueueDownload(
      userA.id,
      { name: '发如雪', singer: '周杰伦', source: 'wy' },
      { skipIfExists: true, skipOnlyIfMeetsFloor: true, quality: 'flac', qualityFloor: 'flac' },
    )
    assert.equal(skipMeets.skipped, 1)
    assert.equal(skipMeets.reason, 'already_exists')
    assert.equal(skipMeets.existingBestFilePath, mixedFlacPath, '必须严格返回已确证达标的 FLAC 路径而非低档 MP3')
    assert.equal(skipMeets.bestFile?.filePath, mixedFlacPath)
    assert.equal(skipMeets.bestFile?.verifiedQuality, 'flac')
    assert.equal(skipMeets.bestFile?.qualityVerified, true)
    assert.equal(skipMeets.bestFile?.isLossless, true)
    assert.equal(skipMeets.verifiedQuality, 'flac')
    assert.equal(skipMeets.existingBestQuality, 'flac')
    assert.equal(skipMeets.qualityVerified, true)
    assert.equal(skipMeets.qualityMatchStatus, 'verified_meet')
    assert.equal(skipMeets.meetsQualityFloor, true)
    assert.equal(enqueuedCalls.length, 1)

    // 8e. track.duration 与 track.durationMs 独立透传，互不覆盖
    const durPriority = await services.enqueueDownload(
      userA.id,
      { name: '告白气球', singer: '周杰伦', source: 'wy', duration: 215, durationMs: 215000 },
      { quality: 'flac' },
    )
    assert.equal(durPriority.ok, true)
    assert.equal(enqueuedCalls[1].tasks[0].duration, 215)
    assert.equal(enqueuedCalls[1].tasks[0].durationMs, 215000)
    assert.equal(enqueuedCalls[1].tasks[0].upgradeBelowFloor, false)
  } finally {
    unloadSource('test_src_csr2')
    unregisterPlugin('test.cs.r2.cap')
  }
})


