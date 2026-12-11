/**
 * 本地搜索历史（localStorage），按 key 分桶。
 * 在线搜索共用 `online` 桶，不按 QQ/酷狗等平台拆分。
 * @param {string} storageKey 如 `lemon-search-history:online`
 * @param {{ max?: number, mergeKeyPrefix?: string }} [options]
 */
export function useSearchHistory(storageKey, options = {}) {
  const max = Math.max(1, Math.min(50, Number(options.max) || 12))
  const key = String(storageKey || '').trim() || 'lemon-search-history:default'
  const mergeKeyPrefix = String(options.mergeKeyPrefix || '').trim()
  let migrated = false

  function normalizeList(raw) {
    if (!Array.isArray(raw)) return []
    return raw
      .map((item) => (typeof item === 'string' ? item : String(item?.q || item?.text || '')).trim())
      .filter(Boolean)
  }

  function readRaw(storageKeyName) {
    try {
      const raw = localStorage.getItem(storageKeyName)
      if (!raw) return []
      return normalizeList(JSON.parse(raw))
    } catch {
      return []
    }
  }

  function write(list) {
    try {
      localStorage.setItem(key, JSON.stringify(list.slice(0, max)))
    } catch { /* quota / private mode */ }
  }

  /** 把旧的「按平台分桶」历史合并进共享桶（只做一次） */
  function migrateLegacyBuckets() {
    if (migrated || !mergeKeyPrefix || typeof localStorage === 'undefined') return
    migrated = true
    try {
      const flagKey = `${key}__merged`
      if (localStorage.getItem(flagKey) === '1') return
      const merged = []
      const seen = new Set()
      const pushUnique = (q) => {
        const k = q.toLowerCase()
        if (!k || seen.has(k)) return
        seen.add(k)
        merged.push(q)
      }
      for (const q of readRaw(key)) pushUnique(q)
      for (let i = 0; i < localStorage.length; i += 1) {
        const name = localStorage.key(i)
        if (!name || name === key || name === flagKey) continue
        if (!name.startsWith(mergeKeyPrefix)) continue
        for (const q of readRaw(name)) pushUnique(q)
      }
      if (merged.length) write(merged)
      localStorage.setItem(flagKey, '1')
      // 清掉旧分桶，避免以后再分叉
      const toRemove = []
      for (let i = 0; i < localStorage.length; i += 1) {
        const name = localStorage.key(i)
        if (name && name !== key && name !== flagKey && name.startsWith(mergeKeyPrefix)) {
          toRemove.push(name)
        }
      }
      for (const name of toRemove) {
        try { localStorage.removeItem(name) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function read() {
    migrateLegacyBuckets()
    return readRaw(key).slice(0, max)
  }

  function list() {
    return read()
  }

  function push(query) {
    const q = String(query || '').trim()
    if (!q) return list()
    const next = [q, ...read().filter((item) => item.toLowerCase() !== q.toLowerCase())].slice(0, max)
    write(next)
    return next
  }

  function remove(query) {
    const q = String(query || '').trim().toLowerCase()
    if (!q) return list()
    const next = read().filter((item) => item.toLowerCase() !== q)
    write(next)
    return next
  }

  function clear() {
    write([])
    return []
  }

  return { list, push, remove, clear, key, max }
}

export const SEARCH_HISTORY_KEYS = {
  /** 在线搜索：全平台共享（勿再拼 source） */
  online: 'lemon-search-history:online',
  library: 'lemon-search-history:library',
  tagFilter: 'lemon-search-history:tag-filter',
  playlistPick: 'lemon-search-history:playlist-pick',
  discoverUrl: 'lemon-search-history:discover-url',
  radioDirectory: 'lemon-search-history:radio-directory',
}
