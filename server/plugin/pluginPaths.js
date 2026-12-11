import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { getConfigRoot } from '../utils/appPaths.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 仓库内预置插件（随应用介质：仅播客 / 电台；在线音源见 plugin-packs） */
export function getBundledPresetsRoot() {
  return path.resolve(__dirname, '../../plugins/presets')
}

/** 用户导入的插件安装目录 */
export function getInstalledPluginsRoot() {
  const dir = path.join(getConfigRoot(), 'plugins', 'installed')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function getPluginStatePath() {
  return path.join(getConfigRoot(), 'plugins-state.json')
}

/** 插件 id：正向前缀字符集，拒绝路径分隔与穿越 */
export function assertPluginId(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || id.includes('..')) {
    throw Object.assign(new Error('非法插件 id'), { code: 'INVALID_PLUGIN_ID' })
  }
  return id
}

export function getPluginInstallDir(pluginId) {
  const id = assertPluginId(pluginId)
  return path.join(getInstalledPluginsRoot(), id)
}
