import { getDB } from '../db.js'
import {
  getActiveSourceIds,
  loadSource,
  unloadSource,
} from '../sourceManager.js'
import {
  getUnionActiveSourceIds,
  isSourceActiveForAnyUser,
} from './activeSources.js'

/** 校验并归一化音源 ID 列表，确保所有 ID 均真实存在于 user_apis */
export function validateExistingSourceIds(rawIds) {
  if (!Array.isArray(rawIds)) {
    const err = new Error('音源列表必须为数组')
    err.status = 400
    err.code = 'INVALID_SOURCE_IDS'
    throw err
  }
  const unique = [...new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))]
  if (!unique.length) return []

  const placeholders = unique.map(() => '?').join(', ')
  const rows = getDB()
    .prepare(`SELECT id FROM user_apis WHERE id IN (${placeholders})`)
    .all(...unique)
  const existing = new Set(rows.map((r) => String(r.id)))
  const missing = unique.filter((id) => !existing.has(id))
  if (missing.length) {
    const err = new Error(`包含不存在的音源 ID：${missing.slice(0, 5).join(', ')}`)
    err.status = 400
    err.code = 'SOURCE_NOT_FOUND'
    err.missingIds = missing
    throw err
  }
  return unique
}

/**
 * 在全局默认或用户音源策略变更后同步内存沙箱：
 * - 立即加载新纳入全员并集且尚未加载的音源脚本
 * - 立即卸载已不在全员并集内（无人使用）的音源脚本
 */
export async function syncSourceSandboxes(prevUnionIds = []) {
  const nextUnion = getUnionActiveSourceIds()
  const nextSet = new Set(nextUnion)
  const loadedSet = new Set(getActiveSourceIds())
  const loadErrors = []

  for (const id of nextUnion) {
    if (loadedSet.has(id)) continue
    const row = getDB().prepare('SELECT id, script FROM user_apis WHERE id = ?').get(id)
    if (!row?.script) continue
    try {
      const sources = await loadSource(row.id, row.script)
      getDB().prepare('UPDATE user_apis SET sources = ? WHERE id = ?')
        .run(JSON.stringify(sources || {}), row.id)
      loadedSet.add(id)
    } catch (e) {
      loadErrors.push({ id, error: e?.message || String(e) })
    }
  }

  const candidatesToUnload = new Set([...(prevUnionIds || []), ...getActiveSourceIds()])
  for (const id of candidatesToUnload) {
    if (!id || nextSet.has(id)) continue
    if (!isSourceActiveForAnyUser(id)) {
      try { unloadSource(id) } catch {}
    }
  }

  return { unionIds: nextUnion, loadErrors }
}
