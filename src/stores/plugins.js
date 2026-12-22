import { computed, ref } from 'vue'

/**
 * fail-closed 收紧态：在 bootstrap 等待中或拉取失败时默认隐藏在线音源入口、禁止在线取链，
 * 避免切号瞬间或请求异常时沿用旧账号 flags / 误放行受限账号。
 */
export const FAIL_CLOSED_FLAGS = Object.freeze({
  hasPodcast: true,
  hasRadio: true,
  // MV 为第三方插件，bootstrap 前不假装已启用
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
  // 远程版权开关：bootstrap 未就绪时默认显示（避免首屏闪隐）
  podcastPublicCatalog: true,
  radioPublicCatalog: true,
  officialStorePluginMv: true,
  officialStorePluginOnlineSources: true,
})

const BOOTSTRAP_TTL_MS = 60_000

async function defaultBootstrapFetch() {
  const { api } = await import('../api.js')
  return api.plugins.bootstrap()
}

export function createPluginBootstrapStore(defaultFetcher = defaultBootstrapFetch, { ttlMs = BOOTSTRAP_TTL_MS } = {}) {
  /** @type {import('vue').Ref<null | object>} */
  const pluginBootstrap = ref(null)
  /** 是否已成功拉过一次当前会话的 bootstrap */
  const pluginBootstrapReady = ref(false)
  /** 最近一次 bootstrap 拉取是否失败 */
  const pluginBootstrapFailed = ref(false)

  const pluginFlags = computed(() => {
    if (!pluginBootstrapReady.value || pluginBootstrapFailed.value || !pluginBootstrap.value) {
      return FAIL_CLOSED_FLAGS
    }
    const f = pluginBootstrap.value?.flags || {}
    const policy = f.sourcePolicy === 'disabled' ? 'disabled' : 'default'
    const onlineDisabled = Boolean(f.onlineDisabled) || policy === 'disabled'
    return {
      hasPodcast: Boolean(f.hasPodcast),
      hasRadio: Boolean(f.hasRadio),
      hasMv: Boolean(f.hasMv),
      hasAnyOnline: !onlineDisabled && Boolean(f.hasAnyOnline),
      hasOnlineSearch: !onlineDisabled && Boolean(f.hasOnlineSearch),
      hasDiscover: !onlineDisabled && Boolean(f.hasDiscover),
      hasPlayUrl: !onlineDisabled && Boolean(f.hasPlayUrl),
      hasOnlineDownload: !onlineDisabled && Boolean(f.hasOnlineDownload),
      // 音源管理 Tab 仅管理员可见；歌词/封面补全始终可用
      hasSourceManage: !onlineDisabled && Boolean(f.hasSourceManage),
      hasLyricCoverMeta: f.hasLyricCoverMeta !== false,
      sourcePolicy: policy,
      onlineDisabled,
      podcastPublicCatalog: f.podcastPublicCatalog !== false,
      radioPublicCatalog: f.radioPublicCatalog !== false,
      officialStorePluginMv: f.officialStorePluginMv !== false,
      officialStorePluginOnlineSources: f.officialStorePluginOnlineSources !== false,
    }
  })

  let loading = null
  let lastFetchAt = 0
  let fetchSeq = 0

  /**
   * 切号 / 登出时同步重置插件 bootstrap 缓存、TTL 并递增请求代次，
   * 立即收紧在线 UI 且彻底淘汰旧账号在途 bootstrap 响应，杜绝回写污染新会话。
   */
  function resetPluginBootstrap() {
    fetchSeq += 1
    loading = null
    lastFetchAt = 0
    pluginBootstrap.value = null
    pluginBootstrapReady.value = false
    pluginBootstrapFailed.value = false
  }

  async function refreshPluginBootstrap({ force = false, fetcher = null } = {}) {
    if (!force && pluginBootstrapReady.value && !pluginBootstrapFailed.value && (Date.now() - lastFetchAt) < ttlMs) {
      return pluginBootstrap.value
    }
    if (!force && loading) return loading
    const seq = ++fetchSeq
    const runFetch = typeof fetcher === 'function' ? fetcher : defaultFetcher
    const req = (async () => {
      try {
        const res = await runFetch()
        if (seq === fetchSeq) {
          pluginBootstrap.value = res?.data || res || null
          pluginBootstrapReady.value = Boolean(pluginBootstrap.value)
          pluginBootstrapFailed.value = !pluginBootstrapReady.value
          lastFetchAt = pluginBootstrapReady.value ? Date.now() : 0
        }
      } catch {
        // fail-closed：拉取失败时清空旧缓存与 TTL，默认收紧在线 UI，严禁沿用旧账号 flags
        if (seq === fetchSeq) {
          pluginBootstrap.value = null
          pluginBootstrapReady.value = false
          pluginBootstrapFailed.value = true
          lastFetchAt = 0
        }
      } finally {
        if (loading === req) loading = null
      }
      return pluginBootstrap.value
    })()
    loading = req
    return req
  }

  /**
   * 起播热路径：已有 flags 则不再阻塞；后台按 TTL 轻量刷新。
   * @returns {Promise<object|null>|null} 需要等待时返回 Promise，否则 null
   */
  function ensurePluginFlagsForPlay() {
    if (pluginBootstrapReady.value && !pluginBootstrapFailed.value) {
      if ((Date.now() - lastFetchAt) >= ttlMs) {
        refreshPluginBootstrap().catch(() => {})
      }
      return null
    }
    return refreshPluginBootstrap({ force: true })
  }

  /** 网络试听：仅看取链能力；歌词/封面/标签补全不走此判断 */
  function canPlayOnlineTracks() {
    return Boolean(pluginFlags.value.hasPlayUrl)
  }

  function onlinePlayDisabledMessage() {
    if (pluginFlags.value.onlineDisabled) {
      return '管理员已禁用当前账号的在线音源权限，仅可使用本地音乐库'
    }
    return '当前无网络平台播放功能，请在插件商店导入并启用相应插件'
  }

  /** 已启用、可从「第三方插件」入口进入的页面（由插件 ui.nav 贡献） */
  const thirdPartyNavItems = computed(() => {
    const ui = pluginBootstrap.value?.ui
    const nav = Array.isArray(ui?.nav) ? ui.nav : []
    return nav.map((row) => ({
      id: row.id,
      name: row.name,
      path: row.path,
      desc: row.desc || '',
      kind: row.kind || 'plugin',
    }))
  })

  return {
    pluginBootstrap,
    pluginBootstrapReady,
    pluginBootstrapFailed,
    pluginFlags,
    resetPluginBootstrap,
    refreshPluginBootstrap,
    ensurePluginFlagsForPlay,
    canPlayOnlineTracks,
    onlinePlayDisabledMessage,
    thirdPartyNavItems,
  }
}

const defaultStore = createPluginBootstrapStore()

export const pluginBootstrap = defaultStore.pluginBootstrap
export const pluginBootstrapReady = defaultStore.pluginBootstrapReady
export const pluginBootstrapFailed = defaultStore.pluginBootstrapFailed
export const pluginFlags = defaultStore.pluginFlags
export const resetPluginBootstrap = defaultStore.resetPluginBootstrap
export const refreshPluginBootstrap = defaultStore.refreshPluginBootstrap
export const ensurePluginFlagsForPlay = defaultStore.ensurePluginFlagsForPlay
export const canPlayOnlineTracks = defaultStore.canPlayOnlineTracks
export const onlinePlayDisabledMessage = defaultStore.onlinePlayDisabledMessage
export const thirdPartyNavItems = defaultStore.thirdPartyNavItems

export function podcastDisabledMessage() {
  return '播客插件已停用，请在插件商店启用后再收听'
}

export function radioDisabledMessage() {
  return '电台插件已停用，请在插件商店启用后再收听'
}

export function mvDisabledMessage() {
  return 'MV 插件未安装或已停用，请在插件商店安装并启用后再观看'
}
