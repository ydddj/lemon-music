import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'
import {
  PLUGIN_API_VERSION,
  registerCapabilities,
  unregisterPlugin,
} from './capabilityRegistry.js'
import { registerPluginHttp, rememberPluginDir } from './httpRegistry.js'
import { bindOnlineMedia, unbindOnlineMedia } from './onlineMediaRegistry.js'
import { registerPluginUi } from './uiRegistry.js'
import { subscribePluginEvent } from './eventBus.js'
import { createPluginServices } from './pluginServices.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hostRequire = createRequire(path.join(__dirname, '../../package.json'))

/**
 * 缓存已激活的插件模块实例与上下文，确保停用/卸载/覆盖升级时对原实例调用 deactivate()。
 * @type {Map<string, { pluginId: string, dir: string, manifest: object, mod: object, api: object, ctx: object, hadOnlineMedia: boolean, boundOnlineMedia: boolean }>}
 */
const activePluginInstances = new Map()

const ONLINE_MEDIA_CAPS = new Set([
  'onlineSearch',
  'discover',
  'playUrlResolve',
  'onlineDownload',
  'onlineSubsonic',
  'sourceManage',
])

function manifestHasOnlineMediaCap(manifest) {
  const caps = manifest?.contributes?.capabilities || []
  return caps.some((c) => ONLINE_MEDIA_CAPS.has(c))
}

export function isPluginActive(pluginId) {
  return activePluginInstances.has(String(pluginId || '').trim())
}

export function getActivePluginInstance(pluginId) {
  return activePluginInstances.get(String(pluginId || '').trim()) || null
}

export function listActivePluginIds() {
  return [...activePluginInstances.keys()]
}

/** 插件常装在 CONFIG_PATH（仓库外），裸 import 解析不到宿主 node_modules */
const HOST_LINK_PACKAGES = ['needle', 'express']

function resolveHostPackageDir(name) {
  try {
    const entry = hostRequire.resolve(name)
    let dir = path.dirname(entry)
    // needle 入口在 package 子路径时，上溯到含 package.json 的包根
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
          if (pkg?.name === name) return dir
        } catch {}
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {}
  const fallback = path.resolve(__dirname, '../../node_modules', name)
  return fs.existsSync(fallback) ? fallback : ''
}

function ensureHostPackageLinks(pluginDir) {
  const nm = path.join(pluginDir, 'node_modules')
  for (const name of HOST_LINK_PACKAGES) {
    const src = resolveHostPackageDir(name)
    if (!src) continue
    const dest = path.join(nm, name)
    try {
      if (fs.existsSync(dest)) {
        const st = fs.lstatSync(dest)
        if (st.isSymbolicLink() || st.isDirectory()) continue
      }
      fs.mkdirSync(nm, { recursive: true })
      try {
        fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        fs.cpSync(src, dest, { recursive: true })
      }
    } catch (e) {
      console.warn(`[plugins] 链接宿主依赖 ${name} 失败:`, e?.message || e)
    }
  }
}

function wrapPluginLoadError(err) {
  const msg = String(err?.message || err || '')
  const missing = msg.match(/Cannot find package '([^']+)'/i)?.[1]
    || msg.match(/Cannot find module ['"]([^'"]+)['"]/i)?.[1]
  if (err?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find (?:package|module)/i.test(msg)) {
    return Object.assign(
      new Error(
        missing
          ? `插件缺少依赖「${missing}」（安装目录在配置路径下无法解析到宿主包）。请更新柠檬音乐后重试导入。`
          : '插件依赖加载失败，请更新柠檬音乐后重试导入。',
      ),
      { code: 'PLUGIN_DEP_MISSING', cause: err },
    )
  }
  return err
}

/**
 * @returns {{ id: string, name: string, version: string, description: string, main: string, permissions: string[], contributes: { capabilities: string[] }, engines: object }}
 */
export function readPluginManifest(pluginDir) {
  const manifestPath = path.join(pluginDir, 'lemon-plugin.json')
  if (!fs.existsSync(manifestPath)) {
    throw Object.assign(new Error('缺少 lemon-plugin.json'), { code: 'MANIFEST_MISSING' })
  }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    throw Object.assign(new Error('lemon-plugin.json 无法解析'), { code: 'MANIFEST_INVALID' })
  }
  const id = String(raw.id || '').trim()
  const name = String(raw.name || id || '').trim()
  const version = String(raw.version || '').trim()
  const main = String(raw.main || 'index.js').trim()
  const engines = raw.engines && typeof raw.engines === 'object' ? raw.engines : {}
  const lemonPlugin = Number(engines.lemonPlugin)
  if (!id) throw Object.assign(new Error('清单缺少 id'), { code: 'MANIFEST_INVALID' })
  if (lemonPlugin !== PLUGIN_API_VERSION) {
    throw Object.assign(
      new Error(`引擎版本不匹配：需要 lemonPlugin=${PLUGIN_API_VERSION}`),
      { code: 'PLUGIN_API_MISMATCH' },
    )
  }
  const contributes = raw.contributes && typeof raw.contributes === 'object' ? raw.contributes : {}
  const capabilities = Array.isArray(contributes.capabilities)
    ? contributes.capabilities.map((c) => String(c || '').trim()).filter(Boolean)
    : []
  if (!capabilities.length) {
    throw Object.assign(new Error('清单未声明 contributes.capabilities'), { code: 'MANIFEST_INVALID' })
  }
  return {
    id,
    name,
    version,
    description: String(raw.description || ''),
    main,
    permissions: Array.isArray(raw.permissions) ? raw.permissions.map(String) : [],
    contributes: { capabilities },
    engines: { lemonPlugin },
    origin: String(raw.origin || ''),
    marketing: raw.marketing && typeof raw.marketing === 'object' ? raw.marketing : {},
  }
}

/**
 * 加载并 activate 插件目录。
 * @param {string} pluginDir
 * @param {{ source?: 'preset'|'installed'|'import' }} [meta]
 */
export async function activatePluginDir(pluginDir, meta = {}) {
  const manifest = readPluginManifest(pluginDir)
  const entry = path.resolve(pluginDir, manifest.main)
  if (!fs.existsSync(entry)) {
    throw Object.assign(new Error(`入口不存在：${manifest.main}`), { code: 'ENTRY_MISSING' })
  }
  // 配置目录在仓库外时，保证 ESM 能加载 export activate，并挂上宿主依赖
  const pkgPath = path.join(pluginDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`, 'utf8')
  }
  ensureHostPackageLinks(pluginDir)

  // 若该插件已有活跃实例（重复启用或覆盖升级），先对原实例调用 deactivate() 并清理旧注册项
  const prevActive = activePluginInstances.get(manifest.id)
  if (prevActive) {
    await deactivatePluginModule(prevActive.dir, manifest.id)
  } else {
    unregisterPlugin(manifest.id)
  }

  let mod
  try {
    mod = await import(`${pathToFileURL(entry).href}?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  } catch (e) {
    throw wrapPluginLoadError(e)
  }
  const activate = mod.activate || mod.default?.activate || mod.default
  if (typeof activate !== 'function') {
    throw Object.assign(new Error('入口未导出 activate()'), { code: 'ACTIVATE_MISSING' })
  }

  const allowed = new Set(manifest.contributes.capabilities)
  const permissions = new Set(manifest.permissions)
  const stateRef = { boundOnlineMedia: false }
  const log = {
    info: (...args) => console.log(`[plugin:${manifest.id}]`, ...args),
    warn: (...args) => console.warn(`[plugin:${manifest.id}]`, ...args),
    error: (...args) => console.error(`[plugin:${manifest.id}]`, ...args),
  }
  const services = createPluginServices({ pluginId: manifest.id, permissions })

  const api = {
    pluginId: manifest.id,
    pluginApiVersion: PLUGIN_API_VERSION,
    permissions,
    log,
    registerCapabilities(payload) {
      const caps = payload?.capabilities && typeof payload.capabilities === 'object'
        ? payload.capabilities
        : {}
      for (const key of Object.keys(caps)) {
        if (!allowed.has(key)) {
          throw Object.assign(
            new Error(`未在清单中声明能力：${key}`),
            { code: 'CAPABILITY_NOT_DECLARED' },
          )
        }
      }
      return registerCapabilities(manifest.id, {
        apiVersion: Number(payload?.apiVersion) || PLUGIN_API_VERSION,
        capabilities: caps,
      })
    },
    bindOnlineMedia(impl) {
      if (!allowed.has('playUrlResolve') && !allowed.has('onlineSearch') && !allowed.has('discover')) {
        throw Object.assign(new Error('当前插件无权绑定在线媒体实现'), { code: 'ONLINE_MEDIA_FORBIDDEN' })
      }
      bindOnlineMedia(impl)
      stateRef.boundOnlineMedia = true
    },
    unbindOnlineMedia() {
      unbindOnlineMedia()
      stateRef.boundOnlineMedia = false
    },
    registerHttpRouter(router) {
      if (!api.permissions.has('routes')) {
        throw Object.assign(new Error('缺少 routes 权限'), { code: 'PERMISSION_DENIED' })
      }
      registerPluginHttp(manifest.id, router, pluginDir)
    },
    registerUi(contribution) {
      if (!api.permissions.has('ui.routes')) {
        throw Object.assign(new Error('缺少 ui.routes 权限'), { code: 'PERMISSION_DENIED' })
      }
      rememberPluginDir(manifest.id, pluginDir)
      registerPluginUi(manifest.id, contribution || {})
    },
    on(eventName, handler) {
      return subscribePluginEvent(manifest.id, api.permissions, eventName, handler)
    },
    services,
  }

  const ctx = {
    pluginId: manifest.id,
    pluginApiVersion: PLUGIN_API_VERSION,
    api,
    log,
    unbindOnlineMedia() {
      unbindOnlineMedia()
      stateRef.boundOnlineMedia = false
    },
  }

  rememberPluginDir(manifest.id, pluginDir)
  try {
    await activate(api)
  } catch (err) {
    if (stateRef.boundOnlineMedia) {
      try { unbindOnlineMedia() } catch {}
    }
    unregisterPlugin(manifest.id)
    throw err
  }

  activePluginInstances.set(manifest.id, {
    pluginId: manifest.id,
    dir: pluginDir,
    manifest,
    mod,
    api,
    ctx,
    hadOnlineMedia: manifestHasOnlineMediaCap(manifest),
    get boundOnlineMedia() {
      return stateRef.boundOnlineMedia
    },
  })
  return { ...manifest, source: meta.source || 'installed', dir: pluginDir }
}

export async function deactivatePluginModule(pluginDir, pluginId) {
  const id = String(pluginId || '').trim()
  const active = id ? activePluginInstances.get(id) : null
  if (id) activePluginInstances.delete(id)

  let hadOnlineMedia = Boolean(active?.hadOnlineMedia || active?.boundOnlineMedia)
  if (!hadOnlineMedia && pluginDir) {
    try {
      const manifest = readPluginManifest(pluginDir)
      hadOnlineMedia = manifestHasOnlineMediaCap(manifest)
    } catch {}
  }

  // 严格复用已激活的原模块实例与 ctx，绝不重新 import(?t=...) 创建新实例
  if (active?.mod) {
    try {
      const deactivate = active.mod.deactivate || active.mod.default?.deactivate
      if (typeof deactivate === 'function') {
        await deactivate(active.ctx || { pluginId: id, unbindOnlineMedia })
      }
    } catch (e) {
      console.warn(`[plugins] deactivate 失败 (${id}):`, e?.message || e)
    }
  }

  if (hadOnlineMedia) {
    try { unbindOnlineMedia() } catch {}
  }
  if (id) unregisterPlugin(id)
}
