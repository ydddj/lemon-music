import { getDB } from '../db.js'

export const ACTIVE_SOURCE_KEY = 'source.active'
export const SOURCE_POLICY_KEY = 'source.policy'
const DEFAULT_INITIALIZED_KEY = 'source.defaultInitialized'

export const SOURCE_POLICIES = new Set(['default', 'custom', 'disabled'])

/** 规范化用户音源策略 */
export function normalizeSourcePolicy(raw, fallback = 'default') {
  const v = String(raw || '').trim().toLowerCase()
  if (SOURCE_POLICIES.has(v)) return v
  return fallback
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
 * 读取用户的音源策略（严格只读，绝不惰性写库）：
 * - 显式配置了 source.policy → 按其返回（default | custom | disabled）
 * - 历史老用户无 source.policy：
 *   - 个人 source.active 非空 → 视为 custom（平滑保留历史自定义不丢失）
 *   - 个人 source.active 为空或未设置 → 视为 default（修复旧版写死 '[]' 导致无音源的问题）
 */
export function getUserSourcePolicy(userId = null) {
  if (!userId) return 'default'
  const rawPolicy = readUserSettingRaw(userId, SOURCE_POLICY_KEY)
  if (rawPolicy != null) {
    const normalized = normalizeSourcePolicy(rawPolicy, null)
    if (normalized) return normalized
  }
  const rawActive = readUserSettingRaw(userId, ACTIVE_SOURCE_KEY)
  if (rawActive != null && parseActiveSourceIds(rawActive).length > 0) {
    return 'custom'
  }
  return 'default'
}

/** 读取用户独立配置的自定义源列表（仅 custom 语义下生效） */
export function getUserCustomSourceIds(userId = null) {
  if (!userId) return []
  return parseActiveSourceIds(readUserSettingRaw(userId, ACTIVE_SOURCE_KEY))
}

/**
 * 读取用户当前生效的激活音源 ID 列表（严格只读，不产生写副作用）：
 * - 无 userId：返回全员默认列表
 * - disabled：严格 fail-closed 返回 []
 * - custom：返回个人自定义 source.active
 * - default：实时动态跟随全局默认 settings['source.active']
 */
export function getStoredActiveSourceIds(userId = null) {
  if (!userId) return getGlobalActiveSourceIds()

  const policy = getUserSourcePolicy(userId)
  if (policy === 'disabled') return []
  if (policy === 'custom') return getUserCustomSourceIds(userId)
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
  const customSourceIds = policy === 'custom' ? getUserCustomSourceIds(userId) : []
  const effectiveSourceIds = policy === 'disabled'
    ? []
    : (policy === 'custom' ? customSourceIds : globalDefaultIds)
  return {
    sourcePolicy: policy,
    isFollowingDefault: policy === 'default',
    effectiveSourceIds,
    effectiveSourceCount: effectiveSourceIds.length,
    customSourceIds,
    globalDefaultIds,
  }
}

/**
 * 保存激活音源列表：
 * - userId 为空：保存全员默认激活源
 * - userId 非空：保存该用户个人自定义激活源，并将策略切换为 custom
 */
export function saveActiveSourceIds(ids, userId = null) {
  const unique = normalizeIds(ids)
  if (!userId) {
    return setGlobalDefaultSourceIds(unique)
  }
  writeUserSetting(userId, SOURCE_POLICY_KEY, 'custom')
  writeUserSetting(userId, ACTIVE_SOURCE_KEY, unique.length ? JSON.stringify(unique) : '[]')
  return unique
}

export function addActiveSourceId(id, userId = null) {
  const sid = String(id || '').trim()
  const ids = getStoredActiveSourceIds(userId)
  if (sid && !ids.includes(sid)) ids.push(sid)
  return saveActiveSourceIds(ids, userId)
}

export function removeActiveSourceId(id, userId = null) {
  const sid = String(id || '').trim()
  return saveActiveSourceIds(getStoredActiveSourceIds(userId).filter((x) => x !== sid), userId)
}

/** 重置用户为跟随全局默认模式（清除个人 source.active，写 source.policy = default） */
export function resetUserActiveSourcesToDefault(userId) {
  if (!userId) return getGlobalActiveSourceIds()
  writeUserSetting(userId, SOURCE_POLICY_KEY, 'default')
  deleteUserSetting(userId, ACTIVE_SOURCE_KEY)
  return getGlobalActiveSourceIds()
}

/** 管理员设置指定用户的音源策略（default | custom | disabled） */
export function setUserSourcePolicy(userId, policy, customIds = null) {
  if (!userId) throw new Error('缺少用户 ID')
  const normalized = normalizeSourcePolicy(policy, null)
  if (!normalized) {
    throw new Error('无效的音源策略，仅支持 default / custom / disabled')
  }
  if (normalized === 'default') {
    writeUserSetting(userId, SOURCE_POLICY_KEY, 'default')
    deleteUserSetting(userId, ACTIVE_SOURCE_KEY)
    return getUserSourceAccessSummary(userId)
  }
  if (normalized === 'disabled') {
    writeUserSetting(userId, SOURCE_POLICY_KEY, 'disabled')
    deleteUserSetting(userId, ACTIVE_SOURCE_KEY)
    return getUserSourceAccessSummary(userId)
  }
  // custom
  const nextIds = Array.isArray(customIds)
    ? normalizeIds(customIds)
    : getStoredActiveSourceIds(userId)
  writeUserSetting(userId, SOURCE_POLICY_KEY, 'custom')
  writeUserSetting(userId, ACTIVE_SOURCE_KEY, nextIds.length ? JSON.stringify(nextIds) : '[]')
  return getUserSourceAccessSummary(userId)
}

/** 从所有用户（及全局默认）中移除某音源激活 */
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
    writeUserSetting(row.user_id, ACTIVE_SOURCE_KEY, next.length ? JSON.stringify(next) : '[]')
  }
  const global = getGlobalActiveSourceIds()
  const nextGlobal = global.filter((x) => x !== sid)
  if (nextGlobal.length !== global.length) {
    writeGlobalSetting(ACTIVE_SOURCE_KEY, nextGlobal.length ? JSON.stringify(nextGlobal) : '[]')
  }
  return nextGlobal
}

/** 启动与同步用：全员默认激活源 + 所有 custom 用户激活源的并集（严格排除 disabled 用户） */
export function getUnionActiveSourceIds() {
  const set = new Set(getGlobalActiveSourceIds())
  const rows = getDB().prepare(
    'SELECT user_id, key, value FROM user_settings WHERE key IN (?, ?)',
  ).all(ACTIVE_SOURCE_KEY, SOURCE_POLICY_KEY)

  const byUser = new Map()
  for (const row of rows) {
    let rec = byUser.get(row.user_id)
    if (!rec) {
      rec = { policy: null, activeRaw: null }
      byUser.set(row.user_id, rec)
    }
    if (row.key === SOURCE_POLICY_KEY) rec.policy = normalizeSourcePolicy(row.value, null)
    else if (row.key === ACTIVE_SOURCE_KEY) rec.activeRaw = row.value
  }

  for (const rec of byUser.values()) {
    if (rec.policy === 'disabled' || rec.policy === 'default') continue
    const ids = parseActiveSourceIds(rec.activeRaw)
    for (const id of ids) set.add(id)
  }
  return [...set]
}

/** 是否仍有全局默认或任意 custom 用户激活了该音源 */
export function isSourceActiveForAnyUser(id) {
  const sid = String(id || '').trim()
  if (!sid) return false
  return getUnionActiveSourceIds().includes(sid)
}

/** 列出当前实际生效使用某音源的全部用户 ID（覆盖 default 跟随用户与 custom 用户，排除 disabled） */
export function listUserIdsUsingSource(sourceId) {
  const sid = String(sourceId || '').trim()
  if (!sid) return []
  const users = getDB().prepare('SELECT id FROM users').all()
  const out = []
  for (const u of users) {
    if (getStoredActiveSourceIds(u.id).includes(sid)) out.push(u.id)
  }
  return out
}

/**
 * 启动平滑升级迁移（幂等）：
 * 1. 若全局默认 settings['source.active'] 仍为空且尚未显式初始化，
 *    自动从现有管理员账号的非空激活源中提取有效音源填充为全员默认（只执行一次，不覆盖后续管理员清空操作）；
 * 2. 清理历史版本惰性写死的无策略空行（无 source.policy 且 source.active 为空），
 *    让旧建普通用户（如 mubridge/家庭成员）自动恢复跟随全局默认；
 * 3. 对历史已拥有非空个人 source.active 且无 source.policy 的用户显式落盘 source.policy = 'custom'，
 *    确保其自定义列表永不丢失。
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
    if (parsed.length > 0) {
      writeUserSetting(user.id, SOURCE_POLICY_KEY, 'custom')
    } else {
      // 清除旧版惰性复制留下的 '[]'，使其动态跟随全局默认
      deleteUserSetting(user.id, ACTIVE_SOURCE_KEY)
    }
  }
}
