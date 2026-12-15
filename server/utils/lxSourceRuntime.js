import crypto from 'crypto'
import zlib from 'zlib'
import querystring from 'querystring'
import * as url from 'url'

/**
 * 让包装函数在 Function.prototype.toString.call(fn) 下也像浏览器原生。
 * ikun 等混淆源会用 native code 自检；不能改写全部 toString（会破坏脚本自身完整性哈希）。
 */
const nativeFnToString = Function.prototype.toString
const nativeFnCall = Function.prototype.call
const disguisedNatives = new WeakMap()

export function mimicNative(fn, name = '') {
  if (typeof fn !== 'function') return fn
  const label = String(name || fn.name || 'anonymous').replace(/[^\w$]/g, '') || 'anonymous'
  disguisedNatives.set(fn, `function ${label}() { [native code] }`)
  try {
    Object.defineProperty(fn, 'name', { value: label, configurable: true })
  } catch {}
  return fn
}

/** 在 vm 沙箱内安装 toString 伪装（仅对本沙箱 Function 生效） */
export function installNativeToStringMask(FunctionCtor = Function) {
  if (!FunctionCtor?.prototype) return
  if (FunctionCtor.prototype.__lemonNativeToStringMasked) return
  const proto = FunctionCtor.prototype
  const masked = function toString() {
    if (disguisedNatives.has(this)) return disguisedNatives.get(this)
    return nativeFnCall.call(nativeFnToString, this)
  }
  mimicNative(masked, 'toString')
  Object.defineProperty(proto, 'toString', {
    value: masked,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(proto, '__lemonNativeToStringMasked', {
    value: true,
    enumerable: false,
    configurable: true,
  })
}

/** 去掉 Node vm / node:internal 栈帧，贴近 Chromium 匿名脚本栈 */
export function installCleanErrorStack(ErrorCtor = Error) {
  if (!ErrorCtor || ErrorCtor.__lemonCleanStack) return
  const prev = ErrorCtor.prepareStackTrace
  ErrorCtor.prepareStackTrace = (err, frames) => {
    const filtered = (frames || []).filter((frame) => {
      try {
        const file = String(frame.getFileName?.() || '')
        if (file.startsWith('node:')) return false
        if (/[\\/]node_modules[\\/]/.test(file) && !/lx-music/i.test(file)) return false
        if (/sourceManager\.js|lxSourceRuntime\.js/i.test(file)) return false
        return true
      } catch {
        return true
      }
    })
    if (typeof prev === 'function') {
      try {
        const out = prev(err, filtered)
        return String(out).replace(/evalmachine\.<anonymous>/g, '<anonymous>')
      } catch {}
    }
    const head = String(err?.name || 'Error') + (err?.message ? `: ${err.message}` : '')
    const lines = filtered.map((f) => {
      try {
        return `    at ${f.toString()}`.replace(/evalmachine\.<anonymous>/g, '<anonymous>')
      } catch {
        return '    at <anonymous>'
      }
    })
    return [head, ...lines].join('\n')
  }
  Object.defineProperty(ErrorCtor, '__lemonCleanStack', {
    value: true,
    enumerable: false,
    configurable: true,
  })
}

/**
 * 对齐 LX Music 桌面版 custom-source 的 utils 实现
 * @see https://lxmusic.toside.cn/desktop/custom-source
 */
export function createLxUtils() {
  return {
    crypto: {
      // 与落雪桌面 preload 保持同形，避免加密握手被服务端判为异常客户端
      aesEncrypt(buffer, mode, key, iv) {
        const cipher = crypto.createCipheriv(mode, key, iv)
        return Buffer.concat([cipher.update(buffer), cipher.final()])
      },
      rsaEncrypt(buffer, key) {
        const data = Buffer.concat([Buffer.alloc(128 - buffer.length), buffer])
        return crypto.publicEncrypt(
          { key, padding: crypto.constants.RSA_NO_PADDING },
          data,
        )
      },
      randomBytes(size) {
        return crypto.randomBytes(size)
      },
      md5(str) {
        return crypto.createHash('md5').update(str).digest('hex')
      },
    },
    buffer: {
      from(...args) {
        return Buffer.from(...args)
      },
      // 落雪官方未暴露 concat；部分第三方源会用到，多挂无害
      concat(...args) {
        return Buffer.concat(...args)
      },
      bufToString(buf, format) {
        return Buffer.from(buf, 'binary').toString(format)
      },
    },
    zlib: {
      inflate(buf) {
        return new Promise((resolve, reject) => {
          zlib.inflate(buf, (err, data) => {
            if (err) reject(new Error(err.message))
            else resolve(data)
          })
        })
      },
      deflate(data) {
        return new Promise((resolve, reject) => {
          zlib.deflate(data, (err, buf) => {
            if (err) reject(new Error(err.message))
            else resolve(buf)
          })
        })
      },
    },
  }
}

/** 音源脚本常用的受限 require，避免完全裸奔 Node（null 原型防原型链绕过） */
export function createSandboxRequire(extraModules = {}) {
  const modules = Object.assign(Object.create(null), {
    crypto,
    zlib,
    buffer: { Buffer },
    querystring,
    url,
  })
  if (extraModules && typeof extraModules === 'object') {
    for (const [k, v] of Object.entries(extraModules)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      modules[k] = v
    }
  }

  return function require(name) {
    const key = String(name || '').replace(/^node:/, '')
    if (Object.prototype.hasOwnProperty.call(modules, key)) return modules[key]
    throw new Error(`Cannot find module '${name}'`)
  }
}

/**
 * 落雪桌面/移动端兼容宿主环境（六音等混淆源依赖）。
 * LX 2.6+ 曾内置同类垫片，后移除；柠檬侧常驻提供，避免「当前客户端不支持」。
 * @see https://github.com/lyswhut/lx-music-desktop/issues/1762
 */
export function createLxDocumentShim(rawScript = '') {
  const code = String(rawScript || '')
  const scriptEl = Object.freeze({
    innerText: code,
    textContent: code,
    src: '',
    type: 'text/javascript',
    tagName: 'SCRIPT',
    nodeName: 'SCRIPT',
    getAttribute: mimicNative(() => null, 'getAttribute'),
  })
  const list = Object.freeze([scriptEl])
  const getElementsByTagName = mimicNative(function getElementsByTagName(tag) {
    return String(tag || '').toLowerCase() === 'script' ? list : []
  }, 'getElementsByTagName')
  const querySelector = mimicNative(function querySelector(sel) {
    const s = String(sel || '').trim().toLowerCase()
    if (s === 'script' || s === 'script[src]' || s.startsWith('script')) return scriptEl
    return null
  }, 'querySelector')
  const querySelectorAll = mimicNative(function querySelectorAll(sel) {
    const s = String(sel || '').trim().toLowerCase()
    if (s === 'script' || s.startsWith('script')) return list
    return []
  }, 'querySelectorAll')
  const createElement = mimicNative(function createElement() {
    return {
      setAttribute: mimicNative(() => {}, 'setAttribute'),
      appendChild: mimicNative(() => {}, 'appendChild'),
      style: {},
      innerText: '',
      textContent: '',
    }
  }, 'createElement')
  const createTextNode = mimicNative(function createTextNode(t) {
    return { textContent: String(t ?? ''), nodeValue: String(t ?? '') }
  }, 'createTextNode')
  const doc = {
    getElementsByTagName,
    querySelector,
    querySelectorAll,
    createElement,
    createTextNode,
    body: {
      appendChild: mimicNative(() => {}, 'appendChild'),
      removeChild: mimicNative(() => {}, 'removeChild'),
    },
    head: {
      appendChild: mimicNative(() => {}, 'appendChild'),
      removeChild: mimicNative(() => {}, 'removeChild'),
    },
    documentElement: {
      appendChild: mimicNative(() => {}, 'appendChild'),
      removeChild: mimicNative(() => {}, 'removeChild'),
    },
    location: {
      href: 'https://lxmusic.local/',
      protocol: 'https:',
      host: 'lxmusic.local',
      hostname: 'lxmusic.local',
      pathname: '/',
      search: '',
      hash: '',
      origin: 'https://lxmusic.local',
    },
    readyState: 'complete',
    currentScript: scriptEl,
  }
  // configurable：部分混淆源会再 defineProperty 一次；不可配置会直接抛错
  Object.defineProperty(doc, 'getElementsByTagName', {
    value: getElementsByTagName,
    writable: true,
    configurable: true,
  })
  return doc
}

/** Electron/落雪桌面常见的 navigator 外观，供源脚本 UA / 环境判断 */
export function createLxNavigatorShim() {
  return {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 lx-music-desktop/2.12.0',
    appCodeName: 'Mozilla',
    appName: 'Netscape',
    appVersion: '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    language: 'zh-CN',
    languages: Object.freeze(['zh-CN', 'zh', 'en']),
    platform: 'Win32',
    product: 'Gecko',
    productSub: '20030107',
    vendor: 'Google Inc.',
    vendorSub: '',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    maxTouchPoints: 0,
    cookieEnabled: true,
    webdriver: false,
    onLine: true,
    userAgentData: {
      brands: [
        { brand: 'Chromium', version: '122' },
        { brand: 'Google Chrome', version: '122' },
        { brand: 'Not-A.Brand', version: '99' },
      ],
      mobile: false,
      platform: 'Windows',
      getHighEntropyValues: async () => ({
        architecture: 'x86',
        bitness: '64',
        model: '',
        platformVersion: '15.0.0',
        fullVersionList: [],
      }),
      toJSON() {
        return { brands: this.brands, mobile: false, platform: 'Windows' }
      },
    },
  }
}

/** 落雪渲染进程常见的浏览器全局（无 Node 痕迹） */
export function createLxBrowserShims() {
  const store = new Map()
  const storage = {
    get length() { return store.size },
    key: mimicNative(function key(i) { return [...store.keys()][i] ?? null }, 'key'),
    getItem: mimicNative(function getItem(k) {
      return store.has(String(k)) ? store.get(String(k)) : null
    }, 'getItem'),
    setItem: mimicNative(function setItem(k, v) { store.set(String(k), String(v)) }, 'setItem'),
    removeItem: mimicNative(function removeItem(k) { store.delete(String(k)) }, 'removeItem'),
    clear: mimicNative(function clear() { store.clear() }, 'clear'),
  }
  const sessionStore = {
    get length() { return 0 },
    key: mimicNative(function key() { return null }, 'key'),
    getItem: mimicNative(function getItem() { return null }, 'getItem'),
    setItem: mimicNative(function setItem() {}, 'setItem'),
    removeItem: mimicNative(function removeItem() {}, 'removeItem'),
    clear: mimicNative(function clear() {}, 'clear'),
  }
  return {
    chrome: { runtime: {} },
    performance: {
      now: mimicNative(
        () => globalThis.performance?.now?.() ?? Date.now(),
        'now',
      ),
      timeOrigin: globalThis.performance?.timeOrigin ?? Date.now(),
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
    },
    localStorage: storage,
    sessionStorage: sessionStore,
    matchMedia: mimicNative(function matchMedia() {
      return {
        matches: false,
        media: '',
        addListener: mimicNative(() => {}, 'addListener'),
        removeListener: mimicNative(() => {}, 'removeListener'),
        addEventListener: mimicNative(() => {}, 'addEventListener'),
        removeEventListener: mimicNative(() => {}, 'removeEventListener'),
        dispatchEvent: mimicNative(() => false, 'dispatchEvent'),
      }
    }, 'matchMedia'),
    requestAnimationFrame: mimicNative(
      (cb) => setTimeout(() => cb(Date.now()), 16),
      'requestAnimationFrame',
    ),
    cancelAnimationFrame: mimicNative(
      (id) => clearTimeout(id),
      'cancelAnimationFrame',
    ),
  }
}

/**
 * 兼容垫片（LX 作者给六音的同形补丁）。
 * 宿主已注入完整 document shim 时不要再 prepend，否则会与已有
 * getElementsByTagName 冲突（Cannot redefine property）。
 * 仅在「空 document / 无该方法」的旧宿主里才有用；柠檬侧默认不用。
 */
export function prependLxCompatShim(script = '') {
  const src = String(script || '')
  if (!src.trim()) return src
  if (/getElementsByTagName[\s\S]{0,80}innerText/.test(src)) return src
  const shim = `"undefined"==typeof window&&(window=globalThis),window.document||(window.document={}),window.document.getElementsByTagName||Object.defineProperty(window.document,"getElementsByTagName",{value:e=>"script"==e?[Object.freeze({innerText:globalThis.lx.currentScriptInfo.rawScript})]:null,configurable:!0});\n`
  return shim + src
}

/** 粗判是否像落雪自定义源（需要落雪宿主环境） */
export function looksLikeLxSourceScript(script = '') {
  const s = String(script || '')
  if (!s.trim()) return false
  if (/module\.exports\s*=/.test(s) && /getMediaSource|platform\s*:/.test(s)) return false
  if (/cerumusic|createPlugin\s*\(/.test(s) && !/EVENT_NAMES/.test(s)) return false
  return /globalThis\s*\.\s*lx|EVENT_NAMES|lx\s*\.\s*send|lx\s*\.\s*on/.test(s)
    || /@name\s+/i.test(s)
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof ArrayBuffer) return Buffer.from(input)
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (typeof input === 'string') return Buffer.from(input)
  return Buffer.from(String(input ?? ''))
}
