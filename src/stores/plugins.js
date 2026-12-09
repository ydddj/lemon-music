import { computed, ref } from 'vue'
import { api } from '../api.js'

/** @type {import('vue').Ref<null | object>} */
export const pluginBootstrap = ref(null)
/** 是否已成功拉过一次 bootstrap（避免未加载前误拦；加载后以真实 flags 为准） */
export const pluginBootstrapReady = ref(false)

const OPEN_FLAGS = {
  hasPodcast: true,
  hasRadio: true,
  // MV 为第三方插件，bootstrap 前不假装已启用
  hasMv: false,
  hasAnyOnline: true,
  hasOnlineSearch: true,
  hasDiscover: true,
  hasPlayUrl: true,
  hasOnlineDownload: true,
  hasSourceManage: true,
  hasLyricCoverMeta: true,
}

export const pluginFlags = computed(() => {
  if (!pluginBootstrapReady.value) return OPEN_FLAGS
  const f = pluginBootstrap.value?.flags || {}
  return {
    hasPodcast: Boolean(f.hasPodcast),
    hasRadio: Boolean(f.hasRadio),
    hasMv: Boolean(f.hasMv),
    hasAnyOnline: Boolean(f.hasAnyOnline),
    hasOnlineSearch: Boolean(f.hasOnlineSearch),
    hasDiscover: Boolean(f.hasDiscover),
    hasPlayUrl: Boolean(f.hasPlayUrl),
    hasOnlineDownload: Boolean(f.hasOnlineDownload),
    // 音源管理 Tab 随音源包；歌词/封面补全始终可用
    hasSourceManage: Boolean(f.hasSourceManage),
    hasLyricCoverMeta: f.hasLyricCoverMeta !== false,
  }
})

let loading = null
let lastFetchAt = 0
let fetchSeq = 0
const BOOTSTRAP_TTL_MS = 60_000

export async function refreshPluginBootstrap({ force = false } = {}) {
  if (!force && pluginBootstrapReady.value && (Date.now() - lastFetchAt) < BOOTSTRAP_TTL_MS) {
    return pluginBootstrap.value
  }
  if (!force && loading) return loading
  const seq = ++fetchSeq
  const req = (async () => {
    try {
      const res = await api.plugins.bootstrap()
      if (seq === fetchSeq) {
        pluginBootstrap.value = res?.data || res
        pluginBootstrapReady.value = true
        lastFetchAt = Date.now()
      }
    } catch {
      // 后端未就绪：保持「全开」兼容，避免侧栏闪空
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
export function ensurePluginFlagsForPlay() {
  if (pluginBootstrapReady.value) {
    if ((Date.now() - lastFetchAt) >= BOOTSTRAP_TTL_MS) {
      refreshPluginBootstrap().catch(() => {})
    }
    return null
  }
  return refreshPluginBootstrap({ force: true })
}

/** 网络试听：仅看取链能力；歌词/封面/标签补全不走此判断 */
export function canPlayOnlineTracks() {
  return Boolean(pluginFlags.value.hasPlayUrl)
}

export function onlinePlayDisabledMessage() {
  return '当前无网络平台播放功能，请在插件商店导入并启用相应插件'
}

export function podcastDisabledMessage() {
  return '播客插件已停用，请在插件商店启用后再收听'
}

export function radioDisabledMessage() {
  return '电台插件已停用，请在插件商店启用后再收听'
}

export function mvDisabledMessage() {
  return 'MV 插件未安装或已停用，请在插件商店安装并启用后再观看'
}

/** 已启用、可从「第三方插件」入口进入的页面（由插件 ui.nav 贡献） */
export const thirdPartyNavItems = computed(() => {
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
