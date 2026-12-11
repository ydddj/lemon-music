import { computed, ref } from 'vue'
import { api } from '../api.js'

/** 已安装且商店目录版本更新的插件数量 */
export const pluginUpdateCount = ref(0)

export const hasPluginUpdates = computed(() => pluginUpdateCount.value > 0)

/**
 * 用在线目录响应同步角标（商店页加载后可直接传入，避免重复请求）
 * @param {object|null|undefined} data
 */
export function syncPluginUpdatesFromCatalog(data) {
  const list = Array.isArray(data?.plugins) ? data.plugins : []
  pluginUpdateCount.value = list.filter((p) => p && p.updateAvailable).length
}

/** 轻量拉取在线目录（走缓存），更新侧栏/更多菜单角标 */
export async function checkPluginStoreUpdates({ refresh = false } = {}) {
  try {
    const res = await api.plugins.online({ refresh: Boolean(refresh) })
    const data = res?.data || res
    syncPluginUpdatesFromCatalog(data)
    return data
  } catch {
    // 网络失败时保留上次结果，避免闪一下又消失
    return null
  }
}
