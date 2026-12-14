import { getDB } from '../db.js'

export const ACTIVE_SOURCE_KEY = 'source.active'
export const SOURCE_POLICY_KEY = 'source.policy'
const DEFAULT_INITIALIZED_KEY = 'source.defaultInitialized'

export const SOURCE_POLICIES = new Set(['default', 'disabled'])

const sourcePolicyChangedListeners = new Set()

/** 注册用户音源策略变更监听（例如禁用在线源时实时中止该账号在途下载） */
export function onUserSourcePolicyChanged(listener) {
  if (typeof listener !== 'function') return () => {}
  sourcePolicyChangedListeners.add(listener)
  return () => sourcePolicyChangedListeners.delete(listener)
}

/** 规范化用户音源策略（仅接受 default / disabled） */
export function normalizeSourcePolicy(raw, fallback = 'default') {
  const v = String(raw || '').trim().toLowerCase()
  if (SOURCE_POLICIES.has(v)) return v
  return fallback
}

/**
 * 解析数据库中已落库的原始音源策略值（严格 fail-closed）：
 * - 未设置（null / undefined / 空串）及历史存量 'custom' → 平滑兼容为 'default'
 * - 显式 'default' → 'default'
 * - 显式 'disabled' 或任何不可识别/损坏的原始策略值 → 统一按 'disabled' 收紧，绝不静默折叠放权
 */
export function resolveStoredSourcePolicy(raw) {
  if (raw == null) return 'default'
  const v = String(raw).trim().toLowerCase()
  if (!v || v === 'default' || v === 'custom') return 'default'
  return 'disabled'
}

export function createSourceDisabledError(message = '管理员已禁用当前账号的在线音源权限') {
  const err = new Error(message)
  err.status = 403
  err.code = 'SOURCE_POLICY_DISABLED'
  return err
}

export function isUserSourceDisabled(userId = null) {
  return Boolean(userId) && getUserSourcePolicy(userId) === 'disabled'
}

/** 解析已激活音源 ID 列表（兼容旧版单个字符串） */
export function parseActiveSourceIds(raw) {
  const v = (raw ?? '').toString().trim()
  if (!v) return []
  try {
    const parsed = JSON.parse(v)
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map(String).filter(Boolean))]
    }
  } catch {}
  // 旧版：单个 id
  if (v.startsWith('user_api_') || !v.includes(',')) return [v]
  return [...new Set(v.split(',').map(s => s.trim()).filter(Boolean))]
}

function normalizeIds(ids) {
  return [...new Set((ids || []).map((x) => String(x || '').trim()).filter(Boolean))]
}

function readGlobalSettingRaw(key) {
  const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row?.value
}

function writeGlobalSetting(key, value) {
  getDB().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value))
}

function readUserSettingRaw(userId, key) {
  if (!userId) return null
  const row = getDB().prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(userId, key)
  return row?.value
}

function writeUserSetting(userId, key, value) {
  if (!userId) return
  getDB().prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(userId, key, String(value))
}

function deleteUserSetting(userId, key) {
  if (!userId) return
  getDB().prepare('DELETE FROM user_settings WHERE user_id = ? AND key = ?').run(userId, key)
}

/** 全员默认激活音源 ID 列表（settings['source.active']） */
export function getGlobalActiveSourceIds() {
  return parseActiveSourceIds(readGlobalSettingRaw(ACTIVE_SOURCE_KEY))
}

/** 写入全员默认激活音源列表，并标记全局默认已由管理员显式初始化 */
export function setGlobalDefaultSourceIds(ids) {
  const unique = normalizeIds(ids)
  writeGlobalSetting(ACTIVE_SOURCE_KEY, unique.length ? JSON.stringify(unique) : '[]')
  writeGlobalSetting(DEFAULT_INITIALIZED_KEY, 'true')
  return unique
}

/**
 * 读取用户的音源策略（严格只读，绝不惰性写库；未知/损坏值 fail-closed）：
 * - 未设置（null / 空串）、'default' 以及历史存量 'custom' → 返回 'default'（跟随管理员维护的全员默认启用源）
 * - 'disabled' 以及数据库中出现的任何不可识别/损坏的原始策略值 → 统一 fail-closed 返回 'disabled'
 */
export function getUserSourcePolicy(userId = null) {
  if (!userId) return 'default'
  const rawPolicy = readUserSettingRaw(userId, SOURCE_POLICY_KEY)
  return resolveStoredSourcePolicy(rawPolicy)
}

/**
 * @deprecated 个人自定义音源模式已移除；保留导出兼容，固定返回空数组。
 */
export function getUserCustomSourceIds(_userId = null) {
  return []
}

/**
 * 读取用户当前生效的激活音源 ID 列表（严格只读，不产生写副作用）：
 * - 无 userId：返回全员默认列表
 * - disabled：严格 fail-closed 返回 []
 * - default（含历史 custom 平滑回落）：实时动态跟随全局默认 settings['source.active']
 */
export function getStoredActiveSourceIds(userId = null) {
  if (!userId) return getGlobalActiveSourceIds()

  const policy = getUserSourcePolicy(userId)
  if (policy === 'disabled') return []
  return getGlobalActiveSourceIds()
}

/** 获取用户音源策略完整只读摘要（供管理列表与个人状态接口使用） */
export function getUserSourceAccessSummary(userId = null) {
  const globalDefaultIds = getGlobalActiveSourceIds()
  if (!userId) {
    return {
      sourcePolicy: 'default',
      isFollowingDefault: true,
      effectiveSourceIds: globalDefaultIds,
      effectiveSourceCount: globalDefaultIds.length,
      customSourceIds: [],
      globalDefaultIds,
    }
  }
  const policy = getUserSourcePolicy(userId)
  const effectiveSourceIds = policy === 'disabled' ? [] : globalDefaultIds
  return {
    sourcePolicy: policy,
    isFollowingDefault: policy === 'default',
    effectiveSourceIds,
    effectiveSourceCount: effectiveSourceIds.length,
    customSourceIds: [],
    globalDefaultIds,
  }
}

/**
 * 保存全员默认激活音源列表（方案 B 不再支持用户级独立 custom 源；
 * 保留第二参数以兼容历史内部调用，均写入全员默认 settings['source.active']）。
 */
export function saveActiveSourceIds(ids, _userId = null) {
  const unique = normalizeIds(ids)
  return setGlobalDefaultSourceIds(unique)
}

export function addActiveSourceId(id, _userId = null) {
  const sid = String(id || '').trim()
  const ids = getGlobalActiveSourceIds()
  if (sid && !ids.includes(sid)) ids.push(sid)
  return setGlobalDefaultSourceIds(ids)
}

export function removeActiveSourceId(id, _userId = null) {
  const sid = String(id || '').trim()
  return setGlobalDefaultSourceIds(getGlobalActiveSourceIds().filter((x) => x !== sid))
}

/** 重置用户为跟随全局默认模式（清除历史个人 source.active，写 source.policy = default） */
export function resetUserActiveSourcesToDefault(userId) {
  if (!userId) return getGlobalActiveSourceIds()
  writeUserSetting(userId, SOURCE_POLICY_KEY, 'default')
  deleteUserSetting(userId, ACTIVE_SOURCE_KEY)
  return getGlobalActiveSourceIds()
}

/** 管理员设置指定用户的音源策略（仅支持 default | disabled） */
export function setUserSourcePolicy(userId, policy) {
  if (!userId) throw new Error('缺少用户 ID')
  const normalized = normalizeSourcePolicy(policy, null)
  if (!normalized) {
    const err = new Error('无效的音源策略，仅支持 default / disabled')
    err.status = 400
    err.code = 'INVALID_SOURCE_POLICY'
    throw err
  }
  writeUserSetting(userId, SOURCE_POLICY_KEY, normalized)
  deleteUserSetting(userId, ACTIVE_SOURCE_KEY)
  for (const listener of sourcePolicyChangedListeners) {
    try {
      listener({ userId, policy: normalized })
    } catch {}
  }
  return getUserSourceAccessSummary(userId)
}

/** 从全局默认（及历史用户表残留）中移除某音源激活 */
export function removeActiveSourceIdFromAllUsers(id) {
  const sid = String(id || '').trim()
  if (!sid) return getGlobalActiveSourceIds()
  const db = getDB()
  const rows = db.prepare(
    'SELECT user_id, value FROM user_settings WHERE key = ?',
  ).all(ACTIVE_SOURCE_KEY)
  for (const row of rows) {
    const parsed = parseActiveSourceIds(row.value)
    if (!parsed.includes(sid)) continue
    const next = parsed.filter((x) => x !== sid)
    if (next.length) writeUserSetting(row.user_id, ACTIVE_SOURCE_KEY, JSON.stringify(next))
    else deleteUserSetting(row.user_id, ACTIVE_SOURCE_KEY)
  }
  const global = getGlobalActiveSourceIds()
  const nextGlobal = global.filter((x) => x !== sid)
  if (nextGlobal.length !== global.length) {
    writeGlobalSetting(ACTIVE_SOURCE_KEY, nextGlobal.length ? JSON.stringify(nextGlobal) : '[]')
  }
  return nextGlobal
}

/** 启动与同步用：全员默认激活源列表（不再存在个人 custom 源） */
export function getUnionActiveSourceIds() {
  return getGlobalActiveSourceIds()
}

/** 该音源是否处于全员默认激活列表中 */
export function isSourceActiveForAnyUser(id) {
  const sid = String(id || '').trim()
  if (!sid) return false
  return getGlobalActiveSourceIds().includes(sid)
}

/** 列出当前实际生效使用某音源的全部用户 ID（覆盖所有非 disabled 用户） */
export function listUserIdsUsingSource(sourceId) {
  const sid = String(sourceId || '').trim()
  if (!sid) return []
  if (!getGlobalActiveSourceIds().includes(sid)) return []
  const users = getDB().prepare('SELECT id FROM users').all()
  const out = []
  for (const u of users) {
    if (getUserSourcePolicy(u.id) !== 'disabled') out.push(u.id)
  }
  return out
}

/**
 * 启动平滑升级迁移（幂等）：
 * 1. 若全局默认 settings['source.active'] 仍为空且尚未显式初始化，
 *    自动从现有管理员账号的非空激活源中提取有效音源填充为全员默认（只执行一次，不覆盖后续管理员清空操作）；
 * 2. 清理历史版本惰性写死的无策略空行（无 source.policy 且 source.active 为空）；
 * 3. 不破坏历史 custom 数据，运行时一律按 default 平滑回落跟随全员默认。
 */
export function migrateGlobalActiveSourcesToUsers() {
  const db = getDB()
  const globalIds = getGlobalActiveSourceIds()
  const initialized = readGlobalSettingRaw(DEFAULT_INITIALIZED_KEY) === 'true'

  if (!globalIds.length && !initialized) {
    const admins = db.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC`).all()
    const validApiSet = new Set(
      db.prepare('SELECT id FROM user_apis').all().map((r) => String(r.id || '')).filter(Boolean),
    )
    const seeded = []
    for (const admin of admins) {
      const ids = parseActiveSourceIds(readUserSettingRaw(admin.id, ACTIVE_SOURCE_KEY))
        .filter((id) => validApiSet.has(id))
      for (const id of ids) {
        if (!seeded.includes(id)) seeded.push(id)
      }
    }
    if (seeded.length) {
      writeGlobalSetting(ACTIVE_SOURCE_KEY, JSON.stringify(seeded))
      writeGlobalSetting(DEFAULT_INITIALIZED_KEY, 'true')
    }
  } else if (globalIds.length && !initialized) {
    writeGlobalSetting(DEFAULT_INITIALIZED_KEY, 'true')
  }

  const users = db.prepare('SELECT id FROM users').all()
  for (const user of users) {
    const rawPolicy = readUserSettingRaw(user.id, SOURCE_POLICY_KEY)
    if (rawPolicy != null && normalizeSourcePolicy(rawPolicy, null)) continue
    const rawActive = readUserSettingRaw(user.id, ACTIVE_SOURCE_KEY)
    if (rawActive == null) continue
    const parsed = parseActiveSourceIds(rawActive)
    if (!parsed.length) {
      // 清除旧版惰性复制留下的 '[]'
      deleteUserSetting(user.id, ACTIVE_SOURCE_KEY)
    }
  }
}
