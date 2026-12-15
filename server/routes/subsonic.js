import { Router } from 'express'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { authenticateSubsonic, decodeSubsonicPassword } from '../utils/subsonicAuth.js'
import { assertFfmpegFeatureReady } from '../utils/apePlay.js'
import {
  SUBSONIC_API_VERSION,
  SUBSONIC_OPEN_EXTENSIONS,
  sendSubsonicError,
  sendSubsonicBinaryError,
  sendSubsonicOk,
} from '../utils/subsonicResponse.js'
import {
  albumInfoFor,
  artistInfoFor,
  coverPathForId,
  getAlbumDetail,
  getArtistDetail,
  getSongDetail,
  indexesForUser,
  listAlbums,
  listGenres,
  listMusicFolders,
  randomSongs,
  songsByGenre,
  recentSongs,
  recentArtists,
  mostPlayedSongs,
  mostPlayedAlbums,
  mostPlayedArtists,
  resolveFolder,
  searchLibrary,
  similarSongs,
  sonicSimilarTracks,
  findSonicPath,
  starredArtistsFromUser,
  starredDateForAlbum,
  starredDateForArtist,
  toChildSong,
  topSongs,
  newestSongs,
  dailyMixSongs,
  userMusicDirs,
  withUserRatings,
} from '../utils/subsonicCatalog.js'
import {
  findLibraryTrackByIdentity,
  getTrackById,
  lookupLibraryTrackByPath,
} from '../utils/libraryCache.js'
import { getMusicPathsForUser, isAllowedMediaPath, mapToContainerPath } from '../utils/filePaths.js'
import { parseByteRange } from '../utils/range.js'
import { detectImageMime } from '../utils/fetchPic.js'
import { ensureSubsonicCoverJpeg } from '../utils/subsonicCoverJpeg.js'
import {
  buildLocalCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from '../utils/coverCache.js'
import { readEmbeddedCover } from '../meta.js'
import {
  getLibraryUserData,
  setItemRating,
  setLibraryUserData,
  MAX_USER_DATA_REVISION,
} from '../utils/libraryUserData.js'
import { notifyLibraryUserDataChanged } from '../utils/libraryNotify.js'
import { ensureDlnaPlayMp3 } from '../utils/dlnaTranscode.js'
import { m4aNeedsBrowserTranscode } from '../utils/audioFormat.js'
import { getLibraryScanStatus, startLibraryScanJob } from '../utils/libraryScanJob.js'
import {
  artistFavoriteIdentityKeys,
  artistFavoritesOverlap,
  artistIdOf,
  favoriteCoverUrl,
  onlineArtistIdOf,
  onlineTrackIdOf,
  parseAlbumId,
  parseAnyArtistName,
  parseArtistId,
  parseOnlineAlbumId,
  parseOnlineArtistId,
  parseOnlineTrackId,
  parsePlaylistId,
  playlistIdOf,
  resolveFavoriteNetworkAlbum,
  resolveFavoriteNetworkArtist,
  trackIdOf,
} from '../utils/subsonicIds.js'
import {
  coverArtForOnlineAlbum,
  coverArtForOnlineArtist,
  coverArtForOnlinePlaylist,
  coverArtForOnlineTrack,
  coverArtForPlaylist,
  enrichOnlineSongSnapshot,
  findOnlineAlbumSnapshot,
  findOnlineSnapshot,
  getOnlineAlbumDetail,
  getOnlineArtistDetail,
  getOnlinePlaylistDetail,
  isOnlineAlbumId,
  isOnlineArtistId,
  isOnlinePlaylistId,
  isOnlineTrackId,
  lyricsForOnlineTrack,
  rememberOnlineArtistSnapshotFromFav,
  searchOnlineCatalog,
  searchOnlinePlaylists,
  streamOnlineTrack,
  toChildOnlineSong,
} from '../utils/subsonicOnline.js'
import {
  coverArtForOnlineMv,
  getOnlineMvDetail,
  isOnlineMvId,
  isMvPluginReady,
  listOnlineMvs,
  searchOnlineMvs,
  streamOnlineMv,
} from '../utils/subsonicMv.js'
import {
  coverArtForPodcast,
  createBookmark,
  createPodcastChannel,
  deleteBookmark,
  deletePodcastChannel,
  getPodcastChannel,
  getPodcastEpisodeChild,
  isPodcastChannelId,
  isPodcastEpisodeId,
  listBookmarks,
  listNewestPodcastEpisodes,
  listPodcastChannels,
  refreshPodcastChannels,
  streamPodcastEpisode,
} from '../utils/subsonicPodcast.js'
import {
  coverArtForInternetRadio,
  createInternetRadioStation,
  deleteInternetRadioStation,
  getPublicRadioStations,
  isInternetRadioId,
  isPublicRadioId,
  listInternetRadioStations,
  searchPublicRadioStations,
  streamInternetRadio,
  updateInternetRadioStation,
} from '../utils/subsonicRadio.js'
import { findLyricsByArtistTitle, lyricsListForSongId } from '../utils/subsonicLyrics.js'
import { fetchTrackLyric } from '../utils/trackMeta.js'
import { lookupArtistBioByName } from '../utils/artistBio.js'
import {
  artistAvatarByName,
  artistInfoByName,
  coverArtByMeta,
  lyricsByMeta,
} from '../utils/subsonicMediaHelpers.js'
import { normalizeLyricText } from '../utils/lyric.js'
import { recordSubsonicClient } from '../utils/featureUsage.js'
import { getAppVersion } from '../utils/version.js'
import {
  resolveAvatarImageForUser,
  readPlatformLogo,
  buildAvatarEtag,
} from '../utils/userAvatar.js'
import {
  createUser,
  deleteUser,
  deleteUserSessions,
  findUserByUsername,
  listUsers,
  updateUserByAdmin,
  updateUserPassword,
} from '../utils/auth.js'
import { getUnionActiveSourceIds, isUserSourceDisabled } from '../utils/activeSources.js'
import { syncSourceSandboxes } from '../utils/sourcePolicySync.js'
import { hasCapability } from '../plugin/capabilityRegistry.js'
import { isDownloadAllowedForUser } from '../utils/downloadPermission.js'
import { queryMoodCatalog, queryMoodSongsPage } from '../utils/moodCatalog.js'
import {
  addChatMessage,
  buildSubsonicUserPayload,
  clearPlayQueueState,
  createShareForUser,
  deleteShareForUser,
  getSubsonicRoles,
  jukeboxControl,
  listChatMessages,
  listNowPlayingEntries,
  listSharesForUser,
  paramList,
  parseBoolParam,
  playQueueToResponse,
  reportNowPlaying,
  resolveChildById,
  savePlayQueueState,
  setSubsonicRoles,
  touchNowPlaying,
  updateShareForUser,
} from '../utils/subsonicExtras.js'

export const subsonicRouter = Router()

function mergeParams(req) {
  return { ...req.query, ...req.body }
}

/** 箭头等客户端用 Authorization: Bearer <apiKey> 挂自定义封面/头像；query 无 apiKey 时从 Header 补齐 */
function apiKeyFromAuthorizationHeader(req) {
  const header = String(req?.headers?.authorization || '').trim()
  if (!header) return ''
  const m = header.match(/^Bearer\s+(\S+)/i)
  return m ? String(m[1] || '').trim() : ''
}

function actionName(req) {
  const raw = String(req.params.action || '').replace(/\.view$/i, '')
  return raw
}

function requireAuth(req, res) {
  const params = mergeParams(req)
  if (!String(params.apiKey || '').trim()) {
    const bearer = apiKeyFromAuthorizationHeader(req)
    if (bearer) {
      // 已有密码/token 时不把 Bearer 当成 apiKey，避免与 u+p / u+t+s 冲突成 43
      const hasPasswordOrToken =
        (params.p != null && String(params.p) !== '')
        || String(params.t || '').trim()
        || (params.s != null && String(params.s) !== '')
      if (!hasPasswordOrToken) params.apiKey = bearer
    }
  }
  req.subsonicFormat = String(params.f || 'xml').toLowerCase()
  if (!params.v) {
    sendSubsonicError(res, req, 10, 'Required parameter is missing: v')
    return null
  }
  if (!params.c) {
    sendSubsonicError(res, req, 10, 'Required parameter is missing: c')
    return null
  }
  const auth = authenticateSubsonic(params)
  if (!auth.ok) {
    sendSubsonicError(res, req, auth.code, auth.message)
    return null
  }
  req.user = auth.user
  req.authUser = auth.authUser
  try {
    recordSubsonicClient(auth.user?.id)
  } catch {
    // 统计失败不影响业务
  }
  return auth
}

function pipeLocalFile(res, filePath, { start = 0, end } = {}) {
  const options = end != null
    ? { start, end, highWaterMark: 256 * 1024 }
    : { highWaterMark: 256 * 1024 }
  const stream = fs.createReadStream(filePath, options)
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end()
    else try { res.destroy() } catch {}
  })
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  stream.pipe(res)
}

/** 难播格式或客户端要求降码率时转 MP3 */
const SUBSONIC_FORCE_TRANSCODE_EXTS = new Set(['.ape', '.dsf', '.dff', '.wv', '.tak'])
const SUBSONIC_OPTIONAL_TRANSCODE_EXTS = new Set([
  '.flac', '.wav', '.aiff', '.aif', '.ape', '.dsf', '.dff', '.wv', '.tak',
])

function shouldTranscodeLocal(ext, params = {}, filePath = '') {
  const format = String(params.format || '').toLowerCase()
  const maxBitRate = Number(params.maxBitRate) || 0
  if (SUBSONIC_FORCE_TRANSCODE_EXTS.has(ext)) return true
  // ALAC / 杜比 M4A：多数客户端与浏览器无法直出
  if (filePath && m4aNeedsBrowserTranscode(filePath)) return true
  if (format === 'mp3' || format === 'raw') return format === 'mp3'
  if (maxBitRate > 0 && maxBitRate < 500 && SUBSONIC_OPTIONAL_TRANSCODE_EXTS.has(ext)) return true
  return false
}

function encodeTranscodeParams(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

function decodeTranscodeParams(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  for (const enc of ['base64url', 'base64']) {
    try {
      const parsed = JSON.parse(Buffer.from(text, enc).toString('utf8'))
      if (parsed && typeof parsed === 'object') return parsed
    } catch { /* try next */ }
  }
  return null
}

function readClientInfoBody(req) {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  // JSON POST：整段 body 即 ClientInfo
  if (body.directPlayProfiles || body.transcodingProfiles || body.codecProfiles || body.platform) {
    return body
  }
  if (typeof body.clientInfo === 'string') {
    try {
      return JSON.parse(body.clientInfo) || {}
    } catch {
      return {}
    }
  }
  if (body.clientInfo && typeof body.clientInfo === 'object') return body.clientInfo
  return {}
}

function profileAllowsCodec(profiles, { container, codec }) {
  const list = Array.isArray(profiles) ? profiles : []
  const wantC = String(container || '').toLowerCase()
  const wantA = String(codec || '').toLowerCase()
  for (const p of list) {
    const containers = (p.containers || (p.container ? [p.container] : [])).map((x) => String(x).toLowerCase())
    const codecs = (p.audioCodecs || (p.audioCodec ? [p.audioCodec] : [])).map((x) => String(x).toLowerCase())
    const containerOk = !wantC || !containers.length || containers.includes(wantC)
    const codecOk = !wantA || !codecs.length || codecs.includes(wantA)
    if (containerOk && codecOk) return true
  }
  return false
}

function sourceStreamMeta(filePath, ext) {
  const suffix = String(ext || path.extname(filePath || '') || '').replace(/^\./, '').toLowerCase()
  const codecMap = {
    mp3: 'mp3', flac: 'flac', m4a: 'aac', aac: 'aac', ogg: 'vorbis', opus: 'opus',
    wav: 'pcm', aiff: 'pcm', aif: 'pcm', ape: 'ape', dsf: 'dsd', dff: 'dsd', wv: 'wavpack', tak: 'tak',
  }
  const container = suffix === 'm4a' ? 'mp4' : (suffix || 'bin')
  return {
    protocol: 'http',
    container,
    codec: codecMap[suffix] || suffix || 'unknown',
    audioChannels: 2,
    audioBitrate: 0,
    audioProfile: '',
    audioSamplerate: 44100,
    audioBitdepth: suffix === 'flac' || suffix === 'wav' ? 24 : 16,
  }
}

/** OpenSubsonic getTranscodeDecision：按 ClientInfo 决定直出 / 转 MP3 */
function buildTranscodeDecision({ mediaId, mediaType, filePath, clientInfo = {} }) {
  const ext = path.extname(filePath || '').toLowerCase()
  const source = sourceStreamMeta(filePath, ext)
  const needsForced = shouldTranscodeLocal(ext, {}, filePath)
  const canDirect = !needsForced && (
    !clientInfo.directPlayProfiles?.length
      || profileAllowsCodec(clientInfo.directPlayProfiles, { container: source.container, codec: source.codec })
  )
  const wantMp3 = profileAllowsCodec(clientInfo.transcodingProfiles, { container: 'mp3', codec: 'mp3' })
    || !clientInfo.transcodingProfiles?.length
  const maxBr = Number(clientInfo.maxTranscodingAudioBitrate) || Number(clientInfo.maxAudioBitrate) || 192000
  const bitrate = Math.max(64000, Math.min(320000, maxBr > 1000 ? maxBr : maxBr * 1000))
  const canTranscode = Boolean(wantMp3)
  const reasons = []
  if (!canDirect) {
    if (needsForced) reasons.push('AudioCodecNotSupported')
    else reasons.push('ContainerNotSupported')
  }
  const params = encodeTranscodeParams({
    v: 1,
    id: String(mediaId || ''),
    type: String(mediaType || 'song'),
    fmt: 'mp3',
    br: Math.round(bitrate / 1000),
  })
  return {
    canDirectPlay: Boolean(canDirect),
    canTranscode: canTranscode && !canDirect,
    transcodeReason: canDirect ? [] : reasons,
    errorReason: !canDirect && !canTranscode ? 'NoCompatibleTranscodingProfile' : '',
    transcodeParams: !canDirect && canTranscode ? params : '',
    sourceStream: source,
    transcodeStream: (!canDirect && canTranscode)
      ? {
          protocol: 'http',
          container: 'mp3',
          codec: 'mp3',
          audioChannels: 2,
          audioBitrate: Math.round(bitrate),
          audioProfile: '',
          audioSamplerate: 44100,
          audioBitdepth: 16,
        }
      : undefined,
  }
}

async function pipeLiveMp3Transcode(res, filePath, { timeOffset = 0, bitrateKbps = 192 } = {}) {
  const ffmpeg = await assertFfmpegFeatureReady('Subsonic 转码流')
  const resolved = path.resolve(filePath)
  const br = Math.max(64, Math.min(320, Number(bitrateKbps) || 192))
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-fflags', '+genpts', '-err_detect', 'ignore_err',
  ]
  const offset = Math.max(0, Number(timeOffset) || 0)
  if (offset > 0) args.push('-ss', String(offset))
  args.push(
    '-i', resolved, '-vn', '-ac', '2', '-ar', '44100',
    '-b:a', `${br}k`, '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1',
  )
  const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  res.setHeader('Content-Type', 'audio/mpeg')
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Accept-Ranges', 'none')
  const fail = () => {
    if (!res.headersSent) res.status(500).end()
    else try { res.destroy() } catch {}
  }
  child.on('error', fail)
  child.stderr?.on('data', () => {})
  res.on('close', () => {
    try { if (!child.killed) child.kill('SIGKILL') } catch {}
  })
  child.stdout.pipe(res)
  return undefined
}

async function streamLocalFile(req, res, filePath, { forceTranscode = false, timeOffset = 0, bitrateKbps } = {}) {
  const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
  let exists = fs.existsSync(resolved) ? resolved : path.resolve(filePath)
  if (!fs.existsSync(exists)) {
    return sendSubsonicError(res, req, 70, 'File not found')
  }
  const params = mergeParams(req)
  const ext = path.extname(exists).toLowerCase()
  const forceM4a = m4aNeedsBrowserTranscode(exists)
  const offset = Math.max(0, Number(timeOffset ?? params.timeOffset) || 0)
  const needTc = forceTranscode || shouldTranscodeLocal(ext, params, exists)
  // OpenSubsonic transcodeOffset：转码时从 timeOffset 秒起播
  if (needTc && offset > 0) {
    try {
      return await pipeLiveMp3Transcode(res, exists, {
        timeOffset: offset,
        bitrateKbps: bitrateKbps || Number(params.maxBitRate) || 192,
      })
    } catch (e) {
      console.warn('[subsonic] live transcode', e?.message || e)
      return sendSubsonicError(res, req, 0, e?.message || 'Transcode failed')
    }
  }
  if (needTc) {
    try {
      exists = await ensureDlnaPlayMp3(exists)
    } catch (e) {
      console.warn('[subsonic] transcode', e?.message || e)
      if (forceTranscode || SUBSONIC_FORCE_TRANSCODE_EXTS.has(ext) || forceM4a) {
        return sendSubsonicError(res, req, 0, e?.message || 'Transcode failed')
      }
    }
  }
  const outExt = path.extname(exists).toLowerCase()
  const mimeMap = {
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.wav': 'audio/wav',
  }
  const mime = mimeMap[outExt] || 'application/octet-stream'
  const stat = fs.statSync(exists)
  const total = stat.size
  const range = req.headers.range
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Type', mime)
  res.setHeader('Cache-Control', 'private, max-age=3600')
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', total)
    return res.status(200).end()
  }
  if (range) {
    const parsed = parseByteRange(range, total)
    if (!parsed) {
      res.setHeader('Content-Range', `bytes */${total}`)
      return res.status(416).end()
    }
    const { start, end } = parsed
    res.status(206)
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
    res.setHeader('Content-Length', end - start + 1)
    return pipeLocalFile(res, exists, { start, end })
  }
  res.setHeader('Content-Length', total)
  return pipeLocalFile(res, exists)
}

/** Subsonic 写库后通知 Web（WS library:user-data-changed） */
function bumpAndNotifyUserData(userId, patch, baseRevision = 0) {
  const base = Number(baseRevision) || 0
  // 与网页端 bumpLocalRevision() 对齐使用毫秒时间戳下界，防止旧浏览器页签的 localRev 长期高于 Subsonic 的 +1 版本号
  const revision = Math.min(Math.max(Date.now(), base + 1), MAX_USER_DATA_REVISION)
  setLibraryUserData(userId, { ...patch, revision }, { origin: 'subsonic' })
  notifyLibraryUserDataChanged(userId, { revision })
  return revision
}

function onlineKeyToLemonEntry(userId, key, subsonicId = '') {
  const k = String(key || '').trim()
  if (!k) return null
  const snap = findOnlineSnapshot(userId, k) || { key: k }
  const id = String(subsonicId || '').trim() || onlineTrackIdOf(k) || k
  const snapshot = {
    ...snap,
    key: k,
    id,
    trackId: id,
    name: snap.name || snap.title || '',
    title: snap.title || snap.name || '',
    singer: snap.singer || snap.artist || '',
    artist: snap.artist || snap.singer || '',
    album: snap.album || snap.albumName || '',
    source: snap.source || k.split(':')[0] || 'online',
    picUrl: snap.picUrl || snap.img || '',
    img: snap.img || snap.picUrl || '',
  }
  return { key: k, snapshot, track: { trackId: id, id, key: k } }
}

/** Subsonic songId → Web 歌单 trackKey + snapshot（两端共用） */
function songIdToLemonEntry(userId, songId) {
  const id = String(songId || '').trim()
  if (!id) return null
  const dirs = userMusicDirs(userId)

  if (isOnlineTrackId(id)) {
    return onlineKeyToLemonEntry(userId, parseOnlineTrackId(id), id)
  }
  // 已是 Web 在线 key（wy:… / qq:…），无 ol- 前缀
  if (!id.startsWith('local:') && id.includes(':')) {
    return onlineKeyToLemonEntry(userId, id)
  }

  const track = resolveLocalTrack(dirs, id)
  const trackId = track ? trackIdOf(track) : id
  const filePath = track?.filePath || ''
  const key = filePath ? `local:${filePath}` : (id.startsWith('local:') ? id : `local:${trackId}`)
  const snapshot = {
    trackId,
    id: trackId,
    name: track?.title || '',
    title: track?.title || '',
    singer: track?.artist || '',
    artist: track?.artist || '',
    album: track?.album || '',
    localPath: filePath || (key.startsWith('local:') ? key.slice(6) : ''),
    key,
    source: 'local',
    picUrl: track?.picUrl || track?.cover || '',
    img: track?.picUrl || track?.cover || '',
  }
  return { key, snapshot, track: { trackId, id: trackId, key } }
}

/** 把 Subsonic tracks[] 迁到 Web 用的 trackKeys + trackSnapshots，并回填 tracks */
function ensurePlaylistTrackKeys(userId, pl) {
  const next = { ...pl }
  const keys = Array.isArray(next.trackKeys) ? [...next.trackKeys] : []
  const snaps = {
    ...(next.trackSnapshots && typeof next.trackSnapshots === 'object' ? next.trackSnapshots : {}),
  }
  const seen = new Set(keys)

  for (const item of next.tracks || next.songs || []) {
    const rawId = String(item?.key || item?.trackId || item?.id || '').trim()
    if (!rawId) continue
    let entry = null
    if (item?.key && typeof item === 'object') {
      const key = String(item.key).trim()
      if (key && !seen.has(key)) {
        entry = {
          key,
          snapshot: { ...item, key },
          track: { trackId: item.trackId || item.id || key, id: item.trackId || item.id || key, key },
        }
      }
    }
    if (!entry) entry = songIdToLemonEntry(userId, rawId)
    if (!entry || seen.has(entry.key)) continue
    seen.add(entry.key)
    keys.push(entry.key)
    snaps[entry.key] = { ...(snaps[entry.key] || {}), ...entry.snapshot, key: entry.key }
  }

  const tracks = keys.map((key) => {
    const snap = snaps[key] || { key }
    return {
      trackId: snap.trackId || snap.id || key,
      id: snap.trackId || snap.id || key,
      key,
    }
  })

  next.trackKeys = keys
  next.trackSnapshots = snaps
  next.tracks = tracks
  return next
}

function addSongsToPlaylist(userId, pl, songIds = []) {
  let next = ensurePlaylistTrackKeys(userId, pl)
  const keys = [...next.trackKeys]
  const snaps = { ...next.trackSnapshots }
  const seen = new Set(keys)
  for (const songId of songIds) {
    const entry = songIdToLemonEntry(userId, songId)
    if (!entry || seen.has(entry.key)) continue
    seen.add(entry.key)
    keys.push(entry.key)
    snaps[entry.key] = entry.snapshot
  }
  next = {
    ...next,
    trackKeys: keys,
    trackSnapshots: snaps,
    tracks: keys.map((key) => {
      const snap = snaps[key] || { key }
      return { trackId: snap.trackId || snap.id || key, id: snap.trackId || snap.id || key, key }
    }),
  }
  return next
}

function removePlaylistSongIndexes(userId, pl, indexes = []) {
  const next = ensurePlaylistTrackKeys(userId, pl)
  const remove = new Set(indexes)
  if (!remove.size) return next
  const keys = next.trackKeys.filter((_, i) => !remove.has(i))
  const snaps = { ...next.trackSnapshots }
  for (const k of next.trackKeys) {
    if (!keys.includes(k)) delete snaps[k]
  }
  return {
    ...next,
    trackKeys: keys,
    trackSnapshots: snaps,
    tracks: keys.map((key) => {
      const snap = snaps[key] || { key }
      return { trackId: snap.trackId || snap.id || key, id: snap.trackId || snap.id || key, key }
    }),
  }
}

/** Lemon 歌单/收藏用 trackKeys（local:路径）与快照；Subsonic 写入用 tracks.trackId。统一解析。 */
function resolveLocalTrack(dirs, ref) {
  if (ref == null || ref === '') return null

  const tryById = (id) => {
    const tid = String(id || '').trim()
    if (!tid || tid.includes(':') || tid.startsWith('local')) return null
    // 目录映射不一致时放宽，避免点进歌单全空
    return getTrackById(tid, dirs) || getTrackById(tid, null)
  }

  const tryByPath = (filePath) => {
    const raw = String(filePath || '').trim()
    if (!raw) return null
    return lookupLibraryTrackByPath(raw, dirs)
  }

  const tryByIdentity = (obj) => {
    if (!obj || typeof obj !== 'object') return null
    const title = obj.name || obj.title || ''
    const artist = obj.singer || obj.artist || ''
    if (!title) return null
    return findLibraryTrackByIdentity({ title, artist }, dirs)
  }

  if (typeof ref === 'string') {
    const s = ref.trim()
    if (!s) return null
    const byId = tryById(s)
    if (byId) return byId
    if (s.startsWith('local:')) return tryByPath(s.slice(6))
    if (s.includes('/') || s.includes('\\') || /^[A-Za-z]:/.test(s)) return tryByPath(s)
    return null
  }

  if (typeof ref !== 'object') return null

  const byTrackId = tryById(ref.trackId)
  if (byTrackId) return byTrackId

  const key = String(ref.key || '').trim()
  if (key.startsWith('local:')) {
    const byKey = tryByPath(key.slice(6))
    if (byKey) return byKey
  }

  const byPath = tryByPath(ref.localPath || ref.filePath)
  if (byPath) return byPath

  const byMetaId = tryById(ref.id) || tryById(ref.songId)
  if (byMetaId) return byMetaId

  // 在线 key（wy:/qq: 等）：用快照歌名歌手对齐本地库
  if (key && !key.startsWith('local:')) {
    const byOnline = tryByIdentity(ref)
    if (byOnline) return byOnline
  }
  return tryByIdentity(ref)
}

function playlistItemCount(playlist) {
  if (!playlist) return 0
  const keys = Array.isArray(playlist.trackKeys) ? playlist.trackKeys.length : 0
  const tracks = Array.isArray(playlist.tracks) ? playlist.tracks.length : 0
  const songs = Array.isArray(playlist.songs) ? playlist.songs.length : 0
  return Math.max(keys, tracks, songs)
}

function pushChildSong(songs, seen, child) {
  if (!child?.id || seen.has(child.id)) return
  seen.add(child.id)
  songs.push(child)
}

function pushLocalOrOnline(songs, seen, dirs, ref, keyHint = '', userId = '') {
  const local = resolveLocalTrack(dirs, ref)
  if (local) {
    pushChildSong(songs, seen, toChildSong(local))
    return
  }
  const key = String(keyHint || ref?.key || (typeof ref === 'string' ? ref : '') || '').trim()
  if (!key || key.startsWith('local:')) return
  const snap = (ref && typeof ref === 'object') ? ref : { key }
  pushChildSong(songs, seen, toChildOnlineSong({ ...snap, key }, key, { userId }))
}

function playlistSongs(userId, playlist) {
  const dirs = userMusicDirs(userId)
  const songs = []
  const seen = new Set()
  const snaps = playlist?.trackSnapshots && typeof playlist.trackSnapshots === 'object'
    ? playlist.trackSnapshots
    : {}
  for (const key of playlist?.trackKeys || []) {
    const snap = snaps[key]
    pushLocalOrOnline(songs, seen, dirs, snap ? { ...snap, key } : key, key, userId)
  }
  for (const item of playlist?.tracks || playlist?.songs || []) {
    pushLocalOrOnline(songs, seen, dirs, item, item?.key || '', userId)
  }
  return songs
}

function favoriteSongs(userId, favorites = []) {
  const dirs = userMusicDirs(userId)
  const songs = []
  const seen = new Set()
  for (const fav of favorites) {
    pushLocalOrOnline(songs, seen, dirs, fav, fav?.key || '', userId)
  }
  return songs
}

function isoOrNow(value) {
  if (value == null || value === '') return new Date().toISOString()
  const d = new Date(value)
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString()
}

function estimatePlaylistDuration(playlist, songCount = 0) {
  const snaps = playlist?.trackSnapshots && typeof playlist.trackSnapshots === 'object'
    ? playlist.trackSnapshots
    : {}
  let sum = 0
  let hit = 0
  for (const key of playlist?.trackKeys || []) {
    const d = Number(snaps[key]?.duration || snaps[key]?.interval || 0)
    if (d > 0) {
      sum += d
      hit += 1
    }
  }
  for (const item of playlist?.tracks || playlist?.songs || []) {
    const d = Number(item?.duration || item?.interval || 0)
    if (d > 0) {
      sum += d
      hit += 1
    }
  }
  if (sum > 0) return Math.round(sum)
  // 音流把 duration=0 的歌单当成空壳，列表封面也不请求
  return songCount > 0 ? songCount * 180 : 0
}

function toSubsonicPlaylist(userId, pl, { includeSongs = false, owner = '' } = {}) {
  const songs = includeSongs ? playlistSongs(userId, pl) : []
  const songCount = includeSongs ? songs.length : playlistItemCount(pl)
  const duration = includeSongs
    ? songs.reduce((n, s) => n + (Number(s.duration) || 0), 0) || (songCount > 0 ? songCount * 180 : 0)
    : estimatePlaylistDuration(pl, songCount)
  const plId = playlistIdOf(pl.id)
  return {
    id: plId,
    name: pl.name || '未命名歌单',
    comment: pl.comment || '',
    owner: owner || '',
    public: false,
    songCount,
    duration,
    created: isoOrNow(pl.createdAt),
    changed: isoOrNow(pl.updatedAt || pl.createdAt),
    // 客户端用 getCoverArt(id=歌单id) 拉封面；列表不展开歌曲时也必须带上
    coverArt: plId,
    entry: includeSongs ? songs : undefined,
  }
}

function denySubsonicCapability(res, req, capabilityId, message) {
  return sendSubsonicError(res, req, 50, message || `Plugin capability disabled: ${capabilityId}`)
}

function requireSubsonicCapability(req, res, capabilityId, message) {
  if (hasCapability(capabilityId)) return true
  denySubsonicCapability(res, req, capabilityId, message)
  return false
}

const handlers = {
  ping(req, res) {
    return sendSubsonicOk(res, req, {})
  },

  getLicense(req, res) {
    return sendSubsonicOk(res, req, {
      license: {
        valid: true,
        email: 'lemon@local',
        licenseExpires: '2099-12-31T23:59:59Z',
      },
    })
  },

  getOpenSubsonicExtensions(req, res) {
    // JSON 为数组；XML 由构建器展开为重复的 <openSubsonicExtensions name="…">（与 Navidrome 一致）
    return sendSubsonicOk(res, req, {
      openSubsonicExtensions: SUBSONIC_OPEN_EXTENSIONS.map((ext) => ({
        name: ext.name,
        versions: ext.versions,
      })),
    })
  },

  getMusicFolders(req, res) {
    const folders = [...listMusicFolders(req.user.id)]
    return sendSubsonicOk(res, req, {
      musicFolders: {
        musicFolder: folders,
      },
    })
  },

  getIndexes(req, res) {
    const params = mergeParams(req)
    const indexes = indexesForUser(req.user.id, { musicFolderId: params.musicFolderId })
    return sendSubsonicOk(res, req, {
      indexes: {
        lastModified: indexes.lastModified,
        ignoredArticles: indexes.ignoredArticles,
        index: indexes.index,
      },
    })
  },

  getArtists(req, res) {
    const params = mergeParams(req)
    const indexes = indexesForUser(req.user.id, { musicFolderId: params.musicFolderId })
    return sendSubsonicOk(res, req, {
      artists: {
        ignoredArticles: indexes.ignoredArticles,
        index: indexes.index,
      },
    })
  },

  async getArtist(req, res) {
    const id = String(mergeParams(req).id || '')
    const starred = starredDateForArtist(req.user.id, id)
    // oar- / ar-：本地有同名歌手时返回本地专辑，但保留请求 id，方便客户端按原 id unstar
    const byName = parseAnyArtistName(id)
    if (byName) {
      const localByName = getArtistDetail(req.user.id, artistIdOf(byName))
      if (localByName && (Number(localByName.albumCount) > 0 || localByName.album?.length)) {
        const keepId = isOnlineArtistId(id) || id.startsWith('ar-')
        const rated = withUserRatings(req.user.id, [{
          ...localByName,
          id: keepId ? id : localByName.id,
          coverArt: keepId ? id : localByName.coverArt,
          starred,
        }])[0]
        return sendSubsonicOk(res, req, {
          artist: {
            ...rated,
            album: withUserRatings(req.user.id, localByName.album || []),
          },
        })
      }
    }
    let onlineArtistId = isOnlineArtistId(id) ? id : ''
    if (!onlineArtistId) {
      const favHit = (getLibraryUserData(req.user.id).favoriteArtists || [])
        .find((a) => artistFavoritesOverlap(a, id) || String(a?.id || '') === id)
      const resolved = favHit ? resolveFavoriteNetworkArtist(favHit) : null
      if (resolved?.subsonicId) onlineArtistId = resolved.subsonicId
    }
    if (onlineArtistId) {
      const artist = await getOnlineArtistDetail(req.user.id, onlineArtistId)
      if (!artist) return sendSubsonicError(res, req, 70, 'Artist not found')
      return sendSubsonicOk(res, req, {
        artist: { ...artist, id: onlineArtistId, coverArt: onlineArtistId, starred },
      })
    }
    const artist = getArtistDetail(req.user.id, id.startsWith('ar-') ? id : artistIdOf(byName || id))
    if (!artist) return sendSubsonicError(res, req, 70, 'Artist not found')
    const rated = withUserRatings(req.user.id, [{ ...artist, starred }])[0]
    return sendSubsonicOk(res, req, {
      artist: {
        ...rated,
        album: withUserRatings(req.user.id, artist.album || []),
      },
    })
  },

  async getAlbum(req, res) {
    const id = String(mergeParams(req).id || '')
    // 兼容 Web 收藏 net:… 被客户端直接请求（正常 getStarred 已转 oa-）
    let onlineAlbumId = isOnlineAlbumId(id) ? id : ''
    if (!onlineAlbumId) {
      const favHit = (getLibraryUserData(req.user.id).favoriteAlbums || [])
        .find((a) => String(a?.id || '') === id || resolveFavoriteNetworkAlbum(a)?.subsonicId === id)
      const resolved = favHit ? resolveFavoriteNetworkAlbum(favHit) : resolveFavoriteNetworkAlbum({ id })
      if (resolved?.subsonicId) onlineAlbumId = resolved.subsonicId
    }
    if (onlineAlbumId) {
      let album = null
      try {
        album = await getOnlineAlbumDetail(req.user.id, onlineAlbumId)
      } catch (e) {
        console.warn('[subsonic] getAlbum online', e?.message || e)
      }
      if (!album) {
        // 收藏列表点进时音源可能暂时失败：用快照/收藏元数据兜底，避免空白页
        const snap = findOnlineAlbumSnapshot(req.user.id, onlineAlbumId)
        const fav = (getLibraryUserData(req.user.id).favoriteAlbums || [])
          .find((a) => {
            const online = resolveFavoriteNetworkAlbum(a)
            return String(a.id) === onlineAlbumId
              || String(a.id) === id
              || online?.subsonicId === onlineAlbumId
          })
        const parsed = parseOnlineAlbumId(onlineAlbumId)
        const name = String(snap?.name || fav?.name || '').trim()
        const artist = String(snap?.artist || fav?.artist || '未知艺术家').trim() || '未知艺术家'
        if (parsed && name && !name.startsWith('oa-') && !name.startsWith('net:')) {
          album = {
            id: onlineAlbumId,
            name,
            artist,
            artistId: snap?.artistId,
            coverArt: onlineAlbumId,
            songCount: Number(snap?.songCount || fav?.trackCount) || 0,
            song: [],
          }
        }
      }
      if (!album) return sendSubsonicError(res, req, 70, 'Album not found')
      const starred = starredDateForAlbum(req.user.id, onlineAlbumId) || starredDateForAlbum(req.user.id, id)
      return sendSubsonicOk(res, req, { album: { ...album, starred } })
    }
    const album = getAlbumDetail(req.user.id, id)
    if (!album) return sendSubsonicError(res, req, 70, 'Album not found')
    const starred = starredDateForAlbum(req.user.id, id)
    const rated = withUserRatings(req.user.id, [{ ...album, starred }])[0]
    return sendSubsonicOk(res, req, {
      album: {
        ...rated,
        song: withUserRatings(req.user.id, album.song || []),
      },
    })
  },

  async getSong(req, res) {
    const id = String(mergeParams(req).id || '')
    if (isPodcastEpisodeId(id)) {
      const song = getPodcastEpisodeChild(req.user.id, id)
      if (!song) return sendSubsonicError(res, req, 70, 'Song not found')
      return sendSubsonicOk(res, req, { song })
    }
    if (isOnlineTrackId(id)) {
      const key = parseOnlineTrackId(id)
      if (!key) return sendSubsonicError(res, req, 70, 'Song not found')
      let snap = findOnlineSnapshot(req.user.id, key)
      // 播放后客户端会再拉 getSong；快照丢了时补全，避免标题变成 kg:hash
      try {
        snap = await enrichOnlineSongSnapshot(req.user.id, key, snap)
      } catch (e) {
        console.warn('[subsonic] enrich getSong', e?.message || e)
      }
      const song = toChildOnlineSong(snap || { key }, key, { userId: req.user.id })
      if (!song) return sendSubsonicError(res, req, 70, 'Song not found')
      return sendSubsonicOk(res, req, { song: withUserRatings(req.user.id, [song])[0] })
    }
    const song = getSongDetail(req.user.id, id)
    if (!song) return sendSubsonicError(res, req, 70, 'Song not found')
    return sendSubsonicOk(res, req, { song: withUserRatings(req.user.id, [song])[0] })
  },

  /** 旧版 search（1.4 前）：匹配结果扁平为 match[] */
  search(req, res) {
    const params = mergeParams(req)
    const parts = [params.any, params.artist, params.album, params.title]
      .map((x) => String(x || '').trim())
      .filter(Boolean)
    const query = parts.join(' ') || String(params.query || params.q || '').trim()
    const count = Math.min(500, Math.max(1, Number(params.count) || 20))
    const offset = Math.max(0, Number(params.offset) || 0)
    const result = searchLibrary(req.user.id, {
      query: query || '*',
      artistCount: 0,
      albumCount: 0,
      songCount: count,
      songOffset: offset,
      musicFolderId: params.musicFolderId,
    })
    const match = result.song || []
    return sendSubsonicOk(res, req, {
      searchResult: {
        offset,
        totalHits: match.length + offset,
        match,
      },
    })
  },

  getAlbumList(req, res) {
    return handlers.getAlbumList2(req, res, 'albumList')
  },

  getAlbumList2(req, res, rootKey = 'albumList2') {
    const params = mergeParams(req)
    const type = String(params.type || 'newest')
    const size = Math.min(500, Math.max(1, Number(params.size) || 20))
    const offset = Math.max(0, Number(params.offset) || 0)
    const albums = listAlbums(req.user.id, {
      type,
      size,
      offset,
      fromYear: params.fromYear,
      toYear: params.toYear,
      genre: params.genre,
    })
    return sendSubsonicOk(res, req, {
      [rootKey]: { album: albums },
    })
  },

  async getMusicDirectory(req, res) {
    const id = String(mergeParams(req).id || '')
    if (id.startsWith('fo-')) {
      const folder = resolveFolder(req.user.id, id)
      if (!folder) return sendSubsonicError(res, req, 70, 'Directory not found')
      const indexes = indexesForUser(req.user.id, { musicFolderId: id })
      const children = indexes.index.flatMap((idx) => (idx.artist || []).map((a) => ({
        id: a.id,
        parent: id,
        isDir: true,
        title: a.name,
        artist: a.name,
        coverArt: a.coverArt,
        mediaType: 'artist',
      })))
      return sendSubsonicOk(res, req, {
        directory: {
          id,
          name: folder.name,
          child: children,
        },
      })
    }
    {
      const byName = parseAnyArtistName(id)
      if (byName) {
        const localByName = getArtistDetail(req.user.id, artistIdOf(byName))
        if (localByName?.id) {
          return sendSubsonicOk(res, req, {
            directory: {
              id: localByName.id,
              name: localByName.name,
              child: (localByName.album || []).map((a) => ({
                id: a.id,
                parent: localByName.id,
                isDir: true,
                title: a.name,
                album: a.name,
                artist: a.artist,
                coverArt: a.coverArt,
                mediaType: 'album',
              })),
            },
          })
        }
      }
      let artistId = isOnlineArtistId(id) || id.startsWith('ar-') ? id : ''
      if (!artistId) {
        const favHit = (getLibraryUserData(req.user.id).favoriteArtists || [])
          .find((a) => artistFavoritesOverlap(a, id) || String(a?.id || '') === id)
        const resolved = favHit ? resolveFavoriteNetworkArtist(favHit) : null
        if (resolved?.subsonicId) artistId = resolved.subsonicId
      }
      if (isOnlineArtistId(artistId) || String(artistId).startsWith('ar-')) {
        const artist = isOnlineArtistId(artistId)
          ? await getOnlineArtistDetail(req.user.id, artistId)
          : getArtistDetail(req.user.id, artistId)
        if (!artist) return sendSubsonicError(res, req, 70, 'Directory not found')
        return sendSubsonicOk(res, req, {
          directory: {
            id: artistId,
            name: artist.name,
            child: (artist.album || []).map((a) => ({
              id: a.id,
              parent: artistId,
              isDir: true,
              title: a.name,
              album: a.name,
              artist: a.artist,
              coverArt: a.coverArt,
              mediaType: 'album',
            })),
          },
        })
      }
    }
    {
      let albumId = isOnlineAlbumId(id) || id.startsWith('al-') ? id : ''
      if (!albumId) {
        const favHit = (getLibraryUserData(req.user.id).favoriteAlbums || [])
          .find((a) => String(a?.id || '') === id)
        const resolved = favHit ? resolveFavoriteNetworkAlbum(favHit) : resolveFavoriteNetworkAlbum({ id })
        if (resolved?.subsonicId) albumId = resolved.subsonicId
      }
      if (isOnlineAlbumId(albumId) || String(albumId).startsWith('al-')) {
        const album = isOnlineAlbumId(albumId)
          ? await getOnlineAlbumDetail(req.user.id, albumId)
          : getAlbumDetail(req.user.id, albumId)
        if (!album) return sendSubsonicError(res, req, 70, 'Directory not found')
        return sendSubsonicOk(res, req, {
          directory: {
            id: albumId,
            parent: album.artistId,
            name: album.name,
            child: album.song || [],
          },
        })
      }
    }
    // treat as song parent album fallback
    const song = getSongDetail(req.user.id, id)
    if (song?.albumId) {
      const album = getAlbumDetail(req.user.id, song.albumId)
      if (album) {
        return sendSubsonicOk(res, req, {
          directory: {
            id: album.id,
            parent: album.artistId,
            name: album.name,
            child: album.song || [],
          },
        })
      }
    }
    return sendSubsonicError(res, req, 70, 'Directory not found')
  },

  search2(req, res) {
    return handlers.search3(req, res, 'searchResult2')
  },

  async search3(req, res, rootKey = 'searchResult3') {
    const params = mergeParams(req)
    const query = params.query ?? params.q ?? ''
    const songCount = params.songCount != null ? Number(params.songCount) : 20
    const albumCount = params.albumCount != null ? Number(params.albumCount) : 20
    const artistCount = params.artistCount != null ? Number(params.artistCount) : 20
    const songOffset = Number(params.songOffset) || 0
    // OpenSubsonic：空 query 须返回全库，客户端用此实现「全部歌曲」/离线同步（仅本地）
    const result = searchLibrary(req.user.id, {
      query,
      artistCount,
      albumCount,
      songCount,
      artistOffset: Number(params.artistOffset) || 0,
      albumOffset: Number(params.albumOffset) || 0,
      songOffset,
      musicFolderId: params.musicFolderId,
    })

    const q = String(query ?? '').trim()
    const hasKeyword = q && q !== '*' && q !== '%' && q !== '""' && q !== "''"
    if (hasKeyword && (songCount > 0 || albumCount > 0 || artistCount > 0)) {
      const mergeBucket = (localList, onlineList, total, { byName = false, preferOnline = false } = {}) => {
        const local = Array.isArray(localList) ? localList : []
        const online = Array.isArray(onlineList) ? onlineList : []
        if (total <= 0) return []
        const onlineBudget = local.length >= total
          ? Math.ceil(total / 2)
          : Math.max(total - local.length, Math.min(8, total))
        const localKeep = Math.max(0, total - Math.min(total, onlineBudget))
        const merged = []
        const seenId = new Set()
        const seenName = new Set()
        const push = (item) => {
          if (!item?.id || seenId.has(item.id)) return false
          const nameKey = byName ? String(item.name || '').trim().toLowerCase() : ''
          if (byName && nameKey && seenName.has(nameKey)) return false
          seenId.add(item.id)
          if (nameKey) seenName.add(nameKey)
          merged.push(item)
          return true
        }
        const localExact = []
        const localRest = []
        if (byName) {
          const qLower = q.toLowerCase()
          for (const item of local) {
            if (String(item?.name || '').trim().toLowerCase() === qLower) localExact.push(item)
            else localRest.push(item)
          }
        } else {
          localRest.push(...local)
        }
        // 艺人：精确本地命中 → 网络艺人搜索 → 其余本地
        if (preferOnline) {
          for (const item of localExact) {
            if (merged.length >= total) break
            push(item)
          }
          for (const item of online) {
            if (merged.length >= total) break
            push(item)
          }
          for (const item of localRest) {
            if (merged.length >= total) break
            push(item)
          }
          return merged
        }
        for (const item of localExact.concat(localRest.slice(0, localKeep))) {
          if (merged.length >= total) break
          push(item)
        }
        for (const item of online) {
          if (merged.length >= total) break
          push(item)
        }
        if (merged.length < total) {
          for (const item of localRest.slice(localKeep)) {
            if (merged.length >= total) break
            push(item)
          }
        }
        return merged
      }

      let online = { song: [], album: [], artist: [] }
      try {
        const localSongs = Array.isArray(result.song) ? result.song : []
        const localAlbums = Array.isArray(result.album) ? result.album : []
        const localArtists = Array.isArray(result.artist) ? result.artist : []
        const songBudget = localSongs.length >= songCount
          ? Math.ceil(songCount / 2)
          : Math.max(songCount - localSongs.length, Math.min(8, songCount || 0))
        const albumBudget = localAlbums.length >= albumCount
          ? Math.ceil(albumCount / 2)
          : Math.max(albumCount - localAlbums.length, Math.min(8, albumCount || 0))
        // 艺人优先留网络 searchArtists 配额，避免本地合奏/模糊命中占满
        const artistBudget = Math.max(
          Math.min(artistCount, Math.max(8, Math.ceil(artistCount * 0.7))),
          localArtists.length >= artistCount
            ? Math.ceil(artistCount / 2)
            : Math.max(artistCount - localArtists.length, Math.min(8, artistCount || 0)),
        )
        online = await searchOnlineCatalog(req.user.id, q, {
          songLimit: Math.min(songCount, songBudget),
          albumLimit: Math.min(albumCount, albumBudget),
          artistLimit: Math.min(artistCount, artistBudget),
        })
      } catch (e) {
        console.warn('[subsonic] online search', e?.message || e)
      }
      result.song = mergeBucket(result.song, online.song, songCount)
      result.album = mergeBucket(result.album, online.album, albumCount)
      result.artist = mergeBucket(result.artist, online.artist, artistCount, {
        byName: true,
        preferOnline: true,
      })
    }

    result.song = withUserRatings(req.user.id, result.song || [])
    result.album = withUserRatings(req.user.id, result.album || [])
    result.artist = withUserRatings(req.user.id, result.artist || [])
    return sendSubsonicOk(res, req, {
      [rootKey]: result,
    })
  },

  getRandomSongs(req, res) {
    const params = mergeParams(req)
    const songs = randomSongs(req.user.id, {
      size: params.size,
      genre: params.genre,
      fromYear: params.fromYear,
      toYear: params.toYear,
    })
    return sendSubsonicOk(res, req, {
      randomSongs: { song: songs },
    })
  },

  async stream(req, res, opts = {}) {
    const params = mergeParams(req)
    const id = String(params.id || '')
    if (isPodcastEpisodeId(id)) {
      const result = await streamPodcastEpisode(req, res, id)
      if (result?.ok) return undefined
      return sendSubsonicError(res, req, result?.code || 70, result?.message || 'Song not found')
    }
    if (isInternetRadioId(id) || isPublicRadioId(id)) {
      const result = await streamInternetRadio(req, res, id)
      if (result?.ok) return undefined
      return sendSubsonicError(res, req, result?.code || 70, result?.message || 'Station not found')
    }
    if (isOnlineTrackId(id)) {
      const result = await streamOnlineTrack(req, res, id, {
        params,
        isDownload: Boolean(opts?.isDownload),
      })
      if (result?.ok) return undefined
      return sendSubsonicError(res, req, result?.code || 70, result?.message || 'Song not found')
    }
    if (isOnlineMvId(id)) {
      const result = await streamOnlineMv(req, res, id)
      if (result?.ok) return undefined
      return sendSubsonicError(res, req, result?.code || 70, result?.message || 'Video not found')
    }
    const track = getTrackById(id, userMusicDirs(req.user.id)) || getTrackById(id, null)
    if (!track?.filePath) return sendSubsonicError(res, req, 70, 'Song not found')
    if (!isAllowedMediaPath(track.filePath, { userId: req.user.id, allowMissing: true })) {
      return sendSubsonicError(res, req, 50, 'Permission denied')
    }
    return await streamLocalFile(req, res, track.filePath)
  },

  async download(req, res) {
    if (!isDownloadAllowedForUser(req.user)) {
      return sendSubsonicError(res, req, 50, 'Download not allowed for this user')
    }
    return handlers.stream(req, res, { isDownload: true })
  },

  async getCoverArt(req, res) {
    const params = mergeParams(req)
    const id = String(params.id || '')
    const sendCover = async (cover, cacheControl = 'private, max-age=86400') => {
      const out = await ensureSubsonicCoverJpeg(cover)
      if (!out?.buffer?.length) return res.status(404).end()
      res.set('Cache-Control', cacheControl)
      res.type(out.mime || 'image/jpeg')
      return res.send(out.buffer)
    }
    if (isPodcastChannelId(id) || isPodcastEpisodeId(id)) {
      try {
        const cover = await coverArtForPodcast(req.user.id, id, params.size)
        return await sendCover(cover)
      } catch {
        return res.status(404).end()
      }
    }
    if (isInternetRadioId(id) || isPublicRadioId(id)) {
      try {
        const cover = await coverArtForInternetRadio(req.user.id, id, params.size)
        return await sendCover(cover)
      } catch {
        return res.status(404).end()
      }
    }
    if (isOnlineMvId(id)) {
      try {
        const cover = await coverArtForOnlineMv(req.user.id, id, params.size)
        return await sendCover(cover)
      } catch {
        return res.status(404).end()
      }
    }
    if (isOnlineTrackId(id) || isOnlineAlbumId(id) || isOnlineArtistId(id) || isOnlinePlaylistId(id)) {
      try {
        const cover = isOnlineTrackId(id)
          ? await coverArtForOnlineTrack(req.user.id, id, params.size)
          : isOnlineAlbumId(id)
            ? await coverArtForOnlineAlbum(req.user.id, id, params.size)
            : isOnlinePlaylistId(id)
              ? await coverArtForOnlinePlaylist(req.user.id, id, params.size)
              : await coverArtForOnlineArtist(req.user.id, id, params.size)
        // 艺人头像给更长浏览器/客户端缓存，减少反复 getCoverArt
        const cacheControl = isOnlineArtistId(id)
          ? 'private, max-age=2592000'
          : 'private, max-age=86400'
        return await sendCover(cover, cacheControl)
      } catch {
        return res.status(404).end()
      }
    }
    if (String(id).startsWith('pl-')) {
      try {
        const cover = await coverArtForPlaylist(req.user.id, id, params.size)
        return await sendCover(cover)
      } catch {
        return res.status(404).end()
      }
    }
    const filePath = coverPathForId(req.user.id, id)
    const tryOnlineArtistCover = async () => {
      // 本地艺人无内嵌封面时，按艺人名补网络头像（收藏列表常见占位图问题）
      if (!String(id).startsWith('ar-') && !isOnlineArtistId(id)) return null
      const name = parseArtistId(id) || parseOnlineArtistId(id) || parseAnyArtistName(id)
      if (!name) return null
      return coverArtForOnlineArtist(req.user.id, onlineArtistIdOf(name), params.size)
    }
    const artistCoverCache = 'private, max-age=2592000'
    if (!filePath || !isAllowedMediaPath(filePath, { userId: req.user.id })) {
      try {
        const cover = await tryOnlineArtistCover()
        if (cover?.buffer?.length) return await sendCover(cover, artistCoverCache)
      } catch { /* ignore */ }
      return res.status(404).end()
    }
    try {
      const cacheKey = buildLocalCoverCacheKey(filePath)
      const cached = getCachedCover(cacheKey)
      if (cached?.buffer?.length) {
        return await sendCover(cached, 'private, max-age=604800')
      }
      let mtimeMs = 0
      try { mtimeMs = fs.statSync(filePath).mtimeMs || 0 } catch {}
      const cover = await readEmbeddedCover(filePath)
      if (!cover?.buffer?.length) {
        const onlineCover = await tryOnlineArtistCover()
        if (onlineCover?.buffer?.length) return await sendCover(onlineCover, artistCoverCache)
        return res.status(404).end()
      }
      const mime = cover.mime || detectImageMime(cover.buffer)
      setCachedCover(cacheKey, cover.buffer, mime, undefined, { sourceMtime: mtimeMs })
      return await sendCover({ buffer: cover.buffer, mime }, 'private, max-age=604800')
    } catch {
      try {
        const cover = await tryOnlineArtistCover()
        if (cover?.buffer?.length) return await sendCover(cover, artistCoverCache)
      } catch { /* ignore */ }
      return res.status(404).end()
    }
  },

  /** 柠檬扩展：按 title/artist/album 出封面（箭头自定义封面无曲库 id 时用） */
  async getCoverByMeta(req, res) {
    const params = mergeParams(req)
    const title = String(params.title || params.song || params.name || '').trim()
    const artist = String(params.artist || params.singer || '').trim()
    const album = String(params.album || '').trim()
    if (!title && !artist && !album) {
      return sendSubsonicBinaryError(res, req, 10, 'Required parameter is missing: title|artist|album')
    }
    try {
      const cover = await coverArtByMeta(req.user.id, {
        title,
        artist,
        album,
        size: params.size,
      })
      const out = await ensureSubsonicCoverJpeg(cover)
      if (!out?.buffer?.length) return res.status(404).end()
      res.set('Cache-Control', 'private, max-age=86400')
      res.type(out.mime || 'image/jpeg')
      return res.send(out.buffer)
    } catch {
      return res.status(404).end()
    }
  },

  /** 柠檬扩展：按艺人名出头像（箭头自定义艺人头像用 {artist}） */
  async getArtistAvatarByName(req, res) {
    const params = mergeParams(req)
    const artist = String(params.artist || params.name || '').trim()
    if (!artist) {
      return sendSubsonicBinaryError(res, req, 10, 'Required parameter is missing: artist')
    }
    try {
      const cover = await artistAvatarByName(req.user.id, {
        artist,
        size: params.size,
      })
      const out = await ensureSubsonicCoverJpeg(cover)
      if (!out?.buffer?.length) return res.status(404).end()
      res.set('Cache-Control', 'private, max-age=2592000')
      res.type(out.mime || 'image/jpeg')
      return res.send(out.buffer)
    } catch {
      return res.status(404).end()
    }
  },

  /** 柠檬扩展：按 artist+title 返回纯文本歌词（箭头自定义歌词路径可留空） */
  async getLyricsByMeta(req, res) {
    const params = mergeParams(req)
    const artist = String(params.artist || params.singer || '').trim()
    const title = String(params.title || params.song || params.name || '').trim()
    if (!artist && !title) {
      return sendSubsonicBinaryError(res, req, 10, 'Required parameter is missing: artist|title')
    }
    try {
      const hit = await lyricsByMeta(req.user.id, { artist, title })
      const text = String(hit?.lyric || '')
      if (!text) return res.status(404).type('text/plain; charset=utf-8').end()
      res.set('Cache-Control', 'private, max-age=3600')
      return res.type('text/plain; charset=utf-8').send(text)
    } catch {
      return res.status(404).type('text/plain; charset=utf-8').end()
    }
  },

  /** 柠檬扩展：按艺人名返回扁平 JSON 简介（箭头自定义简介路径填 biography） */
  async getArtistInfoByName(req, res) {
    const params = mergeParams(req)
    const artist = String(params.artist || params.name || '').trim()
    if (!artist) {
      return sendSubsonicBinaryError(res, req, 10, 'Required parameter is missing: artist')
    }
    try {
      const info = await artistInfoByName(req.user.id, { artist })
      if (!info) return res.status(404).json({ name: artist, biography: '', img: '', source: '' })
      res.set('Cache-Control', 'private, max-age=86400')
      return res.json(info)
    } catch {
      return res.status(404).json({ name: artist, biography: '', img: '', source: '' })
    }
  },

  getPlaylists(req, res) {
    const data = getLibraryUserData(req.user.id)
    const owner = req.user.username || ''
    // App 旧写入可能只有 tracks[]：迁到 trackKeys 后 Web 才能显示
    let playlists = data.playlists || []
    let migrated = false
    playlists = playlists.map((pl) => {
      const keys = Array.isArray(pl?.trackKeys) ? pl.trackKeys.length : 0
      const tracks = Array.isArray(pl?.tracks) ? pl.tracks.length : 0
      if (tracks > 0 && keys < tracks) {
        migrated = true
        return ensurePlaylistTrackKeys(req.user.id, pl)
      }
      return pl
    })
    if (migrated) {
      bumpAndNotifyUserData(req.user.id, { playlists }, data.revision)
    }
    const list = playlists.map((pl) => toSubsonicPlaylist(req.user.id, pl, {
      includeSongs: false,
      owner,
    }))
    // 虚拟收藏歌单（与 Lemon Web 收藏同源）
    const favCount = (data.favorites || []).length
    const nowIso = new Date().toISOString()
    const favId = playlistIdOf('favorites')
    list.unshift({
      id: favId,
      name: '收藏',
      comment: 'Lemon favorites',
      owner,
      public: false,
      songCount: favCount,
      // 同歌单：避免 duration=0 导致音流不拉封面
      duration: favCount > 0 ? favCount * 180 : 0,
      created: nowIso,
      changed: nowIso,
      coverArt: favId,
    })
    return sendSubsonicOk(res, req, {
      playlists: { playlist: list },
    })
  },

  async getPlaylist(req, res) {
    const rawId = String(mergeParams(req).id || '').trim()
    // 网络歌单 op-…：与 getOnlinePlaylist 同源，方便客户端复用标准 getPlaylist
    if (isOnlinePlaylistId(rawId)) {
      try {
        const playlist = await getOnlinePlaylistDetail(req.user.id, rawId)
        if (!playlist) return sendSubsonicError(res, req, 70, 'Playlist not found')
        return sendSubsonicOk(res, req, { playlist })
      } catch (e) {
        return sendSubsonicError(res, req, 0, e?.message || '网络歌单加载失败')
      }
    }
    const id = parsePlaylistId(rawId)
    const data = getLibraryUserData(req.user.id)
    const owner = req.user.username || ''
    if (id === 'favorites') {
      const songs = favoriteSongs(req.user.id, data.favorites || [])
      const nowIso = new Date().toISOString()
      const favId = playlistIdOf('favorites')
      const favDuration = songs.reduce((n, s) => n + (Number(s.duration) || 0), 0)
        || (songs.length > 0 ? songs.length * 180 : 0)
      return sendSubsonicOk(res, req, {
        playlist: {
          id: favId,
          name: '收藏',
          comment: 'Lemon favorites',
          owner,
          public: false,
          songCount: songs.length,
          duration: favDuration,
          created: nowIso,
          changed: nowIso,
          coverArt: favId,
          entry: songs,
        },
      })
    }
    const pl = (data.playlists || []).find((p) => String(p.id) === String(id))
    if (!pl) return sendSubsonicError(res, req, 70, 'Playlist not found')
    return sendSubsonicOk(res, req, {
      playlist: toSubsonicPlaylist(req.user.id, pl, { includeSongs: true, owner }),
    })
  },

  createPlaylist(req, res) {
    const params = mergeParams(req)
    const name = String(params.name || '').trim() || '新歌单'
    const data = getLibraryUserData(req.user.id)
    const playlists = [...(data.playlists || [])]
    const songIds = [].concat(params.songId || []).filter(Boolean).map(String)
    const id = `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const pl = addSongsToPlaylist(req.user.id, {
      id,
      name,
      trackKeys: [],
      trackSnapshots: {},
      tracks: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }, songIds)
    playlists.push(pl)
    bumpAndNotifyUserData(req.user.id, { playlists }, data.revision)
    return sendSubsonicOk(res, req, {
      playlist: toSubsonicPlaylist(req.user.id, pl, {
        includeSongs: true,
        owner: req.user.username || '',
      }),
    })
  },

  updatePlaylist(req, res) {
    const params = mergeParams(req)
    const id = parsePlaylistId(params.playlistId || params.id)
    if (id === 'favorites') return sendSubsonicError(res, req, 50, 'Cannot modify favorites playlist this way')
    const data = getLibraryUserData(req.user.id)
    const playlists = [...(data.playlists || [])]
    const idx = playlists.findIndex((p) => String(p.id) === String(id))
    if (idx < 0) return sendSubsonicError(res, req, 70, 'Playlist not found')
    let pl = { ...playlists[idx] }
    if (params.name) pl.name = String(params.name)
    if (params.comment != null) pl.comment = String(params.comment)
    const toAdd = [].concat(params.songIdToAdd || []).filter(Boolean).map(String)
    if (toAdd.length) pl = addSongsToPlaylist(req.user.id, pl, toAdd)
    const toRemove = [].concat(params.songIndexToRemove || [])
      .map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isFinite(n))
    if (toRemove.length) pl = removePlaylistSongIndexes(req.user.id, pl, toRemove)
    else pl = ensurePlaylistTrackKeys(req.user.id, pl)
    pl.updatedAt = Date.now()
    playlists[idx] = pl
    bumpAndNotifyUserData(req.user.id, { playlists }, data.revision)
    return sendSubsonicOk(res, req, {})
  },

  deletePlaylist(req, res) {
    const id = parsePlaylistId(mergeParams(req).id)
    if (id === 'favorites') return sendSubsonicError(res, req, 50, 'Cannot delete favorites playlist')
    const data = getLibraryUserData(req.user.id)
    const playlists = (data.playlists || []).filter((p) => String(p.id) !== String(id))
    bumpAndNotifyUserData(req.user.id, { playlists }, data.revision)
    return sendSubsonicOk(res, req, {})
  },

  async star(req, res) {
    const params = mergeParams(req)
    const songIds = []
    const albumIds = [].concat(params.albumId || []).filter(Boolean).map(String)
    const artistIds = [].concat(params.artistId || []).filter(Boolean).map(String)
    // 部分客户端把专辑/艺人 id 也塞进 id=
    for (const raw of [].concat(params.id || []).filter(Boolean).map(String)) {
      if (raw.startsWith('al-') || isOnlineAlbumId(raw) || resolveFavoriteNetworkAlbum({ id: raw })) {
        albumIds.push(raw)
      } else if (raw.startsWith('ar-') || isOnlineArtistId(raw)) {
        artistIds.push(raw)
      } else songIds.push(raw)
    }
    if (!songIds.length && !albumIds.length && !artistIds.length) {
      return sendSubsonicOk(res, req, {})
    }
    const data = getLibraryUserData(req.user.id)
    const favorites = [...(data.favorites || [])]
    const favoriteAlbums = [...(data.favoriteAlbums || [])]
    const favoriteArtists = [...(data.favoriteArtists || [])]
    const dirs = userMusicDirs(req.user.id)
    const now = Date.now()

    for (const id of songIds) {
      if (isOnlineTrackId(id)) {
        const key = parseOnlineTrackId(id)
        const snap = findOnlineSnapshot(req.user.id, key) || { key }
        const already = favorites.some((f) => String(f.key || '') === key || String(f.id || '') === id)
        if (already) continue
        favorites.unshift({
          ...snap,
          key,
          id,
          trackId: id,
          name: snap.name || snap.title || '',
          artist: snap.singer || snap.artist || '',
          album: snap.album || snap.albumName || '',
          source: snap.source || key.split(':')[0] || 'online',
          starredAt: now,
          addedAt: now,
        })
        continue
      }
      const track = resolveLocalTrack(dirs, id)
      const trackId = track ? trackIdOf(track) : id
      const filePath = track?.filePath || ''
      const already = favorites.some((f) => {
        if (String(f.trackId || '') === String(trackId) || String(f.id || '') === String(trackId)) return true
        const resolved = resolveLocalTrack(dirs, f)
        return resolved && trackIdOf(resolved) === String(trackId)
      })
      if (already) continue
      favorites.unshift({
        trackId,
        id: trackId,
        name: track?.title || '',
        artist: track?.artist || '',
        album: track?.album || '',
        localPath: filePath,
        key: filePath ? `local:${filePath}` : `local:${trackId}`,
        source: 'local',
        starredAt: now,
        addedAt: now,
      })
    }

    for (const id of albumIds) {
      const alreadyOnline = resolveFavoriteNetworkAlbum({ id })
      if (favoriteAlbums.some((a) => {
        if (String(a.id) === id) return true
        const online = resolveFavoriteNetworkAlbum(a)
        return alreadyOnline && online && online.subsonicId === alreadyOnline.subsonicId
      })) continue
      if (isOnlineAlbumId(id) || alreadyOnline) {
        const onlineId = isOnlineAlbumId(id) ? id : alreadyOnline.subsonicId
        const parsed = parseOnlineAlbumId(onlineId) || alreadyOnline
        let snap = findOnlineAlbumSnapshot(req.user.id, onlineId)
          || findOnlineAlbumSnapshot(req.user.id, parsed?.key || '')
        let detail = null
        // 快照无名时拉一次详情，写入可读 name/artist
        if (!snap?.name || String(snap.name).startsWith('oa-') || String(snap.name).startsWith('net:')) {
          try {
            detail = await getOnlineAlbumDetail(req.user.id, onlineId)
          } catch (e) {
            console.warn('[subsonic] star online album', e?.message || e)
          }
          snap = findOnlineAlbumSnapshot(req.user.id, onlineId) || snap
        }
        const name = String(detail?.name || snap?.name || '').trim()
        const artist = String(detail?.artist || snap?.artist || '').trim() || '未知艺术家'
        const source = snap?.source || parsed?.source || ''
        const albumId = snap?.albumId || parsed?.albumId || ''
        favoriteAlbums.unshift({
          id: onlineId,
          name: name && !name.startsWith('oa-') && !name.startsWith('net:') ? name : (albumId || '网络专辑'),
          artist,
          trackCount: detail?.songCount || snap?.songCount || 0,
          source,
          albumId,
          rawAlbumId: albumId,
          key: snap?.key || parsed?.key || (source && albumId ? `${source}:${albumId}` : ''),
          img: snap?.img || snap?.picUrl || '',
          picUrl: snap?.picUrl || snap?.img || '',
          cover: snap?.img || snap?.picUrl || '',
          addedAt: now,
          starredAt: now,
        })
        continue
      }
      const detail = getAlbumDetail(req.user.id, id)
      const parsed = parseAlbumId(id)
      const name = detail?.name || parsed?.album || ''
      const artist = detail?.artist || parsed?.artist || '未知艺术家'
      const trackCount = detail?.songCount || detail?.song?.length || 0
      if (!name) continue
      favoriteAlbums.unshift({
        id,
        name,
        artist,
        trackCount,
        addedAt: now,
        starredAt: now,
      })
    }

    // 艺人收藏对齐专辑：存储客户端传来的原始 id（ar-/oar-/net:），只写可读 name
    for (const id of artistIds) {
      const alreadyOnline = resolveFavoriteNetworkArtist({ id })
      if (favoriteArtists.some((a) => {
        if (String(a.id) === id) return true
        return artistFavoritesOverlap(a, id)
          || (alreadyOnline && artistFavoritesOverlap(a, alreadyOnline.subsonicId))
      })) continue

      if (isOnlineArtistId(id) || alreadyOnline) {
        const onlineId = isOnlineArtistId(id) ? id : alreadyOnline.subsonicId
        let detail = null
        try {
          detail = await getOnlineArtistDetail(req.user.id, onlineId)
        } catch (e) {
          console.warn('[subsonic] star online artist', e?.message || e)
        }
        const name = String(
          detail?.name
          || parseOnlineArtistId(onlineId)
          || alreadyOnline?.name
          || parseAnyArtistName(id)
          || '',
        ).trim()
        if (!name || name.startsWith('oar-') || name.startsWith('ar-') || name.startsWith('net:')) continue
        const localDetail = getArtistDetail(req.user.id, artistIdOf(name))
        let cover = String(detail?.artistImageUrl || '').trim()
        if (!cover) {
          try {
            const bio = await lookupArtistBioByName(req.user.id, name)
            cover = String(bio?.img || '').trim()
          } catch { /* ignore */ }
        }
        if (cover) {
          rememberOnlineArtistSnapshotFromFav(req.user.id, { name, img: cover, picUrl: cover })
        }
        favoriteArtists.unshift({
          id: onlineId,
          name,
          albumCount: localDetail?.albumCount || detail?.albumCount || detail?.album?.length || 0,
          source: alreadyOnline?.source || '',
          artistId: alreadyOnline?.artistId || '',
          cover,
          img: cover,
          picUrl: cover,
          addedAt: now,
          starredAt: now,
        })
        continue
      }

      const name = parseArtistId(id) || parseAnyArtistName(id) || ''
      const detail = id.startsWith('ar-')
        ? getArtistDetail(req.user.id, id)
        : getArtistDetail(req.user.id, artistIdOf(name))
      const displayName = String(detail?.name || name || '').trim()
      if (!displayName || displayName.startsWith('oar-') || displayName.startsWith('ar-') || displayName.startsWith('net:')) continue
      let cover = ''
      try {
        const bio = await lookupArtistBioByName(req.user.id, displayName)
        cover = String(bio?.img || '').trim()
      } catch { /* ignore */ }
      if (cover) {
        rememberOnlineArtistSnapshotFromFav(req.user.id, { name: displayName, img: cover, picUrl: cover })
      }
      favoriteArtists.unshift({
        // 与专辑 al- 一样：保留请求 id；非 ar- 时落到规范 ar-
        id: id.startsWith('ar-') ? id : artistIdOf(displayName),
        name: displayName,
        albumCount: detail?.albumCount || detail?.album?.length || 0,
        cover,
        img: cover,
        picUrl: cover,
        addedAt: now,
        starredAt: now,
      })
    }

    bumpAndNotifyUserData(req.user.id, {
      favorites,
      favoriteAlbums,
      favoriteArtists,
    }, data.revision)
    return sendSubsonicOk(res, req, {})
  },

  unstar(req, res) {
    const params = mergeParams(req)
    const ids = new Set([
      ...[].concat(params.id || []),
      ...[].concat(params.albumId || []),
      ...[].concat(params.artistId || []),
    ].filter(Boolean).map(String))
    if (!ids.size) return sendSubsonicOk(res, req, {})
    const data = getLibraryUserData(req.user.id)
    const dirs = userMusicDirs(req.user.id)
    const favorites = (data.favorites || []).filter((f) => {
      if (ids.has(String(f.trackId || '')) || ids.has(String(f.id || '')) || ids.has(String(f.key || ''))) return false
      if (f.key && onlineTrackIdOf(f.key) && ids.has(onlineTrackIdOf(f.key))) return false
      const resolved = resolveLocalTrack(dirs, f)
      if (resolved && ids.has(trackIdOf(resolved))) return false
      return true
    })
    const favoriteAlbums = (data.favoriteAlbums || []).filter((a) => {
      if (ids.has(String(a.id || ''))) return false
      const online = resolveFavoriteNetworkAlbum(a)
      if (online && ids.has(online.subsonicId)) return false
      return true
    })
    // 艺人 unstar 对齐专辑（id / oar-），并兼容网页 encode 名与 ar- 别名
    const unstarArtistNames = new Set(
      [...ids].map((id) => String(parseAnyArtistName(id) || '').trim().toLowerCase()).filter(Boolean),
    )
    const favoriteArtists = (data.favoriteArtists || []).filter((a) => {
      if (ids.has(String(a.id || ''))) return false
      const online = resolveFavoriteNetworkArtist(a)
      if (online && ids.has(online.subsonicId)) return false
      for (const id of ids) {
        if (artistFavoritesOverlap(a, id)) return false
      }
      const keys = artistFavoriteIdentityKeys(a)
      if (keys.some((k) => ids.has(k))) return false
      // 最后按可读艺人名兜底，防止 id 形态不一致导致删不掉、刷新又回来
      if (unstarArtistNames.size) {
        const favName = String(
          a?.name || online?.name || parseAnyArtistName(a?.id) || '',
        ).trim().toLowerCase()
        if (favName && unstarArtistNames.has(favName)) return false
      }
      return true
    })
    bumpAndNotifyUserData(req.user.id, {
      favorites,
      favoriteAlbums,
      favoriteArtists,
    }, data.revision)
    return sendSubsonicOk(res, req, {})
  },

  getStarred(req, res) {
    return handlers.getStarred2(req, res, 'starred')
  },

  async getStarred2(req, res, rootKey = 'starred2') {
    let data = getLibraryUserData(req.user.id)
    // 修复旧收藏：网络专辑曾把 name 存成 oa-/net-…，打开喜爱时补拉元数据并写回
    const badOnline = (data.favoriteAlbums || []).filter((a) => {
      const online = resolveFavoriteNetworkAlbum(a)
      if (!online) return false
      const n = String(a?.name || '').trim()
      const id = String(a?.id || '')
      return !n || n.startsWith('oa-') || n.startsWith('net:') || n === id || a.artist === '未知艺术家'
    }).slice(0, 8)
    if (badOnline.length) {
      let changed = false
      const favoriteAlbums = [...(data.favoriteAlbums || [])]
      for (const bad of badOnline) {
        const online = resolveFavoriteNetworkAlbum(bad)
        const onlineId = online?.subsonicId || ''
        if (!onlineId) continue
        try {
          const detail = await getOnlineAlbumDetail(req.user.id, onlineId)
          if (!detail?.name || String(detail.name).startsWith('oa-') || String(detail.name).startsWith('net:')) continue
          const idx = favoriteAlbums.findIndex((a) => String(a.id) === String(bad.id))
          if (idx < 0) continue
          const cover = favoriteCoverUrl(favoriteAlbums[idx]) || ''
          favoriteAlbums[idx] = {
            ...favoriteAlbums[idx],
            // 保留原 Web id（net:…）以免前端收藏状态对不上；Subsonic 列表侧会转成 oa-
            name: detail.name,
            artist: detail.artist || favoriteAlbums[idx].artist || '未知艺术家',
            trackCount: detail.songCount || favoriteAlbums[idx].trackCount || 0,
            source: online.source || favoriteAlbums[idx].source || '',
            albumId: online.albumId || favoriteAlbums[idx].albumId || '',
            rawAlbumId: online.albumId || favoriteAlbums[idx].rawAlbumId || '',
            key: online.key || favoriteAlbums[idx].key || '',
            img: cover || favoriteAlbums[idx].img || '',
            picUrl: cover || favoriteAlbums[idx].picUrl || '',
            cover: cover || favoriteAlbums[idx].cover || '',
          }
          changed = true
        } catch (e) {
          console.warn('[subsonic] repair starred online album', e?.message || e)
        }
      }
      if (changed) {
        bumpAndNotifyUserData(req.user.id, { favoriteAlbums }, data.revision)
        data = getLibraryUserData(req.user.id)
      }
    }

    // 与专辑一样：只修脏 name，不改写存储 id（响应侧由 starredArtistsFromUser 翻译）
    const badArtists = (data.favoriteArtists || []).filter((a) => {
      const n = String(a?.name || '').trim()
      const id = String(a?.id || '')
      return !n || n.startsWith('oar-') || n.startsWith('ar-') || n.startsWith('net:') || n === id
    }).slice(0, 20)
    if (badArtists.length) {
      let changed = false
      const favoriteArtists = [...(data.favoriteArtists || [])]
      for (const bad of badArtists) {
        const idx = favoriteArtists.findIndex((a) => String(a.id) === String(bad.id))
        if (idx < 0) continue
        const name = parseAnyArtistName(bad.id) || parseAnyArtistName(bad.name) || ''
        if (!name || name.startsWith('oar-') || name.startsWith('ar-')) continue
        favoriteArtists[idx] = {
          ...favoriteArtists[idx],
          name,
        }
        changed = true
      }
      if (changed) {
        bumpAndNotifyUserData(req.user.id, { favoriteArtists }, data.revision)
        data = getLibraryUserData(req.user.id)
      }
    }

    const songs = withUserRatings(req.user.id, favoriteSongs(req.user.id, data.favorites || []))
    const albums = withUserRatings(
      req.user.id,
      listAlbums(req.user.id, { type: 'starred', size: 500, offset: 0 }),
    )
    const artists = withUserRatings(req.user.id, starredArtistsFromUser(req.user.id))
    return sendSubsonicOk(res, req, {
      [rootKey]: {
        song: songs,
        album: albums,
        artist: artists,
      },
    })
  },

  setRating(req, res) {
    const params = mergeParams(req)
    const id = String(params.id || '').trim()
    if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
    const rating = Math.max(0, Math.min(5, Math.round(Number(params.rating) || 0)))
    setItemRating(req.user.id, id, rating)
    const revision = getLibraryUserData(req.user.id).revision || 0
    notifyLibraryUserDataChanged(req.user.id, { revision })
    return sendSubsonicOk(res, req, {})
  },

  scrobble(req, res) {
    const params = mergeParams(req)
    const id = String(params.id || '').trim()
    if (!id) return sendSubsonicOk(res, req, {})
    const submission = parseBoolParam(params.submission, true)
    const dirs = userMusicDirs(req.user.id)
    const now = Date.now()

    let entry = null
    let pathNorm = ''
    let child = null

    if (isOnlineTrackId(id)) {
      const key = parseOnlineTrackId(id)
      if (!key) return sendSubsonicOk(res, req, {})
      const snap = findOnlineSnapshot(req.user.id, key) || { key }
      const title = snap.name || snap.title || ''
      const artist = snap.singer || snap.artist || ''
      const album = snap.album || snap.albumName || ''
      const source = snap.source || key.split(':')[0] || 'online'
      entry = {
        ...snap,
        trackId: id,
        id,
        key,
        name: title,
        title,
        singer: artist,
        artist,
        album,
        source,
        picUrl: snap.picUrl || snap.img || '',
        img: snap.img || snap.picUrl || '',
        playedAt: now,
      }
      child = resolveChildById(req.user.id, id)
    } else {
      // 复用 resolveLocalTrack（含 getTrackById(id, null) 容器路径映射回退）
      const track = resolveLocalTrack(dirs, id)
      if (!track) return sendSubsonicOk(res, req, {})
      const tid = trackIdOf(track)
      const filePath = String(track.filePath || '').trim()
      pathNorm = filePath.replace(/\\/g, '/').toLowerCase()
      entry = {
        trackId: tid,
        id: tid,
        name: track.title || '',
        title: track.title || '',
        singer: track.artist || '',
        artist: track.artist || '',
        album: track.album || '',
        localPath: filePath,
        key: filePath ? `local:${filePath}` : `local:${tid}`,
        source: 'local',
        playedAt: now,
      }
      child = getSongDetail(req.user.id, tid) || resolveChildById(req.user.id, tid)
    }

    if (submission) {
      const data = getLibraryUserData(req.user.id)
      const matchesEntry = (x) => {
        if (!x) return false
        if (String(x.trackId || x.id || '') === String(entry.trackId)) return true
        if (entry.key && String(x.key || '') === entry.key) return true
        if (pathNorm) {
          const xPath = String(x.localPath || (String(x.key || '').startsWith('local:') ? x.key.slice(6) : '') || '')
            .replace(/\\/g, '/')
            .toLowerCase()
          if (xPath && xPath === pathNorm) return true
        }
        return false
      }
      const recentPlays = [entry, ...(data.recentPlays || []).filter((x) => !matchesEntry(x))].slice(0, 200)
      const playStats = [...(data.playStats || [])]
      const idx = playStats.findIndex(matchesEntry)
      if (idx >= 0) {
        const prev = playStats[idx]
        const nextCount = (Number(prev.playCount || prev.count) || 0) + 1
        // 与网页端 PLAY_STATS_RECENT_CAP = 200 对齐，避免截断成 30 条诱发网页端反向覆盖
        const recentAts = [
          ...(Array.isArray(prev.recentAts) ? prev.recentAts.map(Number).filter(Boolean) : []),
          now,
        ].slice(-200)
        playStats[idx] = {
          ...prev,
          ...entry,
          playCount: nextCount,
          count: nextCount,
          lastPlayedAt: now,
          updatedAt: now,
          recentAts,
        }
      } else {
        playStats.unshift({
          ...entry,
          playCount: 1,
          count: 1,
          lastPlayedAt: now,
          updatedAt: now,
          recentAts: [now],
        })
      }
      bumpAndNotifyUserData(req.user.id, {
        recentPlays,
        playStats: playStats.slice(0, 500),
      }, data.revision)
    }

    if (child) {
      touchNowPlaying(req.user, child, {
        client: String(params.c || ''),
        playerId: 0,
      })
    }
    return sendSubsonicOk(res, req, {})
  },

  getUser(req, res) {
    const params = mergeParams(req)
    // OpenSubsonic：username 必填；非管理员只能查自己
    const username = String(params.username || '').trim()
    if (!username) {
      return sendSubsonicError(res, req, 10, 'Required parameter is missing: username')
    }
    const selfName = String(req.user?.username || '').trim()
    const isAdmin = req.user?.role === 'admin'
    if (!isAdmin && username.toLowerCase() !== selfName.toLowerCase()) {
      return sendSubsonicError(res, req, 50, 'User is not authorized to get details for other users.')
    }
    const target = findUserByUsername(username)
    if (!target) return sendSubsonicError(res, req, 70, 'User not found')
    return sendSubsonicOk(res, req, {
      user: buildSubsonicUserPayload(target),
    })
  },

  /**
   * 柠檬扩展 getMoodMap：情绪分类 + 标签（含歌曲数）
   * OpenSubsonic 扩展名 moodMap
   */
  getMoodMap(req, res) {
    const dirs = userMusicDirs(req.user.id)
    const catalog = queryMoodCatalog({ dirs })
    return sendSubsonicOk(res, req, {
      moodMap: {
        analyzedCount: catalog.analyzedCount,
        category: catalog.categories.map((c) => ({
          id: c.id,
          name: c.name,
          songCount: c.songCount,
        })),
        tag: catalog.tags.map((t) => ({
          id: t.id,
          name: t.name,
          songCount: t.songCount,
        })),
      },
    })
  },

  /**
   * 柠檬扩展 getMoodSongs：按分类或标签分页取曲
   * 参数：category 或 tag（二选一）、offset、size
   */
  getMoodSongs(req, res) {
    const params = mergeParams(req)
    const category = String(params.category || '').trim()
    const tag = String(params.tag || '').trim()
    const offset = Number.parseInt(params.offset, 10)
    const size = Number.parseInt(params.size, 10)
    try {
      const page = queryMoodSongsPage({
        category,
        tag,
        offset: Number.isFinite(offset) ? offset : 0,
        size: Number.isFinite(size) ? size : 50,
        dirs: userMusicDirs(req.user.id),
      })
      const songs = withUserRatings(
        req.user.id,
        page.items.map((t) => toChildSong(t)),
      )
      return sendSubsonicOk(res, req, {
        moodSongs: {
          category: page.category || undefined,
          tag: page.tag || undefined,
          offset: page.offset,
          size: page.size,
          total: page.total,
          song: songs,
        },
      })
    } catch (e) {
      const code = Number(e?.code) || 0
      return sendSubsonicError(res, req, code || 0, e?.message || 'getMoodSongs failed')
    }
  },

  /**
   * OpenSubsonic getAvatar：返回用户头像二进制。
   * 未上传/未选预设时回退平台 logo（箭头等客户端要求）。
   * 失败时必须 XML + text/xml（忽略 f=json），见 OpenSubsonic 文档。
   * @see https://opensubsonic.github.io/docs/endpoints/getavatar/
   */
  async getAvatar(req, res) {
    const params = mergeParams(req)
    // username 必填；部分客户端省略时回落到当前登录用户
    const username = String(params.username || req.user?.username || '').trim()
    if (!username) {
      return sendSubsonicBinaryError(res, req, 10, 'Required parameter is missing: username')
    }
    if (!findUserByUsername(username)) {
      return sendSubsonicBinaryError(res, req, 70, 'User not found')
    }
    const raw = resolveAvatarImageForUser(username, { fallbackLogo: true })
    if (!raw?.buffer?.length) {
      return sendSubsonicBinaryError(res, req, 70, 'Avatar not found')
    }
    // 与 getCoverArt 一致：尽量输出 JPEG/PNG；SVG 再尝试栅格化
    let out = (await ensureSubsonicCoverJpeg(raw)) || raw
    // 仍是 SVG 则回退平台 logo，多数 Subsonic 客户端不认 SVG 头像
    if (String(out.mime || '').toLowerCase().includes('svg')) {
      const logo = readPlatformLogo()
      if (logo?.buffer?.length) out = logo
    }
    const versionMs = Number(raw.versionMs) || Date.now()
    const etag = buildAvatarEtag(out.buffer, versionMs, String(raw.user?.avatar || ''))
    const lastModified = new Date(versionMs)
    // 禁止长强缓存：改头像后客户端再请求须重新校验（ETag / Last-Modified）
    res.set('Cache-Control', 'private, no-cache, must-revalidate')
    res.set('ETag', etag)
    res.set('Last-Modified', lastModified.toUTCString())
    const inm = String(req.headers['if-none-match'] || '').trim()
    if (inm && inm === etag) {
      return res.status(304).end()
    }
    const ims = String(req.headers['if-modified-since'] || '').trim()
    if (ims) {
      const since = Date.parse(ims)
      if (Number.isFinite(since) && since >= lastModified.getTime()) {
        return res.status(304).end()
      }
    }
    res.type(out.mime || 'image/png')
    return res.send(out.buffer)
  },

  tokenInfo(req, res) {
    return sendSubsonicOk(res, req, {
      tokenInfo: {
        username: req.user.username,
      },
    })
  },

  /** 旧版按歌手+歌名取词（纯文本） */
  async getLyrics(req, res) {
    const params = mergeParams(req)
    const artist = String(params.artist || '').trim()
    const title = String(params.title || '').trim()
    const songId = String(params.songId || params.id || '').trim()
    if (isOnlineTrackId(songId)) {
      const online = await lyricsForOnlineTrack(req.user.id, songId)
      return sendSubsonicOk(res, req, {
        lyrics: {
          artist: online?.plain?.artist || artist,
          title: online?.plain?.title || title,
          value: online?.plain?.value || '',
        },
      })
    }
    const found = await findLyricsByArtistTitle(req.user.id, artist, title)
    if (found?.value) {
      return sendSubsonicOk(res, req, {
        lyrics: {
          artist: found.artist || artist,
          title: found.title || title,
          value: found.value,
        },
      })
    }
    // 本地库没有时，按歌名歌手走在线取词（兼容客户端对网络曲只传 artist/title）
    if (artist || title) {
      try {
        const lrc = await fetchTrackLyric({
          musicInfo: { name: title, singer: artist },
          userId: req.user.id,
        })
        const value = normalizeLyricText(lrc?.lyric || '')
        if (value) {
          return sendSubsonicOk(res, req, {
            lyrics: { artist, title, value },
          })
        }
      } catch { /* ignore */ }
    }
    return sendSubsonicOk(res, req, {
      lyrics: {
        artist: found?.artist || artist,
        title: found?.title || title,
        value: '',
      },
    })
  },

  /**
   * OpenSubsonic：按曲目 ID 返回结构化歌词（内嵌 USLT/LYRICS + 同名 .lrc）
   * 流媒体不会改磁盘文件；客户端通过本接口拿到歌词，而不是从音频流里拆标签
   */
  async getLyricsBySongId(req, res) {
    const id = String(mergeParams(req).id || '').trim()
    if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
    if (isOnlineTrackId(id)) {
      const online = await lyricsForOnlineTrack(req.user.id, id)
      if (!online) return sendSubsonicError(res, req, 70, 'Song not found')
      return sendSubsonicOk(res, req, {
        lyricsList: {
          structuredLyrics: online.structuredLyrics || [],
        },
      })
    }
    const result = await lyricsListForSongId(req.user.id, id)
    if (!result) return sendSubsonicError(res, req, 70, 'Song not found')
    return sendSubsonicOk(res, req, {
      lyricsList: {
        structuredLyrics: result.structuredLyrics,
      },
    })
  },
}

handlers.getAlbumInfo = (req, res) => {
  const id = String(mergeParams(req).id || '')
  return sendSubsonicOk(res, req, { albumInfo: albumInfoFor(req.user.id, id) })
}
handlers.getAlbumInfo2 = (req, res) => {
  const id = String(mergeParams(req).id || '')
  return sendSubsonicOk(res, req, { albumInfo2: albumInfoFor(req.user.id, id) })
}

async function handleArtistInfo(req, res, rootKey = 'artistInfo') {
  const params = mergeParams(req)
  const id = String(params.id || params.name || '').trim()
  const empty = {
    biography: '',
    musicBrainzId: '',
    lastFmUrl: '',
    smallImageUrl: '',
    mediumImageUrl: '',
    largeImageUrl: '',
    similarArtist: [],
  }
  if (!id) {
    return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  }
  const format = String(params.f || req.subsonicFormat || 'xml').toLowerCase()
  try {
    const info = { ...(await artistInfoFor(req.user.id, id) || empty) }
    // XML 序列化会把标量收成属性；简介需作为子元素，否则客户端读不到
    if (format !== 'json' && format !== 'jsonp' && info.biography) {
      info.biography = { value: String(info.biography) }
    }
    return sendSubsonicOk(res, req, { [rootKey]: info })
  } catch (e) {
    console.warn('[subsonic]', rootKey, e?.message || e)
    return sendSubsonicOk(res, req, { [rootKey]: empty })
  }
}

handlers.getArtistInfo = (req, res) => handleArtistInfo(req, res, 'artistInfo')
// OpenSubsonic / 多数客户端读 artistInfo2，不能复用 artistInfo 键名
handlers.getArtistInfo2 = (req, res) => handleArtistInfo(req, res, 'artistInfo2')

handlers.getGenres = (req, res) => {
  const genres = [...listGenres(req.user.id)]
  return sendSubsonicOk(res, req, { genres: { genre: genres } })
}

/** 流派下的歌曲列表（OpenSubsonic / Subsonic 1.9+） */
handlers.getSongsByGenre = (req, res) => {
  const params = mergeParams(req)
  const genre = String(params.genre || '').trim()
  if (!genre) return sendSubsonicError(res, req, 10, 'Required parameter is missing: genre')
  const count = params.count != null ? Number(params.count) : (params.size != null ? Number(params.size) : 10)
  const offset = Number(params.offset) || 0
  const song = songsByGenre(req.user.id, {
    genre,
    count,
    offset,
    musicFolderId: params.musicFolderId,
  })
  return sendSubsonicOk(res, req, { songsByGenre: { song } })
}

handlers.getSimilarSongs = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '')
  const count = params.count != null ? Number(params.count) : 50
  const song = similarSongs(req.user.id, id, { count })
  return sendSubsonicOk(res, req, { similarSongs: { song } })
}
handlers.getSimilarSongs2 = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '')
  const count = params.count != null ? Number(params.count) : 50
  const song = similarSongs(req.user.id, id, { count })
  return sendSubsonicOk(res, req, { similarSongs2: { song } })
}

handlers.getTopSongs = (req, res) => {
  const params = mergeParams(req)
  // OpenSubsonic topSongsByArtistId：id 优先于 artist 名
  const id = String(params.id || '').trim()
  let artist = String(params.artist || '').trim()
  if (id) artist = parseAnyArtistName(id) || parseArtistId(id) || artist
  const count = params.count != null ? Number(params.count) : 50
  const song = topSongs(req.user.id, artist, { count })
  return sendSubsonicOk(res, req, { topSongs: { song } })
}

/** OpenSubsonic sonicSimilarity：声纹近似相似曲 */
handlers.getSonicSimilarTracks = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const count = params.count != null ? Number(params.count) : 10
  const sonicMatch = sonicSimilarTracks(req.user.id, id, { count })
  if (!getSongDetail(req.user.id, id) && !sonicMatch.length) {
    return sendSubsonicError(res, req, 70, 'Song not found')
  }
  return sendSubsonicOk(res, req, { sonicMatch })
}

/** OpenSubsonic sonicSimilarity：起点到终点的近似路径 */
handlers.findSonicPath = (req, res) => {
  const params = mergeParams(req)
  const startSongId = String(params.startSongId || '').trim()
  const endSongId = String(params.endSongId || '').trim()
  if (!startSongId) return sendSubsonicError(res, req, 10, 'Required parameter is missing: startSongId')
  if (!endSongId) return sendSubsonicError(res, req, 10, 'Required parameter is missing: endSongId')
  const count = params.count != null ? Number(params.count) : 25
  const sonicMatch = findSonicPath(req.user.id, startSongId, endSongId, { count })
  if (!sonicMatch) return sendSubsonicError(res, req, 70, 'Song not found')
  return sendSubsonicOk(res, req, { sonicMatch })
}

/**
 * OpenSubsonic transcoding：根据 ClientInfo（JSON body）决定是否转码
 * 须 POST；query 带 mediaId / mediaType
 */
handlers.getTranscodeDecision = (req, res) => {
  if (String(req.method || '').toUpperCase() !== 'POST') {
    return sendSubsonicError(res, req, 0, 'getTranscodeDecision requires POST')
  }
  const params = mergeParams(req)
  const mediaId = String(params.mediaId || params.id || '').trim()
  const mediaType = String(params.mediaType || 'song').trim().toLowerCase() || 'song'
  if (!mediaId) return sendSubsonicError(res, req, 10, 'Required parameter is missing: mediaId')
  if (mediaType === 'podcast') {
    const ep = getPodcastEpisodeChild(req.user.id, mediaId)
    if (!ep) return sendSubsonicError(res, req, 70, 'Podcast episode not found')
    // 播客多为远程 mp3，默认直出
    return sendSubsonicOk(res, req, {
      transcodeDecision: {
        canDirectPlay: true,
        canTranscode: false,
        transcodeReason: [],
        errorReason: '',
        transcodeParams: '',
        sourceStream: {
          protocol: 'http',
          container: 'mp3',
          codec: 'mp3',
          audioChannels: 2,
          audioBitrate: 128000,
          audioProfile: '',
          audioSamplerate: 44100,
          audioBitdepth: 16,
        },
      },
    })
  }
  const track = getTrackById(mediaId, userMusicDirs(req.user.id)) || getTrackById(mediaId, null)
  if (!track?.filePath) return sendSubsonicError(res, req, 70, 'Song not found')
  if (!isAllowedMediaPath(track.filePath, { userId: req.user.id, allowMissing: true })) {
    return sendSubsonicError(res, req, 50, 'Permission denied')
  }
  const clientInfo = readClientInfoBody(req)
  const decision = buildTranscodeDecision({
    mediaId,
    mediaType: 'song',
    filePath: track.filePath,
    clientInfo,
  })
  return sendSubsonicOk(res, req, { transcodeDecision: decision })
}

/** OpenSubsonic transcoding：按 getTranscodeDecision 的 transcodeParams 输出转码流 */
handlers.getTranscodeStream = async (req, res) => {
  const params = mergeParams(req)
  const mediaId = String(params.mediaId || params.id || '').trim()
  const mediaType = String(params.mediaType || 'song').trim().toLowerCase() || 'song'
  const transcodeParams = String(params.transcodeParams || params.parameters || '').trim()
  if (!mediaId) return sendSubsonicError(res, req, 10, 'Required parameter is missing: mediaId')
  if (!transcodeParams) return sendSubsonicError(res, req, 10, 'Required parameter is missing: transcodeParams')
  if (mediaType === 'podcast') {
    return sendSubsonicError(res, req, 0, 'Podcast transcode stream not supported')
  }
  const decoded = decodeTranscodeParams(transcodeParams)
  if (!decoded?.id || String(decoded.id) !== mediaId) {
    return sendSubsonicError(res, req, 0, 'Invalid transcodeParams')
  }
  const track = getTrackById(mediaId, userMusicDirs(req.user.id)) || getTrackById(mediaId, null)
  if (!track?.filePath) return sendSubsonicError(res, req, 70, 'Song not found')
  if (!isAllowedMediaPath(track.filePath, { userId: req.user.id, allowMissing: true })) {
    return sendSubsonicError(res, req, 50, 'Permission denied')
  }
  const offset = Math.max(0, Number(params.offset ?? params.timeOffset) || 0)
  return await streamLocalFile(req, res, track.filePath, {
    forceTranscode: true,
    timeOffset: offset,
    bitrateKbps: Number(decoded.br) || 192,
  })
}

function listSizeParam(params, fallback = 50) {
  const raw = params.size ?? params.count ?? params.limit
  return Math.min(500, Math.max(1, Number(raw) || fallback))
}

/**
 * 柠檬扩展 getNewestSongs：最近添加歌曲（文件 mtime）
 * OpenSubsonic 扩展名 songLists；Astiga 别名 getNewaddedSongs → newaddedSongs
 */
handlers.getNewestSongs = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const song = newestSongs(req.user.id, { size, offset })
  const payload = { song, offset, count: song.length }
  return sendSubsonicOk(res, req, {
    newestSongs: payload,
    newaddedSongs: payload,
  })
}
handlers.getNewaddedSongs = handlers.getNewestSongs

/**
 * 柠檬扩展 getRecentSongs：最近播放歌曲（recentPlays，与 scrobble 同源）
 * OpenSubsonic 无歌曲级 recent → 扩展 songLists / playHistory
 * Astiga 别名 getLastplayedSongs → lastplayedSongs
 *
 * 最近播放专辑请用标准：getAlbumList2?type=recent（勿用自定义）
 */
handlers.getRecentSongs = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const song = recentSongs(req.user.id, { size, offset })
  const payload = { song, offset, count: song.length }
  return sendSubsonicOk(res, req, {
    recentSongs: payload,
    lastplayedSongs: payload,
  })
}
handlers.getLastplayedSongs = handlers.getRecentSongs

/**
 * 柠檬扩展 getRecentArtists：最近播放歌手（recentPlays）
 * OpenSubsonic 无歌手级 recent → 扩展 playHistory
 * params: size|count, offset
 */
handlers.getRecentArtists = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const artist = recentArtists(req.user.id, { size, offset })
  return sendSubsonicOk(res, req, {
    recentArtists: { artist, offset, count: artist.length },
  })
}

/**
 * 柠檬扩展：播放最多的歌曲（听歌排行 playStats）
 * params: size|count, offset, range=all|week
 * Astiga 别名 getMostplayedSongs → mostplayedSongs
 */
handlers.getMostPlayedSongs = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const range = String(params.range || 'all').trim() === 'week' ? 'week' : 'all'
  const song = mostPlayedSongs(req.user.id, { size, offset, range })
  const payload = { song, offset, count: song.length, range }
  return sendSubsonicOk(res, req, {
    mostPlayedSongs: payload,
    mostplayedSongs: payload,
  })
}
handlers.getMostplayedSongs = handlers.getMostPlayedSongs

/**
 * 柠檬扩展：播放最多的专辑（playStats 聚合）
 * params: size|count, offset, range=all|week
 */
handlers.getMostPlayedAlbums = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const range = String(params.range || 'all').trim() === 'week' ? 'week' : 'all'
  const album = mostPlayedAlbums(req.user.id, { size, offset, range })
  const payload = { album, offset, count: album.length, range }
  return sendSubsonicOk(res, req, {
    mostPlayedAlbums: payload,
    mostplayedAlbums: payload,
  })
}
handlers.getMostplayedAlbums = handlers.getMostPlayedAlbums

/**
 * 柠檬扩展：播放最多的歌手（playStats 聚合）
 * params: size|count, offset, range=all|week
 */
handlers.getMostPlayedArtists = (req, res) => {
  const params = mergeParams(req)
  const size = listSizeParam(params, 50)
  const offset = Math.max(0, Number(params.offset) || 0)
  const range = String(params.range || 'all').trim() === 'week' ? 'week' : 'all'
  const artist = mostPlayedArtists(req.user.id, { size, offset, range })
  const payload = { artist, offset, count: artist.length, range }
  return sendSubsonicOk(res, req, {
    mostPlayedArtists: payload,
    mostplayedArtists: payload,
  })
}
handlers.getMostplayedArtists = handlers.getMostPlayedArtists

/**
 * 柠檬扩展 getDailyMix：每日推荐（本地口味 + 新歌；同日同用户稳定）
 * OpenSubsonic 扩展名 dailyMix
 */
handlers.getDailyMix = (req, res) => {
  const params = mergeParams(req)
  const size = Math.min(100, Math.max(10, Number(params.size) || 30))
  const mix = dailyMixSongs(req.user.id, { size })
  return sendSubsonicOk(res, req, {
    dailyMix: {
      date: mix.date,
      song: mix.song,
      count: mix.song.length,
    },
  })
}

handlers.getScanStatus = (req, res) => {
  const st = getLibraryScanStatus()
  return sendSubsonicOk(res, req, {
    scanStatus: {
      scanning: Boolean(st.running),
      count: Number(st.trackCount || st.scanned || 0),
      folderCount: Array.isArray(st.dirs) ? st.dirs.length : undefined,
      lastScan: st.finishedAt ? new Date(st.finishedAt).toISOString() : undefined,
    },
  })
}

handlers.startScan = (req, res) => {
  const dirs = getMusicPathsForUser(req.user.id)
  const st = startLibraryScanJob({ dirs: dirs?.length ? dirs : null })
  return sendSubsonicOk(res, req, {
    scanStatus: {
      scanning: Boolean(st.running),
      count: Number(st.trackCount || st.scanned || 0),
    },
  })
}

handlers.getPodcasts = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const params = mergeParams(req)
  const includeEpisodes = String(params.includeEpisodes ?? 'true').toLowerCase() !== 'false'
  const id = String(params.id || '').trim()
  if (id) {
    const channel = getPodcastChannel(req.user.id, id)
    if (!channel) return sendSubsonicError(res, req, 70, 'Podcast not found')
    return sendSubsonicOk(res, req, { podcasts: { channel: [channel] } })
  }
  const channel = listPodcastChannels(req.user.id, { includeEpisodes })
  return sendSubsonicOk(res, req, { podcasts: { channel } })
}

/** OpenSubsonic 扩展：按单集 id 返回 podcastEpisode（见 getOpenSubsonicExtensions → getPodcastEpisode） */
handlers.getPodcastEpisode = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const podcastEpisode = getPodcastEpisodeChild(req.user.id, id)
  if (!podcastEpisode) return sendSubsonicError(res, req, 70, 'Podcast episode not found')
  return sendSubsonicOk(res, req, { podcastEpisode })
}

handlers.getNewestPodcasts = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const count = Number(mergeParams(req).count) || 20
  const episode = listNewestPodcastEpisodes(req.user.id, count)
  return sendSubsonicOk(res, req, { newestPodcasts: { episode } })
}

handlers.createPodcastChannel = async (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const url = String(mergeParams(req).url || '').trim()
  if (!url) return sendSubsonicError(res, req, 10, 'Required parameter is missing: url')
  try {
    await createPodcastChannel(req.user.id, url)
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'Subscribe failed')
  }
}

handlers.deletePodcastChannel = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const ok = deletePodcastChannel(req.user.id, id)
  if (!ok) return sendSubsonicError(res, req, 70, 'Podcast not found')
  return sendSubsonicOk(res, req, {})
}

handlers.refreshPodcasts = async (req, res) => {
  if (!requireSubsonicCapability(req, res, 'podcast', 'Podcast plugin disabled')) return undefined
  const id = String(mergeParams(req).id || '').trim()
  try {
    await refreshPodcastChannels(req.user.id, id)
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'Refresh failed')
  }
}

/** 柠檬播客为在线流，无需本地下载；接口占位成功即可 */
handlers.downloadPodcastEpisode = (req, res) => sendSubsonicOk(res, req, {})
handlers.deletePodcastEpisode = (req, res) => sendSubsonicOk(res, req, {})

handlers.getBookmarks = (req, res) => {
  const bookmark = listBookmarks(req.user.id)
  return sendSubsonicOk(res, req, { bookmarks: { bookmark } })
}

handlers.createBookmark = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  if (!isPodcastEpisodeId(id)) {
    return sendSubsonicError(res, req, 70, 'Bookmark only supported for podcast episodes')
  }
  const position = Number(params.position) || 0
  const comment = String(params.comment || '')
  const bookmark = createBookmark(req.user.id, id, position, comment)
  if (!bookmark) return sendSubsonicError(res, req, 70, 'Song not found')
  return sendSubsonicOk(res, req, {})
}

handlers.deleteBookmark = (req, res) => {
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  deleteBookmark(req.user.id, id)
  return sendSubsonicOk(res, req, {})
}

/** OpenSubsonic / Subsonic 网络电台（映射柠檬「我的电台」） */
handlers.getInternetRadioStations = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'radio', 'Radio plugin disabled')) return undefined
  const internetRadioStation = listInternetRadioStations(req.user.id)
  return sendSubsonicOk(res, req, {
    internetRadioStations: { internetRadioStation },
  })
}

handlers.createInternetRadioStation = async (req, res) => {
  if (!requireSubsonicCapability(req, res, 'radio', 'Radio plugin disabled')) return undefined
  const params = mergeParams(req)
  const streamUrl = String(params.streamUrl || '').trim()
  const name = String(params.name || '').trim()
  const radioId = String(params.id || params.stationId || '').trim()
  const stationUuid = String(
    params.stationUuid || params.stationuuid || params.externalId || '',
  ).trim().replace(/^rb-/i, '')
    || (isPublicRadioId(radioId) ? String(radioId).slice(3) : '')
  // 官方必填 streamUrl+name；柠檬扩展可用 id=rb-… / stationUuid 由服务端补全
  if (!streamUrl && !stationUuid) {
    return sendSubsonicError(res, req, 10, 'Required parameter is missing: streamUrl')
  }
  if (!name && !stationUuid) {
    return sendSubsonicError(res, req, 10, 'Required parameter is missing: name')
  }
  try {
    const payload = {
      streamUrl,
      name,
      id: radioId || undefined,
      stationUuid: stationUuid || undefined,
    }
    if (Object.prototype.hasOwnProperty.call(params, 'homepageUrl')) {
      payload.homepageUrl = String(params.homepageUrl || '').trim()
    }
    {
      const coverKeys = ['favicon', 'faviconUrl', 'cover', 'coverUrl', 'imageUrl']
      const hitCover = coverKeys.find((k) => Object.prototype.hasOwnProperty.call(params, k))
      if (hitCover) {
        payload.favicon = String(params[hitCover] || '').trim()
      }
    }
    if (params.tags) payload.tags = String(params.tags || '').trim()
    if (params.source) payload.source = String(params.source || '').trim()
    await createInternetRadioStation(req.user.id, payload)
    import('../utils/autoUserBackup.js')
      .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
      .catch(() => {})
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'Create internet radio station failed')
  }
}

handlers.updateInternetRadioStation = async (req, res) => {
  if (!requireSubsonicCapability(req, res, 'radio', 'Radio plugin disabled')) return undefined
  const params = mergeParams(req)
  const id = String(params.id || '').trim()
  const streamUrl = String(params.streamUrl || '').trim()
  const name = String(params.name || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  if (!streamUrl) return sendSubsonicError(res, req, 10, 'Required parameter is missing: streamUrl')
  if (!name) return sendSubsonicError(res, req, 10, 'Required parameter is missing: name')
  try {
    const payload = { id, streamUrl, name }
    if (Object.prototype.hasOwnProperty.call(params, 'homepageUrl')) {
      payload.homepageUrl = String(params.homepageUrl || '').trim()
    }
    // 封面图 URL：与 create 对称；兼容 cover / coverUrl / imageUrl / favicon / faviconUrl
    const coverKeys = ['favicon', 'faviconUrl', 'cover', 'coverUrl', 'imageUrl']
    const hitCover = coverKeys.find((k) => Object.prototype.hasOwnProperty.call(params, k))
    if (hitCover) {
      payload.favicon = String(params[hitCover] || '').trim()
    }
    if (Object.prototype.hasOwnProperty.call(params, 'tags')) {
      payload.tags = String(params.tags || '').trim()
    }
    await updateInternetRadioStation(req.user.id, payload)
    import('../utils/autoUserBackup.js')
      .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
      .catch(() => {})
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    const msg = e?.message || 'Update internet radio station failed'
    if (/不存在/.test(msg)) return sendSubsonicError(res, req, 70, msg)
    return sendSubsonicError(res, req, 0, msg)
  }
}

handlers.deleteInternetRadioStation = (req, res) => {
  if (!requireSubsonicCapability(req, res, 'radio', 'Radio plugin disabled')) return undefined
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const ok = deleteInternetRadioStation(req.user.id, id)
  if (!ok) return sendSubsonicError(res, req, 70, 'Internet radio station not found')
  import('../utils/autoUserBackup.js')
    .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
    .catch(() => {})
  return sendSubsonicOk(res, req, {})
}

/**
 * 柠檬扩展 getPublicRadioStations：公共目录快捷列表（Radio Browser）
 * OpenSubsonic 扩展名 radioBrowser
 * 参数：scope=hot|cn（默认 hot）；size（默认 40，最大 100）；offset（换页）
 */
handlers.getPublicRadioStations = async (req, res) => {
  if (!requireSubsonicCapability(req, res, 'radio', 'Radio plugin disabled')) return undefined
  const params = mergeParams(req)
  const scope = String(params.scope || 'hot').toLowerCase() === 'cn' ? 'cn' : 'hot'
  const size = Math.min(100, Math.max(1, Number(params.size || params.limit) || 40))
  const offset = Math.max(0, Math.min(5000, Number(params.offset) || 0))
  try {
    const station = await getPublicRadioStations({ scope, size, offset })
    return sendSubsonicOk(res, req, {
      publicRadioStations: { station, scope, offset, count: station.length },
    })
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || '公共目录加载失败')
  }
}

/**
 * 柠檬扩展 searchPublicRadio：公共目录搜索
 * 参数：query / q、tag、countrycode / country、size / limit、offset
 */
handlers.searchPublicRadio = async (req, res) => {
  const params = mergeParams(req)
  const query = String(params.query || params.q || params.name || '').trim()
  const tag = String(params.tag || '').trim()
  const countrycode = String(params.countrycode || params.cc || '').trim()
  const country = String(params.country || '').trim()
  const size = Math.min(100, Math.max(1, Number(params.size || params.limit) || 40))
  const offset = Math.max(0, Math.min(5000, Number(params.offset) || 0))
  try {
    const station = await searchPublicRadioStations({
      query,
      tag,
      countrycode,
      country,
      size,
      offset,
    })
    return sendSubsonicOk(res, req, {
      publicRadioStations: {
        station,
        query,
        tag: tag || undefined,
        countryCode: countrycode || undefined,
        offset,
        count: station.length,
      },
    })
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || '公共目录搜索失败')
  }
}

/**
 * 柠檬扩展 searchOnlinePlaylists：网络歌单搜索（OpenSubsonic 扩展名 onlinePlaylists）
 * 本地自建歌单请用标准 getPlaylists；本接口只搜音源平台歌单。
 * 参数：query / q；可选 source；size / limit（默认 30）；offset
 */
handlers.searchOnlinePlaylists = async (req, res) => {
  const params = mergeParams(req)
  const query = String(params.query || params.q || params.name || '').trim()
  if (!query) return sendSubsonicError(res, req, 10, 'Required parameter is missing: query')
  const source = String(params.source || '').trim()
  const size = Math.min(100, Math.max(1, Number(params.size || params.limit) || 30))
  const offset = Math.max(0, Math.min(5000, Number(params.offset) || 0))
  try {
    const playlist = await searchOnlinePlaylists(req.user.id, query, { size, offset, source })
    return sendSubsonicOk(res, req, {
      onlinePlaylists: {
        playlist,
        query,
        source: source || undefined,
        offset,
        count: playlist.length,
      },
    })
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || '网络歌单搜索失败')
  }
}

/**
 * 柠檬扩展 getOnlinePlaylist：网络歌单详情（含曲目 entry，可 stream）
 * 参数：id=op-…（也可用标准 getPlaylist?id=op-…）
 */
handlers.getOnlinePlaylist = async (req, res) => {
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  if (!isOnlinePlaylistId(id)) {
    return sendSubsonicError(res, req, 10, 'id must be an online playlist (op-…)')
  }
  try {
    const playlist = await getOnlinePlaylistDetail(req.user.id, id)
    if (!playlist) return sendSubsonicError(res, req, 70, 'Playlist not found')
    return sendSubsonicOk(res, req, { playlist })
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || '网络歌单加载失败')
  }
}

/* ========== OpenSubsonic / Subsonic 协议补齐 ========== */

handlers.getNowPlaying = (req, res) => {
  return sendSubsonicOk(res, req, {
    nowPlaying: { entry: listNowPlayingEntries() },
  })
}

handlers.reportPlayback = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '').trim()
  reportNowPlaying(req.user, {
    id: id || undefined,
    state: params.state,
    positionMs: params.positionMs != null ? Number(params.positionMs) : undefined,
    playbackRate: params.playbackRate != null ? Number(params.playbackRate) : undefined,
    client: String(params.c || ''),
    playerId: params.playerId != null ? Number(params.playerId) : 0,
  })
  return sendSubsonicOk(res, req, {})
}

handlers.getPlayQueue = (req, res) => {
  return sendSubsonicOk(
    res,
    req,
    playQueueToResponse(req.user.id, req.user.username, { byIndex: false }),
  )
}

handlers.getPlayQueueByIndex = (req, res) => {
  return sendSubsonicOk(
    res,
    req,
    playQueueToResponse(req.user.id, req.user.username, { byIndex: true }),
  )
}

handlers.savePlayQueue = (req, res) => {
  const params = mergeParams(req)
  const ids = paramList(params, 'id')
  const client = String(params.c || '')
  if (!ids.length && params.current == null && params.position == null) {
    clearPlayQueueState(req.user.id, client)
    return sendSubsonicOk(res, req, {})
  }
  if (!ids.length && !params.current) {
    clearPlayQueueState(req.user.id, client)
    return sendSubsonicOk(res, req, {})
  }
  savePlayQueueState(req.user.id, {
    ids,
    current: String(params.current || ''),
    position: Number(params.position) || 0,
    changedBy: client,
  })
  return sendSubsonicOk(res, req, {})
}

handlers.savePlayQueueByIndex = (req, res) => {
  const params = mergeParams(req)
  const ids = paramList(params, 'id')
  const client = String(params.c || '')
  if (!ids.length && params.currentIndex == null && params.position == null) {
    clearPlayQueueState(req.user.id, client)
    return sendSubsonicOk(res, req, {})
  }
  savePlayQueueState(req.user.id, {
    ids,
    currentIndex: params.currentIndex != null ? Number(params.currentIndex) : 0,
    position: Number(params.position) || 0,
    changedBy: client,
  })
  return sendSubsonicOk(res, req, {})
}

/**
 * 标准 getVideos：有 community.mv 时返回一页网络 MV（id=om-…），否则空列表。
 * 客户端也可改用柠檬扩展 searchOnlineMvs。
 */
handlers.getVideos = async (req, res) => {
  try {
    const params = mergeParams(req)
    const size = Math.min(100, Math.max(1, Number(params.size || params.count || params.limit) || 40))
    const offset = Math.max(0, Number(params.offset) || 0)
    const platform = String(params.platform || params.source || 'all').trim() || 'all'
    const page = await listOnlineMvs(req.user.id, {
      size,
      offset,
      platform,
      area: params.area,
      type: params.type ?? params.version,
      order: params.order,
    })
    return sendSubsonicOk(res, req, {
      videos: {
        video: page.video || [],
        // 柠檬扩展回显
        platform: page.platform,
        offset: page.offset,
        count: page.count,
        total: page.total,
        hasMore: page.hasMore,
        pluginReady: isMvPluginReady() && !isUserSourceDisabled(req.user?.id),
      },
    })
  } catch (e) {
    return sendSubsonicError(res, req, Number(e?.code) || 0, e?.message || 'getVideos failed')
  }
}

handlers.getVideoInfo = async (req, res) => {
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  if (!isOnlineMvId(id)) return sendSubsonicError(res, req, 70, 'Video not found')
  try {
    const detail = await getOnlineMvDetail(req.user.id, id)
    if (!detail?.videoInfo) return sendSubsonicError(res, req, 70, 'Video not found')
    return sendSubsonicOk(res, req, { videoInfo: detail.videoInfo, video: detail.video })
  } catch (e) {
    return sendSubsonicError(res, req, Number(e?.code) || 70, e?.message || 'Video not found')
  }
}

/**
 * 柠檬扩展 searchOnlineMvs（OpenSubsonic 扩展名 onlineMv）
 * 依赖已启用的 community.mv 插件。
 */
handlers.searchOnlineMvs = async (req, res) => {
  const params = mergeParams(req)
  const query = String(params.query || params.q || '').trim()
  if (!query) return sendSubsonicError(res, req, 10, 'Required parameter is missing: query')
  const size = Math.min(100, Math.max(1, Number(params.size || params.limit || params.count) || 30))
  const offset = Math.max(0, Number(params.offset) || 0)
  const platform = String(params.platform || params.source || 'all').trim() || 'all'
  try {
    const page = await searchOnlineMvs(req.user.id, query, { size, offset, platform })
    return sendSubsonicOk(res, req, {
      onlineMvs: {
        video: page.video || [],
        query: page.query,
        platform: page.platform,
        offset: page.offset,
        count: page.count,
        total: page.total,
        hasMore: page.hasMore,
      },
    })
  } catch (e) {
    return sendSubsonicError(res, req, Number(e?.code) || 0, e?.message || 'searchOnlineMvs failed')
  }
}

/** 柠檬扩展 getOnlineMv：网络 MV 详情（同 getVideoInfo?id=om-…） */
handlers.getOnlineMv = async (req, res) => {
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  if (!isOnlineMvId(id)) return sendSubsonicError(res, req, 70, 'Video not found')
  try {
    const detail = await getOnlineMvDetail(req.user.id, id)
    if (!detail?.video) return sendSubsonicError(res, req, 70, 'Video not found')
    return sendSubsonicOk(res, req, {
      onlineMv: detail.video,
      video: detail.video,
      videoInfo: detail.videoInfo,
    })
  } catch (e) {
    return sendSubsonicError(res, req, Number(e?.code) || 70, e?.message || 'Video not found')
  }
}

handlers.hls = (req, res) => {
  return sendSubsonicError(res, req, 70, 'HLS not supported')
}

handlers.getCaptions = (req, res) => {
  return sendSubsonicError(res, req, 70, 'Captions not found')
}

handlers.getShares = (req, res) => {
  const share = listSharesForUser(req, req.user)
  return sendSubsonicOk(res, req, { shares: { share } })
}

handlers.createShare = (req, res) => {
  const roles = getSubsonicRoles(req.user)
  if (!roles.shareRole && req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'User is not authorized to share')
  }
  const params = mergeParams(req)
  const ids = paramList(params, 'id')
  if (!ids.length) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const share = createShareForUser(req, req.user, {
    ids,
    description: params.description,
    expires: params.expires,
  })
  if (!share) return sendSubsonicError(res, req, 70, 'Nothing to share')
  return sendSubsonicOk(res, req, { shares: { share: [share] } })
}

handlers.updateShare = (req, res) => {
  const params = mergeParams(req)
  const id = String(params.id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const ok = updateShareForUser(req.user, {
    id,
    description: params.description,
    expires: params.expires,
  })
  if (!ok) return sendSubsonicError(res, req, 70, 'Share not found')
  return sendSubsonicOk(res, req, {})
}

handlers.deleteShare = (req, res) => {
  const id = String(mergeParams(req).id || '').trim()
  if (!id) return sendSubsonicError(res, req, 10, 'Required parameter is missing: id')
  const ok = deleteShareForUser(req.user, id)
  if (!ok) return sendSubsonicError(res, req, 70, 'Share not found')
  return sendSubsonicOk(res, req, {})
}

handlers.getChatMessages = (req, res) => {
  const since = Number(mergeParams(req).since) || 0
  const chatMessage = listChatMessages(since)
  return sendSubsonicOk(res, req, { chatMessages: { chatMessage } })
}

handlers.addChatMessage = (req, res) => {
  const message = String(mergeParams(req).message || '')
  if (!String(message).trim()) {
    return sendSubsonicError(res, req, 10, 'Required parameter is missing: message')
  }
  addChatMessage(req.user.username, message)
  return sendSubsonicOk(res, req, {})
}

handlers.jukeboxControl = (req, res) => {
  const roles = getSubsonicRoles(req.user)
  if (!roles.jukeboxRole && req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'User is not authorized for jukebox')
  }
  const params = mergeParams(req)
  const action = String(params.action || '').trim()
  if (!action) return sendSubsonicError(res, req, 10, 'Required parameter is missing: action')
  const result = jukeboxControl(req.user.id, {
    action,
    index: params.index,
    offset: params.offset,
    ids: paramList(params, 'id'),
    gain: params.gain,
  })
  if (result.error) return sendSubsonicError(res, req, 0, result.error)
  return sendSubsonicOk(res, req, result)
}

handlers.getUsers = (req, res) => {
  if (req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'Admin role required')
  }
  const user = listUsers().map((u) => buildSubsonicUserPayload(u))
  return sendSubsonicOk(res, req, { users: { user } })
}

handlers.createUser = (req, res) => {
  if (req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'Admin role required')
  }
  const params = mergeParams(req)
  const username = String(params.username || '').trim()
  const password = decodeSubsonicPassword(params.password)
  const email = String(params.email || '').trim()
  if (!username) return sendSubsonicError(res, req, 10, 'Required parameter is missing: username')
  if (!password) return sendSubsonicError(res, req, 10, 'Required parameter is missing: password')
  if (!email) return sendSubsonicError(res, req, 10, 'Required parameter is missing: email')
  try {
    const user = createUser({
      username,
      password,
      email,
      displayName: username,
      role: parseBoolParam(params.adminRole, false) ? 'admin' : 'user',
    })
    setSubsonicRoles(user.id, {
      settingsRole: parseBoolParam(params.settingsRole, true),
      streamRole: parseBoolParam(params.streamRole, true),
      jukeboxRole: parseBoolParam(params.jukeboxRole, false),
      downloadRole: parseBoolParam(params.downloadRole, true),
      uploadRole: parseBoolParam(params.uploadRole, false),
      playlistRole: parseBoolParam(params.playlistRole, true),
      coverArtRole: parseBoolParam(params.coverArtRole, true),
      commentRole: parseBoolParam(params.commentRole, true),
      podcastRole: parseBoolParam(params.podcastRole, true),
      shareRole: parseBoolParam(params.shareRole, true),
      videoConversionRole: parseBoolParam(params.videoConversionRole, false),
    })
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'createUser failed')
  }
}

handlers.updateUser = async (req, res) => {
  if (req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'Admin role required')
  }
  const params = mergeParams(req)
  const username = String(params.username || '').trim()
  if (!username) return sendSubsonicError(res, req, 10, 'Required parameter is missing: username')
  const target = findUserByUsername(username)
  if (!target) return sendSubsonicError(res, req, 70, 'User not found')
  try {
    if (params.password) {
      updateUserPassword(target.id, decodeSubsonicPassword(params.password))
      deleteUserSessions(target.id)
    }
    const patch = {}
    if (params.email !== undefined) patch.email = String(params.email || '')
    if (params.adminRole !== undefined) {
      patch.role = parseBoolParam(params.adminRole, false) ? 'admin' : 'user'
    }
    if (Object.keys(patch).length) {
      const prevUnion = getUnionActiveSourceIds()
      updateUserByAdmin(target.id, patch)
      await syncSourceSandboxes(prevUnion)
    }
    const rolePatch = {}
    for (const key of [
      'settingsRole', 'streamRole', 'jukeboxRole', 'downloadRole', 'uploadRole',
      'playlistRole', 'coverArtRole', 'commentRole', 'podcastRole', 'shareRole',
      'videoConversionRole',
    ]) {
      if (params[key] !== undefined) rolePatch[key] = parseBoolParam(params[key], false)
    }
    if (Object.keys(rolePatch).length) {
      setSubsonicRoles(target.id, { ...getSubsonicRoles(target), ...rolePatch })
    }
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'updateUser failed')
  }
}

handlers.deleteUser = async (req, res) => {
  if (req.user.role !== 'admin') {
    return sendSubsonicError(res, req, 50, 'Admin role required')
  }
  const username = String(mergeParams(req).username || '').trim()
  if (!username) return sendSubsonicError(res, req, 10, 'Required parameter is missing: username')
  const target = findUserByUsername(username)
  if (!target) return sendSubsonicError(res, req, 70, 'User not found')
  if (target.id === req.user.id) {
    return sendSubsonicError(res, req, 0, 'Cannot delete the current user')
  }
  try {
    const prevUnion = getUnionActiveSourceIds()
    deleteUser(target.id)
    await syncSourceSandboxes(prevUnion)
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'deleteUser failed')
  }
}

handlers.changePassword = (req, res) => {
  const params = mergeParams(req)
  const username = String(params.username || '').trim()
  const password = decodeSubsonicPassword(params.password)
  if (!username) return sendSubsonicError(res, req, 10, 'Required parameter is missing: username')
  if (!password) return sendSubsonicError(res, req, 10, 'Required parameter is missing: password')
  const selfName = String(req.user?.username || '').trim()
  const isAdmin = req.user?.role === 'admin'
  if (!isAdmin && username.toLowerCase() !== selfName.toLowerCase()) {
    return sendSubsonicError(res, req, 50, 'User is not authorized to change other passwords')
  }
  const target = findUserByUsername(username)
  if (!target) return sendSubsonicError(res, req, 70, 'User not found')
  try {
    updateUserPassword(target.id, password)
    deleteUserSessions(target.id)
    return sendSubsonicOk(res, req, {})
  } catch (e) {
    return sendSubsonicError(res, req, 0, e?.message || 'changePassword failed')
  }
}

/** 大小写不敏感查找 handler（箭头 / Astiga 会用 getMostplayedSongs 等） */
function resolveHandler(action) {
  if (handlers[action]) return handlers[action]
  const lower = String(action || '').toLowerCase()
  if (!lower) return null
  if (!resolveHandler._map) {
    resolveHandler._map = new Map()
    for (const key of Object.keys(handlers)) {
      resolveHandler._map.set(key.toLowerCase(), handlers[key])
    }
  }
  return resolveHandler._map.get(lower) || null
}

async function dispatch(req, res) {
  const action = actionName(req)
  const actionLower = String(action || '').toLowerCase()
  req.subsonicFormat = String(mergeParams(req).f || 'xml').toLowerCase()

  // OpenSubsonic：getOpenSubsonicExtensions 须公开可访问（无需鉴权）
  const publicNoAuth = actionLower === 'getopensubsonicextensions'
  if (!publicNoAuth && !requireAuth(req, res)) return

  const handler = resolveHandler(action)
  if (!handler) {
    return sendSubsonicError(res, req, 70, `Unknown action: ${action}`)
  }
  try {
    return await handler(req, res)
  } catch (e) {
    console.warn('[subsonic]', action, e?.message || e)
    return sendSubsonicError(res, req, 0, e?.message || 'Internal error')
  }
}

subsonicRouter.use((req, res, next) => {
  // 让客户端探测服务能力时看到版本头
  res.setHeader('X-Lemon-Subsonic', SUBSONIC_API_VERSION)
  res.setHeader('X-Lemon-Version', getAppVersion())
  next()
})

subsonicRouter.get('/:action', dispatch)
subsonicRouter.post('/:action', dispatch)
subsonicRouter.head('/:action', dispatch)
