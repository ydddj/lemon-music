/**
 * 音源脚本信任模型（P0-6）：
 * Node `vm` 不是安全沙箱。第三方脚本与宿主同进程运行，仅管理员可导入。
 * 导入前须前端勾选确认；沙箱内 fetch / lx.request 走公网校验以降低脚本侧 SSRF。
 * 若需真正隔离，应改为独立子进程 / isolated-vm / 容器（未在本版实现）。
 */
import vm from 'vm'
import needle from 'needle'
import { getDB } from './db.js'
import { assertPublicHttpUrl, SafeHttpUrlError } from './utils/safeHttpUrl.js'
import { abortTrackedSourceRequests, runWithSourceAborts, trackSourceAbort } from './utils/sourceRequestScope.js'
import { parseScriptMeta } from './utils/parseScriptMeta.js'
import {
  createLxUtils,
  createSandboxRequire,
  createLxDocumentShim,
  createLxNavigatorShim,
  createLxBrowserShims,
  looksLikeLxSourceScript,
  mimicNative,
  installNativeToStringMask,
  installCleanErrorStack,
} from './utils/lxSourceRuntime.js'
import {
  createCerumusicApi,
  isCeruNativePlugin,
  normalizeCeruSources,
  createCeruHandler,
} from './utils/ceruSourceRuntime.js'
import {
  unwrapMusicFreePlugin,
  isMusicFreePlugin,
  normalizeMusicFreeSources,
  createMusicFreeHandler,
  createPluginEnv,
  createMusicFreeUserVarHelpers,
  createMusicFreeModules,
  mapMusicFreeSearchResult,
  mapMusicFreeSearchItem,
} from './utils/musicFreeRuntime.js'
import { formatUserError } from './utils/userError.js'
import { assertMusicUrl } from './utils/sourceResult.js'
import { getSourceHealth, getSourceShortCooldown } from './utils/sourceHealth.js'
import { getProbeScore } from './utils/sourceProbeStore.js'
import { isSourcePlatformEnabled } from './utils/enabledPlatforms.js'
import { isValidPlatformKey } from './utils/platformCatalog.js'

/** @type {Map<string, { id: string, handler: Function|null, sources: object, pendingRequests: Map }>} */
const activeSources = new Map()

/** 加载/初始化期间吞掉脚本后台任务（如 checkUpdate）的未处理 Promise，避免拖垮主进程 */
let sourceRejectionGuard = 0
function onSourceSandboxRejection(reason) {
  if (sourceRejectionGuard <= 0) return
  const msg = String(reason?.message || reason || '')
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|network|aborted|socket/i.test(msg)) return
  // 其它未捕获仍打印，但不让进程退出
  console.warn('[音源沙箱] 未处理的 Promise:', msg.slice(0, 300))
}
function beginSourceRejectionGuard() {
  if (sourceRejectionGuard === 0) {
    process.on('unhandledRejection', onSourceSandboxRejection)
  }
  sourceRejectionGuard += 1
}
function endSourceRejectionGuard() {
  sourceRejectionGuard = Math.max(0, sourceRejectionGuard - 1)
  if (sourceRejectionGuard === 0) {
    process.off('unhandledRejection', onSourceSandboxRejection)
  }
}

/** 脚本 send('updateAlert') 时记录，供设置页「检查更新」展示 */
/** @type {Map<string, { log?: string, updateUrl?: string, at: number }>} */
const sourceUpdateAlerts = new Map()

export function getSourceUpdateAlert(id) {
  return sourceUpdateAlerts.get(id) || null
}

export function clearSourceUpdateAlert(id) {
  if (id) sourceUpdateAlerts.delete(id)
}

export function listSourceUpdateAlerts() {
  return [...sourceUpdateAlerts.entries()].map(([id, info]) => ({ id, ...info }))
}

const SUPPORTED_ACTIONS = ['musicUrl', 'lyric', 'pic']
const SUPPORTED_QUALITYS = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']

function clearSandboxTimers(entry) {
  if (!entry) return
  for (const t of entry.timers || []) {
    try { clearTimeout(t) } catch {}
  }
  for (const t of entry.intervals || []) {
    try { clearInterval(t) } catch {}
  }
  if (entry.timers) entry.timers.clear()
  if (entry.intervals) entry.intervals.clear()
}

/** 加载音源脚本并加入激活列表（不卸载其他已激活音源） */
export async function loadSource(id, script) {
  // 同 id 先卸再装，避免重复沙箱
  unloadSource(id)
  // 让出事件循环，避免激活时同步卡住其它 API
  await new Promise((r) => setImmediate(r))

  beginSourceRejectionGuard()
  return new Promise((resolve, reject) => {
    const pendingRequests = new Map()
    const timers = new Set()
    const intervals = new Set()
    let sources = {}
    let requestHandler = null
    let settled = false
    let entry = null
    // 成功初始化后再留一会，吞掉 checkUpdate 等后台请求失败
    let guardReleaseTimer = null

    const preferLxHostEarly = looksLikeLxSourceScript(script)
    const initTimeoutMs = preferLxHostEarly ? 35000 : 20000
    const timeout = setTimeout(() => {
      clearSandboxTimers({ timers, intervals })
      if (entry) {
        activeSources.delete(id)
        entry = null
      }
      finish(new Error(
        preferLxHostEarly
          ? `落雪音源初始化超时(${Math.round(initTimeoutMs / 1000)}s)。若提示需落雪环境，请更新柠檬后重试；仍失败可换 ikun / Huibq 等非混淆源。`
          : `音源初始化超时(${Math.round(initTimeoutMs / 1000)}s)`,
      ))
    }, initTimeoutMs)

    const meta = parseScriptMeta(script)
    const releaseGuardSoon = (delayMs = 0) => {
      if (guardReleaseTimer) clearTimeout(guardReleaseTimer)
      guardReleaseTimer = setTimeout(() => {
        guardReleaseTimer = null
        endSourceRejectionGuard()
      }, delayMs)
      guardReleaseTimer.unref?.()
    }
    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (err) {
        clearSandboxTimers(entry || { timers, intervals })
        if (entry) {
          activeSources.delete(id)
          entry = null
        }
        releaseGuardSoon(0)
        reject(err)
      } else {
        releaseGuardSoon(8000)
        resolve(result)
      }
    }

    const trackedSetTimeout = mimicNative(function setTimeout(fn, ms, ...args) {
      const handle = globalThis.setTimeout((...a) => {
        timers.delete(handle)
        try { fn(...a) } catch {}
      }, ms, ...args)
      timers.add(handle)
      return handle
    }, 'setTimeout')
    const trackedClearTimeout = mimicNative(function clearTimeout(handle) {
      timers.delete(handle)
      return globalThis.clearTimeout(handle)
    }, 'clearTimeout')
    const trackedSetInterval = mimicNative(function setInterval(fn, ms, ...args) {
      const handle = globalThis.setInterval(fn, ms, ...args)
      intervals.add(handle)
      return handle
    }, 'setInterval')
    const trackedClearInterval = mimicNative(function clearInterval(handle) {
      intervals.delete(handle)
      return globalThis.clearInterval(handle)
    }, 'clearInterval')

    const silentConsole = {
      log: mimicNative(() => {}, 'log'),
      warn: mimicNative(() => {}, 'warn'),
      error: mimicNative(() => {}, 'error'),
      info: mimicNative(() => {}, 'info'),
      debug: mimicNative(() => {}, 'debug'),
      group: mimicNative(() => {}, 'group'),
      groupEnd: mimicNative(() => {}, 'groupEnd'),
      groupCollapsed: mimicNative(() => {}, 'groupCollapsed'),
      table: mimicNative(() => {}, 'table'),
      time: mimicNative(() => {}, 'time'),
      timeEnd: mimicNative(() => {}, 'timeEnd'),
      clear: mimicNative(() => {}, 'clear'),
      dir: mimicNative(() => {}, 'dir'),
      count: mimicNative(() => {}, 'count'),
      assert: mimicNative(() => {}, 'assert'),
      trace: mimicNative(() => {}, 'trace'),
    }

    const lxApi = {
      version: '2.0.0',
      env: 'desktop',
      EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
      currentScriptInfo: {
        name: meta.name || '',
        description: meta.description || '',
        version: meta.version || '',
        author: meta.author || '',
        homepage: meta.homepage || '',
        rawScript: script,
      },
      // send/on 必须返回 Promise，与落雪桌面 preload 一致
      send(event, data) {
        return new Promise((resolve, reject) => {
          try {
            if (event === 'inited') {
              if (data?.sources) {
                sources = validateSources(data.sources)
              }
              entry = {
                id,
                handler: requestHandler,
                sources,
                pendingRequests,
                timers,
                intervals,
              }
              activeSources.set(id, entry)
              finish(null, sources)
              resolve()
              return
            }
            if (event === 'updateAlert') {
              const payload = data && typeof data === 'object' ? data : {}
              sourceUpdateAlerts.set(id, {
                log: String(payload.log || payload.message || payload.msg || '').trim(),
                updateUrl: String(payload.updateUrl || payload.url || payload.homepage || '').trim(),
                at: Date.now(),
              })
              resolve()
              return
            }
            reject(new Error('The event is not supported: ' + event))
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)))
          }
        })
      },
      on(event, handler) {
        if (event === 'request') {
          requestHandler = handler
          if (entry) entry.handler = handler
          else if (activeSources.has(id)) activeSources.get(id).handler = handler
          return Promise.resolve()
        }
        return Promise.reject(new Error('The event is not supported: ' + event))
      },
      request(url, options = {}, callback) {
        return lxRequest(url, options, callback)
      },
      utils: createLxUtils(),
    }

    const moduleExports = {}
    const pluginModules = createMusicFreeModules({ pluginId: id })
    const pluginEnv = createPluginEnv()
    const userVarHelpers = createMusicFreeUserVarHelpers(pluginEnv)
    const lxDocument = createLxDocumentShim(script)
    const lxNavigator = createLxNavigatorShim()
    const lxBrowser = createLxBrowserShims()
    const preferLxHost = preferLxHostEarly
    // 落雪桌面自定义源跑在隔离渲染进程：无 process/require/module/Buffer 全局
    // 暴露这些 Node 痕迹会被 ikun 等混淆源指纹，服务端仍 200 但返回假链
    const nativeAtob = typeof globalThis.atob === 'function'
      ? globalThis.atob.bind(globalThis)
      : (s) => Buffer.from(String(s), 'base64').toString('binary')
    const nativeBtoa = typeof globalThis.btoa === 'function'
      ? globalThis.btoa.bind(globalThis)
      : (s) => Buffer.from(String(s), 'binary').toString('base64')

    /** 沙箱 fetch：拒绝私网/本机，降低恶意脚本 SSRF（仍非完整隔离） */
    const hostFetch = globalThis.fetch?.bind(globalThis)
    const sandboxFetch = hostFetch
      ? async (input, init) => {
        const raw = typeof input === 'string'
          ? input
          : (input?.url || String(input || ''))
        try {
          await assertPublicHttpUrl(raw)
        } catch (e) {
          const msg = e instanceof SafeHttpUrlError ? e.message : '不安全的请求地址'
          throw new TypeError(`音源脚本禁止访问该地址：${msg}`)
        }
        return hostFetch(input, init)
      }
      : undefined

    // 落雪宿主：不要注入宿主 Function/Object 等内建，让 createContext 生成独立 realm，
    // 才能安全伪装 toString / 清理 Error.stack，且不污染主进程。
    const sandbox = preferLxHost
      ? {
          lx: lxApi,
          ...lxBrowser,
          console: silentConsole,
          setTimeout: trackedSetTimeout,
          clearTimeout: trackedClearTimeout,
          setInterval: trackedSetInterval,
          clearInterval: trackedClearInterval,
          queueMicrotask,
          URL,
          URLSearchParams,
          fetch: sandboxFetch || fetch,
          Headers,
          AbortController,
          Request,
          Response,
          TextEncoder,
          TextDecoder,
          atob: nativeAtob,
          btoa: nativeBtoa,
          crypto: globalThis.crypto,
          document: lxDocument,
          navigator: lxNavigator,
          location: lxDocument.location,
        }
      : {
          lx: lxApi,
          ...lxBrowser,
          console: silentConsole,
          setTimeout: trackedSetTimeout,
          clearTimeout: trackedClearTimeout,
          setInterval: trackedSetInterval,
          clearInterval: trackedClearInterval,
          queueMicrotask,
          URL,
          URLSearchParams,
          fetch: sandboxFetch || fetch,
          Headers,
          AbortController,
          Request,
          Response,
          JSON,
          Promise,
          Object,
          Array,
          String,
          Number,
          Boolean,
          Symbol,
          Math,
          Date,
          RegExp,
          Error,
          TypeError,
          RangeError,
          SyntaxError,
          Map,
          Set,
          WeakMap,
          WeakSet,
          Proxy,
          Reflect,
          ArrayBuffer,
          Uint8Array,
          Int8Array,
          Uint16Array,
          Int16Array,
          Uint32Array,
          Int32Array,
          Float32Array,
          Float64Array,
          DataView,
          TextEncoder,
          TextDecoder,
          Function,
          atob: nativeAtob,
          btoa: nativeBtoa,
          crypto: globalThis.crypto,
          parseInt,
          parseFloat,
          isNaN,
          isFinite,
          encodeURIComponent,
          decodeURIComponent,
          encodeURI,
          decodeURI,
          escape,
          unescape,
          Infinity,
          NaN,
          undefined,
          document: lxDocument,
          navigator: lxNavigator,
          location: lxDocument.location,
          // MusicFree / 澜音：保留 Node 兼容面
          cerumusic: createCerumusicApi(),
          Buffer,
          getToneId: userVarHelpers.getToneId,
          require: createSandboxRequire(pluginModules),
          env: pluginEnv,
          axios: pluginModules.axios,
          module: { exports: moduleExports },
          exports: moduleExports,
          process: {
            env: {},
            version: 'v22.0.0',
            versions: { node: '22.0.0', electron: '28.0.0' },
            platform: 'win32',
            nextTick: process.nextTick.bind(process),
            browser: true,
            type: 'renderer',
          },
        }

    vm.createContext(sandbox)
    if (!preferLxHost) sandbox.global = sandbox
    sandbox.globalThis = sandbox
    sandbox.window = sandbox
    sandbox.self = sandbox
    sandbox.window.document = lxDocument
    sandbox.window.navigator = lxNavigator
    sandbox.window.location = lxDocument.location

    if (preferLxHost) {
      // createContext 后外层读不到 realm 内建，须从沙箱内取出再伪装
      const realmFunction = vm.runInContext('Function', sandbox)
      const realmError = vm.runInContext('Error', sandbox)
      installNativeToStringMask(realmFunction)
      installCleanErrorStack(realmError)
      for (const fn of [
        trackedSetTimeout, trackedClearTimeout, trackedSetInterval, trackedClearInterval,
        silentConsole.log, silentConsole.warn, sandbox.requestAnimationFrame, sandbox.cancelAnimationFrame,
        sandbox.matchMedia, lxDocument.getElementsByTagName,
      ]) {
        if (typeof fn === 'function') mimicNative(fn, fn.name)
      }
    }

    // 放到下一个 tick，避免 Promise 构造器内同步跑脚本堵死整站
    setImmediate(() => {
      if (settled) return
      try {
        // document / navigator 已在沙箱注入；不再 prepend 垫片，避免 redefine 冲突
        // filename 避免栈里出现 evalmachine，部分混淆源会据此判断非落雪环境
        vm.runInContext(script, sandbox, {
          timeout: preferLxHost ? 30000 : 15000,
          displayErrors: true,
          filename: preferLxHost ? 'file:///lx-music-desktop/user-api.js' : `lemon-source:${id}.js`,
        })
        // 澜音原生 / MusicFree·Baka 插件：不调用 lx.send('inited')
        if (!settled) {
          const exported = sandbox.module?.exports
          if (isCeruNativePlugin(exported)) {
            sources = validateSources(normalizeCeruSources(exported))
            if (!Object.keys(sources).length) {
              finish(new Error('澜音音源未声明任何有效平台'))
              return
            }
            requestHandler = createCeruHandler(exported)
            entry = {
              id, handler: requestHandler, sources, pendingRequests, runtime: 'ceru', timers, intervals,
            }
            activeSources.set(id, entry)
            finish(null, sources)
            return
          }
          const plugin = unwrapMusicFreePlugin(exported)
          if (isMusicFreePlugin(plugin)) {
            sources = validateSources(normalizeMusicFreeSources(plugin))
            if (!Object.keys(sources).length) {
              finish(new Error('插件未声明有效平台'))
              return
            }
            requestHandler = createMusicFreeHandler(plugin)
            entry = {
              id,
              handler: requestHandler,
              sources,
              pendingRequests,
              runtime: 'musicfree',
              plugin,
              timers,
              intervals,
            }
            activeSources.set(id, entry)
            finish(null, sources)
            return
          }
          // 落雪脚本：先登记占位，便于超时/重复加载时能清掉沙箱定时器
          entry = {
            id, handler: requestHandler, sources, pendingRequests, runtime: 'lx', timers, intervals, loading: true,
          }
          activeSources.set(id, entry)
        }
      } catch (e) {
        const msg = String(e?.message || e || '')
        if (/不支持|客户端|落雪环境|请前往|请下载/i.test(msg)) {
          finish(new Error(`落雪音源拒绝当前宿主环境: ${msg}`))
          return
        }
        finish(new Error(`音源脚本执行失败: ${msg}`))
      }
    })
  })
}

function lxRequestTimeoutMs(options = {}) {
  const raw = Number(options.timeout)
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 60000)
  return 20000
}

function lxRequest(url, options = {}, callback) {
  let aborted = false
  let innerAbort = null
  const abort = () => {
    aborted = true
    try { innerAbort?.() } catch {}
  }
  trackSourceAbort(abort)

  ;(async () => {
    try {
      await assertPublicHttpUrl(url)
    } catch (e) {
      if (aborted || typeof callback !== 'function') return
      const msg = e instanceof SafeHttpUrlError ? e.message : '不安全的请求地址'
      callback(new Error(`音源脚本禁止访问该地址：${msg}`), null, null)
      return
    }
    if (aborted) return

    const method = (options.method || 'get').toLowerCase()
    const timeoutMs = lxRequestTimeoutMs(options)
    // 对齐落雪桌面 preload 的 needle 选项与回调形态
    const opts = {
      headers: options.headers,
      response_timeout: timeoutMs,
    }

    let body
    if (options.body) {
      body = options.body
    } else if (options.form) {
      body = options.form
      opts.json = false
    } else if (options.formData) {
      body = options.formData
      opts.json = false
    }

    const req = needle.request(method, url, body, opts, (err, resp) => {
      if (aborted || typeof callback !== 'function') return
      try {
        if (err) {
          callback(err, null, null)
          return
        }
        // 与落雪一致：先 raw 文本，再尝试 JSON
        let parsedBody = resp.body = resp.raw.toString()
        try {
          parsedBody = resp.body = JSON.parse(resp.body)
        } catch {}
        callback(null, {
          statusCode: resp.statusCode,
          statusMessage: resp.statusMessage,
          headers: resp.headers,
          bytes: resp.bytes,
          raw: resp.raw,
          body: parsedBody,
        }, parsedBody)
      } catch (e) {
        callback(e instanceof Error ? e : new Error(String(e)), null, null)
      }
    })

    innerAbort = () => {
      try {
        if (!req?.request?.aborted) req?.request?.abort()
      } catch {}
    }
    if (aborted) innerAbort()
  })()

  return abort
}

/** 卸载指定音源；不传 id 则卸载全部 */
export function unloadSource(id) {
  if (id) {
    const entry = activeSources.get(id)
    if (entry) {
      clearSandboxTimers(entry)
      entry.pendingRequests.clear()
      activeSources.delete(id)
    }
    return
  }
  for (const entry of activeSources.values()) {
    clearSandboxTimers(entry)
    entry.pendingRequests.clear()
  }
  activeSources.clear()
}

/** 兼容旧调用：返回最近激活的一个，或仅有一个时的那一个 */
export function getActiveSource() {
  if (!activeSources.size) return null
  const list = [...activeSources.values()]
  return list[list.length - 1] || null
}

export function getActiveSources() {
  return [...activeSources.values()]
}

export function getActiveSourceIds() {
  return [...activeSources.keys()]
}

export function hasActiveSource(allowedSourceIds = null) {
  if (Array.isArray(allowedSourceIds)) {
    if (!allowedSourceIds.length) return false
    const allow = new Set(allowedSourceIds.map(String))
    return [...activeSources.values()].some((s) => s?.handler && allow.has(s.id))
  }
  return [...activeSources.values()].some(s => s?.handler)
}

/** 合并已激活脚本声明的平台能力；可按用户允许的音源 ID 过滤 */
export function getMergedSources(allowedSourceIds = null) {
  const allow = Array.isArray(allowedSourceIds)
    ? new Set(allowedSourceIds.map(String))
    : null
  const merged = {}
  for (const entry of activeSources.values()) {
    if (allow && !allow.has(entry.id)) continue
    for (const [key, info] of Object.entries(entry.sources || {})) {
      if (!merged[key]) {
        merged[key] = {
          name: info.name || key,
          type: info.type || 'music',
          actions: [...(info.actions || [])],
          qualitys: [...(info.qualitys || [])],
          searchable: info.searchable === true,
        }
        continue
      }
      const cur = merged[key]
      for (const a of info.actions || []) {
        if (!cur.actions.includes(a)) cur.actions.push(a)
      }
      for (const q of info.qualitys || []) {
        if (!cur.qualitys.includes(q)) cur.qualitys.push(q)
      }
      if (info.searchable) cur.searchable = true
    }
  }
  return merged
}

export function hasPluginSource(sourceKey, allowedSourceIds = null) {
  return Boolean(findPluginEntry(sourceKey, allowedSourceIds))
}

/** lx 脚本用 qs，MusicFree 分片用 mf* + 平台名「汽水」——按名称回退匹配 */
const PLUGIN_PLATFORM_ALIAS = {
  qs: /汽水|qishui|douyin|抖音音乐/i,
  bili: /bilibili|哔哩|^b站$|b站/i,
  ytb: /youtube|ytb/i,
  xm: /喜马拉雅|ximalaya/i,
}

function findPluginEntry(sourceKey, allowedSourceIds = null) {
  const allow = Array.isArray(allowedSourceIds)
    ? new Set(allowedSourceIds.map(String))
    : null
  const list = [...activeSources.values()].reverse()
  const exact = list.find((entry) => {
    if (entry?.runtime !== 'musicfree' || !entry.plugin) return false
    if (allow && !allow.has(entry.id)) return false
    return Boolean(entry.sources?.[sourceKey])
  })
  if (exact) return exact

  const alias = PLUGIN_PLATFORM_ALIAS[String(sourceKey || '').trim()]
  if (!alias) return null
  return list.find((entry) => {
    if (entry?.runtime !== 'musicfree' || !entry.plugin) return false
    if (allow && !allow.has(entry.id)) return false
    if (typeof entry.plugin.search !== 'function') return false
    const names = [
      entry.plugin.platform,
      ...Object.values(entry.sources || {}).map((s) => s?.name),
    ].filter(Boolean)
    return names.some((n) => alias.test(String(n)))
  }) || null
}

function rethrowPluginSearchError(err) {
  const raw = String(err?.message || err || '').trim()
  if (!raw) throw err
  // 插件自身抛出的密钥提示，收成统一短文案后再抛给前端 toast
  if (/过期|expired/i.test(raw)) {
    const e = new Error('密钥已过期')
    e.cause = err
    throw e
  }
  if (/未填写|未配置|未提供|缺少|请.*填写|用户变量|API\s*Key|api.?key|没有.*密钥/i.test(raw)
    && !/无效|非法|过期/.test(raw)) {
    const e = new Error('API无密钥')
    e.cause = err
    throw e
  }
  throw err
}

/** MusicFree / BakaMusic 插件搜索（type: music | album | sheet） */
export async function searchPluginMedia(sourceKey, keyword, page = 1, limit = 30, type = 'music', allowedSourceIds = null) {
  const entry = findPluginEntry(sourceKey, allowedSourceIds)
  if (!entry) {
    const key = String(sourceKey || '').trim()
    if (PLUGIN_PLATFORM_ALIAS[key]) {
      const tip = key === 'qs'
        ? '汽水需另激活 MusicFree「汽水」插件才能搜索（如「卍-汽水」）；星海源仅提供播放取链'
        : `「${key}」需另激活对应 MusicFree 插件才能搜索；当前音源仅提供播放取链`
      throw new Error(tip)
    }
    throw new Error('没有可用的插件音源')
  }
  if (typeof entry.plugin.search !== 'function') throw new Error('该插件不支持搜索')
  // 别名命中时（请求 qs、插件实际 key 为 mf*）：结果挂到插件自己的平台 key，便于取链
  const pluginKeys = Object.keys(entry.sources || {}).filter(Boolean)
  const resultSourceKey = entry.sources?.[sourceKey]
    ? sourceKey
    : (pluginKeys[0] || sourceKey)
  const platformName = entry.sources?.[resultSourceKey]?.name
    || entry.sources?.[sourceKey]?.name
    || entry.plugin.platform
    || sourceKey
  const pageNum = Number(page) || 1
  const kw = String(keyword || '')
  let result
  try {
    result = await entry.plugin.search(kw, pageNum, type)
  } catch (e) {
    rethrowPluginSearchError(e)
  }
  if (type === 'music') {
    let empty = !Array.isArray(result?.data) || !result.data.length
    if (empty) {
      try {
        const alt = await entry.plugin.search(kw, pageNum, 'song')
        if (Array.isArray(alt?.data) && alt.data.length) {
          result = alt
          empty = false
        }
      } catch (e) {
        // 主 type 已空：若备用 type 是明确的密钥错误，应抛出而不是吞掉
        const raw = String(e?.message || '')
        if (/密钥|API\s*Key|api.?key|过期|未填写|未配置/i.test(raw)) rethrowPluginSearchError(e)
      }
    }
    // 喜马拉雅等听书插件：search(music) 固定空，仅支持 album → 回退搜专辑，前端按「书」卡片打开章节
    if (empty) {
      try {
        const albums = await entry.plugin.search(kw, pageNum, 'album')
        if (Array.isArray(albums?.data) && albums.data.length) {
          result = {
            ...albums,
            data: albums.data.map((item) => {
              const id = String(item?.id || item?.albumId || '')
              return {
                ...item,
                id,
                albumId: String(item?.albumId || id),
                extra: {
                  ...(item?.extra || {}),
                  isAudio: false,
                  bookContainer: true,
                },
              }
            }),
          }
          empty = false
        }
      } catch (e) {
        const raw = String(e?.message || '')
        if (/密钥|API\s*Key|api.?key|过期|未填写|未配置/i.test(raw)) rethrowPluginSearchError(e)
      }
    }
    return mapMusicFreeSearchResult(result, resultSourceKey, platformName, limit, pageNum)
  }
  const list = Array.isArray(result?.data) ? result.data : []
  const mapped = list.map((item) => {
    const base = {
      id: String(item.id || ''),
      name: item.title || item.name || '',
      artist: item.artist || item.singer || '',
      img: item.artwork || item.cover || item.picUrl || item.avatar || '',
      source: sourceKey,
      count: item.worksNum || item.musicList?.length || 0,
      mfItem: item,
    }
    if (type === 'artist') {
      return {
        ...base,
        songCount: Number(item.worksNum || item.musicNum || item.songCount || 0) || 0,
        albumCount: Number(item.albumNum || item.albumCount || 0) || 0,
      }
    }
    return base
  }).filter((x) => x.id)
  const isEnd = result?.isEnd !== false
  const pageSize = Math.max(1, Number(limit) || 30)
  const shortOrEmpty = mapped.length < pageSize
  const allPage = (isEnd || shortOrEmpty)
    ? Math.max(1, mapped.length ? pageNum : pageNum - 1)
    : pageNum + 1
  return {
    list: mapped,
    allPage,
    total: isEnd || shortOrEmpty
      ? Math.max(0, (pageNum - 1) * pageSize + mapped.length)
      : pageNum * pageSize + 1,
  }
}

export async function fetchPluginAlbum(sourceKey, albumId, allowedSourceIds = null) {
  const entry = findPluginEntry(sourceKey, allowedSourceIds)
  if (!entry) throw new Error('没有可用的插件音源')
  if (typeof entry.plugin.getAlbumInfo !== 'function') throw new Error('该插件不支持专辑详情')
  const platformName = entry.sources?.[sourceKey]?.name || entry.plugin.platform || sourceKey
  const result = await entry.plugin.getAlbumInfo({ id: String(albumId), platform: platformName }, 1)
  const infoSrc = result?.albumItem || {}
  const musicList = Array.isArray(result?.musicList) ? result.musicList : []
  return {
    info: {
      name: infoSrc.title || infoSrc.name || '',
      img: infoSrc.artwork || infoSrc.img || '',
      author: infoSrc.artist || infoSrc.author || '',
      desc: infoSrc.description || '',
    },
    list: musicList.map((item) => mapMusicFreeSearchItem(item, sourceKey, platformName)).filter(Boolean),
  }
}

export async function fetchPluginSheet(sourceKey, input, allowedSourceIds = null) {
  const entry = findPluginEntry(sourceKey, allowedSourceIds)
  if (!entry) throw new Error('没有可用的插件音源')
  const platformName = entry.sources?.[sourceKey]?.name || entry.plugin.platform || sourceKey
  const raw = String(input || '').trim()
  let musicList = []
  let infoSrc = { id: raw, platform: platformName }

  if (/^https?:\/\//i.test(raw) && typeof entry.plugin.importMusicSheet === 'function') {
    const imported = await entry.plugin.importMusicSheet(raw)
    if (Array.isArray(imported)) musicList = imported
    else if (imported && typeof imported === 'object') {
      infoSrc = imported
      musicList = Array.isArray(imported.musicList) ? imported.musicList : []
    }
  } else if (typeof entry.plugin.getMusicSheetInfo === 'function') {
    const result = await entry.plugin.getMusicSheetInfo({ id: raw, platform: platformName }, 1)
    infoSrc = result?.sheetItem || infoSrc
    musicList = Array.isArray(result?.musicList) ? result.musicList : []
  } else {
    throw new Error('该插件不支持歌单详情')
  }

  const list = musicList.map((item) => mapMusicFreeSearchItem(item, sourceKey, platformName)).filter(Boolean)
  return {
    info: {
      name: infoSrc.title || infoSrc.name || '',
      img: infoSrc.artwork || infoSrc.coverImg || infoSrc.img || '',
      author: infoSrc.artist || infoSrc.author || '',
      desc: infoSrc.description || '',
    },
    list,
    total: list.length,
    hasMore: false,
  }
}

function candidatesFor(source, action, allowedSourceIds = null, userId = null) {
  const list = [...activeSources.values()]
  // 最近激活优先
  list.reverse()
  const allow = Array.isArray(allowedSourceIds)
    ? new Set(allowedSourceIds.map(String))
    : null
  return list.filter((entry) => {
    if (!entry?.handler) return false
    if (allow && !allow.has(entry.id)) return false
    if (userId && !isSourcePlatformEnabled(userId, entry.id, source)) return false
    const info = entry.sources?.[source]
    if (!info) return false
    if (action && Array.isArray(info.actions) && info.actions.length && !info.actions.includes(action)) {
      return false
    }
    return true
  })
}

const MAX_SOURCE_CONCURRENCY = 6
let sourceActiveRequests = 0
const sourceWaitQueue = []

function acquireSourceSlot() {
  if (sourceActiveRequests < MAX_SOURCE_CONCURRENCY) {
    sourceActiveRequests++
    return Promise.resolve()
  }
  return new Promise((resolve) => { sourceWaitQueue.push(resolve) })
    .then(() => { sourceActiveRequests++ })
}

function releaseSourceSlot() {
  sourceActiveRequests = Math.max(0, sourceActiveRequests - 1)
  const next = sourceWaitQueue.shift()
  if (next) next()
}

function handlerCallbackError(err) {
  if (err == null || err === 0 || err === false) return null
  if (err instanceof Error) return err
  if (typeof err === 'number') return new Error(`音源请求失败(${err})`)
  if (typeof err === 'string' && err.trim()) return new Error(err)
  return new Error(String(err))
}

function isImmediateHandlerValue(result) {
  if (result == null) return false
  if (typeof result.then === 'function') return false
  return typeof result === 'string' || typeof result === 'object'
}

function invokeHandler(entry, payload) {
  const aborts = []
  return acquireSourceSlot()
    .then(() => runWithSourceAborts(aborts, () => new Promise((resolve, reject) => {
      let settled = false
      const finish = (err, data) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) {
          abortTrackedSourceRequests()
          reject(err instanceof Error ? err : new Error(String(err)))
        } else {
          resolve(data)
        }
      }
      const timer = setTimeout(() => finish(new Error('请求超时(30s)')), 30000)
      const callback = (err, data) => {
        const normalized = handlerCallbackError(err)
        if (normalized) finish(normalized)
        else finish(null, data)
      }
      try {
        const result = entry.handler(payload, callback)
        if (result && typeof result.then === 'function') {
          result.then((data) => {
            if (data === undefined || data === null) return
            finish(null, data)
          }).catch((e) => finish(e))
        } else if (isImmediateHandlerValue(result)) {
          finish(null, result)
        }
      } catch (e) {
        finish(e)
      }
    })))
    .finally(() => {
      releaseSourceSlot()
    })
}

const sourceNameCache = new Map()

export function getSourceEntryName(id) {
  if (!id) return '未知音源'
  if (sourceNameCache.has(id)) return sourceNameCache.get(id)
  try {
    const row = getDB().prepare('SELECT name FROM user_apis WHERE id = ?').get(id)
    const name = String(row?.name || id).trim() || id
    sourceNameCache.set(id, name)
    return name
  } catch {
    return id
  }
}

export function clearSourceNameCache(id) {
  if (id) sourceNameCache.delete(id)
  else sourceNameCache.clear()
}

function resolveCandidates(source, action, allowedSourceIds = null, userId = null) {
  let candidates = candidatesFor(source, action, allowedSourceIds, userId)
  if (!candidates.length) candidates = candidatesFor(source, null, allowedSourceIds, userId)
  if (!candidates.length) {
    const allow = Array.isArray(allowedSourceIds)
      ? new Set(allowedSourceIds.map(String))
      : null
    candidates = [...activeSources.values()]
      .filter((s) => {
        if (!s?.handler) return false
        if (allow && !allow.has(s.id)) return false
        if (userId && !isSourcePlatformEnabled(userId, s.id, source)) return false
        return true
      })
      .reverse()
  }
  // 该平台历史上「完整」的音源优先，「多为试听」与短冷却中的靠后
  return candidates
    .map((entry, idx) => ({
      entry,
      idx,
      score: scoreCandidate(entry.id, source),
    }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
    .map((x) => x.entry)
}

export function scoreCandidate(sourceId, platform) {
  let score = 0
  try {
    const h = getSourceHealth(sourceId)
    if (h) {
      const p = (h.platforms || []).find((x) => String(x.id) === String(platform))
      if (p?.level === 'ok') score += 100
      else if (p?.level === 'preview') score -= 100
      else if (p?.level === 'watch') score -= 10
      else if (h.level === 'preview' && !(h.platforms || []).length) score -= 30
    }
  } catch {}
  // 极短占位音频自动短冷却：重度降权（-1000），有其他健康源时自动优先切走，仅剩该源时仍可兜底
  try {
    const cd = getSourceShortCooldown(sourceId, platform)
    if (cd?.active) score -= 1000
  } catch {}
  // 周期探针：延迟与可用性参与智能排序
  try {
    score += getProbeScore(sourceId, platform)
  } catch {}
  return score
}

function actionLabel(action) {
  if (action === 'musicUrl') return '取链'
  if (action === 'lyric') return '获取歌词'
  if (action === 'pic') return '获取封面'
  return '请求'
}

/**
 * @returns {Promise<{ data: any, sourceId: string, sourceName: string, switched: boolean, fromSourceId: string|null, fromSourceName: string|null }>}
 */
export async function requestSourceWithMeta(source, action, info, options = {}) {
  const allowedSourceIds = Array.isArray(options.allowedSourceIds)
    ? options.allowedSourceIds.map(String).filter(Boolean)
    : null
  const userId = options.userId || null

  if (!hasActiveSource(allowedSourceIds)) throw new Error('没有激活的音源')

  const fallbackMode = options.fallbackMode === 'ask' ? 'ask' : 'auto'
  const preferredSourceId = options.preferredSourceId || null
  const skipSourceIds = new Set((options.skipSourceIds || []).filter(Boolean))

  let candidates = resolveCandidates(source, action, allowedSourceIds, userId)
  if (preferredSourceId) {
    const preferred = candidates.find((entry) => entry.id === preferredSourceId)
    if (preferred) candidates = [preferred]
    else {
      const entry = activeSources.get(preferredSourceId)
      const allowed = !allowedSourceIds || allowedSourceIds.includes(preferredSourceId)
      const platOk = !userId || isSourcePlatformEnabled(userId, preferredSourceId, source)
      candidates = entry?.handler && allowed && platOk ? [entry] : []
    }
  }
  candidates = candidates.filter((entry) => !skipSourceIds.has(entry.id))
  if (!candidates.length) throw new Error('没有可用的音源')

  const primaryId = candidates[0].id
  const tryList = fallbackMode === 'ask' ? [candidates[0]] : candidates

  let lastErr = null
  for (const entry of tryList) {
    try {
      const data = await invokeHandler(entry, { source, action, info })
      if (action === 'musicUrl') assertMusicUrl(data)
      const switched = fallbackMode === 'auto' && entry.id !== primaryId
      return {
        data,
        sourceId: entry.id,
        sourceName: getSourceEntryName(entry.id),
        switched,
        fromSourceId: switched ? primaryId : null,
        fromSourceName: switched ? getSourceEntryName(primaryId) : null,
      }
    } catch (e) {
      lastErr = e
      console.warn(`[音源] ${entry.id} ${action}/${source} 失败: ${e?.message || e}`)
    }
  }

  if (fallbackMode === 'ask' && candidates.length > 1) {
    const reason = formatUserError(lastErr, '音源请求失败')
    const failedName = getSourceEntryName(primaryId)
    const err = new Error(`音源「${failedName}」${actionLabel(action)}失败`)
    err.code = 'SOURCE_FALLBACK_REQUIRED'
    err.failedSourceId = primaryId
    err.failedSourceName = failedName
    err.reason = reason
    err.alternatives = candidates.slice(1).map((entry) => ({
      id: entry.id,
      name: getSourceEntryName(entry.id),
    }))
    throw err
  }

  throw lastErr || new Error('音源请求失败')
}

export async function requestSource(source, action, info, options = {}) {
  const result = await requestSourceWithMeta(source, action, info, options)
  return result.data
}

function validateSources(raw) {
  const result = {}
  for (const [key, info] of Object.entries(raw || {})) {
    if (!isValidPlatformKey(key)) continue
    result[key] = {
      name: info?.name || key,
      type: info?.type || 'music',
      actions: (info?.actions || []).filter((a) => SUPPORTED_ACTIONS.includes(a)),
      qualitys: (info?.qualitys || []).filter((q) => SUPPORTED_QUALITYS.includes(q)),
      searchable: info?.searchable === true,
    }
  }
  return result
}
