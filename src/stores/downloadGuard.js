import { ref } from 'vue'
import { api } from '../api.js'
import { canUseDownload, isAdmin } from '../utils/auth.js'

export const noActiveSourcePrompt = ref(null)
export const downloadForbiddenPrompt = ref(null)

export function clearNoActiveSourcePrompt() {
  noActiveSourcePrompt.value = null
}

export function clearDownloadForbiddenPrompt() {
  downloadForbiddenPrompt.value = null
}

export function assertDownloadPermission() {
  if (canUseDownload.value) {
    clearDownloadForbiddenPrompt()
    return true
  }
  downloadForbiddenPrompt.value = {
    message: '当前账号未开放下载功能，请联系管理员。',
  }
  return false
}

export async function assertActiveSourceForDownload() {
  if (!assertDownloadPermission()) return false

  let hasActive = false
  let sourcePolicy = 'default'
  try {
    const data = await api.source.active()
    if (data?.sourcePolicy === 'disabled') sourcePolicy = 'disabled'
    const ids = Array.isArray(data?.ids) ? data.ids.filter(Boolean) : []
    hasActive = ids.length > 0 || Boolean(data?.id)
  } catch {}
  if (hasActive) return true

  if (sourcePolicy === 'disabled') {
    noActiveSourcePrompt.value = {
      imported: false,
      disabled: true,
      canManageSource: false,
      message: '管理员已禁用当前账号的在线音源权限，仅可使用本地音乐库。',
    }
    return false
  }

  if (!isAdmin.value) {
    noActiveSourcePrompt.value = {
      imported: false,
      canManageSource: false,
      message: '当前没有可用的全员默认在线音源，请联系管理员在设置中配置。',
    }
    return false
  }

  let imported = 0
  try {
    const list = await api.source.list()
    imported = Array.isArray(list) ? list.length : 0
  } catch {}

  noActiveSourcePrompt.value = {
    imported: imported > 0,
    canManageSource: true,
    message: imported > 0
      ? '已导入音源但尚未激活，请先到「设置 → 音源管理」激活音源后再下载。'
      : '当前没有可用音源。请先到「设置 → 音源管理」导入并激活音源后再下载。',
  }
  return false
}
