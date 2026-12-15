/**
 * 插件访问权限解析与门控核心（零循环依赖底层模块）
 *
 * 生效优先级：
 *   1. 管理员显式覆盖（plugins-state.json -> accessOverrides[pluginId]）
 *   2. 插件清单声明（lemon-plugin.json -> access: 'admin' | 'all'）
 *   3. 默认回落 'all'（100% 向后兼容存量插件）
 */

import fs from 'fs'
import path from 'path'
import {
  assertPluginId,
  getBundledPresetsRoot,
  getPluginInstallDir,
  getPluginStatePath,
} from './pluginPaths.js'
import { getPluginDir } from './httpRegistry.js'

export const PLUGIN_ACCESS_ALL = 'all'
export const PLUGIN_ACCESS_ADMIN = 'admin'
export const VALID_PLUGIN_ACCESS = new Set([PLUGIN_ACCESS_ADMIN, PLUGIN_ACCESS_ALL])
export const VALID_PLUGIN_ACCESS_OVERRIDE = new Set([PLUGIN_ACCESS_ADMIN, PLUGIN_ACCESS_ALL, 'default'])

/** 活跃插件清单默认访问级别缓存（避免高频请求/事件重复读盘，并兼容直接 activatePluginDir） */
/** @type {Map<string, 'admin' | 'all'>} */
const defaultAccessByPlugin = new Map()

/**
 * 校验并归一化清单中的 access 字段。
 * - 未声明（undefined / null / ''）回落 'all'
 * - 显式声明仅接受 'admin' | 'all'，否则抛 MANIFEST_INVALID
 */
export function parseManifestAccess(rawAccess) {
  if (rawAccess === undefined || rawAccess === null || rawAccess === '') {
    return PLUGIN_ACCESS_ALL
  }
  if (typeof rawAccess !== 'string') {
    throw Object.assign(
      new Error('清单 access 字段非法，仅支持 "admin" 或 "all"'),
      { code: 'MANIFEST_INVALID' },
    )
  }
  const normalized = rawAccess.trim().toLowerCase()
  if (!normalized) return PLUGIN_ACCESS_ALL
  if (!VALID_PLUGIN_ACCESS.has(normalized)) {
    throw Object.assign(
      new Error(`清单 access 字段非法：${rawAccess}（仅支持 "admin" 或 "all"）`),
      { code: 'MANIFEST_INVALID' },
    )
  }
  return normalized
}

/**
 * 校验并归一化管理员 PUT /api/plugins/access 请求的 access 参数。
 * 仅接受 'admin' | 'all' | 'default'。
 */
export function normalizeAccessOverrideInput(rawAccess) {
  if (typeof rawAccess !== 'string') {
    throw Object.assign(
      new Error('访问权限参数非法，仅支持 admin、all 或 default'),
      { code: 'INVALID_PLUGIN_ACCESS' },
    )
  }
  const normalized = rawAccess.trim().toLowerCase()
  if (!VALID_PLUGIN_ACCESS_OVERRIDE.has(normalized)) {
    throw Object.assign(
      new Error(`访问权限参数非法：${rawAccess}（仅支持 admin、all 或 default）`),
      { code: 'INVALID_PLUGIN_ACCESS' },
    )
  }
  return normalized
}

/** 规范化 state.accessOverrides 对象，仅保留合法的 admin/all 映射 */
export function sanitizeAccessOverrides(rawMap, remapId = (id) => id) {
  const out = {}
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out
  for (const [rawKey, rawVal] of Object.entries(rawMap)) {
    const key = String(remapId(String(rawKey || '').trim()) || '').trim()
    if (!key) continue
    try {
      assertPluginId(key)
    } catch {
      continue
    }
    const val = typeof rawVal === 'string' ? rawVal.trim().toLowerCase() : ''
    if (VALID_PLUGIN_ACCESS.has(val)) {
      out[key] = val
    }
  }
  return out
}

export function rememberPluginDefaultAccess(pluginId, access) {
  const id = String(pluginId || '').trim()
  if (!id) return
  const normalized = typeof access === 'string' ? access.trim().toLowerCase() : ''
  defaultAccessByPlugin.set(id, VALID_PLUGIN_ACCESS.has(normalized) ? normalized : PLUGIN_ACCESS_ALL)
}

export function forgetPluginDefaultAccess(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return
  defaultAccessByPlugin.delete(id)
}

function readAccessFromManifestDir(dir) {
  if (!dir) return null
  try {
    const manifestPath = path.join(dir, 'lemon-plugin.json')
    if (!fs.existsSync(manifestPath)) return null
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    return parseManifestAccess(raw?.access)
  } catch {
    return null
  }
}

/** 只读获取插件在 plugins-state.json 中持久化的管理员覆盖（无写盘副作用） */
export function readPluginAccessOverrides() {
  const p = getPluginStatePath()
  try {
    if (!fs.existsSync(p)) return {}
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
    return sanitizeAccessOverrides(parsed?.accessOverrides)
  } catch {
    return {}
  }
}

export function getPluginAccessOverride(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return null
  const overrides = readPluginAccessOverrides()
  return overrides[id] || null
}

/** 获取插件清单默认访问策略（缓存 -> 已注册目录 -> installed -> presets -> 'all'） */
export function getPluginDefaultAccess(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return PLUGIN_ACCESS_ALL
  if (defaultAccessByPlugin.has(id)) {
    return defaultAccessByPlugin.get(id)
  }

  const rememberedDir = getPluginDir(id)
  if (rememberedDir) {
    const fromRemembered = readAccessFromManifestDir(rememberedDir)
    if (fromRemembered) return fromRemembered
  }

  let validId = ''
  try {
    validId = assertPluginId(id)
  } catch {
    return PLUGIN_ACCESS_ALL
  }

  try {
    const installedDir = getPluginInstallDir(validId)
    const fromInstalled = readAccessFromManifestDir(installedDir)
    if (fromInstalled) return fromInstalled
  } catch {}

  try {
    const presetsRoot = getBundledPresetsRoot()
    if (fs.existsSync(presetsRoot)) {
      for (const d of fs.readdirSync(presetsRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const dir = path.join(presetsRoot, d.name)
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(dir, 'lemon-plugin.json'), 'utf8'))
          if (String(raw?.id || '').trim() === validId) {
            return parseManifestAccess(raw?.access)
          }
        } catch {}
      }
    }
  } catch {}

  return PLUGIN_ACCESS_ALL
}

/**
 * 获取插件生效访问策略：管理员覆盖 > 清单默认 > 'all'
 * @param {string} pluginId
 * @returns {'admin' | 'all'}
 */
export function getEffectivePluginAccess(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return PLUGIN_ACCESS_ALL
  const override = getPluginAccessOverride(id)
  if (override) return override
  return getPluginDefaultAccess(id)
}

/**
 * Fail-closed 判定当前用户是否有权访问指定插件。
 * - 当生效策略为 'admin' 时，仅 role === 'admin' 返回 true；其余（含未登录/普通用户）返回 false。
 */
export function canUserAccessPlugin(pluginId, user) {
  if (getEffectivePluginAccess(pluginId) !== PLUGIN_ACCESS_ADMIN) return true
  return user?.role === 'admin'
}
