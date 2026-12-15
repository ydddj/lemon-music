/**
 * Subsonic MV 协议桥：业务实现在 community.mv 插件，此处只做 id / Child / 取流映射。
 * 客户端可走柠檬扩展 onlineMv，也可走标准 getVideos / getVideoInfo / stream?id=om-…
 */
import path from 'path'
import { pathToFileURL } from 'url'
import needle from 'needle'
import { getPluginDir, getPluginHttpRouter } from '../plugin/httpRegistry.js'
import { fetchPicBuffer, detectImageMime } from './fetchPic.js'
import {
  buildRemoteCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from './coverCache.js'
import {
  isOnlineMvId,
  onlineMvIdOf,
  parseOnlineMvId,
} from './subsonicIds.js'
import { isUserSourceDisabled } from './activeSources.js'

function createSubsonicSourceDisabledError() {
  const err = new Error('管理员已禁用当前账号的在线音源权限')
  err.code = 50
  err.status = 403
  err.reasonCode = 'SOURCE_POLICY_DISABLED'
  return err
}

const MV_SNAP_TTL_MS = 6 * 60 * 60 * 1000
const MV_SNAP_MAX = 2000
/** @type {Map<string, { snap: object, expires: number }>} */
const mvSnapCache = new Map()

let mvApiPromise = null
let mvApiFailedAt = 0

function isAllowedRemoteUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function isNonVideoContentType(contentType) {
  const t = String(contentType || '').toLowerCase()
  if (!t) return false
  if (t.startsWith('video/')) return false
  if (t.startsWith('audio/')) return false
  if (/octet-stream|mpegurl|mp2t/i.test(t)) return false
  return /json|html|text\/|xml/i.test(t)
}

function guessMimeFromUrl(url) {
  const s = String(url || '').toLowerCase()
  if (/\.webm(\?|$)/.test(s)) return 'video/webm'
  if (/\.mkv(\?|$)/.test(s)) return 'video/x-matroska'
  if (/\.mov(\?|$)/.test(s)) return 'video/quicktime'
  return 'video/mp4'
}

function refererForPlatform(platform) {
  const p = String(platform || '').toLowerCase()
  if (p === 'tx') return 'https://y.qq.com/'
  if (p === 'wy') return 'https://music.163.com/'
  if (p === 'kg') return 'https://www.kugou.com/'
  if (p === 'kw') return 'https://www.kuwo.cn/'
  return 'https://music.163.com/'
}

function cacheKeyOf(userId, key) {
  return `${userId || 0}|${key}`
}

function rememberMvSnapshot(userId, snap) {
  const platform = String(snap?.platform || '').trim().toLowerCase()
  const mvId = String(snap?.id || snap?.mvId || '').trim()
  if (!platform || !mvId) return
  const key = `${platform}:${mvId}`
  mvSnapCache.set(cacheKeyOf(userId, key), {
    snap: { ...snap, platform, id: mvId, key },
    expires: Date.now() + MV_SNAP_TTL_MS,
  })
  while (mvSnapCache.size > MV_SNAP_MAX) {
    const first = mvSnapCache.keys().next().value
    mvSnapCache.delete(first)
  }
}

export function findMvSnapshot(userId, onlineMvIdOrKey) {
  const parsed = parseOnlineMvId(onlineMvIdOrKey)
  const key = parsed?.key || String(onlineMvIdOrKey || '').trim()
  if (!key) return null
  const hit = mvSnapCache.get(cacheKeyOf(userId, key))
  if (!hit) return null
  if (hit.expires < Date.now()) {
    mvSnapCache.delete(cacheKeyOf(userId, key))
    return null
  }
  return hit.snap
}

/** @returns {Promise<null | typeof import('../../plugin-packs/community.mv/lib/subsonicApi.js')>} */
export async function loadCommunityMvApi() {
  if (!getPluginHttpRouter('community.mv')) {
    mvApiPromise = null
    return null
  }
  if (mvApiPromise) return mvApiPromise
  if (mvApiFailedAt && Date.now() - mvApiFailedAt < 15_000) return null
  const dir = getPluginDir('community.mv')
  if (!dir) return null
  const file = path.join(dir, 'lib', 'subsonicApi.js')
  mvApiPromise = import(pathToFileURL(file).href)
    .catch((e) => {
      console.warn('[subsonic-mv] load community.mv failed', e?.message || e)
      mvApiFailedAt = Date.now()
      mvApiPromise = null
      return null
    })
  return mvApiPromise
}

export function isMvPluginReady() {
  return Boolean(getPluginHttpRouter('community.mv') && getPluginDir('community.mv'))
}

export function toChildOnlineMv(item) {
  if (!item || typeof item !== 'object') return null
  const platform = String(item.platform || '').trim().toLowerCase()
  const mvId = String(item.id || item.mvId || '').trim()
  const id = onlineMvIdOf(platform, mvId)
  if (!id) return null
  const title = String(item.title || item.name || 'MV').trim() || 'MV'
  const artist = String(item.singer || item.artist || '').trim() || '未知艺术家'
  let duration = Number(item.duration) || 0
  if (duration > 10000) duration = Math.round(duration / 1000)
  duration = Math.max(0, Math.round(duration))
  return {
    id,
    parent: 'online-mv',
    isDir: false,
    title,
    album: 'MV',
    artist,
    coverArt: id,
    contentType: 'video/mp4',
    suffix: 'mp4',
    duration: duration || undefined,
    bitRate: undefined,
    path: `online-mv/${platform}/${mvId}`,
    isVideo: true,
    type: 'video',
    mediaType: 'video',
    // 柠檬扩展字段，方便客户端
    source: platform,
    playCount: Number(item.playCount) || undefined,
  }
}

function mapAndRemember(userId, list = []) {
  const out = []
  for (const row of list || []) {
    const child = toChildOnlineMv(row)
    if (!child) continue
    rememberMvSnapshot(userId, row)
    out.push(child)
  }
  return out
}

export async function searchOnlineMvs(userId, query, {
  size = 30,
  offset = 0,
  platform = 'all',
  page,
} = {}) {
  if (isUserSourceDisabled(userId)) {
    throw createSubsonicSourceDisabledError()
  }
  const api = await loadCommunityMvApi()
  if (!api) {
    const err = new Error('未安装或未启用 community.mv 插件')
    err.code = 50
    throw err
  }
  const limit = Math.min(100, Math.max(1, Number(size) || 30))
  const off = Math.max(0, Number(offset) || 0)
  const pageNum = Math.max(1, Number(page) || Math.floor(off / limit) + 1)
  const data = await api.searchMv(platform || 'all', {
    keyword: query,
    page: pageNum,
    pageSize: limit,
  })
  const video = mapAndRemember(userId, data?.list)
  return {
    video,
    query: String(query || ''),
    platform: String(platform || 'all'),
    offset: off,
    count: video.length,
    total: Number(data?.total) || video.length,
    hasMore: Boolean(data?.hasMore),
  }
}

export async function listOnlineMvs(userId, {
  size = 40,
  offset = 0,
  platform = 'all',
  page,
  area,
  type,
  order,
} = {}) {
  if (isUserSourceDisabled(userId)) {
    return { video: [], platform: String(platform || 'all'), offset: 0, count: 0, total: 0, hasMore: false }
  }
  const api = await loadCommunityMvApi()
  if (!api) {
    return { video: [], platform: String(platform || 'all'), offset: 0, count: 0, total: 0 }
  }
  const limit = Math.min(100, Math.max(1, Number(size) || 40))
  const off = Math.max(0, Number(offset) || 0)
  const pageNum = Math.max(1, Number(page) || Math.floor(off / limit) + 1)
  const data = await api.listMv(platform || 'all', {
    page: pageNum,
    pageSize: limit,
    area,
    type,
    order,
  })
  const video = mapAndRemember(userId, data?.list)
  return {
    video,
    platform: String(platform || 'all'),
    offset: off,
    count: video.length,
    total: Number(data?.total) || video.length,
    hasMore: Boolean(data?.hasMore),
  }
}

export async function getOnlineMvDetail(userId, onlineMvId) {
  if (isUserSourceDisabled(userId)) {
    throw createSubsonicSourceDisabledError()
  }
  const parsed = parseOnlineMvId(onlineMvId)
  if (!parsed) return null
  let snap = findMvSnapshot(userId, onlineMvId)
  const api = await loadCommunityMvApi()
  if (!api) {
    const err = new Error('未安装或未启用 community.mv 插件')
    err.code = 50
    throw err
  }
  // play 接口会补全标题/封面，并给出可播地址（详情不强制返回 url 给客户端）
  const played = await api.playMv(parsed.platform, parsed.mvId)
  snap = {
    ...(snap || {}),
    ...played,
    platform: parsed.platform,
    id: parsed.mvId,
  }
  rememberMvSnapshot(userId, snap)
  const child = toChildOnlineMv(snap)
  return {
    video: child,
    videoInfo: {
      id: child?.id,
      title: child?.title,
      artist: child?.artist,
      duration: child?.duration,
      coverArt: child?.coverArt,
      bitRate: child?.bitRate,
      audioTrack: [],
      captions: [],
      conversion: [],
      source: parsed.platform,
    },
    playUrl: String(played?.url || '').trim(),
  }
}

export async function coverArtForOnlineMv(userId, onlineMvId, size = 0) {
  if (isUserSourceDisabled(userId)) return null
  let snap = findMvSnapshot(userId, onlineMvId)
  let pic = String(snap?.cover || snap?.picUrl || snap?.img || '').trim()
  if (!pic) {
    try {
      await getOnlineMvDetail(userId, onlineMvId)
      snap = findMvSnapshot(userId, onlineMvId)
      pic = String(snap?.cover || snap?.picUrl || snap?.img || '').trim()
    } catch {
      return null
    }
  }
  if (!pic) return null
  const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0
  const cacheKey = buildRemoteCoverCacheKey(pic, preferSize)
  const cached = getCachedCover(cacheKey)
  if (cached?.buffer?.length) return cached
  const body = await fetchPicBuffer(pic, { size: preferSize })
  if (!Buffer.isBuffer(body) || !body.length) return null
  const mime = detectImageMime(body) || 'image/jpeg'
  setCachedCover(cacheKey, body, mime)
  return { buffer: body, mime }
}

export async function streamOnlineMv(req, res, onlineMvId) {
  const parsed = parseOnlineMvId(onlineMvId)
  if (!parsed) return { ok: false, code: 70, message: 'Video not found' }
  if (isUserSourceDisabled(req?.user?.id)) {
    return {
      ok: false,
      code: 50,
      message: '管理员已禁用当前账号的在线音源权限',
      reasonCode: 'SOURCE_POLICY_DISABLED',
    }
  }
  if (!isMvPluginReady()) {
    return { ok: false, code: 50, message: '未安装或未启用 community.mv 插件' }
  }
  let playUrl = ''
  try {
    const detail = await getOnlineMvDetail(req.user.id, onlineMvId)
    playUrl = String(detail?.playUrl || '').trim()
  } catch (e) {
    return {
      ok: false,
      code: Number(e?.code) || 0,
      message: e?.message || '获取 MV 播放地址失败',
    }
  }
  if (!playUrl || !isAllowedRemoteUrl(playUrl)) {
    return { ok: false, code: 70, message: '暂无可播放地址' }
  }

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    Referer: refererForPlatform(parsed.platform),
  }
  if (req.headers.range) headers.Range = req.headers.range

  const upstream = needle.get(playUrl, {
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
    if (!res.headersSent) res.status(status).type('text/plain').send(message)
    abortUpstream()
  }

  upstream.on('header', (statusCode, respHeaders) => {
    if (aborted) return
    if (statusCode >= 400) {
      fail(statusCode, '远程视频不可用')
      return
    }
    const rawMime = respHeaders['content-type']?.split(';')[0]?.trim() || ''
    if (isNonVideoContentType(rawMime)) {
      fail(502, '远程返回了非视频内容')
      return
    }
    const mime = rawMime || guessMimeFromUrl(playUrl)
    res.setHeader('Content-Type', mime || 'video/mp4')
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
    if (!res.headersSent && !aborted) res.status(502).type('text/plain').send('视频流传输失败')
    abortUpstream()
  })

  if (req.method !== 'HEAD') upstream.pipe(res)
  return { ok: true }
}

export { isOnlineMvId, onlineMvIdOf, parseOnlineMvId }
