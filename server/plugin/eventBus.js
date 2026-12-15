/**
 * 宿主插件事件总线（pluginApiVersion = 1 向后兼容扩展）
 *
 * - 受控事件白名单 + manifest.permissions 门控
 * - 异步隔离派发（Promise.resolve().then + 单监听器 try/catch），绝不阻塞宿主主链路
 * - 与 unregisterPlugin(pluginId) 联动自动解绑全部监听器
 * - 仅管理员插件（effectiveAccess === 'admin'）自动隔离非管理员用户触发的事件
 */

import { findUserById } from '../utils/auth.js'
import { getEffectivePluginAccess, PLUGIN_ACCESS_ADMIN } from './accessControl.js'

export const PLUGIN_EVENT_PERMISSIONS = Object.freeze({
  'play.resolved': 'events.play',
  'library.favorites.changed': 'events.library',
})

const SENSITIVE_URL_QUERY_KEYS = new Set([
  'ticket',
  'token',
  'cookie',
  'cookies',
  'auth',
  'authtoken',
  'authorization',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'jwt',
  'bearer',
  'password',
  'passwd',
  'pwd',
  'secret',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'apikey',
  'api_key',
  'client_secret',
  'clientsecret',
])

/**
 * 剥离插件事件载荷 URL 中的内嵌凭据（username/password）与敏感查询参数。
 * 仅保留站内相对路径（/path）与 http(s) URL。
 */
export function stripSensitiveUrlParams(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  try {
    const isRel = s.startsWith('/') && !s.startsWith('//')
    const u = new URL(s, 'https://lemon.local')
    u.username = ''
    u.password = ''
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase())) {
        u.searchParams.delete(key)
      }
    }
    if (isRel) {
      const qs = u.searchParams.toString()
      return qs ? `${u.pathname}?${qs}` : u.pathname
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString()
  } catch {
    return ''
  }
}

/** @type {Map<string, Set<{ pluginId: string, handler: Function }>>} */
const listenersByEvent = new Map()
/** @type {Map<string, Set<{ eventName: string, entry: { pluginId: string, handler: Function } }>>} */
const entriesByPlugin = new Map()

function clonePayloadSafely(payload) {
  if (payload == null || typeof payload !== 'object') return payload
  try {
    return structuredClone(payload)
  } catch {
    try {
      return JSON.parse(JSON.stringify(payload))
    } catch {
      return { ...payload }
    }
  }
}

export function getEventPermission(eventName) {
  const name = String(eventName || '').trim()
  return Object.prototype.hasOwnProperty.call(PLUGIN_EVENT_PERMISSIONS, name)
    ? PLUGIN_EVENT_PERMISSIONS[name]
    : ''
}

export function listSupportedPluginEvents() {
  return Object.keys(PLUGIN_EVENT_PERMISSIONS)
}

/**
 * 订阅宿主插件事件。
 * @param {string} pluginId
 * @param {Set<string>|string[]} permissions
 * @param {string} eventName
 * @param {(payload: any) => any} handler
 * @returns {() => void} unsubscribe
 */
export function subscribePluginEvent(pluginId, permissions, eventName, handler) {
  const id = String(pluginId || '').trim()
  if (!id) {
    throw Object.assign(new Error('缺少 pluginId'), { code: 'PLUGIN_ID_REQUIRED' })
  }
  const name = String(eventName || '').trim()
  const requiredPerm = getEventPermission(name)
  if (!requiredPerm) {
    throw Object.assign(new Error(`不支持的插件事件：${name || '(空)'}`), {
      code: 'UNKNOWN_PLUGIN_EVENT',
      eventName: name,
    })
  }
  if (typeof handler !== 'function') {
    throw Object.assign(new Error('事件监听器必须为函数'), {
      code: 'INVALID_EVENT_HANDLER',
      eventName: name,
    })
  }
  const permSet = permissions instanceof Set
    ? permissions
    : new Set(Array.isArray(permissions) ? permissions.map(String) : [])
  if (!permSet.has(requiredPerm)) {
    throw Object.assign(new Error(`缺少事件订阅权限：${requiredPerm}（事件 ${name}）`), {
      code: 'PERMISSION_DENIED',
      permission: requiredPerm,
      eventName: name,
    })
  }

  let eventSet = listenersByEvent.get(name)
  if (!eventSet) {
    eventSet = new Set()
    listenersByEvent.set(name, eventSet)
  }
  let pluginSet = entriesByPlugin.get(id)
  if (!pluginSet) {
    pluginSet = new Set()
    entriesByPlugin.set(id, pluginSet)
  }

  const entry = { pluginId: id, handler }
  const pluginRef = { eventName: name, entry }
  eventSet.add(entry)
  pluginSet.add(pluginRef)

  let active = true
  return function unsubscribe() {
    if (!active) return
    active = false
    const set = listenersByEvent.get(name)
    if (set) {
      set.delete(entry)
      if (!set.size) listenersByEvent.delete(name)
    }
    const pSet = entriesByPlugin.get(id)
    if (pSet) {
      pSet.delete(pluginRef)
      if (!pSet.size) entriesByPlugin.delete(id)
    }
  }
}

/** 解绑指定插件注册的全部事件监听器（幂等） */
export function unsubscribePluginEvents(pluginId) {
  const id = String(pluginId || '').trim()
  if (!id) return 0
  const pSet = entriesByPlugin.get(id)
  if (!pSet || !pSet.size) return 0
  let removed = 0
  for (const { eventName, entry } of pSet) {
    const set = listenersByEvent.get(eventName)
    if (set && set.delete(entry)) {
      removed += 1
      if (!set.size) listenersByEvent.delete(eventName)
    }
  }
  entriesByPlugin.delete(id)
  return removed
}

/** O(1) 判断事件是否存在活跃订阅者，便于宿主零开销短路 */
export function hasPluginEventListeners(eventName) {
  const set = listenersByEvent.get(String(eventName || '').trim())
  return Boolean(set && set.size > 0)
}

export function getPluginEventListenerCount(eventName = '', pluginId = '') {
  const id = String(pluginId || '').trim()
  const name = String(eventName || '').trim()
  if (name) {
    const set = listenersByEvent.get(name)
    if (!set) return 0
    if (!id) return set.size
    let count = 0
    for (const entry of set) {
      if (entry.pluginId === id) count += 1
    }
    return count
  }
  if (id) {
    return entriesByPlugin.get(id)?.size || 0
  }
  let total = 0
  for (const set of listenersByEvent.values()) total += set.size
  return total
}

function shouldSkipEventForPlugin(pluginId, payload, cachedActorIsAdmin) {
  if (getEffectivePluginAccess(pluginId) !== PLUGIN_ACCESS_ADMIN) return false
  // 无用户上下文（纯系统/后台任务事件）保持正常派发
  if (cachedActorIsAdmin === null) return false
  return !cachedActorIsAdmin
}

function resolvePayloadActorIsAdmin(payload) {
  const rawUserId = payload && typeof payload === 'object'
    ? String(payload.userId ?? '').trim()
    : ''
  if (!rawUserId) return null
  try {
    const user = findUserById(rawUserId)
    return user?.role === 'admin'
  } catch {
    return false
  }
}

/**
 * 异步隔离派发插件事件。
 * - 不抛出未捕获异常
 * - 每个监听器在独立微任务中执行，单监听器报错或返回拒绝不会影响其他监听器或主链路
 * - 若事件带 userId 且触发用户非管理员，则跳过所有 effectiveAccess === 'admin' 的插件监听器
 * @param {string} eventName
 * @param {object} payload
 * @returns {Promise<void>}
 */
export function emitPluginEvent(eventName, payload) {
  const name = String(eventName || '').trim()
  const set = listenersByEvent.get(name)
  if (!set || !set.size) return Promise.resolve()

  const snapshot = [...set]
  let actorIsAdmin
  const targets = snapshot.filter((entry) => {
    if (getEffectivePluginAccess(entry.pluginId) !== PLUGIN_ACCESS_ADMIN) return true
    if (actorIsAdmin === undefined) actorIsAdmin = resolvePayloadActorIsAdmin(payload)
    return !shouldSkipEventForPlugin(entry.pluginId, payload, actorIsAdmin)
  })
  if (!targets.length) return Promise.resolve()

  const tasks = targets.map((entry) => Promise.resolve()
    .then(() => entry.handler(clonePayloadSafely(payload)))
    .catch((err) => {
      console.warn(
        `[plugin:${entry.pluginId}] 事件监听器异常 (${name}):`,
        err?.message || err,
      )
    }))

  return Promise.all(tasks).then(() => undefined)
}
