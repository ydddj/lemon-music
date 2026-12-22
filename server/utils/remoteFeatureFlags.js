/**
 * 远程功能开关（由日活接收端看板控制，经 ping/flags 下发）。
 * 未拉到远程配置时全部默认开启（兼容旧版日活端）。
 */
import fs from 'fs'
import path from 'path'

export const REMOTE_FLAG_DEFAULTS = Object.freeze({
  /** 播客公共目录页 */
  podcastPublicCatalog: true,
  /** 电台公共目录（热门/国内/FM） */
  radioPublicCatalog: true,
  /** 官方默认商店是否展示 community.mv */
  officialStorePluginMv: true,
  /** 官方默认商店是否展示 community.online-sources */
  officialStorePluginOnlineSources: true,
})

const OFFICIAL_STORE_PLUGIN_IDS = Object.freeze({
  officialStorePluginMv: 'community.mv',
  officialStorePluginOnlineSources: 'community.online-sources',
})

let cached = { ...REMOTE_FLAG_DEFAULTS }
let cachedAt = 0
let configPathRef = ''

function flagsFile(configPath) {
  return path.join(String(configPath || configPathRef || ''), 'remote-feature-flags.json')
}

function asBool(v, fallback = true) {
  if (typeof v === 'boolean') return v
  if (v === 0 || v === '0' || v === 'false' || v === 'off' || v === 'no') return false
  if (v === 1 || v === '1' || v === 'true' || v === 'on' || v === 'yes') return true
  return fallback
}

/** 环境变量可本地强制覆盖（优先于远程缓存） */
function envOverrides(base) {
  const out = { ...base }
  const map = {
    podcastPublicCatalog: 'LEMON_FLAG_PODCAST_PUBLIC',
    radioPublicCatalog: 'LEMON_FLAG_RADIO_PUBLIC',
    officialStorePluginMv: 'LEMON_FLAG_STORE_MV',
    officialStorePluginOnlineSources: 'LEMON_FLAG_STORE_ONLINE_SOURCES',
  }
  for (const [key, envName] of Object.entries(map)) {
    const raw = process.env[envName]
    if (raw == null || String(raw).trim() === '') continue
    out[key] = asBool(raw, out[key])
  }
  return out
}

export function normalizeRemoteFeatureFlags(input) {
  const src = input && typeof input === 'object' ? input : {}
  const out = { ...REMOTE_FLAG_DEFAULTS }
  for (const key of Object.keys(REMOTE_FLAG_DEFAULTS)) {
    if (Object.prototype.hasOwnProperty.call(src, key)) {
      out[key] = asBool(src[key], REMOTE_FLAG_DEFAULTS[key])
    }
  }
  return out
}

export function setRemoteFeatureFlagsConfigPath(configPath) {
  configPathRef = String(configPath || '').trim()
}

export function loadRemoteFeatureFlagsFromDisk(configPath = configPathRef) {
  const fp = flagsFile(configPath)
  if (!fp || fp === 'remote-feature-flags.json') {
    cached = envOverrides({ ...REMOTE_FLAG_DEFAULTS })
    return cached
  }
  try {
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
    cached = envOverrides(normalizeRemoteFeatureFlags(raw?.flags || raw))
    cachedAt = Number(raw?.updatedAt) || Date.now()
    return cached
  } catch {
    cached = envOverrides({ ...REMOTE_FLAG_DEFAULTS })
    cachedAt = 0
    return cached
  }
}

export function saveRemoteFeatureFlags(flags, configPath = configPathRef) {
  const next = envOverrides(normalizeRemoteFeatureFlags(flags))
  cached = next
  cachedAt = Date.now()
  const fp = flagsFile(configPath)
  if (!fp || fp === 'remote-feature-flags.json') return next
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    const tmp = `${fp}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({
      flags: next,
      updatedAt: cachedAt,
      source: 'dau',
    }, null, 2), 'utf8')
    fs.renameSync(tmp, fp)
  } catch (e) {
    console.warn('[remote-flags] 写入失败:', e?.message || e)
  }
  return next
}

/** 当前生效开关（内存；启动时会从磁盘加载） */
export function getRemoteFeatureFlags() {
  if (!cachedAt && configPathRef) loadRemoteFeatureFlagsFromDisk(configPathRef)
  return { ...cached }
}

export function getRemoteFeatureFlagsMeta() {
  return {
    flags: getRemoteFeatureFlags(),
    updatedAt: cachedAt || 0,
  }
}

/** 官方商店应隐藏的插件 id 列表 */
export function getBlockedOfficialStorePluginIds(flags = getRemoteFeatureFlags()) {
  const blocked = []
  for (const [flagKey, pluginId] of Object.entries(OFFICIAL_STORE_PLUGIN_IDS)) {
    if (!flags[flagKey]) blocked.push(pluginId)
  }
  return blocked
}

/**
 * 过滤官方商店插件；若插件同时出现在第三方商店来源则保留。
 * @param {object[]} plugins
 * @param {string} [officialStoreId='official']
 */
export function filterOfficialStorePlugins(plugins, {
  flags = getRemoteFeatureFlags(),
  officialStoreId = 'official',
} = {}) {
  const list = Array.isArray(plugins) ? plugins : []
  const blocked = new Set(getBlockedOfficialStorePluginIds(flags))
  if (!blocked.size) return list
  return list.filter((p) => {
    const id = String(p?.id || '').trim()
    if (!blocked.has(id)) return true
    const sources = Array.isArray(p?.sources) ? p.sources : []
    const fromThirdParty = sources.some((s) => {
      const sid = String(s?.storeId || '').trim()
      return sid && sid !== officialStoreId
    })
    if (fromThirdParty) return true
    // 仅官方源：整条隐藏
    const storeId = String(p?.storeId || '').trim()
    if (storeId && storeId !== officialStoreId) return true
    return false
  })
}
