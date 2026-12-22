import { Router } from 'express'
import fs from 'fs'
import path from 'path'
import needle from 'needle'
import { requestSourceWithMeta, hasActiveSource } from '../sourceManager.js'
import { createSourceDisabledError, getStoredActiveSourceIds, isUserSourceDisabled } from '../utils/activeSources.js'
import { buildMusicInfo } from '../utils/musicInfo.js'
import { fetchTrackLyric, fetchTrackCover } from '../utils/trackMeta.js'
import { resolveCoverUrl } from '../utils/cover.js'
import { detectImageMime, fetchPicBuffer, isImageBuffer } from '../utils/fetchPic.js'
import { parseByteRange } from '../utils/range.js'
import { probeFileDurationSeconds } from '../utils/audioDuration.js'
import { probeRemoteAudioDurationSeconds } from '../utils/audioDuration.js'
import {
  buildRemoteCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from '../utils/coverCache.js'
import { isAllowedMediaPath, mapToContainerPath } from '../utils/filePaths.js'
import { formatUserError } from '../utils/userError.js'
import { logRuntime } from '../utils/runtimeLog.js'
import {
  buildPlayUrlCacheKey,
  getCachedPlayUrlEntry,
  getOrFetchPlayUrlEntry,
  clearCachedPlayUrl,
  playUrlTtlForSource,
} from '../utils/playUrlCache.js'
import { createLimiter, withTimeout } from '../utils/asyncLimit.js'
import { getDB } from '../db.js'
import { buildSourceFallbackOffer, buildSourceInfoPayload, getSourceFallbackMode } from '../utils/sourceFallback.js'
import { extractMusicUrl } from '../utils/sourceResult.js'
import { appendStreamToken } from '../utils/streamAuth.js'
import { clampTicketTtl, createStreamTicket, ticketClaimsFromStreamUrl } from '../utils/streamTicket.js'
import { assertPublicHttpUrl, createPinnedAgent, isLikelyPublicHttpUrl, SafeHttpUrlError } from '../utils/safeHttpUrl.js'
import { resolvePathByTrackId } from '../utils/libraryCache.js'
import { ensureApePlayWav } from '../utils/apePlay.js'
import { buildMusicCdnHeaders } from '../utils/musicCdnHeaders.js'
import { ensureSmoothPlayAac, canSmoothOrRepairTranscode, warmSmoothPlayAac } from '../utils/smoothPlay.js'
import { m4aNeedsBrowserTranscode } from '../utils/audioFormat.js'
import { ensureFlacCoverSafeForBrowser } from '../meta.js'
import { assertPluginCapability } from '../plugin/guards.js'
import { hasCapability } from '../plugin/capabilityRegistry.js'
import {
  emitPluginEvent,
  hasPluginEventListeners,
  stripSensitiveUrlParams,
} from '../plugin/eventBus.js'
import { ensureDlnaPlayMp3 } from '../utils/dlnaTranscode.js'
import {
  getDlnaCastSlot,
  fetchCastCoverBuffer,
  resolveCastRemoteUrl,
  openCastLiveMp3,
  estimateMp3Bytes,
} from '../utils/dlnaCastMedia.js'
import { isPlatformEnabled } from '../utils/enabledPlatforms.js'
import { AVAILABLE_SOURCES } from '../plugin/onlineMediaRegistry.js'
import { getEpisodeForUser } from '../utils/podcastStore.js'
import { getStationForUser, resolveStreamUrl, isHlsStreamUrl } from '../utils/radioStore.js'
import {
  getRadioBrowserStationFromIndex,
  getRadioBrowserStationByUrlFromIndex,
} from '../utils/radioBrowserIndex.js'

export const playRouter = Router()

const playUrlLimiter = createLimiter(8)
const playMetaLimiter = createLimiter(6)
const PLAY_URL_TIMEOUT_MS = 25000
const PLAY_META_TIMEOUT_MS = 20000

function readSettings() {
  const rows = getDB().prepare('SELECT key, value FROM settings').all()
  const settings = {}
  for (const row of rows) settings[row.key] = row.value
  return settings
}

function formatPlayError(err) {
  return formatUserError(err, '无法获取播放链接，请尝试其他歌曲')
}

function logPlayError(route, req, err, extra = {}) {
  logRuntime('error', `play:${route}`, err?.message || err, {
    status: extra.status || '',
    trackId: String(req.query?.trackId || req.body?.trackId || '').slice(0, 80),
    ext: extra.ext || path.extname(String(extra.filePath || '')).toLowerCase(),
    exists: extra.exists,
    size: extra.size,
    filePath: extra.filePath || '',
  })
}

/**
 * 把上游音频响应的 Range 语义忠实转给浏览器。
 * 手机 Safari 拖动进度依赖 206 + Content-Range；若客户端发了 Range 而上游回 200，
 * 绝不能缺省成「像 206 却没有 Content-Range」——否则 currentTime 停在拖动点，解码却播错段。
 */
function applyProxiedAudioRangeHeaders(res, req, statusCode, respHeaders = {}) {
  const clientRange = String(req.headers.range || '').trim()
  const contentLength = respHeaders['content-length']
  const contentRange = respHeaders['content-range']
  if (contentLength) res.setHeader('Content-Length', contentLength)

  if (statusCode === 206 && contentRange) {
    res.status(206)
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Range', contentRange)
    return 'partial'
  }

  // 上游忽略 Range 回了整文件：必须显式 200，并仍声明 Accept-Ranges（若有）
  if (clientRange) {
    res.status(200)
    res.setHeader('Accept-Ranges', 'bytes')
    logRuntime('warn', 'play:proxy-range-ignored', 'upstream returned 200 for Range request', {
      range: clientRange.slice(0, 80),
      upstreamStatus: statusCode,
      hasContentRange: Boolean(contentRange),
    })
    return 'full-ignored-range'
  }

  res.status(statusCode >= 200 && statusCode < 400 ? statusCode : 200)
  res.setHeader('Accept-Ranges', 'bytes')
  return 'full'
}

const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ape': 'audio/ape',
  '.dsf': 'audio/x-dsf',
  '.dff': 'audio/x-dff',
  '.webm': 'audio/webm',
}

/** DSD：浏览器无法直出，始终走 AAC 流畅转码 */
function isDsdExt(ext) {
  const e = String(ext || '').toLowerCase()
  return e === '.dsf' || e === '.dff'
}

function isAllowedRemoteUrl(raw) {
  return isLikelyPublicHttpUrl(raw)
}

async function assertPlayRemoteUrl(raw) {
  try {
    return await assertPublicHttpUrl(raw)
  } catch (e) {
    if (e instanceof SafeHttpUrlError) {
      const err = new SafeHttpUrlError(e.message || '无效播放链接', e.code)
      err.status = 400
      throw err
    }
    throw e
  }
}

function guessMimeFromUrl(url) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase()
    return AUDIO_MIME[ext] || 'audio/mpeg'
  } catch {
    return 'audio/mpeg'
  }
}

function signPlayStreamUrl(url, req) {
  return appendStreamToken(url, {
    sessionToken: req.authToken,
    userId: req.user?.id,
    role: req.user?.role,
  })
}

function wrapPlayUrl(url, source, cacheKey = '') {
  if (!url || url.startsWith('/api/play/') || url.startsWith('/api/v1/play/')) return url
  if (!/^https?:\/\//i.test(url)) return url
  const base = `/api/play/proxy?url=${encodeURIComponent(url)}&source=${encodeURIComponent(source || '')}`
  // 带上服务端取链缓存键：代理失败时可精确失效，避免把死链继续复用
  return cacheKey ? `${base}&ck=${encodeURIComponent(cacheKey)}` : base
}

/** HLS（m3u8）走专用代理：改写清单内分片地址为同源，供 hls.js / Safari 播放 */
function wrapHlsPlayUrl(url, source = 'radio') {
  if (!url || url.startsWith('/api/play/') || url.startsWith('/api/v1/play/')) return url
  if (!/^https?:\/\//i.test(url)) return url
  return `/api/play/hls?url=${encodeURIComponent(url)}&source=${encodeURIComponent(source || 'radio')}`
}

/**
 * 对齐 lxserver：直连排第一（HTTPS 公网 CDN）；失败由前端自动切代理。
 * HTTP / 内网地址 / 电台 / 播客仍走同源代理（混合内容、SSRF 隔离与特殊头）。
 */
export function canPreferDirectPlay(rawUrl, source = '') {
  const s = String(source || '').toLowerCase().trim()
  if (s === 'radio' || s === 'podcast') return false
  const u = String(rawUrl || '').trim()
  if (!/^https:\/\//i.test(u)) return false
  return isLikelyPublicHttpUrl(u)
}

/** @returns {{ rel: string, extra: object }} */
const remoteAudioDurationCache = new Map()

async function getRemoteAudioDuration(rawUrl, source, quality) {
  const key = String(rawUrl || '').trim()
  if (!key) return 0
  const cached = remoteAudioDurationCache.get(key)
  if (cached) return cached

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  const probe = probeRemoteAudioDurationSeconds(key, {
    timeoutMs: 2500,
    maxBytes: 1024 * 1024,
    source,
    quality,
    signal: controller.signal,
  }).catch(() => 0).finally(() => clearTimeout(timer))
  remoteAudioDurationCache.set(key, probe)
  if (remoteAudioDurationCache.size > 512) {
    remoteAudioDurationCache.delete(remoteAudioDurationCache.keys().next().value)
  }
  return probe
}

async function buildOnlinePlayDelivery(rawUrl, source, cacheKey = '', extra = {}, quality = '') {
  const proxyRel = wrapPlayUrl(rawUrl, source, cacheKey)
  const preferDirect = canPreferDirectPlay(rawUrl, source)
  const actualDurationSec = await getRemoteAudioDuration(rawUrl, source, quality)
  return {
    rel: preferDirect ? rawUrl : proxyRel,
    extra: {
      ...extra,
      ...(actualDurationSec > 0 ? { actualDurationSec } : {}),
      directUrl: rawUrl,
      proxyUrl: proxyRel,
      playMode: preferDirect ? 'direct' : 'proxy',
    },
  }
}

function httpError(status, message, extra = {}) {
  const e = new Error(message)
  e.status = status
  Object.assign(e, extra)
  return e
}

const NON_ONLINE_PROXY_URL_TTL_MS = 12 * 60 * 60 * 1000
const NON_ONLINE_PROXY_URL_MAX = 4000
/** 经由 resolvePlayStreamRel 合法签发的播客/电台代理地址白名单，防止 disabled 账号手拼 ?source=radio|podcast 绕过 */
const allowedNonOnlineProxyUrls = new Map()

function nonOnlineProxyKey(userId, source, url) {
  return `${String(userId || '')}|${String(source || '').trim().toLowerCase()}|${String(url || '').trim()}`
}

export function rememberAllowedNonOnlineProxyUrl(userId, source, url) {
  const src = String(source || '').trim().toLowerCase()
  const target = String(url || '').trim()
  if (!userId || (src !== 'podcast' && src !== 'radio') || !target) return
  const key = nonOnlineProxyKey(userId, src, target)
  allowedNonOnlineProxyUrls.set(key, Date.now() + NON_ONLINE_PROXY_URL_TTL_MS)
  while (allowedNonOnlineProxyUrls.size > NON_ONLINE_PROXY_URL_MAX) {
    const oldest = allowedNonOnlineProxyUrls.keys().next().value
    allowedNonOnlineProxyUrls.delete(oldest)
  }
}

function isAllowedNonOnlineProxyUrl(userId, source, url) {
  const src = String(source || '').trim().toLowerCase()
  const target = String(url || '').trim()
  if (!userId || (src !== 'podcast' && src !== 'radio') || !target) return false
  const key = nonOnlineProxyKey(userId, src, target)
  const exp = allowedNonOnlineProxyUrls.get(key)
  if (!exp) return false
  if (exp < Date.now()) {
    allowedNonOnlineProxyUrls.delete(key)
    return false
  }
  return true
}

/** HLS 分片与已放行清单常同 host；disabled 账号按同 host 放行，避免只记了 m3u8 却拦 .ts */
function isAllowedNonOnlineProxyUrlOrHlsPeer(userId, source, url) {
  if (isAllowedNonOnlineProxyUrl(userId, source, url)) return true
  const src = String(source || '').trim().toLowerCase()
  if (src !== 'radio' || !userId) return false
  let host = ''
  try { host = new URL(String(url || '').trim()).host.toLowerCase() } catch { return false }
  if (!host) return false
  const prefix = `${String(userId)}|radio|`
  const now = Date.now()
  for (const [key, exp] of allowedNonOnlineProxyUrls) {
    if (!key.startsWith(prefix)) continue
    if (exp < now) {
      allowedNonOnlineProxyUrls.delete(key)
      continue
    }
    const allowedUrl = key.slice(prefix.length)
    try {
      if (new URL(allowedUrl).host.toLowerCase() === host) return true
    } catch {}
  }
  return false
}

function normalizeComparableHttpUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString()
  } catch {
    return ''
  }
}

/**
 * 仅当最终待播放的电台 URL 能在服务端公共目录索引（radio_browser_index）中被验真匹配时，
 * 才视为服务端可验证的合法电台来源；个人收藏（radio_stations）允许普通用户自由写入与改址，
 * 绝不能凭收藏归属或 externalId 信任被改写过的 URL。
 */
function resolveVerifiedRadioStation({ station, lookupId, directUrl }) {
  if (station) {
    const candidateUrl = String(station.url || '').trim()
    let catalog = candidateUrl ? getRadioBrowserStationByUrlFromIndex(candidateUrl) : null
    if (!catalog && candidateUrl && station.externalId) {
      const byExt = getRadioBrowserStationFromIndex(station.externalId)
      const extNorm = normalizeComparableHttpUrl(byExt?.url)
      const candNorm = normalizeComparableHttpUrl(candidateUrl)
      if (byExt && extNorm && candNorm && extNorm === candNorm) {
        catalog = byExt
      }
    }
    return {
      verifiedCatalogStation: catalog || null,
      rawUrl: String(catalog?.url || candidateUrl || '').trim(),
    }
  }

  if (lookupId) {
    const byId = getRadioBrowserStationFromIndex(lookupId)
    if (byId?.url) {
      return {
        verifiedCatalogStation: byId,
        rawUrl: String(byId.url).trim(),
      }
    }
  }

  const candidateUrl = String(directUrl || '').trim()
  if (candidateUrl) {
    const byUrl = getRadioBrowserStationByUrlFromIndex(candidateUrl)
    if (byUrl?.url) {
      return {
        verifiedCatalogStation: byUrl,
        rawUrl: String(byUrl.url).trim(),
      }
    }
  }

  return {
    verifiedCatalogStation: null,
    rawUrl: candidateUrl,
  }
}

/**
 * 解析为未签名的本站流路径（/api/play/local|proxy|…），供试听与 DLNA 共用。
 * @returns {Promise<{ rel: string, extra?: object }>}
 */
export async function resolvePlayStreamRel(req) {
  const body = req.body || {}
  const { songId, source, quality, sourceApiId, skipSourceIds, refresh } = body
  const podcastEpisodeId = String(body.podcastEpisodeId || body.episodeId || '').trim()
  if (source === 'podcast' || podcastEpisodeId) {
    assertPluginCapability('podcast', '播客插件已停用，请在插件商店启用后再收听', req.user)
    const ep = getEpisodeForUser(req.user?.id, podcastEpisodeId || String(body.id || '').trim())
    if (!ep?.audioUrl) throw httpError(404, '播客节目不存在', { code: 'PODCAST_NOT_FOUND' })
    rememberAllowedNonOnlineProxyUrl(req.user?.id, 'podcast', ep.audioUrl)
    return { rel: wrapPlayUrl(ep.audioUrl, 'podcast'), extra: { podcast: true } }
  }
  const radioStationId = String(body.radioStationId || '').trim()
  if (source === 'radio' || radioStationId) {
    assertPluginCapability('radio', '电台插件已停用，请在插件商店启用后再收听', req.user)
    const lookupId = radioStationId || String(body.id || '').trim()
    const station = getStationForUser(req.user?.id, lookupId)
    // 允许未收藏的公共台：用请求里的 streamUrl/url 直播放（与先收藏再播等价的取链路径）
    const directUrl = String(body.streamUrl || body.url || '').trim()
    const { verifiedCatalogStation, rawUrl } = resolveVerifiedRadioStation({
      station,
      lookupId,
      directUrl,
    })
    if (!rawUrl) throw httpError(404, '电台不存在', { code: 'RADIO_NOT_FOUND' })
    if (!verifiedCatalogStation && isUserSourceDisabled(req.user?.id)) {
      throw createSourceDisabledError('管理员已禁用当前账号的在线音源权限，仅可播放公共目录电台、已订阅播客或本地音乐库')
    }
    let streamUrl = rawUrl
    try {
      streamUrl = await resolveStreamUrl(rawUrl)
    } catch (e) {
      throw httpError(400, e?.message || '电台流解析失败', { code: 'RADIO_RESOLVE_FAILED' })
    }
    // 仅将命中服务端公共目录索引（radio_browser_index）验真通过的电台流写入 disabled 代理放行白名单；
    // 未禁用在线源账号可继续兼容播放个人自定义收藏或直链，但绝不写入白名单，防止切为 disabled 后沿用绕过代理。
    if (verifiedCatalogStation) {
      rememberAllowedNonOnlineProxyUrl(req.user?.id, 'radio', streamUrl)
    }
    const hls = isHlsStreamUrl(streamUrl)
    if (hls) {
      return {
        rel: wrapHlsPlayUrl(streamUrl, 'radio'),
        extra: { radio: true, live: true, hls: true, directUrl: streamUrl },
      }
    }
    return { rel: wrapPlayUrl(streamUrl, 'radio'), extra: { radio: true, live: true } }
  }
  const libraryTrackId = pickLibraryTrackId(body)
  const localFilePath = resolveLocalFilePath(body)
  if (libraryTrackId && !localFilePath) {
    throw httpError(404, '未找到对应曲目', { code: 'TRACK_NOT_FOUND' })
  }

  if (localFilePath) {
    if (!isAllowedMediaPath(localFilePath, { userId: req.user?.id })) {
      throw httpError(400, '本地文件不可用或不在允许目录内，请在设置中检查音乐库/下载路径')
    }
    const mapped = mapToContainerPath(localFilePath) || localFilePath
    const resolvedLocal = fs.existsSync(path.resolve(mapped))
      ? path.resolve(mapped)
      : path.resolve(localFilePath)
    const localExt = path.extname(resolvedLocal).toLowerCase()
    const forceDsdSmooth = isDsdExt(localExt)
    const forceM4aSmooth = m4aNeedsBrowserTranscode(resolvedLocal)
    const wantSmooth = forceDsdSmooth || forceM4aSmooth || (Boolean(body.smooth)
      && canSmoothOrRepairTranscode(resolvedLocal)
      && localExt !== '.ape')
    const tid = String(libraryTrackId || '').trim()
    const qs = tid && LIBRARY_TRACK_ID_RE.test(tid)
      ? `trackId=${encodeURIComponent(tid)}`
      : `path=${encodeURIComponent(resolvedLocal)}`
    const playPath = localExt === '.ape'
      ? `/api/play/local-ape?${qs}`
      : wantSmooth
        ? `/api/play/local-smooth?${qs}`
        : `/api/play/local?${qs}`
    return {
      rel: playPath,
      extra: {
        local: true,
        smooth: wantSmooth || localExt === '.ape',
        format: localExt.slice(1) || undefined,
      },
    }
  }

  if (source === 'local') {
    throw httpError(400, '缺少本地文件路径')
  }

  if (!songId || !source) throw httpError(400, '缺少歌曲信息')

  // 仅拦截网络取链试听；/lyric、/cover、标签匹配仍属核心，不检查此能力
  assertPluginCapability('playUrlResolve', '当前无网络平台播放功能，请在插件商店导入并启用相应插件', req.user)

  if (isUserSourceDisabled(req.user?.id)) {
    throw createSourceDisabledError('管理员已禁用当前账号的在线音源权限，仅可使用本地音乐库')
  }

  if (!isPlatformEnabled(req.user?.id, source)) {
    const name = AVAILABLE_SOURCES[source]?.name || source
    throw httpError(400, `平台「${name}」已关闭，请在设置 → 音源管理中开启`)
  }

  if (!hasActiveSource(getStoredActiveSourceIds(req.user?.id))) {
    throw httpError(400, '没有激活的音源，请先在设置中激活音源')
  }

  const type = quality || body.quality || 'original'
  const musicInfo = buildMusicInfo({ ...body, source, quality: type })
  const requestedSourceId = String(sourceApiId || '').trim()
  const cacheKey = buildPlayUrlCacheKey(source, musicInfo.songId, type, requestedSourceId)
  // 指定 sourceApiId 与缓存一致（或未指定）时保留取链缓存；若显式切源且缓存归属为其它音源，视为未命中并重取
  let bypassCache = Boolean(refresh)
    || (Array.isArray(skipSourceIds) && skipSourceIds.length > 0)
  if (refresh) clearCachedPlayUrl(cacheKey)
  let cached = bypassCache ? null : getCachedPlayUrlEntry(cacheKey)
  if (cached && requestedSourceId && cached.sourceId && cached.sourceId !== requestedSourceId) {
    cached = null
    bypassCache = true
  }
  if (cached) {
    const cachedSourceInfo = cached.sourceInfo || (cached.sourceId
      ? { id: cached.sourceId, name: cached.sourceId, switched: false, fromId: null, fromName: null }
      : null)
    return await buildOnlinePlayDelivery(cached.url, source, cacheKey, {
      cached: true,
      ...(cachedSourceInfo ? { sourceInfo: cachedSourceInfo } : {}),
    }, type)
  }

  const allowedSourceIds = getStoredActiveSourceIds(req.user?.id)
  const ttlMs = playUrlTtlForSource(source)
  const fetched = await playUrlLimiter(() => getOrFetchPlayUrlEntry(cacheKey, async () => {
    const result = await withTimeout(
      requestSourceWithMeta(source, 'musicUrl', {
        type,
        quality: type,
        musicInfo,
      }, {
        fallbackMode: getSourceFallbackMode(readSettings()),
        preferredSourceId: sourceApiId || undefined,
        skipSourceIds: skipSourceIds || [],
        allowedSourceIds,
        userId: req.user?.id,
      }),
      PLAY_URL_TIMEOUT_MS,
      '获取播放链接超时，请稍后重试',
    )
    const url = extractMusicUrl(result.data)
    if (!url) throw new Error('获取播放链接失败')
    const sourceInfo = buildSourceInfoPayload(result)
    // 缓存原始 CDN 直链 + 脱敏音源元数据；每次按需包装直连 / 代理
    return {
      url,
      ttlMs,
      sourceId: result.sourceId || sourceInfo?.id || '',
      platform: source,
      sourceInfo,
    }
  }, { bypassCache, ttlMs }))

  if (!fetched?.url) throw new Error('获取播放链接失败')

  return await buildOnlinePlayDelivery(fetched.url, source, cacheKey, {
    ...(fetched.cached ? { cached: true } : {}),
    ...(fetched.sourceInfo ? { sourceInfo: fetched.sourceInfo } : {}),
  }, type)
}

const LIBRARY_TRACK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * 仅解析音乐库稳定 trackId。
 * 在线曲目也有平台 id（酷狗 hash 数字、网易 songId 等），绝不能当成库 trackId，
 * 否则 /play/url 会误返回 TRACK_NOT_FOUND，导致所有在线音源无法播放。
 */
function pickLibraryTrackId(body = {}) {
  const explicit = String(body.trackId || '').trim()
  if (explicit) return explicit
  const id = String(body.id || '').trim()
  if (!id || !LIBRARY_TRACK_ID_RE.test(id)) return ''
  // 带在线身份字段时，id 属于平台曲目
  if (body.songId || body.songmid || body.hash || body.copyrightId || body.musicId || body.strMediaMid) {
    return ''
  }
  const src = String(body.source || '').trim()
  if (src && src !== 'local') return ''
  if (body.podcastEpisodeId || body.episodeId) return ''
  if (body.radioStationId || src === 'radio') return ''
  return id
}

function resolveLocalFilePath(body = {}) {
  const trackId = pickLibraryTrackId(body)
  if (trackId) {
    const byId = resolvePathByTrackId(trackId)
    if (byId) return byId
  }
  const direct = body.localPath || body.filePath
  if (direct) return String(direct)
  const key = body.key || ''
  if (String(key).startsWith('local:')) return String(key).slice(6)
  return ''
}

/** 续签短时效媒体票（也可对任意流式相对 URL 签票） */
playRouter.post('/ticket', (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ error: '未登录', code: 'UNAUTHORIZED' })
    }
    let streamUrl = String(req.body?.url || '').trim()
    const libraryTrackId = pickLibraryTrackId(req.body || {})
    const localFilePath = resolveLocalFilePath(req.body || {})
    if (!streamUrl && (libraryTrackId || localFilePath)) {
      if (localFilePath && !isAllowedMediaPath(localFilePath, { userId: req.user.id })) {
        return res.status(400).json({ error: '本地文件不可用或不在允许目录内' })
      }
      const qs = libraryTrackId && LIBRARY_TRACK_ID_RE.test(libraryTrackId)
        ? `trackId=${encodeURIComponent(libraryTrackId)}`
        : `path=${encodeURIComponent(path.resolve(mapToContainerPath(localFilePath) || localFilePath))}`
      streamUrl = `/api/play/local?${qs}`
    }
    if (!streamUrl) {
      return res.status(400).json({ error: '请提供 url 或 trackId/localPath' })
    }
    if (
      !streamUrl.startsWith('/api/play/')
      && !streamUrl.startsWith('/api/v1/play/')
      && !streamUrl.startsWith('/api/tag/cover')
      && !streamUrl.startsWith('/api/v1/tag/cover')
    ) {
      return res.status(400).json({ error: '仅支持本站流式路径' })
    }
    const claims = ticketClaimsFromStreamUrl(streamUrl)
    if (!claims) {
      return res.status(400).json({ error: '仅支持本站有效的流式或封面路径' })
    }
    const ttlSec = clampTicketTtl(req.body?.ttlSec)
    const ticket = createStreamTicket({
      userId: req.user.id,
      role: req.user.role,
      path: claims.path,
      scope: claims.scope,
      ttlSec,
    })
    if (!ticket) {
      return res.status(400).json({ error: '无法为该路径签发媒体票' })
    }
    const cleanUrl = (() => {
      try {
        const u = new URL(streamUrl, 'http://local.invalid')
        u.searchParams.delete('ticket')
        u.searchParams.delete('token')
        const qs = u.searchParams.toString()
        return qs ? `${u.pathname}?${qs}` : u.pathname
      } catch {
        return streamUrl
      }
    })()
    const url = appendStreamToken(cleanUrl, { ticket })
    res.json({
      ok: true,
      ticket,
      url,
      expiresIn: ttlSec,
    })
  } catch (e) {
    res.status(500).json({ error: e.message || '签发失败' })
  }
})

function inferPlayResolvedMimeType(rel, extra = {}, quality = '') {
  if (extra?.local) {
    const fmt = String(extra.format || '').toLowerCase()
    if (extra.smooth) {
      if (fmt === 'ape') return 'audio/wav'
      return 'audio/mp4'
    }
    if (fmt && AUDIO_MIME[`.${fmt}`]) return AUDIO_MIME[`.${fmt}`]
    return 'audio/mpeg'
  }
  const q = String(quality || '').toLowerCase()
  if (q === 'flac' || q === 'flac24bit' || q === 'hires') return 'audio/flac'
  if (q === 'ape') return 'audio/ape'
  if (q === 'wav') return 'audio/wav'
  if (q === 'm4a' || q === 'aac' || q === 'atmos') return 'audio/mp4'
  try {
    const raw = String(rel || '')
    const u = new URL(raw, 'http://lemon.local')
    const upstream = u.searchParams.get('url')
    if (upstream) return guessMimeFromUrl(upstream)
    if (/^https?:\/\//i.test(raw)) return guessMimeFromUrl(raw)
  } catch {}
  return 'audio/mpeg'
}

/**
 * 构造脱敏后的 play.resolved 事件载荷。
 * 严禁包含 ticket/token/cookie 或带鉴权参数的原始播放 URL。
 */
export function buildPlayResolvedPayload(req, { rel = '', extra = {} } = {}) {
  const body = req?.body || {}
  const isLocal = Boolean(extra?.local)
  const source = isLocal
    ? 'local'
    : (extra?.podcast ? 'podcast' : (extra?.radio ? 'radio' : String(body.source || '').trim()))
  const quality = isLocal
    ? String(extra?.format || body.quality || '').trim()
    : String(body.quality || (extra?.podcast || extra?.radio ? '' : '128k')).trim()
  const track = {
    id: String(body.trackId || body.id || body.songId || '').trim(),
    songId: String(body.songId || body.id || '').trim(),
    name: String(body.name || body.title || '').trim(),
    singer: String(body.singer || body.artist || '').trim(),
    album: String(body.album || body.albumName || '').trim(),
    source,
    duration: body.duration ?? '',
    interval: String(body.interval || '').trim(),
    hash: String(body.hash || '').trim(),
    songmid: String(body.songmid || '').trim(),
    copyrightId: String(body.copyrightId || '').trim(),
    albumAudioId: String(body.albumAudioId || '').trim(),
    musicId: String(body.musicId || '').trim(),
    rid: String(body.rid || '').trim(),
    strMediaMid: String(body.strMediaMid || '').trim(),
    albumId: String(body.albumId || body.albumMid || body.albummid || '').trim(),
    albumMid: String(body.albumMid || body.albummid || body.albumId || '').trim(),
    picUrl: stripSensitiveUrlParams(body.picUrl || body.img || ''),
  }
  return {
    userId: String(req?.user?.id || ''),
    track,
    quality,
    mimeType: inferPlayResolvedMimeType(rel, extra, quality),
    local: isLocal,
    resolvedAt: Date.now(),
  }
}

playRouter.post('/url', async (req, res) => {
  try {
    const { rel, extra } = await resolvePlayStreamRel(req)
    const extras = extra && typeof extra === 'object' ? { ...extra } : {}
    const signMaybe = (u) => {
      const s = String(u || '').trim()
      if (!s) return ''
      // 外链 CDN 直连不签本站票；同源代理 / 本地流才签
      if (/^https?:\/\//i.test(s) && !s.startsWith('/')) return s
      return signPlayStreamUrl(s, req)
    }
    if (extras.proxyUrl) extras.proxyUrl = signMaybe(extras.proxyUrl)
    if (extras.directUrl) extras.directUrl = signMaybe(extras.directUrl)
    res.json({
      ok: true,
      url: signMaybe(rel),
      playMode: extras.playMode || (/^https?:\/\//i.test(String(rel || '')) ? 'direct' : 'proxy'),
      ...extras,
    })
    if (hasPluginEventListeners('play.resolved')) {
      void emitPluginEvent('play.resolved', buildPlayResolvedPayload(req, { rel, extra }))
    }
  } catch (e) {
    const offer = buildSourceFallbackOffer(e)
    if (offer) {
      return res.status(409).json({
        error: e.message,
        code: 'SOURCE_FALLBACK_REQUIRED',
        sourceFallbackOffer: offer,
      })
    }
    const status = Number(e.status) || 500
    res.status(status).json({ error: status >= 500 ? formatPlayError(e) : (e.message || '无法获取播放链接'), code: e.code })
  }
})

function setLocalStreamHeaders(res, req) {
  // 大文件串流期间禁止空闲超时（经 Vite 代理时尤其容易被掐断）
  try { req.setTimeout?.(0) } catch {}
  try { res.setTimeout?.(0) } catch {}
  const origin = req.headers.origin
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges')
  // 经网关/Nginx 时禁止整段缓冲，边下边推，加快首帧
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('Cache-Control', 'private, no-transform, max-age=3600')
}

function readQueryFilePath(req) {
  let filePath = req.query?.path
  if (Array.isArray(filePath)) filePath = filePath[0]
  if (!filePath || typeof filePath !== 'string') return ''
  // Express 通常已解码；仅当仍含百分号编码时再解一次，避免把文件名里的 + 改成空格
  if (/%[0-9A-Fa-f]{2}/.test(filePath)) {
    try {
      filePath = decodeURIComponent(filePath.replace(/\+/g, '%20'))
    } catch {}
  }
  return filePath
}

function resolveStreamLocalFile(req) {
  const trackId = String(req.query?.trackId || '').trim()
  if (trackId && LIBRARY_TRACK_ID_RE.test(trackId)) {
    const byId = resolvePathByTrackId(trackId)
    if (byId) return byId
  }
  const fromQuery = readQueryFilePath(req)
  if (fromQuery) return fromQuery
  const fromTicket = req.streamTicket?.path
  if (fromTicket) return String(fromTicket)
  return ''
}

function applyDlnaStreamHeaders(res, mime, { seekable = true, durationSec = 0 } = {}) {
  const m = String(mime || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg'
  let pn = 'MP3'
  if (/mp4|aac|m4a/i.test(m)) pn = 'AAC_ISO'
  else if (/flac/i.test(m)) pn = 'FLAC'
  else if (/wav|lpcm/i.test(m)) pn = 'LPCM'
  const op = seekable ? '01' : '00'
  res.setHeader('transferMode.dlna.org', 'Streaming')
  res.setHeader('realTimeInfo.dlna.org', 'DLNA.ORG_TLAG=*')
  res.setHeader(
    'contentFeatures.dlna.org',
    `DLNA.ORG_PN=${pn};DLNA.ORG_OP=${op};DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`,
  )
  const dur = Number(durationSec) || 0
  if (dur > 1) {
    // 部分电视（含小米）用 NPT 范围推断总时长
    res.setHeader('TimeSeekRange.dlna.org', `npt=0.000-${dur.toFixed(3)}`)
    res.setHeader('X-Content-Duration', String(Math.floor(dur)))
  }
}

function wantsDlnaHeaders(req) {
  const ua = String(req.headers['user-agent'] || '')
  const url = String(req.originalUrl || req.url || '')
  if (String(req.query?.dlna || '') === '1') return true
  if (/dlna\.mp3|proxy\.mp3|\/play\/cast\//i.test(url)) return true
  return /DLNA|UPnP|Intel Micro|Portable SDK|Linux\/.*UPnP| Lavf|ffmpeg|MiTV|hyperDLNA|AirKan/i.test(ua)
}

/** @type {Map<string, { signature: string, promise: Promise<number>, value?: number }>} */
const localAudioDurationCache = new Map()

async function getLocalAudioDuration(filePath, stat) {
  const cacheKey = path.resolve(filePath)
  const signature = `${stat.size}:${stat.mtimeMs}`
  const cached = localAudioDurationCache.get(cacheKey)
  if (cached?.signature === signature) {
    if (typeof cached.value === 'number') return cached.value
    return cached.promise
  }

  const entry = { signature, promise: null, value: undefined }
  entry.promise = probeFileDurationSeconds(filePath)
    .catch(() => 0)
    .then((d) => {
      const n = Number(d) || 0
      entry.value = n
      return n
    })
  localAudioDurationCache.set(cacheKey, entry)
  while (localAudioDurationCache.size > 2000) {
    localAudioDurationCache.delete(localAudioDurationCache.keys().next().value)
  }
  return entry.promise
}

/** 仅返回已解析完成的时长；冷启动不阻塞，避免开播等 music-metadata */
function peekResolvedLocalAudioDuration(filePath, stat) {
  const cacheKey = path.resolve(filePath)
  const signature = `${stat.size}:${stat.mtimeMs}`
  const cached = localAudioDurationCache.get(cacheKey)
  if (cached?.signature === signature && typeof cached.value === 'number') {
    return cached.value
  }
  return null
}

async function applyRangeOrFull(res, req, filePath, mime) {
  const stat = fs.statSync(filePath)
  const total = stat.size
  const range = req.headers.range
  const dlna = wantsDlnaHeaders(req)
  // 浏览器试听：时长只是进度条增强；冷探测曾堵在首字节前，表现为局域网「有时卡有时好」
  // DLNA 投屏更依赖时长头，冷路径仍等待
  let durationSec = peekResolvedLocalAudioDuration(filePath, stat)
  if (durationSec == null) {
    if (dlna) {
      durationSec = await getLocalAudioDuration(filePath, stat)
    } else {
      void getLocalAudioDuration(filePath, stat)
      durationSec = 0
    }
  }
  setLocalStreamHeaders(res, req)
  if (dlna) applyDlnaStreamHeaders(res, mime, { durationSec })
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Type', mime)
  if (Number.isFinite(durationSec) && durationSec > 0 && durationSec < 86400) {
    res.setHeader('X-Audio-Duration', String(durationSec))
  }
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
    pipeLocalFile(res, filePath, { start, end })
    return
  }

  res.setHeader('Content-Length', total)
  pipeLocalFile(res, filePath)
}

function pipeLocalFile(res, filePath, { start = 0, end } = {}) {
  // 512KB 高水位：经公网网关时首段更快凑够 FLAC 帧，利于秒开
  const options = end != null
    ? { start, end, highWaterMark: 512 * 1024 }
    : { highWaterMark: 512 * 1024 }
  const stream = fs.createReadStream(filePath, options)
  stream.on('error', (err) => {
    logPlayError('local-stream', { query: {}, body: {} }, err, { filePath })
    if (!res.headersSent) {
      res.status(500).json({ error: formatUserError(err, '读取本地文件失败') })
      return
    }
    try { res.destroy() } catch {}
  })
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  stream.pipe(res)
}

async function localPlayHandler(req, res) {
  try {
    const filePath = resolveStreamLocalFile(req)
    if (!filePath) {
      logPlayError('local', req, '缺少文件路径', { status: 404 })
      return res.status(404).json({ error: '未找到对应文件', code: 'FILE_NOT_FOUND' })
    }
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id, allowMissing: true })) {
      logPlayError('local', req, '无权访问该文件', { status: 403, filePath })
      return res.status(403).json({ error: '无权访问该文件' })
    }

    const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
    const exists = fs.existsSync(resolved) ? resolved : path.resolve(filePath)
    const ext = path.extname(exists).toLowerCase()
    if (ext === '.ape') {
      logPlayError('local', req, 'APE 需转码后播放', { status: 415, filePath: exists, ext })
      return res.status(415).json({
        error: 'APE 需转码后播放，请使用 /api/play/local-ape 或重新获取播放链接',
      })
    }
    if (isDsdExt(ext)) {
      logPlayError('local', req, 'DSD 需转码后播放', { status: 415, filePath: exists, ext })
      return res.status(415).json({
        error: 'DSD（DSF/DFF）需转码后播放，请使用 /api/play/local-smooth 或重新获取播放链接',
      })
    }
    if (!fs.existsSync(exists)) {
      logPlayError('local', req, '本地文件不存在', { status: 404, filePath: exists, ext, exists: false })
      return res.status(404).json({ error: '本地文件不存在', code: 'FILE_NOT_FOUND' })
    }
    // 仅允许已知音频扩展名，避免经 /play/local 直出 .db/.json/.env 等
    if (!AUDIO_MIME[ext] && !isDsdExt(ext) && ext !== '.ape') {
      logPlayError('local', req, '不支持的文件类型', { status: 415, filePath: exists, ext })
      return res.status(415).json({ error: '仅支持音频文件播放', code: 'UNSUPPORTED_MEDIA' })
    }

    // ALAC / 杜比 Atmos 等：浏览器无法直出，自动转 AAC（与 /local-smooth 同缓存）
    if (m4aNeedsBrowserTranscode(exists)) {
      if (!canSmoothOrRepairTranscode(exists)) {
        logPlayError('local', req, 'M4A 编码需转码但格式不支持', { status: 415, filePath: exists, ext })
        return res.status(415).json({
          error: '该 M4A 含浏览器无法解码的音频（如 ALAC/杜比），请改用转码播放',
          code: 'NEED_SMOOTH',
        })
      }
      try {
        const aacPath = await ensureSmoothPlayAac(exists)
        return await applyRangeOrFull(res, req, aacPath, 'audio/mp4')
      } catch (e) {
        logPlayError('local', req, e, { status: 415, filePath: exists, ext })
        if (!res.headersSent) {
          return res.status(415).json({
            error: formatUserError(e, '该 M4A 需转码后播放，但转码失败'),
            code: 'NEED_SMOOTH',
          })
        }
        return
      }
    }

    // FLAC：历史内嵌封面宽高为 0 / WebP 会导致 Chromium 无法 demux，播放前就地修复。
    // 仅 GET 修复：客户端常并行 HEAD+GET，HEAD 上再修会双倍读盘甚至与 GET 抢写。
    if (req.method !== 'HEAD' && ext === '.flac') {
      try {
        const fix = await ensureFlacCoverSafeForBrowser(exists)
        if (fix?.repaired) {
          logRuntime('info', 'play', 'flac-cover-repaired', {
            filePath: exists,
            reason: fix.reason,
          })
        }
      } catch (e) {
        logPlayError('local', req, e, { status: 0, filePath: exists, note: 'flac-cover-repair-skipped' })
      }
    }

    const mime = AUDIO_MIME[ext] || 'application/octet-stream'
    await applyRangeOrFull(res, req, exists, mime)
  } catch (e) {
    logPlayError('local', req, e, { status: 500 })
    if (!res.headersSent) {
      res.status(500).json({ error: formatUserError(e, '读取本地文件失败') })
    }
  }
}
playRouter.get('/local', localPlayHandler)
playRouter.head('/local', localPlayHandler)

/** APE：ffmpeg 转成 WAV 缓存后再按本地文件流式输出（支持 Range） */
async function localApeHandler(req, res) {
  try {
    const filePath = resolveStreamLocalFile(req)
    if (!filePath) {
      return res.status(404).json({ error: '未找到对应文件', code: 'FILE_NOT_FOUND' })
    }
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }

    const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
    const exists = fs.existsSync(resolved) ? resolved : path.resolve(filePath)
    if (path.extname(exists).toLowerCase() !== '.ape') {
      return res.status(400).json({ error: '仅支持 APE 文件' })
    }

    const wavPath = await ensureApePlayWav(exists)
    await applyRangeOrFull(res, req, wavPath, 'audio/wav')
  } catch (e) {
    logPlayError('local-ape', req, e, { status: 500 })
    if (!res.headersSent) {
      const status = /ffmpeg|无法直接播放 APE/i.test(String(e?.message || '')) ? 415 : 500
      res.status(status).json({ error: formatUserError(e, 'APE 播放失败') })
    }
  }
}
playRouter.get('/local-ape', localApeHandler)
playRouter.head('/local-ape', localApeHandler)

/**
 * 车机 / 弱网：本地高码率 → AAC 缓存后流式输出（支持 Range）。
 * 无线 CarPlay 与 NAS 同 WiFi 时，直出 FLAC 易欠载卡顿。
 */
async function localSmoothHandler(req, res) {
  try {
    const filePath = resolveStreamLocalFile(req)
    if (!filePath) {
      return res.status(404).json({ error: '未找到对应文件', code: 'FILE_NOT_FOUND' })
    }
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }

    const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
    const exists = fs.existsSync(resolved) ? resolved : path.resolve(filePath)
    if (!canSmoothOrRepairTranscode(exists)) {
      return res.status(400).json({ error: '该格式无需流畅转码，请使用 /api/play/local' })
    }

    const aacPath = await ensureSmoothPlayAac(exists)
    await applyRangeOrFull(res, req, aacPath, 'audio/mp4')
  } catch (e) {
    logPlayError('local-smooth', req, e, { status: 500 })
    if (!res.headersSent) {
      const status = /ffmpeg|转码/i.test(String(e?.message || '')) ? 415 : 500
      res.status(status).json({ error: formatUserError(e, '流畅播放转码失败') })
    }
  }
}
playRouter.get('/local-smooth', localSmoothHandler)
playRouter.head('/local-smooth', localSmoothHandler)

/** 投屏：转成 MP3（路径带 .mp3，小爱等设备才认） */
async function localDlnaMp3Handler(req, res) {
  try {
    const filePath = resolveStreamLocalFile(req)
    if (!filePath) return res.status(404).json({ error: '未找到对应文件', code: 'FILE_NOT_FOUND' })
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }
    const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
    const exists = fs.existsSync(resolved) ? resolved : path.resolve(filePath)
    if (!fs.existsSync(exists)) return res.status(404).json({ error: '本地文件不存在' })
    const ext = path.extname(exists).toLowerCase()
    let out = exists
    let mime = AUDIO_MIME[ext] || 'audio/mpeg'
    if (ext !== '.mp3') {
      try {
        out = await ensureDlnaPlayMp3(exists)
        mime = 'audio/mpeg'
      } catch (e) {
        logPlayError('dlna-mp3', req, e, { filePath: exists, ext })
      }
    } else {
      mime = 'audio/mpeg'
    }
    await applyRangeOrFull(res, req, out, mime)
  } catch (e) {
    logPlayError('dlna-mp3', req, e, { status: 500 })
    if (!res.headersSent) {
      const status = /ffmpeg|转码/i.test(String(e?.message || '')) ? 415 : 500
      res.status(status).json({ error: formatUserError(e, '投屏转码失败') })
    }
  }
}
playRouter.get('/dlna.mp3', localDlnaMp3Handler)
playRouter.head('/dlna.mp3', localDlnaMp3Handler)

/** DLNA 短链音频：/api/play/cast/:id/audio.mp3 */
async function castAudioHandler(req, res) {
  try {
    const id = String(req.params.id || '').replace(/\.mp3$/i, '')
    const slot = getDlnaCastSlot(id)
    if (!slot) return res.status(404).json({ error: '投屏媒体不存在或已过期' })
    if (slot.userId && req.user?.id && slot.userId !== req.user.id && !req.streamTicket) {
      return res.status(403).json({ error: '无权访问该投屏媒体' })
    }

    if (slot.preparedMp3 && fs.existsSync(slot.preparedMp3)) {
      return await applyRangeOrFull(res, req, slot.preparedMp3, 'audio/mpeg')
    }
    if (slot.localPath) {
      const resolved = path.resolve(mapToContainerPath(slot.localPath) || slot.localPath)
      const exists = fs.existsSync(resolved) ? resolved : path.resolve(slot.localPath)
      if (!fs.existsSync(exists)) return res.status(404).json({ error: '本地文件不存在' })
      let out = exists
      if (path.extname(exists).toLowerCase() !== '.mp3') {
        out = await ensureDlnaPlayMp3(exists)
      }
      return await applyRangeOrFull(res, req, out, 'audio/mpeg')
    }

    const remoteRaw = resolveCastRemoteUrl(slot)
    if (!remoteRaw || !isAllowedRemoteUrl(remoteRaw)) {
      return res.status(404).json({ error: '远程音频不可用' })
    }
    let remote = remoteRaw
    let validatedRemote = null
    try {
      validatedRemote = await assertPlayRemoteUrl(remoteRaw)
      remote = validatedRemote.href
    } catch {
      return res.status(400).json({ error: '远程音频地址不安全' })
    }

    const needLive = Boolean(slot.needsLiveTranscode)
      || !/\.mp3(\?|#|$)/i.test(remote)

    // 非 MP3（播客 m4a 等）：ffmpeg 实时转 MP3，避免投送前整集转码超时
    if (needLive && !(slot.preparedMp3 && fs.existsSync(slot.preparedMp3))) {
      const durSec = Number(slot.durationSec) || 0
      const estBytes = estimateMp3Bytes(durSec)
      const setLiveHeaders = () => {
        res.setHeader('Content-Type', 'audio/mpeg')
        res.setHeader('Accept-Ranges', 'none')
        res.setHeader('Cache-Control', 'private, no-cache')
        // 估算长度：小米对无 Content-Length 的流会把总时长显示成 00:00
        if (estBytes > 0) res.setHeader('Content-Length', estBytes)
        applyDlnaStreamHeaders(res, 'audio/mpeg', { seekable: false, durationSec: durSec })
      }
      if (req.method === 'HEAD') {
        setLiveHeaders()
        return res.status(200).end()
      }
      const child = await openCastLiveMp3(remote)
      setLiveHeaders()
      res.setHeader('Connection', 'close')
      const stop = () => {
        try { child.kill('SIGKILL') } catch {}
      }
      req.on('close', stop)
      res.on('close', stop)
      child.on('error', (err) => {
        logPlayError('cast-live', req, err, { status: 500 })
        if (!res.headersSent) res.status(500).json({ error: formatUserError(err, '投屏转码失败') })
        else try { res.destroy() } catch {}
      })
      // Content-Length 为估算值：实际流可能略短/略长，读完后正常结束即可
      child.stdout.pipe(res)
      return
    }

    // 透传远程 MP3（带 Range）
    if (activePlayProxies >= MAX_PLAY_PROXIES) {
      return res.status(503).json({ error: '播放服务繁忙，请稍后重试' })
    }
    activePlayProxies++
    let released = false
    const releaseProxy = () => {
      if (released) return
      released = true
      activePlayProxies = Math.max(0, activePlayProxies - 1)
    }
    const headers = buildMusicCdnHeaders(slot.source || '', req.headers.range ? { Range: req.headers.range } : {})
    const pinnedAgent = createPinnedAgent(validatedRemote)
    const pinnedLookup = pinnedAgent?.options?.lookup
    const upstream = needle.get(remote, {
      follow_max: 0,
      headers,
      parse_response: false,
      open_timeout: PLAY_PROXY_OPEN_TIMEOUT_MS,
      response_timeout: PLAY_PROXY_RESPONSE_TIMEOUT_MS,
      read_timeout: PLAY_PROXY_READ_TIMEOUT_MS,
      ...(pinnedAgent ? { agent: pinnedAgent } : {}),
      ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
    })
    const abortUpstream = () => {
      try { upstream.request?.abort?.() } catch {}
      releaseProxy()
    }
    req.on('close', abortUpstream)
    res.on('close', abortUpstream)
    upstream.on('header', (statusCode, respHeaders) => {
      if (statusCode >= 400) {
        if (!res.headersSent) res.status(statusCode).json({ error: '远程音频不可用' })
        abortUpstream()
        return
      }
      const rawMime = respHeaders['content-type']?.split(';')[0]?.trim() || ''
      if (isNonAudioContentType(rawMime)) {
        if (!res.headersSent) res.status(502).json({ error: '远程音频返回了非音频内容' })
        abortUpstream()
        return
      }
      res.setHeader('Content-Type', 'audio/mpeg')
      res.setHeader('Cache-Control', 'private, no-cache')
      if (wantsDlnaHeaders(req)) applyDlnaStreamHeaders(res, 'audio/mpeg')
      applyProxiedAudioRangeHeaders(res, req, statusCode, respHeaders)
      if (req.method === 'HEAD') {
        res.end()
        abortUpstream()
      }
    })
    upstream.on('err', (err) => {
      if (!res.headersSent) res.status(502).json({ error: formatUserError(err, '音频流传输失败') })
      abortUpstream()
    })
    if (req.method !== 'HEAD') upstream.pipe(res)
  } catch (e) {
    logPlayError('cast-audio', req, e, { status: 500 })
    if (!res.headersSent) res.status(500).json({ error: formatUserError(e, '投屏音频失败') })
  }
}

async function castCoverHandler(req, res) {
  try {
    const id = String(req.params.id || '')
    const slot = getDlnaCastSlot(id)
    if (!slot?.coverUrl) return res.status(404).json({ error: '无封面' })
    const got = await fetchCastCoverBuffer(slot.coverUrl)
    if (!got?.buf?.length) return res.status(404).json({ error: '封面不可用' })
    res.setHeader('Content-Type', got.type || 'image/jpeg')
    res.setHeader('Cache-Control', 'private, max-age=3600')
    res.setHeader('Content-Length', got.buf.length)
    if (req.method === 'HEAD') return res.status(200).end()
    res.end(got.buf)
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: formatUserError(e, '封面加载失败') })
  }
}

const MAX_PLAY_PROXIES = 8
let activePlayProxies = 0

export function getActivePlayProxyCount() {
  return activePlayProxies
}

const PLAY_PROXY_OPEN_TIMEOUT_MS = 8000
const PLAY_PROXY_RESPONSE_TIMEOUT_MS = 15000
// needle 的 read_timeout 是「整段 body 最长耗时」，不是空闲超时。
// 网络曲（尤其 FLAC）常边播边拉数分钟；30s 会把流掐断 → 浏览器卡顿几秒再 Range 续传，一首歌停好几次。
// 与 download / Subsonic 在线流一致：0 = 不限制总传输时长。
const PLAY_PROXY_READ_TIMEOUT_MS = 0
const PLAY_PROXY_MAX_REDIRECTS = 4
const NON_AUDIO_CONTENT_TYPE_RE = /^(text\/html|text\/plain|application\/json|application\/xml|text\/xml)$/i

/**
 * 仅探测单跳响应头（收到 header 即 abort，零响应体缓冲），避免对忽略 Range 的 CDN 整曲缓冲进内存。
 */
function probePlayRedirectHeader(targetUrl, headers = {}, { signal, agent } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
    }
    const lookup = agent?.options?.lookup
    const probeStream = needle.get(targetUrl, {
      follow_max: 0,
      headers: {
        ...headers,
        Range: 'bytes=0-0',
      },
      parse_response: false,
      open_timeout: Math.min(PLAY_PROXY_OPEN_TIMEOUT_MS, 5000),
      response_timeout: Math.min(PLAY_PROXY_RESPONSE_TIMEOUT_MS, 8000),
      read_timeout: 8000,
      ...(agent ? { agent } : {}),
      ...(lookup ? { lookup } : {}),
    })
    let settled = false
    const destroyProbe = () => {
      // 只销毁底层 HTTP ClientRequest；勿在 header 回调内同步 destroy(probeStream)，
      // 否则 needle 在 header 后同步执行 pipeline(resp, probeStream) 会抛 ERR_STREAM_UNABLE_TO_PIPE
      try { probeStream.request?.destroy?.() } catch {}
      try { probeStream.request?.abort?.() } catch {}
      try { probeStream.resume?.() } catch {}
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      destroyProbe()
      reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
    }
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      destroyProbe()
      fn(val)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    probeStream.on('header', (statusCode, respHeaders) => {
      finish(resolve, {
        statusCode: Number(statusCode) || 0,
        headers: respHeaders || {},
      })
    })
    probeStream.on('err', (err) => finish(reject, err))
    probeStream.on('error', (err) => finish(reject, err))
    probeStream.on('done', (err) => {
      if (err) finish(reject, err)
      else finish(resolve, { statusCode: 0, headers: {} })
    })
  })
}

/**
 * 手动跟随有限次公网跳转（每跳 SSRF 校验，零响应体缓冲），对齐浏览器直连行为。
 * 遇 SafeHttpUrlError 直接抛出（由调用方返 400）；仍用 follow_max:0 拉最终流，避免自动跳进内网。
 */
export async function resolvePlayProxyRedirects(startUrl, headers = {}, opts = {}) {
  const {
    signal,
    assertUrlFn = assertPlayRemoteUrl,
    probeHeaderFn = probePlayRedirectHeader,
    onValidated,
  } = opts
  let validated = await assertUrlFn(startUrl)
  if (typeof onValidated === 'function') onValidated(validated)
  let current = typeof validated === 'string' ? validated : validated.href
  for (let hop = 0; hop < PLAY_PROXY_MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) {
      throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
    }
    let res
    try {
      const hopAgent = createPinnedAgent(validated)
      res = await probeHeaderFn(current, headers, { signal, agent: hopAgent })
    } catch (e) {
      if (e?.code === 'ABORTED' || signal?.aborted) throw e
      break
    }
    const code = Number(res?.statusCode) || 0
    if (code >= 300 && code < 400) {
      const loc = String(res?.headers?.location || '').trim()
      if (!loc) break
      let nextRaw
      try {
        nextRaw = new URL(loc, current).href
      } catch {
        break
      }
      // 跳转落点若命中私网/回环/元数据地址，直接抛出 SafeHttpUrlError 阻断并返回 400
      validated = await assertUrlFn(nextRaw)
      if (typeof onValidated === 'function') onValidated(validated)
      current = typeof validated === 'string' ? validated : validated.href
      continue
    }
    break
  }
  return current
}

/** 上游返回 HTML/JSON 等错误页时视为不可播放，避免把错误页 pipe 给播放器 */
function isNonAudioContentType(contentType) {
  return NON_AUDIO_CONTENT_TYPE_RE.test(String(contentType || '').split(';')[0].trim())
}

playRouter.get('/cast/:id/audio.mp3', castAudioHandler)
playRouter.head('/cast/:id/audio.mp3', castAudioHandler)
playRouter.get('/cast/:id/cover.jpg', castCoverHandler)
playRouter.head('/cast/:id/cover.jpg', castCoverHandler)

/** 预热下一首 AAC 缓存，减轻连播首卡 */
playRouter.post('/smooth-warmup', async (req, res) => {
  try {
    const filePath = String(req.body?.path || req.body?.filePath || req.body?.localPath || '').trim()
    if (!filePath) return res.status(400).json({ error: '缺少文件路径' })
    if (!isAllowedMediaPath(filePath, { userId: req.user?.id })) {
      return res.status(403).json({ error: '无权访问该文件' })
    }
    const result = await warmSmoothPlayAac(filePath)
    res.json({ ok: true, ...result })
  } catch (e) {
    res.status(500).json({ error: formatUserError(e, '流畅播放预热失败') })
  }
})

export function createPlayProxyHandler(deps = {}) {
  const {
    isAllowedUrlFn = isAllowedRemoteUrl,
    assertUrlFn = assertPlayRemoteUrl,
    resolveRedirectsFn = resolvePlayProxyRedirects,
    getStreamFn = (targetUrl, opts) => needle.get(targetUrl, opts),
    clearCacheFn = clearCachedPlayUrl,
    isUserSourceDisabledFn = isUserSourceDisabled,
    hasCapabilityFn = hasCapability,
    isAllowedNonOnlineProxyUrlFn = isAllowedNonOnlineProxyUrl,
  } = deps

  return async function playProxyHandler(req, res) {
    const url = req.query.url
    const source = typeof req.query.source === 'string' ? req.query.source : ''
    const normalizedSource = source.trim().toLowerCase()
    const cacheKey = typeof req.query.ck === 'string' ? req.query.ck : ''
    const userId = req.user?.id || null

    if (userId && isUserSourceDisabledFn(userId)) {
      const allowedNonOnline = (normalizedSource === 'podcast' || normalizedSource === 'radio')
        && hasCapabilityFn(normalizedSource)
        && typeof url === 'string'
        && isAllowedNonOnlineProxyUrlFn(userId, normalizedSource, url)
      if (!allowedNonOnline) {
        const err = createSourceDisabledError('管理员已禁用当前账号的在线音源权限，仅可使用本地音乐库')
        return res.status(err.status).json({ error: err.message, code: err.code })
      }
    }

    if (activePlayProxies >= MAX_PLAY_PROXIES) {
      return res.status(503).json({ error: '播放服务繁忙，请稍后重试' })
    }

    if (!url || typeof url !== 'string' || !isAllowedUrlFn(url)) {
      return res.status(400).json({ error: '无效播放链接' })
    }

    let validatedUrl = url
    let validatedObj = null
    try {
      validatedObj = await assertUrlFn(url)
      validatedUrl = typeof validatedObj === 'string' ? validatedObj : validatedObj.href
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message || '无效播放链接', code: e.code })
    }

    // 网络电台：直播无终点，禁 Range / 禁 ICY 元数据交织，否则浏览器常报「无法解码」
    const isLiveRadio = source === 'radio'

    activePlayProxies++
    let released = false
    const releaseProxy = () => {
      if (released) return
      released = true
      activePlayProxies = Math.max(0, activePlayProxies - 1)
    }

    let aborted = false
    let upstream = null
    const redirectAbort = new AbortController()
    const abortUpstream = () => {
      if (aborted) return
      aborted = true
      try { redirectAbort.abort() } catch {}
      try { upstream?.unpipe?.(res) } catch {}
      try { upstream?.request?.destroy?.() } catch {}
      try { upstream?.request?.abort?.() } catch {}
      try { upstream?.resume?.() } catch {}
      releaseProxy()
    }

    req.on('close', abortUpstream)
    res.on('close', abortUpstream)
    res.on('finish', releaseProxy)

    if (aborted || req.destroyed || res.destroyed || res.writableEnded) {
      abortUpstream()
      return
    }

    const extraHeaders = isLiveRadio
      ? {
        'Icy-MetaData': '0',
        Accept: 'audio/mpeg,audio/aac,audio/ogg,audio/*,*/*;q=0.8',
        Connection: 'keep-alive',
        // 部分 Icecast 对无 UA 的代理更苛刻
        'User-Agent': 'LemonMusic-Radio/1.0',
      }
      : (req.headers.range ? { Range: req.headers.range } : {})
    const headers = buildMusicCdnHeaders(isLiveRadio ? '' : source, extraHeaders)

    // 点播：先安全解开 CDN 302（每跳校验公网，零响应体缓冲），再流式拉取；直播不预跟跳
    if (!isLiveRadio) {
      try {
        const probeHeaders = { ...headers }
        delete probeHeaders.Range
        validatedUrl = await resolveRedirectsFn(validatedUrl, probeHeaders, {
          signal: redirectAbort.signal,
          assertUrlFn,
          onValidated: (v) => { validatedObj = v },
        })
      } catch (e) {
        if (e?.code === 'ABORTED' || aborted || req.destroyed || res.destroyed || res.writableEnded) {
          abortUpstream()
          return
        }
        if (e instanceof SafeHttpUrlError || e?.status === 400) {
          if (cacheKey) clearCacheFn(cacheKey)
          if (!res.headersSent) {
            res.status(e.status || 400).json({ error: e.message || '无效播放链接', code: e.code })
          }
          abortUpstream()
          return
        }
        /* 非 SSRF 网络探测异常仍用原 URL 尝试 */
      }
      if (aborted || req.destroyed || res.destroyed || res.writableEnded) {
        abortUpstream()
        return
      }
    }

    /** 上游异常：失效服务端取链缓存，让前端重试时重新取链，而不是复用死链 */
    const failProxy = (status, message) => {
      if (cacheKey) clearCacheFn(cacheKey)
      if (!res.headersSent && !aborted) res.status(status).json({ error: message })
      abortUpstream()
    }

    // 直播：首包更慢常见，拉长开连/响应超时；read_timeout 仍为 0（无限流）
    // follow_max:0 — 禁止自动跳转到未校验的内网地址（SSRF）
    // 固定绑定刚校验通过的公网 IP（Pinned Agent），消除 DNS Rebinding 窗口
    const pinnedAgent = createPinnedAgent(validatedObj)
    const pinnedLookup = pinnedAgent?.options?.lookup
    try {
      upstream = getStreamFn(validatedUrl, {
        follow_max: 0,
        headers,
        parse_response: false,
        open_timeout: isLiveRadio ? Math.max(PLAY_PROXY_OPEN_TIMEOUT_MS, 15000) : PLAY_PROXY_OPEN_TIMEOUT_MS,
        response_timeout: isLiveRadio ? Math.max(PLAY_PROXY_RESPONSE_TIMEOUT_MS, 25000) : PLAY_PROXY_RESPONSE_TIMEOUT_MS,
        read_timeout: PLAY_PROXY_READ_TIMEOUT_MS,
        ...(pinnedAgent ? { agent: pinnedAgent } : {}),
        ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
      })
    } catch (err) {
      failProxy(502, formatUserError(err, isLiveRadio ? '电台流传输失败' : '音频流传输失败'))
      return
    }

    upstream.on('header', (statusCode, respHeaders) => {
      if (aborted) return
      // 非 200/206（含未解开的 3xx 重定向与 4xx/5xx）一律拒接并失效取链缓存
      if (statusCode !== 200 && statusCode !== 206) {
        const errStatus = statusCode >= 400 ? statusCode : 502
        failProxy(errStatus, isLiveRadio ? '电台流暂时不可用' : '远程音频不可用')
        return
      }
      const rawMime = respHeaders['content-type']?.split(';')[0]?.trim() || ''
      if (isNonAudioContentType(rawMime)) {
        failProxy(502, isLiveRadio ? '电台地址未返回音频流' : '远程音频返回了非音频内容')
        return
      }
      const mime = rawMime || guessMimeFromUrl(url)
      // proxy.mp3 仅在上游确实是 mp3/mpeg 时宣称 audio/mpeg；否则沿用真实类型（播客 m4a 等）
      const forceMp3Name = /proxy\.mp3/i.test(String(req.originalUrl || req.url || ''))
      const looksMpeg = /mpeg|mp3/i.test(mime) || /\.mp3(\?|#|$)/i.test(String(url))
      let outMime = forceMp3Name && looksMpeg ? 'audio/mpeg' : (mime || 'audio/mpeg')
      // Icecast 常给 application/octet-stream；直播统一声明可播类型，避免浏览器拒播
      if (isLiveRadio && (!rawMime || /octet-stream|binary/i.test(rawMime))) {
        outMime = looksMpeg || !rawMime ? 'audio/mpeg' : outMime
      }
      res.setHeader('Content-Type', outMime)
      res.setHeader('Cache-Control', isLiveRadio ? 'no-store' : 'private, no-cache')
      if (wantsDlnaHeaders(req)) applyDlnaStreamHeaders(res, outMime)

      if (isLiveRadio) {
        // 直播不可 seek：勿声明 Accept-Ranges / Content-Length，避免浏览器发 Range 把流弄坏
        if (req.method === 'HEAD') {
          if (!res.headersSent) res.status(200)
          res.end()
          abortUpstream()
        }
        return
      }

      applyProxiedAudioRangeHeaders(res, req, statusCode, respHeaders)
      if (req.method === 'HEAD') {
        res.end()
        abortUpstream()
      }
    })

    const handleUpstreamError = (err) => {
      if (cacheKey) clearCacheFn(cacheKey)
      if (!res.headersSent && !aborted) {
        res.status(502).json({
          error: formatUserError(err, isLiveRadio ? '电台流传输失败' : '音频流传输失败'),
        })
      }
      abortUpstream()
    }
    upstream.on('err', handleUpstreamError)
    upstream.on('error', handleUpstreamError)
    upstream.on('done', releaseProxy)
    upstream.on('end', releaseProxy)

    if (req.method !== 'HEAD') upstream.pipe(res)
  }
}

const playProxyHandler = createPlayProxyHandler()
playRouter.get('/proxy', playProxyHandler)
playRouter.head('/proxy', playProxyHandler)
playRouter.get('/proxy.mp3', playProxyHandler)
playRouter.head('/proxy.mp3', playProxyHandler)

const HLS_PLAYLIST_MAX_BYTES = 2 * 1024 * 1024

function isHlsPlaylistContentType(contentType) {
  const t = String(contentType || '').split(';')[0].trim().toLowerCase()
  return /mpegurl|m3u8|application\/vnd\.apple\.mpegurl|application\/x-mpegurl|audio\/mpegurl|audio\/x-mpegurl/i.test(t)
}

function looksLikeHlsPlaylistBody(buf) {
  const head = Buffer.isBuffer(buf)
    ? buf.subarray(0, Math.min(buf.length, 64)).toString('utf8')
    : String(buf || '').slice(0, 64)
  return /^\s*#EXTM3U/im.test(head)
}

function pickHlsAuthQuery(req) {
  const ticket = String(req.query?.ticket || req.streamTicket?.ticket || '').trim()
  if (ticket) return { ticket }
  const token = String(req.query?.token || req.authToken || '').trim()
  if (token) return { token }
  return {}
}

function buildHlsProxyAbs(req, targetUrl, source = 'radio') {
  const auth = pickHlsAuthQuery(req)
  const qs = new URLSearchParams()
  qs.set('url', targetUrl)
  qs.set('source', source || 'radio')
  if (auth.ticket) qs.set('ticket', auth.ticket)
  else if (auth.token) qs.set('token', auth.token)
  // 必须用根相对路径：Vite 开发态 changeOrigin 后 Host 会变成后端端口，
  // 若写成 http://127.0.0.1:7983/...，页面在 :5174 时会跨域，hls.js 拉分片失败。
  return `/api/play/hls?${qs.toString()}`
}

function rewriteHlsPlaylistText(body, playlistUrl, req, source = 'radio') {
  const lines = String(body || '').split(/\r?\n/)
  const out = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      out.push(line)
      continue
    }
    if (trimmed.startsWith('#')) {
      out.push(line.replace(/URI="([^"]+)"/gi, (_, uri) => {
        try {
          const abs = new URL(uri, playlistUrl).toString()
          if (!/^https?:\/\//i.test(abs)) return `URI="${uri}"`
          return `URI="${buildHlsProxyAbs(req, abs, source)}"`
        } catch {
          return `URI="${uri}"`
        }
      }))
      continue
    }
    try {
      const abs = new URL(trimmed, playlistUrl).toString()
      if (!/^https?:\/\//i.test(abs)) {
        out.push(line)
        continue
      }
      out.push(buildHlsProxyAbs(req, abs, source))
    } catch {
      out.push(line)
    }
  }
  return out.join('\n')
}

async function playHlsHandler(req, res) {
  const url = req.query.url
  const source = typeof req.query.source === 'string' ? req.query.source : 'radio'
  const normalizedSource = source.trim().toLowerCase() || 'radio'
  const userId = req.user?.id || null

  if (userId && isUserSourceDisabled(userId)) {
    const allowedNonOnline = normalizedSource === 'radio'
      && hasCapability('radio')
      && typeof url === 'string'
      && isAllowedNonOnlineProxyUrlOrHlsPeer(userId, 'radio', url)
    if (!allowedNonOnline) {
      const err = createSourceDisabledError('管理员已禁用当前账号的在线音源权限，仅可使用本地音乐库')
      return res.status(err.status).json({ error: err.message, code: err.code })
    }
  }

  if (activePlayProxies >= MAX_PLAY_PROXIES) {
    return res.status(503).json({ error: '播放服务繁忙，请稍后重试' })
  }

  if (!url || typeof url !== 'string' || !isAllowedRemoteUrl(url)) {
    return res.status(400).json({ error: '无效播放链接' })
  }

  let validatedUrl = url
  let validatedObj = null
  try {
    validatedObj = await assertPlayRemoteUrl(url)
    validatedUrl = typeof validatedObj === 'string' ? validatedObj : validatedObj.href
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message || '无效播放链接', code: e.code })
  }

  activePlayProxies++
  let released = false
  const releaseProxy = () => {
    if (released) return
    released = true
    activePlayProxies = Math.max(0, activePlayProxies - 1)
  }

  let aborted = false
  const abortUpstream = () => {
    if (aborted) return
    aborted = true
    releaseProxy()
  }
  req.on('close', abortUpstream)
  res.on('close', abortUpstream)
  res.on('finish', releaseProxy)

  try {
    const { safeNeedleGet } = await import('../utils/safeHttpUrl.js')
    const upstream = await safeNeedleGet(validatedUrl, {
      open_timeout: Math.max(PLAY_PROXY_OPEN_TIMEOUT_MS, 15000),
      response_timeout: Math.max(PLAY_PROXY_RESPONSE_TIMEOUT_MS, 25000),
      compressed: true,
      parse_response: false,
      headers: {
        'User-Agent': 'LemonMusic-Radio/1.0',
        Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,audio/mpegurl,audio/*,*/*;q=0.8',
        Connection: 'keep-alive',
      },
    })

    if (aborted) return
    const statusCode = Number(upstream.statusCode) || 0
    if (statusCode !== 200 && statusCode !== 206) {
      abortUpstream()
      if (!res.headersSent) {
        res.status(statusCode >= 400 ? statusCode : 502).json({ error: '电台 HLS 流暂时不可用' })
      }
      return
    }

    const rawMime = String(upstream.headers?.['content-type'] || '').split(';')[0].trim()
    let body = upstream.body
    if (Buffer.isBuffer(body) && body.length > HLS_PLAYLIST_MAX_BYTES) {
      body = body.subarray(0, HLS_PLAYLIST_MAX_BYTES)
    }

    const asPlaylist = isHlsPlaylistContentType(rawMime)
      || isHlsStreamUrl(validatedUrl)
      || looksLikeHlsPlaylistBody(body)

    if (asPlaylist) {
      const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '')
      const rewritten = rewriteHlsPlaylistText(text, validatedUrl, req, normalizedSource)
      if (!res.headersSent) {
        res.status(200)
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        // 同源相对清单为主；若仍有跨域直连，带凭证时不能用 *
        const origin = String(req.headers.origin || '').trim()
        if (origin) {
          res.setHeader('Access-Control-Allow-Origin', origin)
          res.setHeader('Access-Control-Allow-Credentials', 'true')
          res.setHeader('Vary', 'Origin')
        }
      }
      if (req.method === 'HEAD') {
        res.end()
        abortUpstream()
        return
      }
      res.end(rewritten)
      releaseProxy()
      return
    }

    // 分片（ts / aac / mp3 等）：流式转发
    const mime = rawMime
      || (/\.ts(\?|#|$)/i.test(validatedUrl) ? 'video/mp2t'
        : /\.aac(\?|#|$)/i.test(validatedUrl) ? 'audio/aac'
          : /\.m4s(\?|#|$)/i.test(validatedUrl) ? 'video/iso.segment'
            : 'application/octet-stream')
    if (!res.headersSent) {
      res.status(200)
      res.setHeader('Content-Type', mime)
      res.setHeader('Cache-Control', 'no-store')
      const origin = String(req.headers.origin || '').trim()
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Allow-Credentials', 'true')
        res.setHeader('Vary', 'Origin')
      }
      if (Buffer.isBuffer(body) && body.length) {
        res.setHeader('Content-Length', String(body.length))
      }
    }
    if (req.method === 'HEAD') {
      res.end()
      abortUpstream()
      return
    }
    if (Buffer.isBuffer(body) || typeof body === 'string') {
      res.end(body)
    } else {
      res.end()
    }
    releaseProxy()
  } catch (err) {
    abortUpstream()
    if (!res.headersSent) {
      res.status(502).json({ error: formatUserError(err, '电台 HLS 流传输失败') })
    }
  }
}

playRouter.get('/hls', playHlsHandler)
playRouter.head('/hls', playHlsHandler)

// 核心补全：不检查 online* 插件能力（停用音源包后仍可拉歌词）
playRouter.post('/lyric', async (req, res) => {
  try {
    const clientLyric = typeof req.body?.lyric === 'string' ? req.body.lyric : ''
    const clientYlyric = typeof req.body?.ylyric === 'string' ? req.body.ylyric : ''
    const source = req.body.source
    const songId = req.body.songId || req.body.songmid || req.body.hash || req.body.copyrightId || req.body.musicId
    const musicInfo = buildMusicInfo(req.body)
    const lookupSource = source === 'local' ? '' : (source || '')
    const canLookup = Boolean(songId || musicInfo.name)

    // 禁用在线源的账号：不触发外部/SDK 歌词补全，仅回传客户端自带本地歌词
    if (isUserSourceDisabled(req.user?.id)) {
      if (clientLyric) {
        return res.json({ ok: true, lyric: clientLyric, tlyric: '', rlyric: '', ylyric: clientYlyric })
      }
      return res.json({ ok: true, lyric: '', tlyric: '', rlyric: '', ylyric: '' })
    }

    // 仅本地嵌入/无法在线检索时，直接回传客户端歌词；勿因已有逐行 LRC 跳过拉取（否则永远拿不到 YRC）
    if (clientLyric && !canLookup) {
      return res.json({ ok: true, lyric: clientLyric, tlyric: '', rlyric: '', ylyric: clientYlyric })
    }
    if (!canLookup) {
      return res.json({ ok: true, lyric: '', tlyric: '', rlyric: '', ylyric: '' })
    }

    const result = await playMetaLimiter(() => withTimeout(
      fetchTrackLyric({
        source: lookupSource,
        songId,
        musicInfo: { ...musicInfo, source: lookupSource || musicInfo.source },
        meta: { ...req.body, source: lookupSource },
        useOtherSource: true,
        preferWords: Boolean(req.body?.preferWords),
        userId: req.user?.id,
      }),
      PLAY_META_TIMEOUT_MS,
      '获取歌词超时，请稍后重试',
    ))

    if (result?.lyric || result?.ylyric) {
      return res.json({ ok: true, ...result })
    }
    if (clientLyric) {
      return res.json({ ok: true, lyric: clientLyric, tlyric: '', rlyric: '', ylyric: clientYlyric })
    }
    res.json({ ok: true, lyric: '', tlyric: '', rlyric: '', ylyric: '' })
  } catch {
    res.json({ ok: true, lyric: '', tlyric: '', rlyric: '', ylyric: '' })
  }
})

// 核心补全：不检查 online* 插件能力（停用音源包后仍可拉封面）
playRouter.post('/cover', async (req, res) => {
  try {
    if (isUserSourceDisabled(req.user?.id)) {
      return res.json({ ok: true, url: '' })
    }
    const { source, coverFallback } = req.body
    const rawInfo = buildMusicInfo(req.body)
    const musicInfo = coverFallback
      ? { ...rawInfo, picUrl: '', img: '', cover: '', coverFallback: true }
      : rawInfo
    const lookupSource = source === 'local' ? '' : (source || '')
    if (lookupSource) {
      const direct = resolveCoverUrl({ ...musicInfo, source: lookupSource })
      if (direct) return res.json({ ok: true, url: direct })
    }

    const url = await playMetaLimiter(() => withTimeout(
      fetchTrackCover({
        source: lookupSource,
        musicInfo: { ...musicInfo, source: lookupSource || musicInfo.source },
        meta: { ...musicInfo, source: lookupSource },
        asBuffer: false,
        useOtherSource: true,
        userId: req.user?.id,
      }),
      PLAY_META_TIMEOUT_MS,
      '获取封面超时，请稍后重试',
    ))
    res.json({ ok: true, url: url || '' })
  } catch {
    res.json({ ok: true, url: '' })
  }
})

playRouter.get('/cover-img', async (req, res) => {
  const url = req.query.url
  if (!url || typeof url !== 'string' || !isAllowedRemoteUrl(url)) {
    return res.status(400).json({ error: '无效封面链接' })
  }
  let safeUrl = url
  try {
    safeUrl = (await assertPlayRemoteUrl(url)).href
  } catch (e) {
    return res.status(400).json({ error: e.message || '无效封面链接' })
  }
  const size = Math.min(500, Math.max(0, Number.parseInt(req.query.w, 10) || 0))
  const cacheKey = buildRemoteCoverCacheKey(safeUrl, size)
  try {
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) {
      res.setHeader('Content-Type', cached.mime || detectImageMime(cached.buffer))
      res.setHeader('Cache-Control', 'private, max-age=604800')
      res.setHeader('X-Cover-Cache', 'HIT')
      return res.send(cached.buffer)
    }
    const buf = await playMetaLimiter(() => withTimeout(
      fetchPicBuffer(safeUrl, { size, deadlineMs: 12000 }),
      15000,
      '获取封面超时，请稍后重试',
    ))
    if (!buf?.length || !isImageBuffer(buf)) return res.status(404).json({ error: '封面不可用' })
    const mime = detectImageMime(buf)
    setCachedCover(cacheKey, buf, mime)
    res.setHeader('Content-Type', mime)
    res.setHeader('Cache-Control', 'private, max-age=604800')
    res.setHeader('X-Cover-Cache', 'MISS')
    res.send(buf)
  } catch {
    if (!res.headersSent) res.status(502).json({ error: '封面加载失败' })
  }
})
