import { TrimApp } from '@trimjs/web-app'
import { normalizeFsPath } from './pathNormalize.js'

const APP_NAME = 'lemon-music'
const AUTH_MSG = 'lemon-music:auth-result'

function firstPickedPath(payload) {
  if (payload == null) return ''
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const got = normalizeFsPath(item)
      if (got) return got
    }
    return ''
  }
  if (typeof payload === 'object') {
    if (Array.isArray(payload.path)) return firstPickedPath(payload.path)
    if (Array.isArray(payload.data)) return firstPickedPath(payload.data)
    if (Array.isArray(payload.paths)) return firstPickedPath(payload.paths)
  }
  return normalizeFsPath(payload)
}

let trimApp = null

async function getApp() {
  if (!trimApp) trimApp = new TrimApp()
  return trimApp
}

/** 是否在飞牛 fnOS 宿主环境中（可调用系统文件管理器） */
export async function isFnosHost() {
  try {
    const app = await getApp()
    return Boolean(app.isWeb && !app.isStandaloneWeb)
  } catch {
    return false
  }
}

/** 是否支持通过 openAppAuth 选择目录（独立浏览器访问时） */
export async function isFnosStandaloneAuth() {
  try {
    const app = await getApp()
    return Boolean(app.isStandaloneWeb)
  } catch {
    return false
  }
}

/**
 * 当前页是否更像「只反代了柠檬音乐」而不是飞牛统一网关。
 * 直连 :7983 时系统 /app-auth 选目录页不存在，会被本应用 SPA 吃成空白页。
 */
export function isAppOnlyListenHost() {
  try {
    const port = String(window.location.port || '')
    if (port === '7983') return true
    const path = String(window.location.pathname || '')
    // 无 /app/ 前缀的独立部署，通常也没有飞牛 app-auth
    if (!/^\/app\//.test(path) && port && port !== '80' && port !== '443' && port !== '5000') {
      return true
    }
  } catch {}
  return false
}

export async function canPickFolder() {
  try {
    const app = await getApp()
    // 飞牛桌面内嵌 Web 应用：可直接调系统选文件夹
    if (app.isWeb && !app.isStandaloneWeb) return true
    // 统一网关 /app/xxx 独立页：可走 app-auth（直连应用端口除外）
    if (app.isStandaloneWeb && /^\/app\//.test(window.location.pathname) && !isAppOnlyListenHost()) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function getAuthCallbackUri() {
  const m = window.location.pathname.match(/^(\/app\/[^/]+)/)
  const prefix = m ? m[1] : ''
  return `${window.location.origin}${prefix}/auth-callback`
}

function waitAuthResult() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage)
      reject(new Error('选择文件夹超时，请重试或改用手动输入路径'))
    }, 5 * 60 * 1000)

    function onMessage(event) {
      if (event.origin !== window.location.origin) return
      if (event.data?.type !== AUTH_MSG) return
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      const result = event.data.result
      if (result?.status === 'success') {
        const picked = firstPickedPath(result.path) || firstPickedPath(result.data) || firstPickedPath(result)
        if (picked) {
          resolve(picked)
          return
        }
      }
      if (result?.status === 'cancel') {
        reject(new Error('未选择文件夹'))
        return
      }
      reject(new Error(result?.error?.message || '未选择文件夹'))
    }

    window.addEventListener('message', onMessage)
  })
}

/** 系统选目录必须落在飞牛网关根路径 /app-auth/…，不能挂在 /app/lemon-music 下 */
function buildPickUserFileAuthUrl({ redirectUri, state, title, sidebarGroup }) {
  const url = new URL('/app-auth/pick-user-file', window.location.origin)
  url.searchParams.set('appName', APP_NAME)
  url.searchParams.set('directory', 'true')
  if (redirectUri) url.searchParams.set('redirectUri', redirectUri)
  if (state) url.searchParams.set('state', state)
  if (title) url.searchParams.set('title', title)
  if (Array.isArray(sidebarGroup) && sidebarGroup.length) {
    url.searchParams.set('sidebarGroup', sidebarGroup.join(','))
  }
  return url.toString()
}

function openAuthPickerWindow(authUrl, features = 'width=900,height=700') {
  // 直接打开完整 URL，避免 SDK「先开空白页再赋值」在部分网关下被改写到 /app/lemon-music/app-auth
  const popup = window.open(authUrl, 'lemon-music-pick-folder', features)
  if (!popup) {
    throw new Error('浏览器拦截了弹窗，请允许本站弹窗后重试，或改用手动输入路径')
  }
  try { popup.focus() } catch {}
  return popup
}

/**
 * 调用飞牛系统文件管理器选择文件夹
 * @returns {Promise<string|null>} 选中的目录路径
 */
export async function pickFolder(options = {}) {
  const app = await getApp()
  const pickerParams = {
    directory: true,
    title: options.title || '选择文件夹',
    okText: options.okText || '确定',
    sidebarGroup: ['myFiles', 'external'],
    creatable: false,
  }

  // 桌面内嵌：直接调系统选文件夹窗口
  if (app.isWeb && !app.isStandaloneWeb) {
    const result = await app.pickUserFile(pickerParams)
    return firstPickedPath(result?.data) || firstPickedPath(result) || null
  }

  // 独立浏览器：必须有飞牛网关的 /app-auth；直连应用端口会变成空白 SPA
  if (isAppOnlyListenHost()) {
    throw new Error('当前为应用直连端口，无法打开飞牛系统选目录。请改用「手动输入」，或从飞牛桌面打开柠檬音乐')
  }

  if (app.isStandaloneWeb) {
    const redirectUri = getAuthCallbackUri()
    const state = `pick-${Date.now()}`
    const pending = waitAuthResult()
    // 优先走 SDK 构造 URL，兼容宿主对 app-auth 参数的变更
    let authUrl = ''
    try {
      if (typeof app.buildAppAuthUrl === 'function') {
        authUrl = await app.buildAppAuthUrl('pickUserFile', {
          ...pickerParams,
          appName: APP_NAME,
          redirectUri,
          state,
        })
      }
    } catch {}
    if (!authUrl) {
      authUrl = buildPickUserFileAuthUrl({
        redirectUri,
        state,
        title: pickerParams.title,
        sidebarGroup: pickerParams.sidebarGroup,
      })
    }
    openAuthPickerWindow(authUrl)
    return pending
  }

  const result = await app.pickUserFile(pickerParams)
  return firstPickedPath(result?.data) || firstPickedPath(result) || null
}

