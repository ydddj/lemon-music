import test from 'node:test'
import assert from 'node:assert/strict'
import { createPluginBootstrapStore } from './plugins.js'

const ADMIN_BOOTSTRAP = {
  ui: {
    nav: [{ id: 'plug.a', name: 'A', path: '/p/a' }],
    routes: [{ pluginId: 'plug.a', path: '/p/a', entry: 'index.js' }],
  },
  flags: {
    hasPodcast: true,
    hasRadio: true,
    hasMv: true,
    hasAnyOnline: true,
    hasOnlineSearch: true,
    hasDiscover: true,
    hasPlayUrl: true,
    hasOnlineDownload: true,
    hasSourceManage: true,
    hasLyricCoverMeta: true,
    sourcePolicy: 'default',
    onlineDisabled: false,
  },
}

const DISABLED_USER_BOOTSTRAP = {
  ui: { nav: [], routes: [] },
  flags: {
    hasPodcast: true,
    hasRadio: true,
    hasMv: false,
    hasAnyOnline: false,
    hasOnlineSearch: false,
    hasDiscover: false,
    hasPlayUrl: false,
    hasOnlineDownload: false,
    hasSourceManage: false,
    hasLyricCoverMeta: true,
    sourcePolicy: 'disabled',
    onlineDisabled: true,
  },
}

test('plugins store: 等待中默认 fail-closed 收紧在线 UI，拉取成功后按真实 flags 开放', async () => {
  const store = createPluginBootstrapStore(async () => ADMIN_BOOTSTRAP)

  // 未就绪（等待中）：默认收紧在线 UI
  assert.equal(store.pluginBootstrapReady.value, false)
  assert.equal(store.pluginFlags.value.onlineDisabled, true)
  assert.equal(store.pluginFlags.value.sourcePolicy, 'disabled')
  assert.equal(store.pluginFlags.value.hasAnyOnline, false)
  assert.equal(store.pluginFlags.value.hasOnlineSearch, false)
  assert.equal(store.pluginFlags.value.hasDiscover, false)
  assert.equal(store.pluginFlags.value.hasPlayUrl, false)
  assert.equal(store.pluginFlags.value.hasOnlineDownload, false)
  assert.equal(store.pluginFlags.value.hasSourceManage, false)
  assert.equal(store.canPlayOnlineTracks(), false)

  await store.refreshPluginBootstrap({ force: true })
  assert.equal(store.pluginBootstrapReady.value, true)
  assert.equal(store.pluginBootstrapFailed.value, false)
  assert.equal(store.pluginFlags.value.onlineDisabled, false)
  assert.equal(store.pluginFlags.value.hasAnyOnline, true)
  assert.equal(store.pluginFlags.value.hasSourceManage, true)
  assert.equal(store.canPlayOnlineTracks(), true)
  assert.equal(store.thirdPartyNavItems.value.length, 1)
})

test('plugins store: 切号同步清空旧缓存与 TTL，淘汰旧在途响应杜绝回写污染，失败时 fail-closed 收紧', async () => {
  let callCount = 0
  let resolveStaleAdmin = null
  const store = createPluginBootstrapStore(async () => {
    callCount += 1
    return ADMIN_BOOTSTRAP
  })

  // 1) 管理员成功加载一次（命中 60s TTL）
  await store.refreshPluginBootstrap({ force: true })
  assert.equal(store.pluginFlags.value.hasAnyOnline, true)
  assert.equal(store.pluginFlags.value.hasSourceManage, true)
  assert.equal(callCount, 1)

  // 2) 管理员发起一笔慢速刷新（尚在途）
  const staleInFlight = store.refreshPluginBootstrap({
    force: true,
    fetcher: () => new Promise((resolve) => { resolveStaleAdmin = resolve }),
  })

  // 3) 此时切号/登出：同步重置旧缓存、flags、TTL 并递增请求代次
  store.resetPluginBootstrap()
  assert.equal(store.pluginBootstrap.value, null)
  assert.equal(store.pluginBootstrapReady.value, false)
  assert.equal(store.pluginFlags.value.onlineDisabled, true)
  assert.equal(store.pluginFlags.value.sourcePolicy, 'disabled')
  assert.equal(store.pluginFlags.value.hasAnyOnline, false)
  assert.equal(store.pluginFlags.value.hasSourceManage, false)
  assert.equal(store.thirdPartyNavItems.value.length, 0)

  // 4) 新账号（受限账号）开始刷新并成功返回
  await store.refreshPluginBootstrap({
    force: true,
    fetcher: async () => DISABLED_USER_BOOTSTRAP,
  })
  assert.equal(store.pluginBootstrapReady.value, true)
  assert.equal(store.pluginFlags.value.onlineDisabled, true)
  assert.equal(store.pluginFlags.value.hasAnyOnline, false)

  // 5) 旧管理员的在途慢响应迟到返回：必须被彻底丢弃，严禁回写污染当前受限账号
  resolveStaleAdmin(ADMIN_BOOTSTRAP)
  await staleInFlight
  assert.equal(store.pluginFlags.value.onlineDisabled, true)
  assert.equal(store.pluginFlags.value.sourcePolicy, 'disabled')
  assert.equal(store.pluginFlags.value.hasAnyOnline, false)
  assert.equal(store.pluginFlags.value.hasSourceManage, false)
  assert.equal(store.thirdPartyNavItems.value.length, 0)

  // 6) 先切回有效管理员会话，再模拟一次 bootstrap 拉取失败：必须 fail-closed 清空旧缓存与 TTL
  await store.refreshPluginBootstrap({ force: true, fetcher: async () => ADMIN_BOOTSTRAP })
  assert.equal(store.pluginFlags.value.hasAnyOnline, true)

  await store.refreshPluginBootstrap({
    force: true,
    fetcher: async () => { throw new Error('network failed') },
  })
  assert.equal(store.pluginBootstrap.value, null)
  assert.equal(store.pluginBootstrapReady.value, false)
  assert.equal(store.pluginBootstrapFailed.value, true)
  assert.equal(store.pluginFlags.value.onlineDisabled, true)
  assert.equal(store.pluginFlags.value.sourcePolicy, 'disabled')
  assert.equal(store.pluginFlags.value.hasAnyOnline, false)
  assert.equal(store.pluginFlags.value.hasOnlineSearch, false)
  assert.equal(store.pluginFlags.value.hasPlayUrl, false)
  assert.equal(store.canPlayOnlineTracks(), false)

  // 失败后 TTL 已归零，非 force 调用也会重新尝试拉取而非沿用旧缓存
  let retryHits = 0
  await store.refreshPluginBootstrap({
    fetcher: async () => {
      retryHits += 1
      return ADMIN_BOOTSTRAP
    },
  })
  assert.equal(retryHits, 1)
  assert.equal(store.pluginBootstrapReady.value, true)
  assert.equal(store.pluginBootstrapFailed.value, false)
  assert.equal(store.pluginFlags.value.hasAnyOnline, true)
})
