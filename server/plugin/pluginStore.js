import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { spawn } from 'child_process'
import {
  assertPluginId,
  getBundledPresetsRoot,
  getInstalledPluginsRoot,
  getPluginInstallDir,
  getPluginStatePath,
} from './pluginPaths.js'
import {
  activatePluginDir,
  deactivatePluginModule,
  isPluginActive,
  listActivePluginIds,
  readPluginManifest,
} from './loader.js'
import {
  hasCapability,
  listCapabilities,
  PLUGIN_API_VERSION,
  snapshotRegistry,
  unregisterPlugin,
} from './capabilityRegistry.js'
import { getPluginUiSnapshot } from './uiRegistry.js'
import { getRemoteFeatureFlags } from '../utils/remoteFeatureFlags.js'
import {
  canUserAccessPlugin,
  getEffectivePluginAccess,
  normalizeAccessOverrideInput,
  PLUGIN_ACCESS_ADMIN,
  PLUGIN_ACCESS_ALL,
  sanitizeAccessOverrides,
} from './accessControl.js'
import { getUserSourcePolicy } from '../utils/activeSources.js'

const ONLINE_SOURCE_CAPABILITIES = new Set([
  'onlineSearch',
  'discover',
  'playUrlResolve',
  'onlineDownload',
  'sourceManage',
  'onlineSubsonic',
])

/** 首次启动默认启用：官方预置播客 / 电台（MV / 在线音源等为第三方，不内置） */
const DEFAULT_ENABLED = ['lemon.podcast', 'lemon.radio']
const BUNDLED_ONLINE_SOURCES_ID = 'community.online-sources'
const LEGACY_MV_PRESET_ID = 'lemon.mv'
const STATE_VERSION = 3

let bootPromise = null

function readState() {
  const p = getPluginStatePath()
  try {
    if (!fs.existsSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function writeState(state) {
  const p = getPluginStatePath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, p)
}

function ensureState() {
  let state = readState()
  if (!state || typeof state !== 'object') {
    state = {
      version: STATE_VERSION,
      enabled: [...DEFAULT_ENABLED],
      imported: [],
      accessOverrides: {},
    }
    writeState(state)
    return state
  }
  if (!Array.isArray(state.enabled)) state.enabled = [...DEFAULT_ENABLED]
  if (!Array.isArray(state.imported)) state.imported = []
  // 旧 id 迁移：音源包不再使用 lemon. 前缀
  let dirty = false
  const remap = (id) => (id === 'lemon.online-sources' ? BUNDLED_ONLINE_SOURCES_ID : id)
  let nextEnabled = [...new Set(state.enabled.map(remap).filter(Boolean))]
  const nextImported = [...new Set(state.imported.map(remap).filter(Boolean))]
  const nextAccessOverrides = sanitizeAccessOverrides(state.accessOverrides, remap)
  const hadRawOverrides = state.accessOverrides && typeof state.accessOverrides === 'object' && !Array.isArray(state.accessOverrides)
  if (!hadRawOverrides || JSON.stringify(nextAccessOverrides) !== JSON.stringify(state.accessOverrides)) {
    state.accessOverrides = nextAccessOverrides
    dirty = true
  }
  // 在线音源不再随应用预置：未导入则从启用列表剔除
  const importedSet = new Set(nextImported)
  const filteredEnabled = nextEnabled.filter((id) => (
    id !== BUNDLED_ONLINE_SOURCES_ID || importedSet.has(id)
  ))
  if (filteredEnabled.length !== nextEnabled.length) {
    nextEnabled = filteredEnabled
    dirty = true
  }
  // v3：MV 改为第三方 community.mv，不再预置；清掉旧 lemon.mv 启用项
  const prevVersion = Number(state.version) || 1
  if (prevVersion < 3) {
    const filteredMv = nextEnabled.filter((id) => id !== LEGACY_MV_PRESET_ID)
    if (filteredMv.length !== nextEnabled.length) {
      nextEnabled = filteredMv
      dirty = true
    }
  }
  if (prevVersion !== STATE_VERSION) {
    state.version = STATE_VERSION
    dirty = true
  }
  if (nextEnabled.join('\0') !== state.enabled.join('\0') || nextImported.join('\0') !== state.imported.join('\0')) {
    state.enabled = nextEnabled
    state.imported = nextImported
    dirty = true
  }
  if (dirty) writeState(state)
  return state
}

function listPresetDirs() {
  const root = getBundledPresetsRoot()
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(root, d.name))
}

function listInstalledDirs() {
  const root = getInstalledPluginsRoot()
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => path.join(root, d.name))
}

function resolvePluginDir(pluginId, state = ensureState()) {
  let id
  try {
    id = assertPluginId(pluginId)
  } catch {
    return null
  }
  let installed = ''
  try {
    installed = getPluginInstallDir(id)
  } catch {
    return null
  }
  if (fs.existsSync(path.join(installed, 'lemon-plugin.json'))) return { dir: installed, kind: 'installed' }
  for (const dir of listPresetDirs()) {
    try {
      const m = readPluginManifest(dir)
      if (m.id === id) return { dir, kind: 'preset' }
    } catch {}
  }
  return null
}

function catalogEntry(manifest, { kind, enabled, dir, accessOverride = null }) {
  const caps = manifest.contributes?.capabilities || []
  const isSources = caps.some((c) => String(c).startsWith('online'))
  const isCommunity = String(manifest.id || '').startsWith('community.')
  const thirdParty = isSources || isCommunity || kind === 'installed'
  const defaultAccess = manifest.access || PLUGIN_ACCESS_ALL
  const normalizedOverride = accessOverride === PLUGIN_ACCESS_ADMIN || accessOverride === PLUGIN_ACCESS_ALL
    ? accessOverride
    : null
  const effectiveAccess = normalizedOverride || defaultAccess
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    homepage: String(manifest.homepage || '').trim(),
    permissions: manifest.permissions,
    capabilities: caps,
    kind, // preset | installed
    enabled: Boolean(enabled),
    bundled: kind === 'preset',
    defaultAccess,
    accessOverride: normalizedOverride,
    effectiveAccess,
    // 音源包 / community.*：功能保留，但不以柠檬官方名义宣发
    lemonBranded: kind === 'preset' && !thirdParty && String(manifest.id).startsWith('lemon.'),
    sourcesPack: isSources,
    thirdParty,
    storeBadge: thirdParty
      ? (kind === 'installed' && !isCommunity && !isSources ? '已导入' : '第三方功能包')
      : (kind === 'preset' ? '官方预置' : '已导入'),
    dir,
  }
}

export function listPluginCatalog({ includeAdminOnly = true } = {}) {
  const state = ensureState()
  const enabled = new Set(state.enabled)
  const overrides = state.accessOverrides || {}
  const byId = new Map()

  for (const dir of listPresetDirs()) {
    try {
      const m = readPluginManifest(dir)
      byId.set(m.id, catalogEntry(m, {
        kind: 'preset',
        enabled: enabled.has(m.id),
        dir,
        accessOverride: overrides[m.id] || null,
      }))
    } catch (e) {
      console.warn('[plugins] preset skip', dir, e?.message || e)
    }
  }
  for (const dir of listInstalledDirs()) {
    try {
      const m = readPluginManifest(dir)
      byId.set(m.id, catalogEntry(m, {
        kind: 'installed',
        enabled: enabled.has(m.id),
        dir,
        accessOverride: overrides[m.id] || null,
      }))
    } catch (e) {
      console.warn('[plugins] installed skip', dir, e?.message || e)
    }
  }

  let plugins = [...byId.values()]
  let capabilities = listCapabilities()
  if (!includeAdminOnly) {
    plugins = plugins.filter((p) => p.effectiveAccess !== PLUGIN_ACCESS_ADMIN)
    const reg = snapshotRegistry()
    capabilities = [...new Set(
      reg.details
        .filter((row) => getEffectivePluginAccess(row.pluginId) !== PLUGIN_ACCESS_ADMIN)
        .map((row) => row.id),
    )].sort()
  }

  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    capabilities,
    plugins: plugins.sort((a, b) => {
      const rank = (p) => (p.bundled && !p.sourcesPack ? 0 : p.sourcesPack ? 1 : 2)
      const d = rank(a) - rank(b)
      if (d) return d
      return String(a.name).localeCompare(String(b.name), 'zh')
    }),
  }
}

export function setPluginAccessOverride(pluginId, access) {
  const state = ensureState()
  const id = assertPluginId(pluginId)
  const hit = resolvePluginDir(id, state)
  if (!hit && !isPluginActive(id)) {
    throw Object.assign(new Error('未找到该插件（预置或已安装）'), { code: 'PLUGIN_NOT_FOUND' })
  }
  const normalized = normalizeAccessOverrideInput(access)
  if (!state.accessOverrides || typeof state.accessOverrides !== 'object') {
    state.accessOverrides = {}
  }
  if (normalized === 'default') {
    delete state.accessOverrides[id]
  } else {
    state.accessOverrides[id] = normalized
  }
  writeState(state)
  return listPluginCatalog()
}

export async function enablePlugin(pluginId) {
  const state = ensureState()
  const id = String(pluginId || '').trim()
  const hit = resolvePluginDir(id, state)
  if (!hit) {
    throw Object.assign(new Error('未找到该插件（预置或已安装）'), { code: 'PLUGIN_NOT_FOUND' })
  }
  await activatePluginDir(hit.dir, { source: hit.kind })
  if (!state.enabled.includes(id)) {
    state.enabled.push(id)
    writeState(state)
  }
  return listPluginCatalog()
}

export async function disablePlugin(pluginId) {
  const state = ensureState()
  const id = String(pluginId || '').trim()
  const hit = resolvePluginDir(id, state)
  if (hit) {
    await deactivatePluginModule(hit.dir, id)
  } else {
    unregisterPlugin(id)
  }
  state.enabled = state.enabled.filter((x) => x !== id)
  writeState(state)
  return listPluginCatalog()
}

function runCmd(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true })
    let err = ''
    let out = ''
    child.stderr?.on('data', (d) => { err += d.toString() })
    child.stdout?.on('data', (d) => { out += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error((err || out).trim() || `${bin} 退出码 ${code}`))
    })
  })
}

/**
 * Node 自解压：把 Windows Compress-Archive 写入的反斜杠路径规范成 /。
 * Linux tar 遇到 backslash path separators 会直接失败。
 */
const MAX_ZIP_ENTRIES = 5000
const MAX_ZIP_TOTAL_UNCOMPRESSED = 200 * 1024 * 1024

function assertPathInsideDir(candidate, dir) {
  const root = path.resolve(dir)
  const target = path.resolve(candidate)
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  if (target !== root && !target.startsWith(prefix)) {
    throw new Error(`非法路径：${candidate}`)
  }
  return target
}

function unzipWithNode(zipPath, destDir) {
  const data = fs.readFileSync(zipPath)
  if (data.length < 22 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new Error('不是有效的 zip 文件')
  }
  let eocd = -1
  for (let i = data.length - 22; i >= 0; i--) {
    if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 0x05 && data[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zip 缺少中央目录')
  const cdOffset = data.readUInt32LE(eocd + 16)
  const cdCount = data.readUInt16LE(eocd + 10)
  if (cdCount > MAX_ZIP_ENTRIES) throw new Error('zip 条目过多')
  let pos = cdOffset
  let wrote = 0
  let totalUncompressed = 0
  const root = path.resolve(destDir)
  for (let n = 0; n < cdCount; n++) {
    if (pos + 46 > data.length || data[pos] !== 0x50 || data[pos + 1] !== 0x4b) {
      throw new Error('zip 中央目录损坏')
    }
    const method = data.readUInt16LE(pos + 10)
    const compSize = data.readUInt32LE(pos + 20)
    const uncompSize = data.readUInt32LE(pos + 24)
    const nameLen = data.readUInt16LE(pos + 28)
    const extraLen = data.readUInt16LE(pos + 30)
    const commentLen = data.readUInt16LE(pos + 32)
    const localOff = data.readUInt32LE(pos + 42)
    const rawName = data.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    // Windows 打的包：中央目录里是 lib\foo.js
    let rel = rawName.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!rel || rel.endsWith('/') || rel.includes('..')) continue

    const dest = assertPathInsideDir(path.join(destDir, ...rel.split('/')), root)
    fs.mkdirSync(path.dirname(dest), { recursive: true })

    if (localOff + 30 > data.length) throw new Error(`zip 本地头越界：${rel}`)
    const localNameLen = data.readUInt16LE(localOff + 26)
    const localExtraLen = data.readUInt16LE(localOff + 28)
    const payloadOff = localOff + 30 + localNameLen + localExtraLen
    const payload = data.subarray(payloadOff, payloadOff + compSize)
    let out
    if (method === 0) out = Buffer.from(payload)
    else if (method === 8) out = zlib.inflateRawSync(payload)
    else throw new Error(`不支持的压缩方式 ${method}（${rel}）`)
    if (uncompSize > 0 && out.length !== uncompSize) {
      throw new Error(`zip 解压大小不匹配：${rel}`)
    }
    totalUncompressed += out.length
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Error('zip 解压体积超过限制')
    }
    fs.writeFileSync(dest, out)
    wrote += 1
  }
  if (!wrote) throw new Error('zip 内没有可解压的文件')
}

async function runUnzip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  // 仅使用自研解压，避免 tar/unzip 跟随符号链接逃逸
  try {
    unzipWithNode(zipPath, destDir)
  } catch (nodeErr) {
    throw Object.assign(
      new Error(`解压失败：${nodeErr?.message || '未知错误'}`),
      { code: 'UNZIP_FAILED', cause: nodeErr },
    )
  }
}

function ensurePluginPackageJson(pluginDir) {
  const pkgPath = path.join(pluginDir, 'package.json')
  if (fs.existsSync(pkgPath)) return
  // 配置目录常在仓库外：无此文件时 Node 会把 index.js 当 CJS，activate 的 export 会直接炸
  fs.writeFileSync(pkgPath, `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`, 'utf8')
}

function findManifestRoot(dir, depth = 0) {
  if (depth > 3) return ''
  const direct = path.join(dir, 'lemon-plugin.json')
  if (fs.existsSync(direct)) return dir
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return '' }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    if (e.name.startsWith('.') || e.name === '__MACOSX') continue
    const hit = findManifestRoot(path.join(dir, e.name), depth + 1)
    if (hit) return hit
  }
  return ''
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const name of fs.readdirSync(src)) {
    if (name === '.' || name === '..') continue
    const from = path.join(src, name)
    const to = path.join(dest, name)
    const st = fs.lstatSync(from)
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`插件包包含符号链接：${name}`), { code: 'PLUGIN_SYMLINK_FORBIDDEN' })
    }
    if (st.isDirectory()) copyDirSync(from, to)
    else if (st.isFile()) fs.copyFileSync(from, to)
  }
}

function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

export async function importPluginZip(zipPath, opts = {}) {
  const staging = path.join(getInstalledPluginsRoot(), `.import-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  try {
    if (!zipPath || !fs.existsSync(zipPath)) {
      throw Object.assign(new Error('上传文件不存在或已失效'), { code: 'UPLOAD_MISSING' })
    }
    await runUnzip(zipPath, staging)
    const root = findManifestRoot(staging)
    if (!root) {
      throw Object.assign(
        new Error('压缩包内未找到 lemon-plugin.json（请打包目录内文件，或带一层插件文件夹均可）'),
        { code: 'MANIFEST_MISSING' },
      )
    }
    const manifest = readPluginManifest(root)
    const expectedPluginId = String(opts?.expectedPluginId || '').trim()
    if (expectedPluginId && manifest.id !== expectedPluginId) {
      throw Object.assign(
        new Error(`插件包清单 ID（${manifest.id}）与目标插件（${expectedPluginId}）不一致，已拒绝安装`),
        { code: 'PLUGIN_ID_MISMATCH', expectedPluginId, actualPluginId: manifest.id },
      )
    }
    const dest = getPluginInstallDir(manifest.id)
    // 覆盖升级：先停旧实例再替换目录
    const existing = resolvePluginDir(manifest.id, ensureState())
    if (existing) {
      try { await deactivatePluginModule(existing.dir, manifest.id) } catch {}
    }
    rmDirSafe(dest)
    copyDirSync(root, dest)
    ensurePluginPackageJson(dest)
    const state = ensureState()
    if (!state.imported.includes(manifest.id)) state.imported.push(manifest.id)
    writeState(state)
    // 导入即启用
    try {
      await enablePlugin(manifest.id)
    } catch (e) {
      const raw = String(e?.message || e || '')
      if (/registerHttpRouter is not a function/i.test(raw) || /registerUi is not a function/i.test(raw)) {
        throw Object.assign(
          new Error('当前应用缺少插件路由/页面挂载能力，无法启用此 MV 包。请安装含第三方插件宿主的版本后再导入（不要用未带宿主的旧 1.2.23）。'),
          { code: 'HOST_API_MISSING', cause: e },
        )
      }
      if (/Cannot find package|Cannot find module|PLUGIN_DEP_MISSING/i.test(raw) || e?.code === 'PLUGIN_DEP_MISSING') {
        throw Object.assign(
          new Error(e?.message || '插件依赖加载失败，请确认应用已更新到支持第三方插件的版本'),
          { code: e?.code || 'PLUGIN_DEP_MISSING', cause: e },
        )
      }
      throw Object.assign(
        new Error(raw && /[\u4e00-\u9fff]/.test(raw) ? raw : `插件已解压但启用失败：${raw.slice(0, 160) || '未知错误'}`),
        { code: e?.code || 'ENABLE_AFTER_IMPORT_FAILED', cause: e },
      )
    }
    return listPluginCatalog()
  } finally {
    rmDirSafe(staging)
  }
}

export async function uninstallPlugin(pluginId) {
  const state = ensureState()
  const id = assertPluginId(pluginId)
  const hit = resolvePluginDir(id, state)
  if (hit?.kind === 'preset') {
    throw Object.assign(new Error('预置插件不能卸载，可改为停用'), { code: 'PRESET_NO_UNINSTALL' })
  }
  if (hit) await deactivatePluginModule(hit.dir, id)
  else unregisterPlugin(id)
  const dir = getPluginInstallDir(id)
  rmDirSafe(dir)
  state.enabled = state.enabled.filter((x) => x !== id)
  state.imported = state.imported.filter((x) => x !== id)
  if (state.accessOverrides && Object.prototype.hasOwnProperty.call(state.accessOverrides, id)) {
    delete state.accessOverrides[id]
  }
  writeState(state)
  return listPluginCatalog()
}

/** 启动时按 state 启用插件；无 state 则写入默认项。force=true 时停用已移除的活跃插件并重新引导 */
export async function bootPlugins({ force = false } = {}) {
  if (bootPromise && !force) return bootPromise
  const prevBoot = force ? bootPromise : null
  const run = (async () => {
    if (prevBoot) {
      try { await prevBoot } catch {}
    }
    const state = ensureState()
    const enabledSet = new Set(state.enabled)
    // 清理已不再处于 enabled 列表中的活跃插件，避免 force 重引导遗留孤儿实例
    for (const activeId of listActivePluginIds()) {
      if (!enabledSet.has(activeId)) {
        const hit = resolvePluginDir(activeId, state)
        try { await deactivatePluginModule(hit?.dir || null, activeId) } catch {}
      }
    }
    const errors = []
    for (const id of state.enabled) {
      try {
        await enablePlugin(id)
      } catch (e) {
        errors.push({ id, error: e?.message || String(e) })
        console.warn(`[plugins] 启用失败: ${id} —`, e?.message || e)
      }
    }
    return { ...snapshotRegistry(), errors }
  })()
  bootPromise = run
  try {
    return await run
  } catch (e) {
    if (bootPromise === run) bootPromise = null
    throw e
  }
}

export function getPluginBootstrap(userOrOpts = null, deps = {}) {
  const user = (userOrOpts && typeof userOrOpts === 'object' && 'user' in userOrOpts)
    ? userOrOpts.user
    : userOrOpts
  const getPolicyFn = typeof deps?.getUserSourcePolicyFn === 'function'
    ? deps.getUserSourcePolicyFn
    : getUserSourcePolicy
  let sourcePolicy = 'default'
  if (user?.id) {
    try {
      const resolved = getPolicyFn(user.id)
      sourcePolicy = resolved === 'default' || resolved === 'disabled' ? resolved : 'disabled'
    } catch {
      // fail-closed：读取账号策略发生异常时一律按 disabled 收紧在线能力，严禁回退 default
      sourcePolicy = 'disabled'
    }
  }
  const sourceDisabled = sourcePolicy === 'disabled'
  const isAdmin = user?.role === 'admin'
  const canAccess = (pluginId) => isAdmin || getEffectivePluginAccess(pluginId) !== PLUGIN_ACCESS_ADMIN

  const catalog = listPluginCatalog({ includeAdminOnly: isAdmin })
  const rawRegistry = snapshotRegistry()
  const accessFilteredDetails = rawRegistry.details.filter((row) => canAccess(row.pluginId))
  const hiddenCaps = new Set()
  if (sourceDisabled) {
    for (const c of ONLINE_SOURCE_CAPABILITIES) hiddenCaps.add(c)
  } else if (!isAdmin) {
    hiddenCaps.add('sourceManage')
  }
  const visibleDetails = accessFilteredDetails.filter((d) => !hiddenCaps.has(d?.id))
  const visibleCapabilities = [...new Set(visibleDetails.map((row) => row.id))].sort()
  const visibleCapSet = new Set(visibleCapabilities)
  const hasVisibleCap = (capId) => visibleCapSet.has(capId) && !hiddenCaps.has(capId)
  const rawUi = getPluginUiSnapshot()
  const ui = {
    nav: rawUi.nav.filter((row) => canAccess(row.pluginId)),
    routes: rawUi.routes.filter((row) => canAccess(row.pluginId)),
  }
  const hasOnlineSearch = hasVisibleCap('onlineSearch')
  const hasDiscover = hasVisibleCap('discover')
  const hasPlayUrl = hasVisibleCap('playUrlResolve')
  const hasOnlineDownload = hasVisibleCap('onlineDownload')
  const hasSourceManage = hasVisibleCap('sourceManage')
  const hasOnlineSubsonic = hasVisibleCap('onlineSubsonic')

  const remoteFlags = getRemoteFeatureFlags()

  return {
    ...catalog,
    capabilities: visibleCapabilities,
    registry: {
      pluginApiVersion: rawRegistry.pluginApiVersion,
      capabilities: visibleCapabilities,
      details: visibleDetails,
    },
    ui,
    flags: {
      hasPodcast: hasVisibleCap('podcast'),
      hasRadio: hasVisibleCap('radio'),
      hasMv: hasVisibleCap('mv'),
      hasOnlineSearch,
      hasDiscover,
      hasPlayUrl,
      hasOnlineDownload,
      // 音源管理 UI 仅管理员可见；歌词/封面/标签补全属核心（用已激活脚本，不依赖本 flag）
      hasSourceManage,
      hasLyricCoverMeta: true,
      hasOnlineSubsonic,
      hasAnyOnline: hasOnlineSearch || hasDiscover || hasPlayUrl || hasOnlineDownload || hasSourceManage || hasOnlineSubsonic,
      sourcePolicy,
      onlineDisabled: sourceDisabled,
      podcastPublicCatalog: remoteFlags.podcastPublicCatalog !== false,
      radioPublicCatalog: remoteFlags.radioPublicCatalog !== false,
      officialStorePluginMv: remoteFlags.officialStorePluginMv !== false,
      officialStorePluginOnlineSources: remoteFlags.officialStorePluginOnlineSources !== false,
    },
  }
}

export {
  hasCapability,
  listCapabilities,
  PLUGIN_API_VERSION,
  getEffectivePluginAccess,
  canUserAccessPlugin,
}
