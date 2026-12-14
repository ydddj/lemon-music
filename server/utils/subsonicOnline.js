import fs from 'fs'
import needle from 'needle'
import { readEmbeddedCover } from '../meta.js'
import {
  AVAILABLE_SOURCES,
  fetchAlbum,
  fetchPlaylist,
  kgResolveSongMeta,
  searchAlbums,
  searchArtists,
  searchMusic,
  searchPlaylists,
} from '../plugin/onlineMediaRegistry.js'
import { splitArtists } from './artistTag.js'
import { getLibraryUserData, setLibraryUserData } from './libraryUserData.js'
import { getTrackById, lookupLibraryTrackByPath } from './libraryCache.js'
import {
  onlineTrackIdOf,
  parseOnlineTrackId,
  parsePlaylistId,
  onlineAlbumIdOf,
  parseOnlineAlbumId,
  isOnlineAlbumId,
  onlinePlaylistIdOf,
  parseOnlinePlaylistId,
  isOnlinePlaylistId,
  onlineArtistIdOf,
  parseOnlineArtistId,
  isOnlineArtistId,
  artistFavoritesOverlap,
  resolveFavoriteNetworkAlbum,
  resolveFavoriteNetworkArtist,
  favoriteCoverUrl,
} from './subsonicIds.js'
import { buildAlbumCacheKey, getOrFetchAlbum } from './albumCache.js'
import { buildPlaylistCacheKey, getOrFetchPlaylist } from './playlistCache.js'
import { parseTrackDurationSec } from './sameSong.js'
import { buildMusicInfo } from './musicInfo.js'
import { buildPlayUrlCacheKey, getCachedPlayUrl, getOrFetchPlayUrl, clearCachedPlayUrl } from './playUrlCache.js'
import { createLimiter, withTimeout } from './asyncLimit.js'
import {
  requestSourceWithMeta,
  hasActiveSource,
  hasPluginSource,
  searchPluginMedia,
  fetchPluginAlbum,
  fetchPluginSheet,
} from '../sourceManager.js'
import { getStoredActiveSourceIds, isUserSourceDisabled } from './activeSources.js'
import { getSourceFallbackMode } from './sourceFallback.js'
import { extractMusicUrl } from './sourceResult.js'
import { isPlatformEnabled } from './enabledPlatforms.js'
import { getDisplaySources } from './displaySources.js'
import { buildMusicCdnHeaders } from './musicCdnHeaders.js'
import { fetchPicBuffer, detectImageMime } from './fetchPic.js'
import {
  ARTIST_COVER_TTL_MS,
  buildArtistCoverCacheKey,
  buildRemoteCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from './coverCache.js'
import { resolveCoverUrl } from './cover.js'
import { fetchTrackCover, fetchTrackLyric } from './trackMeta.js'
import { lyricTextToLines } from './subsonicLyrics.js'
import { normalizeLyricText } from './lyric.js'
import { lookupArtistBioByName } from './artistBio.js'
import { getMergedSettings } from './userSettings.js'
import { probeRemoteAudioDurationSeconds, assertNotPreviewClip } from './audioDuration.js'
import {
  isOriginalPlayQuality,
  normalizeSubsonicOnlineQuality,
  pickOnlineQualityForChild,
  resolveSubsonicOnlineQualityLadder,
} from './subsonicOnlineQuality.js'
import { getDB } from '../db.js'

const playUrlLimiter = createLimiter(6)
const searchOnlineLimiter = createLimiter(4)
const PLAY_URL_TIMEOUT_MS = 25000
const SEARCH_ONLINE_TIMEOUT_MS = 12000
const ONLINE_SNAP_TTL_MS = 6 * 60 * 60 * 1000
const ONLINE_SNAP_MAX = 4000

/** 搜索/浏览产生的网络曲快照（供 getSong / stream / 封面 / 歌词） */
const onlineSnapCache = new Map()
/** 网络专辑 / 艺人 / 歌单搜索快照 */
const onlineAlbumSnapCache = new Map()
const onlineArtistSnapCache = new Map()
const onlinePlaylistSnapCache = new Map()

function readGlobalSettings() {
  try {
    const db = getDB()
    if (!db) return {}
    const rows = db.prepare('SELECT key, value FROM settings').all()
    const out = {}
    for (const row of rows || []) out[row.key] = row.value
    return out
  } catch {
    return {}
  }
}

function readUserPlayQuality(userId) {
  try {
    if (!userId) return 'original'
    const settings = getMergedSettings(userId)
    const raw = settings?.['player.playQuality']
    if (isOriginalPlayQuality(raw)) return 'original'
    return normalizeSubsonicOnlineQuality(raw) || 'original'
  } catch {
    return 'original'
  }
}

export function isOnlineTrackId(id) {
  return String(id || '').startsWith('ol-')
}

export {
  onlineTrackIdOf,
  parseOnlineTrackId,
  onlineAlbumIdOf,
  parseOnlineAlbumId,
  isOnlineAlbumId,
  onlinePlaylistIdOf,
  parseOnlinePlaylistId,
  isOnlinePlaylistId,
  onlineArtistIdOf,
  parseOnlineArtistId,
  isOnlineArtistId,
}

/** 从 key（source:id）拆出音源与曲目 id */
export function splitOnlineKey(key) {
  const raw = String(key || '').trim()
  if (!raw || raw.startsWith('local:')) return null
  const idx = raw.indexOf(':')
  if (idx <= 0) return null
  const source = raw.slice(0, idx).trim()
  const songId = raw.slice(idx + 1).trim()
  if (!source || source === 'local' || !songId) return null
  return { source, songId, key: raw }
}

function onlineSnapCacheKey(userId, trackKey) {
  return `${String(userId || '')}\0${String(trackKey || '').trim()}`
}

function pruneOnlineSnapCache(now = Date.now()) {
  for (const [k, entry] of onlineSnapCache) {
    if (!entry || entry.expires <= now) onlineSnapCache.delete(k)
  }
  // 优先丢掉无歌名的空壳，避免刚打开的专辑曲目被挤掉后 getSong 变成「未知歌曲」
  while (onlineSnapCache.size > ONLINE_SNAP_MAX) {
    let victim = null
    for (const [k, entry] of onlineSnapCache) {
      if (!readableSnapTitle(entry?.snap)) {
        victim = k
        break
      }
    }
    if (!victim) victim = onlineSnapCache.keys().next().value
    if (victim == null) break
    onlineSnapCache.delete(victim)
  }
}

/** 像 kg:HASH / wy:123 这种在线 key，不能当歌名展示 */
function looksLikeOnlineTrackKey(value) {
  const s = String(value || '').trim()
  if (!s || s.includes(' ') || s.includes('/') || s.includes('\\')) return false
  return /^[a-z]{1,8}:[A-Za-z0-9_.=+-]{6,}$/i.test(s)
}

function readableSnapTitle(snap) {
  const name = String(snap?.name || snap?.title || '').trim()
  if (!name || looksLikeOnlineTrackKey(name)) return ''
  return name
}

function snapMetaScore(snap) {
  if (!snap || typeof snap !== 'object') return 0
  let score = 0
  if (readableSnapTitle(snap)) score += 4
  if (String(snap.singer || snap.artist || '').trim()) score += 2
  if (String(snap.album || snap.albumName || '').trim()) score += 1
  if (snap.img || snap.picUrl) score += 1
  return score
}

function pickRicherSnap(a, b) {
  if (!a) return b || null
  if (!b) return a
  return snapMetaScore(b) > snapMetaScore(a) ? b : a
}

/** 记住网络曲元数据（搜索结果等），TTL 内供 stream / 封面使用；合并而非覆盖空字段 */
export function rememberOnlineSnapshot(userId, snap) {
  const key = String(snap?.key || '').trim()
  if (!userId || !key || !splitOnlineKey(key)) return
  pruneOnlineSnapCache()
  const prev = readCachedOnlineSnapshot(userId, key) || {}
  const next = { ...prev, ...snap, key }
  // 避免用空名/key 状标题盖掉已有可读歌名
  if (!readableSnapTitle(snap) && readableSnapTitle(prev)) {
    next.name = prev.name || prev.title
    next.title = prev.title || prev.name
  }
  if (!String(snap?.singer || snap?.artist || '').trim()) {
    next.singer = prev.singer || prev.artist || next.singer || ''
    next.artist = prev.artist || prev.singer || next.artist || ''
  }
  if (!String(snap?.album || snap?.albumName || '').trim()) {
    next.album = prev.album || prev.albumName || next.album || ''
    next.albumName = prev.albumName || prev.album || next.albumName || ''
  }
  if (!(snap?.img || snap?.picUrl) && (prev.img || prev.picUrl)) {
    next.img = prev.img || prev.picUrl
    next.picUrl = prev.picUrl || prev.img
  }
  onlineSnapCache.set(onlineSnapCacheKey(userId, key), {
    snap: next,
    expires: Date.now() + ONLINE_SNAP_TTL_MS,
  })
}

function readCachedOnlineSnapshot(userId, key) {
  const want = String(key || '').trim()
  if (!userId || !want) return null
  const hit = onlineSnapCache.get(onlineSnapCacheKey(userId, want))
  if (!hit) return null
  if (hit.expires <= Date.now()) {
    onlineSnapCache.delete(onlineSnapCacheKey(userId, want))
    return null
  }
  return hit.snap && typeof hit.snap === 'object' ? { ...hit.snap, key: want } : null
}

/** 在用户歌单/收藏/搜索缓存里找网络曲元数据（优先有歌名的快照） */
export function findOnlineSnapshot(userId, key) {
  const want = String(key || '').trim()
  if (!want) return null
  let best = null
  const data = getLibraryUserData(userId)
  for (const pl of data.playlists || []) {
    const snap = pl?.trackSnapshots?.[want]
    if (snap && typeof snap === 'object') best = pickRicherSnap(best, { ...snap, key: want })
  }
  for (const fav of data.favorites || []) {
    if (String(fav?.key || '') === want) best = pickRicherSnap(best, { ...fav, key: want })
  }
  const cached = readCachedOnlineSnapshot(userId, want)
  if (cached) best = pickRicherSnap(best, cached)
  if (best) return best
  // 不再返回空壳 stub（会导致 getSong 把 kg:hash 当成 title）
  return null
}

/** stream 用：没有元数据时也要能按 source:id 取链 */
export function findOnlineSnapshotForStream(userId, key) {
  const want = String(key || '').trim()
  const hit = findOnlineSnapshot(userId, want)
  if (hit) return hit
  const parsed = splitOnlineKey(want)
  if (!parsed) return null
  return {
    key: want,
    source: parsed.source,
    songId: parsed.songId,
    name: '',
    singer: '',
    album: '',
  }
}

function mimeOfAudioSuffix(suffix) {
  const ext = String(suffix || '').toLowerCase()
  const map = {
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    wav: 'audio/wav',
  }
  return map[ext] || 'audio/mpeg'
}

/** 音源 types[].size 可能是字节数或 "3.2MB" 文案 */
function parseAudioSizeBytes(raw) {
  if (raw == null || raw === '') return 0
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw)
  const s = String(raw).trim().replace(/,/g, '')
  if (!s) return 0
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s)
    // 纯小数多半是 MB 文案漏了单位；大整数按字节
    if (n > 0 && n < 1000 && s.includes('.')) return Math.round(n * 1024 * 1024)
    return n > 0 ? Math.round(n) : 0
  }
  const m = s.match(/^([\d.]+)\s*(b|byte|bytes|k|kb|kib|m|mb|mib|g|gb|gib)?$/i)
  if (!m) return 0
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return 0
  const unit = String(m[2] || 'b').toLowerCase()
  const mult = unit.startsWith('g')
    ? 1024 ** 3
    : unit.startsWith('m')
      ? 1024 ** 2
      : unit.startsWith('k')
        ? 1024
        : 1
  return Math.round(n * mult)
}

function bitRateKbpsFromQuality(q) {
  const s = String(q || '').toLowerCase()
  if (s === '128k' || s === '128') return 128
  if (s === '192k' || s === '192') return 192
  if (s === '320k' || s === '320') return 320
  if (s.includes('flac24') || s.includes('hires') || s.includes('master')) return 1500
  if (s.includes('flac')) return 900
  if (s.includes('atmos')) return 768
  return 0
}

function suffixFromQuality(quality, format = '') {
  const fmt = String(format || '').toLowerCase().replace(/^\./, '')
  if (fmt) return fmt
  const q = String(quality || '').toLowerCase()
  if (q.includes('flac') || q.includes('hires') || q.includes('master')) return 'flac'
  if (q === '128k' || q === '320k' || q === '192k') return 'mp3'
  if (q.includes('atmos')) return 'm4a'
  return 'mp3'
}

/** 统一 types：兼容 qualitys/qualities 对象（MusicFree / 部分音源） */
function normalizeOnlineTypes(snap) {
  if (Array.isArray(snap?.types) && snap.types.length) {
    return snap.types.filter((t) => t && String(t.type || '').trim())
  }
  const bag = snap?.qualitys || snap?.qualities
  if (!bag || typeof bag !== 'object') return []
  const out = []
  for (const [rawType, info] of Object.entries(bag)) {
    const type = String(rawType || '').trim()
    if (!type) continue
    const size = info != null && typeof info === 'object'
      ? (info.size ?? info.length ?? info.bytes)
      : info
    const format = info != null && typeof info === 'object' ? info.format : undefined
    out.push(size != null && size !== ''
      ? { type, size: String(size), ...(format ? { format } : {}) }
      : { type, ...(format ? { format } : {}) })
  }
  return out
}

/**
 * 选一条音质给 Subsonic Child（Amcfy 等用 size/bitRate 显示容量）。
 * 优先对齐用户试听音质设置（默认原音质），无精确匹配时就近回退。
 */
function pickOnlineQualityMeta(snap, preferredQuality = 'original') {
  const types = normalizeOnlineTypes(snap)
  const { quality, chosen } = pickOnlineQualityForChild(types, {
    preferredQuality,
    fallbackQuality: snap?.quality,
  })
  const duration = Math.max(0, Math.round(parseTrackDurationSec(snap) || 0))
  let size = parseAudioSizeBytes(chosen?.size ?? snap?.size)
  let bitRate = bitRateKbpsFromQuality(quality)
  if (!size && bitRate > 0 && duration > 0) {
    size = Math.round((bitRate * 1000 * duration) / 8)
  }
  if ((!bitRate || bitRate <= 0) && size > 0 && duration > 0) {
    bitRate = Math.max(1, Math.round((size * 8) / duration / 1000))
  }
  const suffix = suffixFromQuality(quality, chosen?.format)
  return {
    quality,
    suffix,
    size: size > 0 ? size : undefined,
    bitRate: bitRate > 0 ? bitRate : undefined,
  }
}

function suffixFromOnlineSnap(snap, preferredQuality = 'original') {
  return pickOnlineQualityMeta(snap, preferredQuality).suffix || 'mp3'
}

export function toChildOnlineSong(snap, key, opts = {}) {
  const k = String(key || snap?.key || '').trim()
  const id = onlineTrackIdOf(k)
  if (!id) return null
  let artist = String(snap?.singer || snap?.artist || '').trim()
  let album = String(snap?.album || snap?.albumName || '').trim()
  let title = readableSnapTitle(snap)
  // 绝不用 kg:hash 这类 key 当歌名；客户端播放后会用 getSong 覆盖列表显示
  if (!title) title = '未知歌曲'
  if (!artist || looksLikeOnlineTrackKey(artist)) artist = '未知艺术家'
  if (!album || looksLikeOnlineTrackKey(album)) album = '未知专辑'
  const duration = Math.max(0, Math.round(parseTrackDurationSec(snap) || 0))
  const preferredQuality = opts?.preferredQuality || (opts?.userId ? readUserPlayQuality(opts.userId) : 'original')
  const qMeta = pickOnlineQualityMeta(snap, preferredQuality)
  const suffix = qMeta.suffix || suffixFromOnlineSnap(snap, preferredQuality)
  const source = String(snap?.source || splitOnlineKey(k)?.source || '').trim()
  const rawAlbumId = String(snap?.albumId || snap?.albumMid || snap?.albummid || '').trim()
  const onlineAlbumId = String(snap?.onlineAlbumId || '').trim()
    || (source && rawAlbumId ? onlineAlbumIdOf(source, rawAlbumId) : '')
  const artistId = onlineArtistIdOf(artist)
  return {
    id,
    parent: onlineAlbumId || artistId,
    isDir: false,
    title,
    album,
    artist,
    coverArt: id,
    size: qMeta.size,
    contentType: mimeOfAudioSuffix(suffix),
    suffix,
    duration: duration || undefined,
    bitRate: qMeta.bitRate,
    path: `online/${k}`,
    isVideo: false,
    albumId: onlineAlbumId || undefined,
    artistId,
    type: 'music',
    mediaType: 'song',
  }
}

function searchItemToOnlineSnap(item) {
  if (!item || typeof item !== 'object') return null
  const source = String(item.source || '').trim()
  const songId = String(item.songId || item.id || item.songmid || item.hash || '').trim()
  if (!source || source === 'local' || !songId) return null
  const key = `${source}:${songId}`
  let name = String(item.name || item.title || '').trim()
  if (!name || looksLikeOnlineTrackKey(name) || name === songId || name === key) {
    name = ''
  }
  const types = normalizeOnlineTypes(item)
  return {
    ...item,
    key,
    source,
    songId,
    name,
    title: name || item.title || '',
    singer: item.singer || item.artist || '',
    artist: item.artist || item.singer || '',
    album: item.album || item.albumName || '',
    albumName: item.albumName || item.album || '',
    img: item.img || item.picUrl || '',
    picUrl: item.picUrl || item.img || '',
    types,
  }
}

function parseLrcMetaTags(text) {
  const raw = String(text || '')
  const pick = (tag) => {
    const m = raw.match(new RegExp(`\\[${tag}:([^\\]]*)\\]`, 'i'))
    return String(m?.[1] || '').trim()
  }
  const name = pick('ti')
  const singer = pick('ar')
  const album = pick('al')
  return {
    name: name && !looksLikeOnlineTrackKey(name) ? name : '',
    singer: singer && !looksLikeOnlineTrackKey(singer) ? singer : '',
    album: album && !looksLikeOnlineTrackKey(album) ? album : '',
  }
}

function commitEnrichedSnap(userId, want, source, songId, cur, patch = {}) {
  const next = {
    ...(cur || {}),
    key: want,
    source,
    songId,
    ...patch,
    name: String(patch.name || '').trim() || cur?.name || '',
    title: String(patch.name || patch.title || '').trim() || cur?.title || '',
    singer: String(patch.singer || patch.artist || '').trim() || cur?.singer || cur?.artist || '',
    artist: String(patch.artist || patch.singer || '').trim() || cur?.artist || cur?.singer || '',
    album: String(patch.album || patch.albumName || '').trim() || cur?.album || cur?.albumName || '',
    albumName: String(patch.albumName || patch.album || '').trim() || cur?.albumName || cur?.album || '',
  }
  if (readableSnapTitle(next) || next.singer || next.album) {
    rememberOnlineSnapshot(userId, next)
  }
  return next
}

/**
 * getSong 元数据补全：快照丢了歌名时，按专辑 / 平台详情 / 歌词标签回填
 */
export async function enrichOnlineSongSnapshot(userId, key, snap = null) {
  const want = String(key || '').trim()
  if (!want || !userId) return snap
  if (isUserSourceDisabled(userId)) return snap
  let cur = snap && typeof snap === 'object' ? { ...snap, key: want } : findOnlineSnapshot(userId, want)
  if (readableSnapTitle(cur) && String(cur?.singer || cur?.artist || '').trim()) return cur

  const parsed = splitOnlineKey(want)
  if (!parsed) return cur

  const source = String(cur?.source || parsed.source || '').trim()
  const songId = String(cur?.songId || parsed.songId || '').trim()
  let albumId = String(cur?.albumId || cur?.rawAlbumId || '').trim()

  // 1) 有专辑 id：重拉专辑曲目，按 songId/hash 对齐
  if (source && albumId) {
    try {
      const onlineAlbumId = onlineAlbumIdOf(source, albumId)
      const album = await getOnlineAlbumDetail(userId, onlineAlbumId)
      const hit = (album?.song || []).find((s) => {
        const sk = parseOnlineTrackId(s?.id) || ''
        return sk === want || sk.endsWith(`:${songId}`)
      })
      if (hit?.title && !looksLikeOnlineTrackKey(hit.title)) {
        return commitEnrichedSnap(userId, want, source, songId, cur, {
          name: hit.title,
          singer: hit.artist || '',
          album: hit.album || album?.name || '',
          albumId,
          onlineAlbumId,
          img: hit.coverArt ? '' : (cur?.img || ''),
        })
      }
    } catch (e) {
      console.warn('[subsonic] enrich online song via album', e?.message || e)
    }
  }

  // 2) 酷狗：按 hash 拉官方曲目详情（不依赖专辑 id）
  if (source === 'kg' && songId) {
    try {
      const meta = await kgResolveSongMeta(songId, albumId)
      if (meta?.name) {
        albumId = meta.albumId || albumId
        return commitEnrichedSnap(userId, want, source, songId, cur, {
          name: meta.name,
          singer: meta.singer || '',
          album: meta.album || '',
          albumId,
          img: meta.img || '',
          picUrl: meta.img || '',
          hash: songId,
        })
      }
    } catch (e) {
      console.warn('[subsonic] enrich online song via kg meta', e?.message || e)
    }
  }

  // 3) 按歌 id/hash 走平台搜索补标题
  if (source && songId) {
    try {
      const searched = await searchSourceSongs(source, songId, 8, getStoredActiveSourceIds(userId)).catch(() => null)
      const list = searched?.list || []
      let pick = list.find((row) => {
        const id = String(row?.songId || row?.id || row?.hash || '').trim()
        return id && id.toLowerCase() === songId.toLowerCase()
      })
      if (!pick) {
        pick = list.find((row) => readableSnapTitle(searchItemToOnlineSnap({ ...row, source })))
      }
      const mapped = pick ? searchItemToOnlineSnap({ ...pick, source, albumId: pick.albumId || albumId }) : null
      if (mapped && readableSnapTitle(mapped)) {
        return commitEnrichedSnap(userId, want, source, songId, cur, mapped)
      }
    } catch (e) {
      console.warn('[subsonic] enrich online song via search', e?.message || e)
    }
  }

  // 4) 歌词 [ti]/[ar]/[al] 回填（客户端能出词说明取词接口可用）
  try {
    const musicInfo = buildMusicInfo({
      ...(cur || {}),
      source,
      songId,
      key: want,
      hash: source === 'kg' ? songId : cur?.hash,
    })
    const lrc = await fetchTrackLyric({
      source,
      songId,
      musicInfo,
      userId,
    })
    const meta = parseLrcMetaTags(lrc?.lyric || '')
    if (meta.name || meta.singer || meta.album) {
      return commitEnrichedSnap(userId, want, source, songId, cur, {
        name: meta.name || readableSnapTitle(cur) || '',
        singer: meta.singer || '',
        album: meta.album || '',
        albumId,
      })
    }
  } catch (e) {
    console.warn('[subsonic] enrich online song via lyric', e?.message || e)
  }

  return cur || {
    key: want,
    source,
    songId,
    name: '',
    singer: '',
    album: '',
  }
}

function pickOnlineSearchSources(userId) {
  const sources = getDisplaySources(userId) || {}
  const keys = Object.keys(sources).filter((k) => sources[k]?.searchable !== false)
  const prefer = ['kw', 'wy', 'tx', 'mg', 'kg']
  keys.sort((a, b) => {
    const ia = prefer.indexOf(a)
    const ib = prefer.indexOf(b)
    const sa = ia >= 0 ? ia : prefer.length + keys.indexOf(a)
    const sb = ib >= 0 ? ib : prefer.length + keys.indexOf(b)
    return sa - sb
  })
  return keys.slice(0, 4)
}

function rememberOnlineAlbumSnapshot(userId, snap) {
  const key = String(snap?.key || '').trim()
  if (!userId || !key) return
  pruneOnlineSnapCache()
  const prev = onlineAlbumSnapCache.get(onlineSnapCacheKey(userId, key))?.snap || {}
  onlineAlbumSnapCache.set(onlineSnapCacheKey(userId, key), {
    snap: {
      ...prev,
      ...snap,
      key,
      img: snap?.img || snap?.picUrl || prev.img || prev.picUrl || '',
      picUrl: snap?.picUrl || snap?.img || prev.picUrl || prev.img || '',
    },
    expires: Date.now() + ONLINE_SNAP_TTL_MS,
  })
  while (onlineAlbumSnapCache.size > ONLINE_SNAP_MAX) {
    const first = onlineAlbumSnapCache.keys().next().value
    if (first == null) break
    onlineAlbumSnapCache.delete(first)
  }
}

/** 收藏列表写入内存快照，供 getCoverArt / getAlbum 复用封面 */
export function rememberOnlineAlbumSnapshotFromFav(userId, snap) {
  rememberOnlineAlbumSnapshot(userId, snap)
}

function rememberOnlineArtistSnapshot(userId, snap) {
  const name = String(snap?.name || '').trim()
  if (!userId || !name) return
  pruneOnlineSnapCache()
  const prev = onlineArtistSnapCache.get(onlineSnapCacheKey(userId, name))?.snap || {}
  onlineArtistSnapCache.set(onlineSnapCacheKey(userId, name), {
    snap: {
      ...prev,
      ...snap,
      name,
      img: snap?.img || snap?.picUrl || prev.img || prev.picUrl || '',
      picUrl: snap?.picUrl || snap?.img || prev.picUrl || prev.img || '',
    },
    expires: Date.now() + ONLINE_SNAP_TTL_MS,
  })
  while (onlineArtistSnapCache.size > ONLINE_SNAP_MAX) {
    const first = onlineArtistSnapCache.keys().next().value
    if (first == null) break
    onlineArtistSnapCache.delete(first)
  }
}

export function rememberOnlineArtistSnapshotFromFav(userId, snap) {
  rememberOnlineArtistSnapshot(userId, snap)
}

/** 从用户收藏里找网络专辑封面 URL（Web 存 cover，Subsonic 存 img/picUrl） */
function coverUrlFromFavoriteAlbum(userId, onlineAlbumId) {
  const parsed = parseOnlineAlbumId(onlineAlbumId)
  if (!parsed || !userId) return ''
  const data = getLibraryUserData(userId)
  for (const fav of data.favoriteAlbums || []) {
    const online = resolveFavoriteNetworkAlbum(fav)
    if (!online) continue
    if (online.subsonicId !== onlineAlbumId && online.key !== parsed.key) continue
    return favoriteCoverUrl(fav)
  }
  return ''
}

function coverUrlFromFavoriteArtist(userId, onlineArtistId) {
  const name = parseOnlineArtistId(onlineArtistId)
  if (!name || !userId) return ''
  const data = getLibraryUserData(userId)
  for (const fav of data.favoriteArtists || []) {
    const online = resolveFavoriteNetworkArtist(fav)
    if (!online) continue
    if (online.name !== name && online.subsonicId !== onlineArtistId) continue
    return favoriteCoverUrl(fav)
  }
  return ''
}

export function findOnlineAlbumSnapshot(userId, keyOrId) {
  const parsed = parseOnlineAlbumId(keyOrId)
  const key = parsed?.key || String(keyOrId || '').trim()
  if (!userId || !key) return null
  const hit = onlineAlbumSnapCache.get(onlineSnapCacheKey(userId, key))
  if (!hit) return parsed ? { ...parsed, name: '', artist: '' } : null
  if (hit.expires <= Date.now()) {
    onlineAlbumSnapCache.delete(onlineSnapCacheKey(userId, key))
    return parsed ? { ...parsed, name: '', artist: '' } : null
  }
  return hit.snap && typeof hit.snap === 'object'
    ? { ...hit.snap, key, ...(parsed || {}) }
    : null
}

export function findOnlineArtistSnapshot(userId, idOrName) {
  const name = parseOnlineArtistId(idOrName) || String(idOrName || '').trim()
  if (!userId || !name) return null
  const hit = onlineArtistSnapCache.get(onlineSnapCacheKey(userId, name))
  if (!hit) return { name }
  if (hit.expires <= Date.now()) {
    onlineArtistSnapCache.delete(onlineSnapCacheKey(userId, name))
    return { name }
  }
  return hit.snap && typeof hit.snap === 'object' ? { ...hit.snap, name } : { name }
}

function albumSearchItemToSnap(item) {
  if (!item || typeof item !== 'object') return null
  const source = String(item.source || '').trim()
  const albumId = String(item.id || item.albumId || item.albumMid || item.albummid || '').trim()
  if (!source || !albumId) return null
  const artist = String(item.artist || item.author || item.singer || '未知艺术家').trim() || '未知艺术家'
  const name = String(item.name || item.title || albumId).trim() || albumId
  const key = `${source}:${albumId}`
  return {
    key,
    source,
    albumId,
    name,
    artist,
    img: item.img || item.picUrl || '',
    picUrl: item.picUrl || item.img || '',
    songCount: Number(item.count) || Number(item.songCount) || 0,
    year: item.publishTime ? Number.parseInt(String(item.publishTime).slice(0, 4), 10) || undefined : undefined,
  }
}

export function toOnlineAlbum(snap) {
  if (!snap?.source || !snap?.albumId) return null
  const id = onlineAlbumIdOf(snap.source, snap.albumId)
  if (!id) return null
  const artist = String(snap.artist || '未知艺术家').trim() || '未知艺术家'
  const name = String(snap.name || snap.albumId).trim() || snap.albumId
  return {
    id,
    name,
    artist,
    artistId: onlineArtistIdOf(artist),
    coverArt: id,
    songCount: Number(snap.songCount) || undefined,
    duration: undefined,
    created: undefined,
    year: snap.year || undefined,
  }
}

export function toOnlineArtist(snap) {
  const name = String(snap?.name || '').trim()
  if (!name) return null
  const id = onlineArtistIdOf(name)
  return {
    id,
    name,
    coverArt: id,
    albumCount: Number(snap.albumCount) || 0,
    artistImageUrl: snap.img || snap.picUrl || undefined,
  }
}

function playlistSearchItemToSnap(item, fallbackSource = '') {
  const source = String(item?.source || fallbackSource || '').trim()
  const playlistId = String(item?.id || item?.playlistId || '').trim()
  if (!source || !playlistId) return null
  return {
    key: `${source}:${playlistId}`,
    source,
    playlistId,
    name: String(item?.name || playlistId).trim() || playlistId,
    owner: String(item?.author || item?.owner || '').trim(),
    img: item?.img || item?.picUrl || '',
    picUrl: item?.picUrl || item?.img || '',
    songCount: Number(item?.total) || Number(item?.songCount) || 0,
    playCount: item?.play_count || item?.playCount || '',
    comment: String(item?.desc || item?.comment || '').trim(),
  }
}

function rememberOnlinePlaylistSnapshot(userId, snap) {
  const key = String(snap?.key || '').trim()
  if (!userId || !key) return
  pruneOnlineSnapCache()
  const prev = onlinePlaylistSnapCache.get(onlineSnapCacheKey(userId, key))?.snap || {}
  onlinePlaylistSnapCache.set(onlineSnapCacheKey(userId, key), {
    snap: {
      ...prev,
      ...snap,
      key,
      img: snap?.img || snap?.picUrl || prev.img || prev.picUrl || '',
      picUrl: snap?.picUrl || snap?.img || prev.picUrl || prev.img || '',
    },
    expires: Date.now() + ONLINE_SNAP_TTL_MS,
  })
  while (onlinePlaylistSnapCache.size > ONLINE_SNAP_MAX) {
    const first = onlinePlaylistSnapCache.keys().next().value
    if (first == null) break
    onlinePlaylistSnapCache.delete(first)
  }
}

export function findOnlinePlaylistSnapshot(userId, keyOrId) {
  const parsed = parseOnlinePlaylistId(keyOrId)
  const key = parsed?.key || String(keyOrId || '').trim()
  if (!userId || !key) return null
  const hit = onlinePlaylistSnapCache.get(onlineSnapCacheKey(userId, key))
  if (!hit) return parsed ? { ...parsed, name: '', owner: '' } : null
  if (hit.expires <= Date.now()) {
    onlinePlaylistSnapCache.delete(onlineSnapCacheKey(userId, key))
    return parsed ? { ...parsed, name: '', owner: '' } : null
  }
  return hit.snap && typeof hit.snap === 'object'
    ? { ...hit.snap, key, ...(parsed || {}) }
    : null
}

/** Subsonic Playlist 形状（网络歌单搜索/详情共用） */
export function toOnlinePlaylist(snap, { includeSongs = false, entry = undefined } = {}) {
  if (!snap?.source || !snap?.playlistId) return null
  const id = onlinePlaylistIdOf(snap.source, snap.playlistId)
  if (!id) return null
  const songs = Array.isArray(entry) ? entry : []
  const songCount = includeSongs
    ? songs.length
    : (Number(snap.songCount) || songs.length || 0)
  const duration = includeSongs
    ? (songs.reduce((n, s) => n + (Number(s.duration) || 0), 0) || (songCount > 0 ? songCount * 180 : 0))
    : (songCount > 0 ? songCount * 180 : 0)
  const nowIso = new Date().toISOString()
  return {
    id,
    name: String(snap.name || snap.playlistId).trim() || snap.playlistId,
    comment: String(snap.comment || '').trim(),
    owner: String(snap.owner || '').trim(),
    public: true,
    songCount,
    duration,
    created: nowIso,
    changed: nowIso,
    coverArt: id,
    source: snap.source,
    playCount: snap.playCount || undefined,
    entry: includeSongs ? songs : undefined,
  }
}

async function searchSourcePlaylists(source, q, limit, allowedSourceIds) {
  if (AVAILABLE_SOURCES[source]) {
    return searchPlaylists(q, source, 1, limit)
  }
  if (!hasPluginSource(source, allowedSourceIds)) return { list: [] }
  return searchPluginMedia(source, q, 1, limit, 'sheet', allowedSourceIds)
}

/**
 * 网络歌单搜索（柠檬扩展 searchOnlinePlaylists）
 * 本地自建歌单请继续用标准 getPlaylists / getPlaylist。
 */
export async function searchOnlinePlaylists(userId, query, {
  size = 30,
  offset = 0,
  source = '',
} = {}) {
  const q = String(query || '').trim()
  const limit = Math.min(100, Math.max(1, Number(size) || 30))
  const off = Math.max(0, Math.min(5000, Number(offset) || 0))
  if (!q || !userId || isUserSourceDisabled(userId)) return []

  const allowedSourceIds = getStoredActiveSourceIds(userId)
  const preferSource = String(source || '').trim()
  const sourceKeys = preferSource
    ? (pickOnlineSearchSources(userId).includes(preferSource) || AVAILABLE_SOURCES[preferSource] || hasPluginSource(preferSource, allowedSourceIds)
      ? [preferSource]
      : [])
    : pickOnlineSearchSources(userId)
  if (!sourceKeys.length) return []

  const perSource = Math.min(40, Math.max(limit, 10))
  const settled = await Promise.allSettled(sourceKeys.map((src) => searchOnlineLimiter(async () => {
    try {
      const result = await withTimeout(
        searchSourcePlaylists(src, q, perSource, allowedSourceIds),
        SEARCH_ONLINE_TIMEOUT_MS,
        '网络歌单搜索超时',
      )
      return { source: src, result }
    } catch {
      return { source: src, result: { list: [] } }
    }
  })))

  const seen = new Set()
  const snaps = []
  for (const item of settled) {
    if (item.status !== 'fulfilled') continue
    const src = item.value?.source || ''
    const list = item.value?.result?.list
    if (!Array.isArray(list)) continue
    for (const row of list) {
      const snap = playlistSearchItemToSnap(row, src)
      if (!snap || seen.has(snap.key)) continue
      seen.add(snap.key)
      rememberOnlinePlaylistSnapshot(userId, snap)
      snaps.push(snap)
    }
  }

  return snaps
    .slice(off, off + limit)
    .map((snap) => toOnlinePlaylist(snap))
    .filter(Boolean)
}

async function loadOnlinePlaylistData(userId, source, playlistId) {
  if (isUserSourceDisabled(userId)) return null
  const allowedSourceIds = getStoredActiveSourceIds(userId)
  const cacheKey = buildPlaylistCacheKey(source, playlistId, false)
  return getOrFetchPlaylist(cacheKey, async () => {
    if (AVAILABLE_SOURCES[source]) return fetchPlaylist(source, playlistId)
    return fetchPluginSheet(source, playlistId, allowedSourceIds)
  })
}

/** 网络歌单详情（柠檬扩展 getOnlinePlaylist；标准 getPlaylist 也可传 op-） */
export async function getOnlinePlaylistDetail(userId, onlinePlaylistId) {
  if (isUserSourceDisabled(userId)) return null
  const parsed = parseOnlinePlaylistId(onlinePlaylistId)
  if (!parsed) return null
  const snap = findOnlinePlaylistSnapshot(userId, parsed.key) || {
    ...parsed,
    name: '',
    owner: '',
  }
  let data = null
  try {
    data = await loadOnlinePlaylistData(userId, parsed.source, parsed.playlistId)
  } catch (e) {
    console.warn('[subsonic] online playlist', e?.message || e)
  }
  if (!data || !Array.isArray(data.list)) return null
  const info = data.info || {}
  const name = String(info.name || snap.name || parsed.playlistId).trim() || parsed.playlistId
  const owner = String(info.author || snap.owner || '').trim()
  const img = info.img || snap.img || snap.picUrl || ''
  rememberOnlinePlaylistSnapshot(userId, {
    ...snap,
    ...parsed,
    name,
    owner,
    img,
    picUrl: img,
    songCount: data.list.length,
    comment: String(info.desc || snap.comment || '').trim(),
  })

  const songs = []
  for (const row of data.list) {
    const trackSnap = searchItemToOnlineSnap({
      ...row,
      source: row.source || parsed.source,
      album: row.album || row.albumName || name,
      albumName: row.albumName || row.album || name,
      singer: row.singer || row.artist || owner || '未知艺术家',
    })
    if (!trackSnap) continue
    rememberOnlineSnapshot(userId, trackSnap)
    const child = toChildOnlineSong(trackSnap, trackSnap.key, { userId })
    if (!child) continue
    songs.push({
      ...child,
      parent: onlinePlaylistIdOf(parsed.source, parsed.playlistId),
    })
  }

  return toOnlinePlaylist({
    ...snap,
    ...parsed,
    name,
    owner,
    img,
    picUrl: img,
    songCount: songs.length,
    comment: String(info.desc || snap.comment || '').trim(),
  }, { includeSongs: true, entry: songs })
}

export async function coverArtForOnlinePlaylist(userId, onlinePlaylistId, size = 0) {
  const snap = findOnlinePlaylistSnapshot(userId, onlinePlaylistId)
  let pic = String(snap?.img || snap?.picUrl || '').trim()
  if (pic) {
    const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
    const cacheKey = buildRemoteCoverCacheKey(pic, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return cached
    const body = await fetchPicBuffer(pic, { size: preferSize })
    const hit = asImageResult(body, cacheKey)
    if (hit) return hit
  }
  try {
    const detail = await getOnlinePlaylistDetail(userId, onlinePlaylistId)
    const first = detail?.entry?.[0]
    if (first?.id) return coverArtForOnlineTrack(userId, first.id, size)
  } catch { /* ignore */ }
  return null
}

async function searchSourceSongs(source, q, limit, allowedSourceIds) {
  if (AVAILABLE_SOURCES[source]) {
    return searchMusic(q, source, 1, limit, { allowedSourceIds })
  }
  if (!hasPluginSource(source, allowedSourceIds)) return { list: [] }
  return searchPluginMedia(source, q, 1, limit, 'music', allowedSourceIds)
}

async function searchSourceAlbums(source, q, limit, allowedSourceIds) {
  if (AVAILABLE_SOURCES[source]) {
    return searchAlbums(q, source, 1, limit)
  }
  if (!hasPluginSource(source, allowedSourceIds)) return { list: [] }
  return searchPluginMedia(source, q, 1, limit, 'album', allowedSourceIds)
}

async function searchSourceArtists(source, q, limit, allowedSourceIds) {
  if (AVAILABLE_SOURCES[source]) {
    return searchArtists(q, source, 1, limit)
  }
  if (!hasPluginSource(source, allowedSourceIds)) return { list: [] }
  return searchPluginMedia(source, q, 1, limit, 'artist', allowedSourceIds)
}

function rankOnlineArtists(list, query) {
  const q = String(query || '').trim().toLowerCase()
  return [...list].sort((a, b) => {
    const an = String(a?.name || '').trim().toLowerCase()
    const bn = String(b?.name || '').trim().toLowerCase()
    const ae = an === q ? 0 : 1
    const be = bn === q ? 0 : 1
    if (ae !== be) return ae - be
    const as = an.startsWith(q) ? 0 : 1
    const bs = bn.startsWith(q) ? 0 : 1
    if (as !== bs) return as - bs
    const ac = Number(a?.albumCount) || 0
    const bc = Number(b?.albumCount) || 0
    if (bc !== ac) return bc - ac
    return (Number(b?.songCount) || 0) - (Number(a?.songCount) || 0)
  })
}

/**
 * Subsonic 一次网络检索：歌曲 + 专辑 + 艺人
 * 艺人走各音源 searchArtists（与 Web 搜索一致），不再从专辑/歌曲署名硬拆合奏名
 */
export async function searchOnlineCatalog(userId, query, {
  songLimit = 0,
  albumLimit = 0,
  artistLimit = 0,
} = {}) {
  const q = String(query || '').trim()
  const sLimit = Math.min(100, Math.max(0, Number(songLimit) || 0))
  const aLimit = Math.min(100, Math.max(0, Number(albumLimit) || 0))
  const arLimit = Math.min(100, Math.max(0, Number(artistLimit) || 0))
  if (!q || !userId || isUserSourceDisabled(userId) || (sLimit <= 0 && aLimit <= 0 && arLimit <= 0)) {
    return { song: [], album: [], artist: [] }
  }

  const allowedSourceIds = getStoredActiveSourceIds(userId)
  const sourceKeys = pickOnlineSearchSources(userId)
  if (!sourceKeys.length) return { song: [], album: [], artist: [] }

  const needSongs = sLimit > 0
  const needAlbums = aLimit > 0
  const needArtists = arLimit > 0
  const perSong = Math.min(30, Math.max(sLimit || 10, 10))
  const perAlbum = Math.min(30, Math.max(aLimit || 10, 10))
  const perArtist = Math.min(30, Math.max(arLimit || 10, 10))

  const settled = await Promise.allSettled(sourceKeys.map((source) => searchOnlineLimiter(() => withTimeout(
    (async () => {
      const [songs, albums, artists] = await Promise.all([
        needSongs ? searchSourceSongs(source, q, perSong, allowedSourceIds).catch(() => ({ list: [] })) : { list: [] },
        needAlbums ? searchSourceAlbums(source, q, perAlbum, allowedSourceIds).catch(() => ({ list: [] })) : { list: [] },
        needArtists ? searchSourceArtists(source, q, perArtist, allowedSourceIds).catch(() => ({ list: [] })) : { list: [] },
      ])
      return { source, songs, albums, artists }
    })(),
    SEARCH_ONLINE_TIMEOUT_MS,
    '网络搜索超时',
  ))))

  const songSnaps = []
  const albumSnaps = []
  const artistMap = new Map()
  const seenSong = new Set()
  const seenAlbum = new Set()

  const upsertArtist = (rawName, extra = {}) => {
    const parts = splitArtists(rawName).filter((n) => n && n !== '未知艺术家')
    const names = parts.length ? parts : [String(rawName || '').trim()].filter((n) => n && n !== '未知艺术家')
    for (const n of names) {
      const key = n.toLowerCase()
      const cur = artistMap.get(key) || {
        name: n,
        albumCount: 0,
        songCount: 0,
        img: '',
        picUrl: '',
        fromArtistSearch: false,
      }
      if (extra.fromArtistSearch) {
        cur.fromArtistSearch = true
        const preferred = String(extra.name || '').trim()
        if (preferred) cur.name = preferred
      }
      if (extra.img && !cur.img) cur.img = extra.img
      if (extra.picUrl && !cur.picUrl) cur.picUrl = extra.picUrl
      if (Number(extra.albumCount) > (cur.albumCount || 0)) cur.albumCount = Number(extra.albumCount) || 0
      if (Number(extra.songCount) > (cur.songCount || 0)) cur.songCount = Number(extra.songCount) || 0
      if (extra.bumpAlbum) cur.albumCount = (cur.albumCount || 0) + 1
      artistMap.set(key, cur)
    }
  }

  for (const item of settled) {
    if (item.status !== 'fulfilled') continue
    const songList = item.value?.songs?.list
    if (Array.isArray(songList)) {
      for (const row of songList) {
        const snap = searchItemToOnlineSnap(row)
        if (!snap || seenSong.has(snap.key)) continue
        seenSong.add(snap.key)
        rememberOnlineSnapshot(userId, snap)
        songSnaps.push(snap)
      }
    }
    const albumList = item.value?.albums?.list
    if (Array.isArray(albumList)) {
      for (const row of albumList) {
        const snap = albumSearchItemToSnap({ ...row, source: row.source || item.value.source })
        if (!snap || seenAlbum.has(snap.key)) continue
        seenAlbum.add(snap.key)
        rememberOnlineAlbumSnapshot(userId, snap)
        albumSnaps.push(snap)
      }
    }
    const artistList = item.value?.artists?.list
    if (Array.isArray(artistList)) {
      for (const row of artistList) {
        const name = String(row?.name || '').trim()
        if (!name) continue
        upsertArtist(name, {
          name,
          img: row.img || row.picUrl || '',
          picUrl: row.picUrl || row.img || '',
          albumCount: Number(row.albumCount) || 0,
          songCount: Number(row.songCount) || 0,
          fromArtistSearch: true,
        })
      }
    }
  }

  // 艺人搜索为空时，再从歌曲/专辑署名补齐（已按合奏名拆分，避免「周华健 / 齐豫」整串当艺人）
  if (needArtists && !artistMap.size) {
    for (const snap of songSnaps) {
      upsertArtist(snap.singer || snap.artist, { img: snap.img, picUrl: snap.picUrl })
    }
    for (const snap of albumSnaps) {
      upsertArtist(snap.artist, { img: snap.img, picUrl: snap.picUrl, bumpAlbum: true })
    }
  }

  const artists = []
  for (const snap of rankOnlineArtists([...artistMap.values()], q)) {
    rememberOnlineArtistSnapshot(userId, snap)
    const mapped = toOnlineArtist(snap)
    if (mapped) artists.push(mapped)
  }

  const preferredQuality = readUserPlayQuality(userId)
  return {
    song: songSnaps.slice(0, sLimit).map((snap) => toChildOnlineSong(snap, snap.key, { preferredQuality })).filter(Boolean),
    album: albumSnaps.slice(0, aLimit).map((snap) => toOnlineAlbum(snap)).filter(Boolean),
    artist: artists.slice(0, arLimit),
  }
}

/** @deprecated 使用 searchOnlineCatalog；保留兼容 */
export async function searchOnlineSongs(userId, query, { limit = 20, offset = 0 } = {}) {
  const { song } = await searchOnlineCatalog(userId, query, { songLimit: (Number(limit) || 0) + (Number(offset) || 0) })
  return song.slice(Number(offset) || 0)
}

async function loadOnlineAlbumData(userId, source, albumId) {
  if (isUserSourceDisabled(userId)) return null
  const allowedSourceIds = getStoredActiveSourceIds(userId)
  const cacheKey = buildAlbumCacheKey(source, albumId)
  return getOrFetchAlbum(cacheKey, async () => {
    if (AVAILABLE_SOURCES[source]) return fetchAlbum(source, albumId)
    return fetchPluginAlbum(source, albumId, allowedSourceIds)
  })
}

/** getAlbum / getMusicDirectory：网络专辑详情 */
export async function getOnlineAlbumDetail(userId, onlineAlbumId) {
  if (isUserSourceDisabled(userId)) return null
  const parsed = parseOnlineAlbumId(onlineAlbumId)
  if (!parsed) return null
  const snap = findOnlineAlbumSnapshot(userId, parsed.key) || {
    ...parsed,
    name: '',
    artist: '',
  }
  let data = null
  try {
    data = await loadOnlineAlbumData(userId, parsed.source, parsed.albumId)
  } catch (e) {
    console.warn('[subsonic] online album', e?.message || e)
  }
  const info = data?.info || {}
  const favCover = coverUrlFromFavoriteAlbum(userId, onlineAlbumIdOf(parsed.source, parsed.albumId))
  const artist = String(info.author || snap.artist || '未知艺术家').trim() || '未知艺术家'
  const name = String(info.name || snap.name || parsed.albumId).trim() || parsed.albumId
  // 拉曲失败时仍返回元数据，避免收藏详情标题变成 oa- id、列表全空
  if (!data && (!name || name.startsWith('oa-') || name.startsWith('net:'))) return null
  const img = info.img || snap.img || snap.picUrl || favCover || ''
  rememberOnlineAlbumSnapshot(userId, {
    ...snap,
    ...parsed,
    name,
    artist,
    img,
    picUrl: img,
    songCount: Array.isArray(data?.list) ? data.list.length : snap.songCount,
  })
  rememberOnlineArtistSnapshot(userId, { name: artist, img })

  const songs = []
  for (const row of data?.list || []) {
    const trackSnap = searchItemToOnlineSnap({
      ...row,
      source: row.source || parsed.source,
      album: row.album || name,
      albumName: row.albumName || row.album || name,
      albumId: row.albumId || parsed.albumId,
      singer: row.singer || row.artist || artist,
      onlineAlbumId: onlineAlbumIdOf(parsed.source, parsed.albumId),
    })
    if (!trackSnap) continue
    rememberOnlineSnapshot(userId, trackSnap)
    const child = toChildOnlineSong(trackSnap, trackSnap.key, { userId })
    if (!child) continue
    songs.push({
      ...child,
      parent: onlineAlbumIdOf(parsed.source, parsed.albumId),
      albumId: onlineAlbumIdOf(parsed.source, parsed.albumId),
      artistId: onlineArtistIdOf(child.artist || artist),
      album: name,
      artist: child.artist || artist,
    })
  }

  return {
    id: onlineAlbumIdOf(parsed.source, parsed.albumId),
    name,
    artist,
    artistId: onlineArtistIdOf(artist),
    coverArt: onlineAlbumIdOf(parsed.source, parsed.albumId),
    songCount: songs.length,
    duration: undefined,
    year: snap.year || undefined,
    song: songs,
  }
}

/** getArtist：网络艺人 → 用艺人名搜专辑 */
export async function getOnlineArtistDetail(userId, onlineArtistId) {
  if (isUserSourceDisabled(userId)) return null
  const name = parseOnlineArtistId(onlineArtistId)
  if (!name) return null
  const snap = findOnlineArtistSnapshot(userId, name) || { name }
  let img = String(snap.img || snap.picUrl || '').trim()
  if (!img) {
    try {
      const bio = await lookupArtistBioByName(userId, name)
      img = String(bio?.img || '').trim()
    } catch { /* ignore */ }
  }
  const { album } = await searchOnlineCatalog(userId, name, {
    albumLimit: 40,
    artistLimit: 0,
    songLimit: 0,
  })
  const needle = name.toLowerCase()
  const albums = (album || []).filter((a) => {
    const artist = String(a.artist || '').toLowerCase()
    return !artist || artist.includes(needle) || needle.includes(artist)
  })
  const list = albums.length ? albums : (album || [])
  rememberOnlineArtistSnapshot(userId, {
    ...snap,
    name,
    albumCount: list.length,
    img: img || snap.img || '',
    picUrl: img || snap.picUrl || '',
  })
  const id = onlineArtistIdOf(name)
  return {
    id,
    name,
    coverArt: id,
    albumCount: list.length,
    album: list,
    artistImageUrl: img || undefined,
  }
}

function isAllowedRemoteUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function guessMimeFromUrl(url, fallbackSuffix = 'mp3') {
  const s = String(url || '').toLowerCase()
  if (/\.flac(\?|#|$)/.test(s)) return 'audio/flac'
  if (/\.m4a(\?|#|$)/.test(s) || /\.aac(\?|#|$)/.test(s)) return 'audio/mp4'
  if (/\.ogg(\?|#|$)/.test(s) || /\.opus(\?|#|$)/.test(s)) return 'audio/ogg'
  if (/\.wav(\?|#|$)/.test(s)) return 'audio/wav'
  if (/\.mp3(\?|#|$)/.test(s)) return 'audio/mpeg'
  return mimeOfAudioSuffix(fallbackSuffix)
}

function isNonAudioContentType(contentType) {
  const t = String(contentType || '').toLowerCase()
  if (!t) return false
  if (t.includes('audio/') || t.includes('application/octet-stream') || t.includes('binary')) return false
  if (t.includes('json') || t.includes('html') || t.includes('text/')) return true
  return false
}

async function resolveOnlinePlayUrl(userId, snap, { params = {}, isDownload = false } = {}) {
  const key = String(snap?.key || '').trim()
  const parsed = splitOnlineKey(key)
  const source = String(snap?.source || parsed?.source || '').trim()
  if (!source || source === 'local') {
    const err = new Error('Song not found')
    err.code = 70
    throw err
  }
  if (isUserSourceDisabled(userId)) {
    const err = new Error('管理员已禁用当前账号的在线音源权限')
    err.code = 50
    throw err
  }
  if (!isPlatformEnabled(userId, source)) {
    const err = new Error(`平台「${source}」已关闭`)
    err.code = 50
    throw err
  }
  if (!hasActiveSource(getStoredActiveSourceIds(userId))) {
    const err = new Error('没有激活的音源')
    err.code = 50
    throw err
  }

  const musicInfo = buildMusicInfo({
    ...snap,
    source,
    songId: snap?.songId || parsed?.songId,
    key,
  })
  if (!musicInfo.songId) {
    const err = new Error('Song not found')
    err.code = 70
    throw err
  }

  const userPlayQuality = readUserPlayQuality(userId)
  const qualityLadder = resolveSubsonicOnlineQualityLadder({
    params,
    isDownload,
    userPlayQuality,
    availableTypes: normalizeOnlineTypes(snap),
  })
  const expectedSec = parseTrackDurationSec(snap) || 0
  const allowedSourceIds = getStoredActiveSourceIds(userId)
  const fallbackMode = getSourceFallbackMode(readGlobalSettings())

  let lastError = null
  for (const type of qualityLadder) {
    const cacheKey = buildPlayUrlCacheKey(source, musicInfo.songId, type)
    let resolvedUrl = ''
    const cachedRel = getCachedPlayUrl(cacheKey)
    if (cachedRel) {
      try {
        const q = new URL(cachedRel, 'http://local').searchParams
        const u = q.get('url')
        if (u && isAllowedRemoteUrl(u)) resolvedUrl = u
      } catch { /* re-fetch */ }
    }

    if (!resolvedUrl) {
      try {
        const wrapped = await playUrlLimiter(() => getOrFetchPlayUrl(cacheKey, async () => {
          const result = await withTimeout(
            requestSourceWithMeta(source, 'musicUrl', {
              type,
              quality: type,
              musicInfo,
            }, {
              fallbackMode,
              allowedSourceIds,
              userId,
            }),
            PLAY_URL_TIMEOUT_MS,
            '获取播放链接超时',
          )
          const url = extractMusicUrl(result.data)
          if (!url) throw new Error('获取播放链接失败')
          return `/api/play/proxy?url=${encodeURIComponent(url)}&source=${encodeURIComponent(source)}&ck=${encodeURIComponent(cacheKey)}`
        }))
        const q = new URL(wrapped, 'http://local').searchParams
        const u = q.get('url')
        if (u && isAllowedRemoteUrl(u)) resolvedUrl = u
      } catch (e) {
        lastError = e
        continue
      }
    }

    if (!resolvedUrl) continue

    // 下载场景：落盘前校验是否为短试听/推广口播片段，拦截后清缓存并尝试下一档音质
    if (isDownload) {
      try {
        const actualSec = await probeRemoteAudioDurationSeconds(resolvedUrl, { source, quality: type })
        const previewErr = assertNotPreviewClip(actualSec, expectedSec, { forDownload: true })
        if (previewErr) {
          clearCachedPlayUrl(cacheKey)
          lastError = previewErr
          continue
        }
      } catch { /* 探测异常时不阻断正常下载 */ }
    }

    return { url: resolvedUrl, source, cacheKey, quality: type }
  }

  if (lastError) throw lastError
  const err = new Error('获取播放链接失败')
  err.code = 0
  throw err
}

/** Subsonic stream/download：按网络曲 id 及请求音质阶梯取链并反向代理 */
export async function streamOnlineTrack(req, res, onlineId, { params = {}, isDownload = false } = {}) {
  const key = parseOnlineTrackId(onlineId)
  if (!key) {
    return { ok: false, code: 70, message: 'Song not found' }
  }
  const snap = findOnlineSnapshotForStream(req.user.id, key)
  if (!snap) {
    return { ok: false, code: 70, message: 'Song not found' }
  }

  let resolved
  try {
    resolved = await resolveOnlinePlayUrl(req.user.id, snap, { params, isDownload })
  } catch (e) {
    return {
      ok: false,
      code: Number(e?.code) || 0,
      message: e?.message || 'Stream failed',
    }
  }

  const { url, source, cacheKey, quality } = resolved
  const headers = buildMusicCdnHeaders(source, req.headers.range ? { Range: req.headers.range } : {})
  const upstream = needle.get(url, {
    follow_max: 5,
    headers,
    parse_response: false,
    open_timeout: 15000,
    response_timeout: 30000,
    read_timeout: 0,
  })

  let aborted = false
  const abortUpstream = () => {
    if (aborted) return
    aborted = true
    try { upstream.request?.abort?.() } catch {}
  }
  req.on('close', abortUpstream)
  res.on('close', abortUpstream)

  const fail = (status, message) => {
    if (cacheKey) clearCachedPlayUrl(cacheKey)
    if (!res.headersSent) {
      // Subsonic 客户端更认 XML/JSON 错误体；此处已进入流式，尽量简单
      res.status(status).type('text/plain').send(message)
    }
    abortUpstream()
  }

  upstream.on('header', (statusCode, respHeaders) => {
    if (aborted) return
    if (statusCode >= 400) {
      fail(statusCode, '远程音频不可用')
      return
    }
    const rawMime = respHeaders['content-type']?.split(';')[0]?.trim() || ''
    if (isNonAudioContentType(rawMime)) {
      fail(502, '远程音频返回了非音频内容')
      return
    }
    const fallbackSuffix = suffixFromQuality(quality)
    const mime = (rawMime && rawMime !== 'application/octet-stream')
      ? rawMime
      : guessMimeFromUrl(url, fallbackSuffix)
    res.setHeader('Content-Type', mime || 'audio/mpeg')
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'private, no-cache')
    if (respHeaders['content-length']) res.setHeader('Content-Length', respHeaders['content-length'])
    if (statusCode === 206 && respHeaders['content-range']) {
      res.status(206)
      res.setHeader('Content-Range', respHeaders['content-range'])
    }
    if (req.method === 'HEAD') {
      if (!res.headersSent) res.status(statusCode >= 200 && statusCode < 400 ? statusCode : 200)
      res.end()
      abortUpstream()
    }
  })

  upstream.on('err', () => {
    if (cacheKey) clearCachedPlayUrl(cacheKey)
    if (!res.headersSent && !aborted) res.status(502).type('text/plain').send('音频流传输失败')
    abortUpstream()
  })

  if (req.method !== 'HEAD') upstream.pipe(res)
  return { ok: true }
}

function asImageResult(buf, cacheKey) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null
  const mime = detectImageMime(buf) || 'image/jpeg'
  if (cacheKey) setCachedCover(cacheKey, buf, mime)
  return { buffer: buf, mime }
}

/** Subsonic getCoverArt：网络曲封面（快照 URL → 平台推导 → 音源/搜索补全） */
export async function coverArtForOnlineTrack(userId, onlineId, size = 0) {
  const key = parseOnlineTrackId(onlineId)
  if (!key) return null
  const snap = findOnlineSnapshot(userId, key) || { key }
  const parsed = splitOnlineKey(key)
  const musicInfo = buildMusicInfo({
    ...snap,
    source: snap.source || parsed?.source || '',
    songId: snap.songId || parsed?.songId,
    key,
  })

  const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
  const pic = resolveCoverUrl(musicInfo)
  if (pic) {
    const cacheKey = buildRemoteCoverCacheKey(pic, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return cached
    const body = await fetchPicBuffer(pic, { size: preferSize })
    const hit = asImageResult(body, cacheKey)
    if (hit) return hit
  }

  try {
    const body = await fetchTrackCover({
      source: musicInfo.source,
      musicInfo,
      asBuffer: true,
      userId,
    })
    const cacheKey = buildRemoteCoverCacheKey(`online:${key}`, preferSize)
    const hit = asImageResult(body, cacheKey)
    if (hit) return hit
  } catch (e) {
    console.warn('[subsonic] online cover', e?.message || e)
  }
  return null
}

export async function coverArtForOnlineAlbum(userId, onlineAlbumId, size = 0) {
  const snap = findOnlineAlbumSnapshot(userId, onlineAlbumId)
  let pic = String(snap?.img || snap?.picUrl || '').trim()
  if (!pic) {
    pic = coverUrlFromFavoriteAlbum(userId, onlineAlbumId)
    if (pic) {
      const parsed = parseOnlineAlbumId(onlineAlbumId)
      rememberOnlineAlbumSnapshot(userId, {
        ...(snap || {}),
        ...(parsed || {}),
        key: parsed?.key || snap?.key,
        img: pic,
        picUrl: pic,
      })
    }
  }
  if (pic) {
    const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
    const cacheKey = buildRemoteCoverCacheKey(pic, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return cached
    const body = await fetchPicBuffer(pic, { size: preferSize })
    const hit = asImageResult(body, cacheKey)
    if (hit) return hit
  }
  try {
    const detail = await getOnlineAlbumDetail(userId, onlineAlbumId)
    const first = detail?.song?.[0]
    if (first?.id) return coverArtForOnlineTrack(userId, first.id, size)
  } catch { /* ignore */ }
  return null
}

/** 把头像 URL 写回收藏（不抬 revision，避免刷屏同步），下次直接命中 */
function persistFavoriteArtistCoverUrl(userId, artistName, coverUrl) {
  const name = String(artistName || '').trim()
  const pic = String(coverUrl || '').trim()
  if (!userId || !name || !pic) return
  try {
    const data = getLibraryUserData(userId)
    let changed = false
    const favoriteArtists = (data.favoriteArtists || []).map((a) => {
      if (!artistFavoritesOverlap(a, { name })) return a
      if (favoriteCoverUrl(a)) return a
      changed = true
      return { ...a, cover: pic, img: pic, picUrl: pic }
    })
    if (!changed) return
    setLibraryUserData(userId, { favoriteArtists })
  } catch (e) {
    console.warn('[subsonic] persist artist cover', e?.message || e)
  }
}

function storeArtistCoverCache(artistKey, cover) {
  if (!artistKey || !cover?.buffer?.length) return cover
  setCachedCover(artistKey, cover.buffer, cover.mime || 'image/jpeg', ARTIST_COVER_TTL_MS)
  return cover
}

export async function coverArtForOnlineArtist(userId, onlineArtistId, size = 0) {
  const name = parseOnlineArtistId(onlineArtistId) || String(onlineArtistId || '').trim()
  const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
  const artistKey = name
    ? buildArtistCoverCacheKey(name, preferSize)
    : buildArtistCoverCacheKey(onlineArtistId, preferSize)

  // 1) 稳定磁盘缓存：不依赖内存快照 / CDN URL 是否还在
  const stableHit = getCachedCover(artistKey)
  if (stableHit?.buffer?.length) return stableHit

  const snap = findOnlineArtistSnapshot(userId, onlineArtistId)
  let pic = String(snap?.img || snap?.picUrl || '').trim()
  if (!pic) {
    pic = coverUrlFromFavoriteArtist(userId, onlineArtistId)
    if (pic) {
      rememberOnlineArtistSnapshot(userId, {
        ...(snap || {}),
        name: name || snap?.name,
        img: pic,
        picUrl: pic,
      })
    }
  }
  // 收藏/快照无头像时，按艺人名走与 Web 相同的歌手搜索补全
  if (!pic && name) {
    try {
      const bio = await lookupArtistBioByName(userId, name)
      pic = String(bio?.img || '').trim()
      if (pic) {
        rememberOnlineArtistSnapshot(userId, {
          ...(snap || {}),
          name: bio?.name || name,
          img: pic,
          picUrl: pic,
          albumCount: Number(snap?.albumCount) || 0,
        })
        persistFavoriteArtistCoverUrl(userId, name, pic)
      }
    } catch (e) {
      console.warn('[subsonic] artist cover bio', e?.message || e)
    }
  }
  if (pic) {
    const cacheKey = buildRemoteCoverCacheKey(pic, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return storeArtistCoverCache(artistKey, cached)
    const body = await fetchPicBuffer(pic, { size: preferSize })
    const hit = asImageResult(body, cacheKey)
    if (hit) {
      persistFavoriteArtistCoverUrl(userId, name, pic)
      return storeArtistCoverCache(artistKey, hit)
    }
  }
  try {
    const detail = await getOnlineArtistDetail(userId, onlineArtistId)
    if (detail?.artistImageUrl) {
      const pic2 = String(detail.artistImageUrl).trim()
      const cacheKey = buildRemoteCoverCacheKey(pic2, preferSize)
      const cached = getCachedCover(cacheKey)
      if (cached?.buffer?.length) return storeArtistCoverCache(artistKey, cached)
      const body = await fetchPicBuffer(pic2, { size: preferSize })
      const hit = asImageResult(body, cacheKey)
      if (hit) {
        persistFavoriteArtistCoverUrl(userId, name, pic2)
        return storeArtistCoverCache(artistKey, hit)
      }
    }
    const firstAlbumId = detail?.album?.[0]?.id
    if (firstAlbumId) {
      const albumCover = await coverArtForOnlineAlbum(userId, firstAlbumId, size)
      if (albumCover?.buffer?.length) return storeArtistCoverCache(artistKey, albumCover)
    }
  } catch { /* ignore */ }
  return null
}

/** OpenSubsonic getLyricsBySongId / 旧版 getLyrics：网络曲歌词 */
export async function lyricsForOnlineTrack(userId, onlineId) {
  const key = parseOnlineTrackId(onlineId)
  if (!key) return null
  const snap = findOnlineSnapshot(userId, key) || { key }
  const parsed = splitOnlineKey(key)
  const source = String(snap.source || parsed?.source || '').trim()
  const artist = String(snap.singer || snap.artist || '').trim()
  const title = String(snap.name || snap.title || '').trim()
  const musicInfo = buildMusicInfo({
    ...snap,
    source,
    songId: snap.songId || parsed?.songId,
    key,
  })

  let text = normalizeLyricText(snap.lyric || '')
  if (!text) {
    try {
      const lrc = await fetchTrackLyric({
        source,
        songId: musicInfo.songId,
        musicInfo,
        userId,
      })
      text = normalizeLyricText(lrc?.lyric || '')
    } catch (e) {
      console.warn('[subsonic] online lyric', e?.message || e)
    }
  }

  if (!text) {
    return {
      plain: { artist, title, value: '' },
      structuredLyrics: [],
    }
  }

  const { synced, lines } = lyricTextToLines(text)
  return {
    plain: { artist, title, value: text },
    structuredLyrics: [{
      displayArtist: artist,
      displayTitle: title,
      lang: 'xxx',
      offset: 0,
      synced,
      line: lines,
    }],
  }
}

function extractTagCoverPath(url) {
  const raw = String(url || '')
  const m = raw.match(/[?&]path=([^&]+)/i)
  if (!m) return ''
  try {
    return decodeURIComponent(m[1].replace(/\+/g, '%20'))
  } catch {
    return m[1]
  }
}

async function coverFromRemoteOrPath(pic, size = 0) {
  const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
  const raw = String(pic || '').trim()
  if (!raw) return null

  if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) {
    const url = raw.startsWith('//') ? `https:${raw}` : raw
    const cacheKey = buildRemoteCoverCacheKey(url, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return cached
    const body = await fetchPicBuffer(url, { size: preferSize })
    return asImageResult(body, cacheKey)
  }

  const fromApi = extractTagCoverPath(raw)
  const filePath = fromApi || ((raw.includes('/') || raw.includes('\\') || /^[A-Za-z]:/.test(raw)) ? raw : '')
  if (!filePath) return null
  try {
    if (!fs.existsSync(filePath)) return null
    const cover = await readEmbeddedCover(filePath)
    if (!cover?.buffer?.length) return null
    return { buffer: cover.buffer, mime: cover.mime || detectImageMime(cover.buffer) || 'image/jpeg' }
  } catch {
    return null
  }
}

async function coverFromTrackKey(userId, key, snap, size = 0) {
  const k = String(key || '').trim()
  if (!k) return null

  if (k.startsWith('local:')) {
    const track = lookupLibraryTrackByPath(k.slice(6), null)
    if (track?.filePath) {
      try {
        const cover = await readEmbeddedCover(track.filePath)
        if (cover?.buffer?.length) {
          return { buffer: cover.buffer, mime: cover.mime || detectImageMime(cover.buffer) || 'image/jpeg' }
        }
      } catch { /* ignore */ }
    }
  } else {
    const onlineId = onlineTrackIdOf(k)
    if (onlineId) {
      const hit = await coverArtForOnlineTrack(userId, onlineId, size)
      if (hit?.buffer?.length) return hit
    }
  }

  const pic = resolveCoverUrl(snap || {}) || String(snap?.picUrl || snap?.img || '').trim()
  if (pic) return coverFromRemoteOrPath(pic, size)
  return null
}

/**
 * Subsonic getCoverArt：歌单封面
 * 优先自定义 coverUrl，否则取歌单内第一首可解析封面的曲目。
 */
export async function coverArtForPlaylist(userId, playlistSubsonicId, size = 0) {
  const id = parsePlaylistId(playlistSubsonicId)
  if (!id) return null
  const data = getLibraryUserData(userId)

  if (id === 'favorites') {
    for (const fav of data.favorites || []) {
      const hit = await coverFromTrackKey(userId, fav?.key || '', fav, size)
      if (hit?.buffer?.length) return hit
    }
    return null
  }

  const pl = (data.playlists || []).find((p) => String(p.id) === String(id))
  if (!pl) return null

  const coverUrl = String(pl.coverUrl || '').trim()
  if (coverUrl && (pl.coverMode === 'custom' || /^https?:\/\//i.test(coverUrl) || coverUrl.startsWith('//'))) {
    const hit = await coverFromRemoteOrPath(coverUrl, size)
    if (hit?.buffer?.length) return hit
  }

  const snaps = pl.trackSnapshots && typeof pl.trackSnapshots === 'object' ? pl.trackSnapshots : {}
  for (const key of pl.trackKeys || []) {
    const hit = await coverFromTrackKey(userId, key, snaps[key], size)
    if (hit?.buffer?.length) return hit
  }
  for (const item of pl.tracks || []) {
    const tid = String(item?.trackId || item?.id || '').trim()
    if (!tid || tid.includes(':')) continue
    try {
      const local = getTrackById(tid, null)
      if (local?.filePath) {
        const cover = await readEmbeddedCover(local.filePath)
        if (cover?.buffer?.length) {
          return { buffer: cover.buffer, mime: cover.mime || detectImageMime(cover.buffer) || 'image/jpeg' }
        }
      }
    } catch { /* ignore */ }
  }

  if (coverUrl) {
    const hit = await coverFromRemoteOrPath(coverUrl, size)
    if (hit?.buffer?.length) return hit
  }
  return null
}
