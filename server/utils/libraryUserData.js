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
}

function readNumber(userId, key) {
  const db = getDB()
  if (!db || !userId) return 0
  try {
    const row = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, key)
    return Number(row?.value) || 0
  } catch {
    return 0
  }
}

function writeNumber(userId, key, value) {
  const db = getDB()
  if (!db || !userId) return
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `).run(userId, key, String(Number(value) || 0))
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

export function getLibraryUserData(userId) {
  return {
    playlists: readArray(userId, KEYS.playlists),
    favorites: readArray(userId, KEYS.favorites),
    favoriteAlbums: readArray(userId, KEYS.favoriteAlbums),
    favoriteArtists: readArray(userId, KEYS.favoriteArtists),
    recentPlays: readArray(userId, KEYS.recentPlays),
    playStats: readArray(userId, KEYS.playStats),
    ratings: normalizeRatings(readArray(userId, KEYS.ratings)),
    revision: readNumber(userId, KEYS.revision),
  }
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
} = {}) {
  if (playlists !== undefined) writeArray(userId, KEYS.playlists, playlists)
  // 跨平台同曲归并，保证 Web / App 写入口径一致
  const nextFavorites = favorites !== undefined ? dedupeSameSongs(favorites) : null
  if (nextFavorites !== null) writeArray(userId, KEYS.favorites, nextFavorites)
  if (favoriteAlbums !== undefined) writeArray(userId, KEYS.favoriteAlbums, favoriteAlbums)
  if (favoriteArtists !== undefined) writeArray(userId, KEYS.favoriteArtists, favoriteArtists)
  if (recentPlays !== undefined) writeArray(userId, KEYS.recentPlays, dedupeSameSongs(recentPlays))
  if (playStats !== undefined) writeArray(userId, KEYS.playStats, dedupeSameSongs(playStats))
  if (ratings !== undefined) writeArray(userId, KEYS.ratings, normalizeRatings(ratings))
  if (revision !== undefined) writeNumber(userId, KEYS.revision, revision)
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
    const current = getLibraryUserData(userId)
    const serverRev = Number(current.revision) || 0
    const hasBase = baseRevision !== undefined && baseRevision !== null && baseRevision !== ''
    const hasRev = revision !== undefined && revision !== null && revision !== ''

    if (hasBase) {
      const base = Number(baseRevision)
      if (!Number.isFinite(base) || base !== serverRev) {
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: 'user-data revision 冲突',
          serverRevision: serverRev,
          baseRevision: Number.isFinite(base) ? base : baseRevision,
          data: current,
        }
      }
      if (hasRev) {
        const revNum = Number(revision)
        if (!Number.isFinite(revNum) || revNum < serverRev) {
          return {
            ok: false,
            status: 409,
            code: 'REVISION_CONFLICT',
            error: 'user-data revision 冲突（携带的 revision 低于服务端当前 revision）',
            serverRevision: serverRev,
            baseRevision: base,
            clientRevision: Number.isFinite(revNum) ? revNum : revision,
            data: current,
          }
        }
      }
    } else if (hasRev) {
      const nextRev = Number(revision)
      if (!Number.isFinite(nextRev) || nextRev <= serverRev) {
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: 'user-data revision 冲突（需大于服务端当前 revision）',
          serverRevision: serverRev,
          clientRevision: Number.isFinite(nextRev) ? nextRev : revision,
          data: current,
        }
      }
    }

    const nextRevision = hasBase
      ? ((hasRev && Number.isFinite(Number(revision)) && Number(revision) > serverRev)
        ? Number(revision)
        : serverRev + 1)
      : (hasRev ? Number(revision) : undefined)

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
    })

    const saved = getLibraryUserData(userId)
    return {
      ok: true,
      revision: saved.revision,
      data: saved,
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
