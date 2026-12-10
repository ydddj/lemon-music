import crypto from 'crypto'
import { getDB } from '../db.js'
import { dedupeSameSongs, songDupKey } from './sameSong.js'
import {
  emitPluginEvent,
  hasPluginEventListeners,
  stripSensitiveUrlParams,
} from '../plugin/eventBus.js'

const FAVORITES_EVENT_ORIGINS = new Set(['user', 'subsonic', 'backup'])
const FAVORITES_STRIP_FIELDS = new Set([
  'token',
  'ticket',
  'cookie',
  'cookies',
  'authtoken',
  'authorization',
  'auth',
  'password',
  'passwd',
  'pwd',
  'secret',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'apikey',
  'api_key',
  'clientsecret',
  'client_secret',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'jwt',
  'bearer',
  'credential',
  'credentials',
  'url',
  'streamurl',
  'playurl',
  'downloadurl',
])
const FAVORITES_URL_FIELDS = new Set(['picUrl', 'img', 'cover', 'coverUrl', 'pic', 'artwork', 'avatar'])

function favoriteItemKey(item) {
  if (!item || typeof item !== 'object') return ''
  const dup = songDupKey(item.name || item.title || '', item.singer || item.artist || '')
  if (dup) return `song:${dup}`
  const fallback = String(item.key || item.id || item.trackId || item.songId || item.filePath || '').trim()
  return fallback ? `raw:${fallback}` : ''
}

function sanitizeFavoriteValue(value, depth = 0) {
  if (depth > 4) return undefined
  if (Array.isArray(value)) {
    return value.map((row) => sanitizeFavoriteValue(row, depth + 1)).filter((row) => row !== undefined)
  }
  if (!value || typeof value !== 'object') return value
  return sanitizeFavoriteItemForEvent(value, depth + 1)
}

function sanitizeFavoriteItemForEvent(item, depth = 0) {
  if (!item || typeof item !== 'object') return item
  if (depth > 4) return {}
  const out = {}
  for (const [k, v] of Object.entries(item)) {
    const keyLow = k.toLowerCase()
    if (FAVORITES_STRIP_FIELDS.has(keyLow)) continue
    if (FAVORITES_URL_FIELDS.has(k) && typeof v === 'string') {
      out[k] = stripSensitiveUrlParams(v)
      continue
    }
    if (v && typeof v === 'object') {
      const nested = sanitizeFavoriteValue(v, depth + 1)
      if (nested !== undefined) out[k] = nested
      continue
    }
    out[k] = v
  }
  return out
}

function computeFavoritesDiff(prevList = [], nextList = []) {
  const prevMap = new Map()
  for (const item of prevList) {
    const k = favoriteItemKey(item)
    if (k && !prevMap.has(k)) prevMap.set(k, item)
  }
  const nextMap = new Map()
  for (const item of nextList) {
    const k = favoriteItemKey(item)
    if (k && !nextMap.has(k)) nextMap.set(k, item)
  }
  const added = []
  for (const [k, item] of nextMap.entries()) {
    if (!prevMap.has(k)) added.push(sanitizeFavoriteItemForEvent(item))
  }
  const removed = []
  for (const [k, item] of prevMap.entries()) {
    if (!nextMap.has(k)) removed.push(sanitizeFavoriteItemForEvent(item))
  }
  return { added, removed }
}

const KEYS = {
  playlists: 'library.customPlaylists',
  favorites: 'library.favorites',
  favoriteAlbums: 'library.favoriteAlbums',
  favoriteArtists: 'library.favoriteArtists',
  recentPlays: 'library.recentPlays',
  playStats: 'library.playStats',
  /** Subsonic setRating：[{ id, rating, ratedAt }]，rating 1–5；0 表示清除 */
  ratings: 'library.ratings',
  revision: 'library.userDataRevision',
  /** 历史损坏/空值 revision 迁移后待客户端显式携带 baseRevision 确认的内部标记（不暴露给 settings API） */
  revisionMigrationPending: 'library.userDataRevisionMigrationPending',
}

/** 安全非负整数版本上限（严格小于 Number.MAX_SAFE_INTEGER，避免 2^53 处 serverRev + 1 === serverRev） */
export const MAX_USER_DATA_REVISION = Number.MAX_SAFE_INTEGER - 1
/** 客户端显式单次跳变 revision 允许上限（保留安全递增余量，防止单次跳变耗尽版本空间） */
const MAX_CLIENT_USER_DATA_REVISION = MAX_USER_DATA_REVISION - 1024
/** 历史越界/损坏库值迁移的新非零安全基线范围（严格与旧 baseRevision=0 及常见低版本区分，且留足递增空间） */
const CORRUPTED_REVISION_MIGRATION_BASE = 1_000_000_000_000_000
const CORRUPTED_REVISION_MIGRATION_SPAN = 1_000_000_000

/**
 * 严格解析安全非负整数 revision（拒收越界/浮点/负数/非数字/布尔等脏输入）。
 */
export function parseSafeUserDataRevision(raw, { max = MAX_USER_DATA_REVISION } = {}) {
  if (typeof raw === 'number') {
    return (Number.isSafeInteger(raw) && raw >= 0 && raw <= max) ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    const canonical = trimmed.replace(/^0+(?=\d)/, '')
    if (!Number.isSafeInteger(n) || n < 0 || n > max || String(n) !== canonical) {
      return null
    }
    return n
  }
  return null
}

/**
 * 读取已持久化 revision（读写统一闭区间 [0, MAX_USER_DATA_REVISION]）：
 * - 仅缺失版本行视为初始版本 0；
 * - 合法安全整数 [0, MAX_USER_DATA_REVISION]（含恰好达上限 MAX_USER_DATA_REVISION）：原样返回，绝不重置为 0；
 * - 任何已存在但非法的版本行（空字符串、纯空白、NULL、> MAX_USER_DATA_REVISION、负数、浮点、脏文本等）：
 *   通过原子 CAS 迁移至全新非零安全基线（[1e15 + 1, 1e15 + 1e9]）并记录待确认标记，
 *   绝不允许旧客户端持 baseRevision=0 或不带 baseRevision 的裸 PUT 静默覆盖。
 */
function readStoredRevisionInfo(userId) {
  const db = getDB()
  if (!db || !userId) return { revision: 0, migrated: false, pendingAck: false, corrupted: false }
  try {
    const row = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, KEYS.revision)
    // 仅缺失版本行视为初始状态 0；已存在的空串/纯空白/NULL 等均按损坏行处理
    if (!row) {
      return { revision: 0, migrated: false, pendingAck: false, corrupted: false }
    }
    const parsed = parseSafeUserDataRevision(row.value, { max: MAX_USER_DATA_REVISION })
    if (parsed !== null) {
      const pendingRow = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?')
        .get(userId, KEYS.revisionMigrationPending)
      const pendingRev = pendingRow
        ? parseSafeUserDataRevision(pendingRow.value, { max: MAX_USER_DATA_REVISION })
        : null
      return {
        revision: parsed,
        migrated: false,
        pendingAck: pendingRev !== null && pendingRev === parsed,
        corrupted: false,
      }
    }

    // 已存在的空串/空白/越界/损坏行：原子 CAS 迁移至独立非零安全基线，并登记待客户端 baseRevision 确认
    const candidate = CORRUPTED_REVISION_MIGRATION_BASE + crypto.randomInt(1, CORRUPTED_REVISION_MIGRATION_SPAN)
    const migrateTx = db.transaction(() => {
      const res = db.prepare(
        'UPDATE user_settings SET value = ? WHERE user_id = ? AND key = ? AND value IS ?',
      ).run(String(candidate), userId, KEYS.revision, row.value)
      if (res.changes === 1) {
        db.prepare(`
          INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
          ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
        `).run(userId, KEYS.revisionMigrationPending, String(candidate))
        return { revision: candidate, migrated: true, pendingAck: true, corrupted: false }
      }
      // 并发场景下另一请求已抢先完成迁移，回读其合法基线并仍按本次观测到损坏行处理
      const after = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, KEYS.revision)
      const parsedAfter = after ? parseSafeUserDataRevision(after.value, { max: MAX_USER_DATA_REVISION }) : null
      if (parsedAfter !== null) {
        return { revision: parsedAfter, migrated: true, pendingAck: true, corrupted: false }
      }
      return { revision: null, migrated: false, pendingAck: false, corrupted: true }
    })
    return migrateTx()
  } catch {
    return { revision: null, migrated: false, pendingAck: false, corrupted: true }
  }
}

function writeRevision(userId, value, { clearPendingAck = false } = {}) {
  const db = getDB()
  if (!db || !userId) return
  const parsed = parseSafeUserDataRevision(value, { max: MAX_USER_DATA_REVISION })
  if (parsed === null) {
    throw Object.assign(new Error('user-data revision 超出安全非负整数范围'), {
      code: 'INVALID_REVISION',
    })
  }
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(userId, KEYS.revision, String(parsed))
  if (clearPendingAck) {
    db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key = ?')
      .run(userId, KEYS.revisionMigrationPending)
  } else {
    // 非乐观锁显式确认写入（如 setItemRating / Subsonic 写入）推进版本时，若仍处于迁移待确认态则同步推进标记，
    // 绝不提前清除，防止后续无版本 PUT 绕过迁移确认静默覆盖歌单。
    db.prepare('UPDATE user_settings SET value = ? WHERE user_id = ? AND key = ?')
      .run(String(parsed), userId, KEYS.revisionMigrationPending)
  }
}

function readArray(userId, key) {
  const db = getDB()
  if (!db || !userId) return []
  try {
    const row = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, key)
    const parsed = JSON.parse(row?.value || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeArray(userId, key, list) {
  const db = getDB()
  if (!db || !userId) return
  const json = JSON.stringify(Array.isArray(list) ? list : [])
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(userId, key, json)
}

function normalizeRatings(list = []) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const row of list) {
    const id = String(row?.id || '').trim()
    const rating = Math.max(0, Math.min(5, Math.round(Number(row?.rating) || 0)))
    if (!id || rating <= 0 || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      rating,
      ratedAt: Number(row?.ratedAt) || Date.now(),
    })
  }
  return out
}

function readUserDataFields(userId, revision) {
  return {
    playlists: readArray(userId, KEYS.playlists),
    favorites: readArray(userId, KEYS.favorites),
    favoriteAlbums: readArray(userId, KEYS.favoriteAlbums),
    favoriteArtists: readArray(userId, KEYS.favoriteArtists),
    recentPlays: readArray(userId, KEYS.recentPlays),
    playStats: readArray(userId, KEYS.playStats),
    ratings: normalizeRatings(readArray(userId, KEYS.ratings)),
    revision,
  }
}

export function getLibraryUserData(userId) {
  const revInfo = readStoredRevisionInfo(userId)
  if (revInfo.corrupted || revInfo.revision === null) {
    throw Object.assign(new Error('user-data revision 状态损坏且无法迁移'), {
      code: 'REVISION_CORRUPTED',
    })
  }
  return readUserDataFields(userId, revInfo.revision)
}

function writeUserDataFields(userId, {
  playlists,
  favorites,
  favoriteAlbums,
  favoriteArtists,
  recentPlays,
  playStats,
  ratings,
  revision,
} = {}, { clearPendingAck = false } = {}) {
  if (playlists !== undefined) writeArray(userId, KEYS.playlists, playlists)
  // 跨平台同曲归并，保证 Web / App 写入口径一致
  const nextFavorites = favorites !== undefined ? dedupeSameSongs(favorites) : null
  if (nextFavorites !== null) writeArray(userId, KEYS.favorites, nextFavorites)
  if (favoriteAlbums !== undefined) writeArray(userId, KEYS.favoriteAlbums, favoriteAlbums)
  if (favoriteArtists !== undefined) writeArray(userId, KEYS.favoriteArtists, favoriteArtists)
  if (recentPlays !== undefined) writeArray(userId, KEYS.recentPlays, dedupeSameSongs(recentPlays))
  if (playStats !== undefined) writeArray(userId, KEYS.playStats, dedupeSameSongs(playStats))
  if (ratings !== undefined) writeArray(userId, KEYS.ratings, normalizeRatings(ratings))
  if (revision !== undefined) writeRevision(userId, revision, { clearPendingAck })
  return { nextFavorites }
}

function triggerPostWriteSideEffects(userId, {
  favoriteArtists,
  shouldEmitFavorites,
  prevFavorites,
  nextFavorites,
  origin = 'user',
} = {}) {
  if (favoriteArtists !== undefined) {
    // 收藏艺人后后台补专辑数索引（不阻塞写库）
    void import('./artistMetaIndex.js')
      .then((m) => m.enqueueFavoriteArtistsMeta?.(userId, favoriteArtists))
      .catch(() => {})
  }

  if (shouldEmitFavorites && nextFavorites !== null) {
    const { added, removed } = computeFavoritesDiff(prevFavorites || [], nextFavorites)
    if (added.length > 0 || removed.length > 0) {
      const normalizedOrigin = FAVORITES_EVENT_ORIGINS.has(origin) ? origin : 'user'
      void emitPluginEvent('library.favorites.changed', {
        userId: String(userId),
        origin: normalizedOrigin,
        added,
        removed,
        timestamp: Date.now(),
      })
    }
  }
}

export function setLibraryUserData(userId, {
  playlists,
  favorites,
  favoriteAlbums,
  favoriteArtists,
  recentPlays,
  playStats,
  ratings,
  revision,
} = {}, { origin = 'user' } = {}) {
  const db = getDB()
  if (!db || !userId) return
  const shouldEmitFavorites = favorites !== undefined
    && Boolean(userId)
    && hasPluginEventListeners('library.favorites.changed')

  const runTx = db.transaction(() => {
    const prevFavorites = shouldEmitFavorites ? readArray(userId, KEYS.favorites) : null
    const { nextFavorites } = writeUserDataFields(userId, {
      playlists,
      favorites,
      favoriteAlbums,
      favoriteArtists,
      recentPlays,
      playStats,
      ratings,
      revision,
    })
    return { prevFavorites, nextFavorites }
  })

  const { prevFavorites, nextFavorites } = runTx()
  triggerPostWriteSideEffects(userId, {
    favoriteArtists,
    shouldEmitFavorites,
    prevFavorites,
    nextFavorites,
    origin,
  })
}

/**
 * 在同步 SQLite 事务内原子执行 user-data 乐观锁校验、版本推进与写回（LS-R1-P1-6）。
 * - 携带 baseRevision 且通过 base === serverRev 时，强制推进版本 > serverRev，绝不回写 <= serverRev；
 * - 若同时附带 revision 且非有限数或 < serverRev，返回 409 REVISION_CONFLICT；
 * - 仅携带 revision（无 baseRevision）时要求严格大于 serverRev。
 */
export function updateLibraryUserDataWithOptimisticLock(userId, {
  playlists,
  favorites,
  favoriteAlbums,
  favoriteArtists,
  recentPlays,
  playStats,
  ratings,
  baseRevision,
  revision,
} = {}, { origin = 'user' } = {}) {
  const db = getDB()
  if (!db || !userId) {
    throw new Error('无效的数据库或用户上下文')
  }

  const shouldEmitFavorites = favorites !== undefined
    && Boolean(userId)
    && hasPluginEventListeners('library.favorites.changed')

  const runTx = db.transaction(() => {
    const revInfo = readStoredRevisionInfo(userId)
    if (revInfo.corrupted || revInfo.revision === null) {
      return {
        ok: false,
        status: 409,
        code: 'REVISION_CORRUPTED',
        error: 'user-data revision 状态异常，已拒绝覆盖',
        serverRevision: null,
        data: readUserDataFields(userId, null),
      }
    }
    const serverRev = revInfo.revision
    const current = readUserDataFields(userId, serverRev)
    const hasBase = baseRevision !== undefined && baseRevision !== null && baseRevision !== ''
    const hasRev = revision !== undefined && revision !== null && revision !== ''
    let parsedClientRev = null
    let base = null

    // LH15-R3-P1-1：凡本次触发损坏行迁移，或迁移后尚待客户端显式携带匹配 baseRevision 确认，
    // 一律 fail-closed 返回 409 与新基线，绝不在同一事务内覆盖既有歌单/用户数据。
    if (revInfo.migrated || (revInfo.pendingAck && !hasBase)) {
      const parsedBase = hasBase ? parseSafeUserDataRevision(baseRevision, { max: MAX_USER_DATA_REVISION }) : null
      return {
        ok: false,
        status: 409,
        code: 'REVISION_CONFLICT',
        error: '检测到损坏的 user-data revision，已迁移至新安全基线，请携带最新 baseRevision 重试',
        serverRevision: serverRev,
        ...(hasBase ? { baseRevision: parsedBase !== null ? parsedBase : baseRevision } : {}),
        ...(hasRev ? { clientRevision: revision } : {}),
        data: current,
      }
    }

    if (hasBase) {
      base = parseSafeUserDataRevision(baseRevision, { max: MAX_USER_DATA_REVISION })
      if (base === null || base !== serverRev) {
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: base === null
            ? 'user-data baseRevision 超出安全非负整数范围'
            : 'user-data revision 冲突',
          serverRevision: serverRev,
          baseRevision: base !== null ? base : baseRevision,
          data: current,
        }
      }
    }

    // 读写统一闭区间 [0, MAX_USER_DATA_REVISION]：一旦触顶即停止推进，所有后续写入 fail-closed 返 409
    if (serverRev >= MAX_USER_DATA_REVISION) {
      return {
        ok: false,
        status: 409,
        code: 'REVISION_LIMIT_REACHED',
        error: 'user-data revision 已达安全上限，已停止推进',
        serverRevision: serverRev,
        ...(hasBase ? { baseRevision: base } : {}),
        ...(hasRev ? { clientRevision: revision } : {}),
        data: current,
      }
    }

    if (hasBase) {
      if (hasRev) {
        const rawClientRev = parseSafeUserDataRevision(revision, { max: MAX_USER_DATA_REVISION })
        if (
          rawClientRev === null
          || rawClientRev < serverRev
          || (rawClientRev > serverRev && rawClientRev > MAX_CLIENT_USER_DATA_REVISION)
        ) {
          return {
            ok: false,
            status: 409,
            code: 'REVISION_CONFLICT',
            error: rawClientRev === null || (rawClientRev > serverRev && rawClientRev > MAX_CLIENT_USER_DATA_REVISION)
              ? 'user-data revision 超出安全非负整数范围'
              : 'user-data revision 冲突（携带的 revision 低于服务端当前 revision）',
            serverRevision: serverRev,
            baseRevision: base,
            clientRevision: rawClientRev !== null ? rawClientRev : revision,
            data: current,
          }
        }
        parsedClientRev = rawClientRev
      }
    } else if (hasRev) {
      parsedClientRev = parseSafeUserDataRevision(revision, { max: MAX_CLIENT_USER_DATA_REVISION })
      if (parsedClientRev === null || parsedClientRev <= serverRev) {
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: parsedClientRev === null
            ? 'user-data revision 超出安全非负整数范围'
            : 'user-data revision 冲突（需大于服务端当前 revision）',
          serverRevision: serverRev,
          clientRevision: parsedClientRev !== null ? parsedClientRev : revision,
          data: current,
        }
      }
    }

    const nextRevision = hasBase
      ? ((parsedClientRev !== null && parsedClientRev > serverRev)
        ? parsedClientRev
        : serverRev + 1)
      : (hasRev
        ? parsedClientRev
        : undefined)

    if (nextRevision !== undefined) {
      if (
        !Number.isSafeInteger(nextRevision)
        || nextRevision <= serverRev
        || nextRevision >= Number.MAX_SAFE_INTEGER
        || nextRevision > MAX_USER_DATA_REVISION
      ) {
        throw Object.assign(
          new Error('user-data revision 推进校验失败（非严格递增安全整数）'),
          { code: 'REVISION_INVARIANT_VIOLATION' },
        )
      }
    }

    const prevFavorites = shouldEmitFavorites ? current.favorites : null
    const { nextFavorites } = writeUserDataFields(userId, {
      playlists,
      favorites,
      favoriteAlbums,
      favoriteArtists,
      recentPlays,
      playStats,
      ratings,
      revision: nextRevision,
    }, {
      clearPendingAck: hasBase,
    })

    const saved = getLibraryUserData(userId)
    const effectiveRevision = nextRevision !== undefined ? nextRevision : saved.revision
    return {
      ok: true,
      revision: effectiveRevision,
      data: {
        ...saved,
        revision: effectiveRevision,
      },
      prevFavorites,
      nextFavorites,
    }
  })

  const outcome = runTx()
  if (!outcome.ok) return outcome

  triggerPostWriteSideEffects(userId, {
    favoriteArtists,
    shouldEmitFavorites,
    prevFavorites: outcome.prevFavorites,
    nextFavorites: outcome.nextFavorites,
    origin,
  })

  return {
    ok: true,
    revision: outcome.revision,
    data: outcome.data,
  }
}

/** id → 1–5，未评分不在 map 中 */
export function getRatingsMap(userId) {
  const map = Object.create(null)
  for (const row of getLibraryUserData(userId).ratings || []) {
    const id = String(row?.id || '').trim()
    const rating = Math.round(Number(row?.rating) || 0)
    if (id && rating >= 1 && rating <= 5) map[id] = rating
  }
  return map
}

export function setItemRating(userId, id, rating) {
  const tid = String(id || '').trim()
  if (!tid) return
  const data = getLibraryUserData(userId)
  const next = (data.ratings || []).filter((r) => String(r.id) !== tid)
  const value = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)))
  if (value >= 1) next.unshift({ id: tid, rating: value, ratedAt: Date.now() })
  setLibraryUserData(userId, {
    ratings: next.slice(0, 5000),
    revision: (data.revision || 0) + 1,
  })
}

/** @deprecated 使用 getLibraryUserData */
export function getCustomPlaylists(userId) {
  return readArray(userId, KEYS.playlists)
}

/** @deprecated 使用 setLibraryUserData */
export function setCustomPlaylists(userId, playlists) {
  writeArray(userId, KEYS.playlists, playlists)
}
