/**
 * Subsonic / OpenSubsonic Internet Radio ↔ 柠檬「我的电台」
 * @see https://opensubsonic.github.io/docs/endpoints/getinternetradiostations/
 */
import fs from 'fs'
import needle from 'needle'
import {
  addStation,
  getRadioBrowserStationByUuid,
  getStation,
  listPublicRadioCatalog,
  listStations,
  removeStation,
  resolveRadioCoverFile,
  resolveStreamUrl,
  searchRadioBrowser,
  updateStation,
} from './radioStore.js'
import {
  internetRadioIdOf,
  isInternetRadioId,
  isPublicRadioId,
  parseInternetRadioId,
  parsePublicRadioId,
  publicRadioIdOf,
} from './subsonicIds.js'
import { fetchPicBuffer, detectImageMime } from './fetchPic.js'
import {
  buildRemoteCoverCacheKey,
  getCachedCover,
  setCachedCover,
} from './coverCache.js'

export {
  internetRadioIdOf,
  isInternetRadioId,
  isPublicRadioId,
  parseInternetRadioId,
  parsePublicRadioId,
  publicRadioIdOf,
}

/** Radio Browser 公共台 → Subsonic 扩展字段 */
export function toPublicRadioStation(rb) {
  if (!rb?.url || !rb?.name) return null
  const uuid = String(rb.stationuuid || '').trim()
  const id = uuid ? publicRadioIdOf(uuid) : ''
  if (!id) return null
  const out = {
    id,
    name: rb.name || '未命名电台',
    streamUrl: rb.url || '',
    stationUuid: uuid,
    source: 'radio-browser',
  }
  if (rb.homepage) out.homePageUrl = rb.homepage
  out.coverArt = id
  if (rb.country) out.country = rb.country
  if (rb.countrycode) out.countryCode = rb.countrycode
  if (rb.tags) out.tags = rb.tags
  if (rb.language) out.language = rb.language
  if (rb.codec) out.codec = rb.codec
  if (Number(rb.bitrate) > 0) out.bitrate = Number(rb.bitrate)
  if (Number(rb.votes) > 0) out.votes = Number(rb.votes)
  if (rb.favicon) out.faviconUrl = rb.favicon
  return out
}

/** 公共目录：hot / cn / fm */
export async function getPublicRadioStations({ scope = 'hot', size = 40, offset = 0 } = {}) {
  const list = await listPublicRadioCatalog({ scope, limit: size, offset })
  return list.map(toPublicRadioStation).filter(Boolean)
}

/** 公共目录搜索 */
export async function searchPublicRadioStations({
  query = '',
  tag = '',
  countrycode = '',
  country = '',
  size = 40,
  offset = 0,
} = {}) {
  const list = await searchRadioBrowser({
    q: query,
    tag,
    countrycode,
    country,
    limit: size,
    offset,
  })
  return list.map(toPublicRadioStation).filter(Boolean)
}

async function proxyLiveStream(req, res, rawUrl) {
  let url = String(rawUrl || '').trim()
  try {
    url = await resolveStreamUrl(url)
  } catch (e) {
    return { ok: false, code: 0, message: e?.message || '电台流解析失败' }
  }
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, code: 0, message: 'Invalid stream URL' }
  }
  // Subsonic stream 无法承载 HLS 分片清单；请用柠檬 Web 收听
  if (/\.m3u8(\?|#|$)/i.test(url.split('#')[0])) {
    return { ok: false, code: 0, message: '该电台为 HLS 流，请在柠檬 Web 端收听' }
  }

  const upstream = needle.get(url, {
    follow_max: 5,
    headers: {
      'Icy-MetaData': '0',
      Accept: 'audio/mpeg,audio/aac,audio/ogg,audio/*,*/*;q=0.8',
      Connection: 'keep-alive',
      'User-Agent': 'LemonMusic-Radio/1.0',
    },
    parse_response: false,
    open_timeout: 15000,
    response_timeout: 25000,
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

  return await new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    upstream.on('header', (statusCode, respHeaders) => {
      if (aborted) return done({ ok: false, code: 0, message: 'Aborted' })
      if (statusCode >= 400) {
        abortUpstream()
        return done({ ok: false, code: 0, message: '电台流暂时不可用' })
      }
      const rawMime = respHeaders['content-type']?.split(';')[0]?.trim() || ''
      if (isNonAudioContentType(rawMime)) {
        abortUpstream()
        return done({ ok: false, code: 0, message: '电台地址未返回音频流' })
      }
      let outMime = rawMime || guessMimeFromUrl(url)
      if (!rawMime || /octet-stream|binary/i.test(rawMime)) {
        outMime = /mpeg|mp3/i.test(rawMime) || /\.mp3(\?|#|$)/i.test(url)
          ? 'audio/mpeg'
          : (outMime || 'audio/mpeg')
      }
      if (!res.headersSent) {
        res.status(200)
        res.setHeader('Content-Type', outMime)
        res.setHeader('Cache-Control', 'no-store')
      }
      done({ ok: true })
    })

    upstream.on('err', (err) => {
      abortUpstream()
      if (!res.headersSent) {
        done({ ok: false, code: 0, message: err?.message || '电台流传输失败' })
      } else {
        done({ ok: true })
      }
    })

    if (req.method !== 'HEAD') upstream.pipe(res)
  })
}

export function toInternetRadioStation(station) {
  if (!station?.id) return null
  const id = internetRadioIdOf(station.id)
  const out = {
    id,
    name: station.name || '未命名电台',
    streamUrl: station.url || '',
  }
  if (station.homepage) out.homePageUrl = station.homepage
  // OpenSubsonic：coverArt 供 getCoverArt；无图时客户端可忽略
  out.coverArt = id
  return out
}

export function listInternetRadioStations(userId) {
  return listStations(userId).map(toInternetRadioStation).filter(Boolean)
}

/**
 * 收藏到「我的电台」。
 * 官方参数：streamUrl + name + homepageUrl
 * 柠檬扩展：id=rb-… / stationUuid → 按 Radio Browser 补全并标 source=radio-browser（与 Web 收藏公共台一致）
 */
export async function createInternetRadioStation(userId, {
  streamUrl,
  name,
  homepageUrl,
  id,
  stationUuid,
  favicon,
  tags,
  source,
} = {}) {
  const uuid = String(stationUuid || '').trim()
    || parsePublicRadioId(id)
    || ''
  let payload = {
    url: streamUrl,
    name,
    source: source === 'radio-browser' || uuid ? 'radio-browser' : 'user',
  }
  if (homepageUrl !== undefined) payload.homepage = homepageUrl
  if (favicon) payload.favicon = favicon
  if (tags) payload.tags = tags
  if (uuid) payload.externalId = uuid

  if (uuid) {
    try {
      const rb = await getRadioBrowserStationByUuid(uuid)
      if (rb?.url) {
        payload = {
          url: streamUrl || rb.url,
          name: name || rb.name,
          homepage: homepageUrl !== undefined
            ? homepageUrl
            : (rb.homepage || ''),
          favicon: favicon || rb.favicon || '',
          tags: tags || rb.tags || '',
          source: 'radio-browser',
          externalId: uuid,
        }
      }
    } catch {
      // 公共目录暂不可用时仍按传入字段写入
    }
  }

  const station = await addStation(userId, payload)
  return toInternetRadioStation(station)
}

export async function updateInternetRadioStation(userId, {
  id,
  streamUrl,
  name,
  homepageUrl,
  favicon,
  tags,
} = {}) {
  const stationId = parseInternetRadioId(id) || String(id || '').trim()
  if (!stationId) throw new Error('电台不存在')
  const patch = {
    url: streamUrl,
    name,
  }
  if (homepageUrl !== undefined) patch.homepage = homepageUrl
  // 柠檬扩展：封面图 URL（与 create 的 favicon / faviconUrl 一致；官方 OpenSubsonic 无此字段）
  if (favicon !== undefined) patch.favicon = favicon
  if (tags !== undefined) patch.tags = tags
  const station = updateStation(userId, stationId, patch)
  return toInternetRadioStation(station)
}

export function deleteInternetRadioStation(userId, id) {
  const stationId = parseInternetRadioId(id) || String(id || '').trim()
  if (!stationId) return false
  return removeStation(userId, stationId)
}

function asImageResult(body, cacheKey) {
  if (!body?.length) return null
  const mime = detectImageMime(body) || 'image/jpeg'
  setCachedCover(cacheKey, body, mime)
  return { buffer: body, mime }
}

/** getCoverArt：ir-* → 本地上传封面或 favicon URL；rb-* → Radio Browser favicon */
export async function coverArtForInternetRadio(userId, id, size = 0) {
  const preferSize = Number(size) > 0 ? Math.min(500, Math.max(120, Number(size))) : 0

  if (isPublicRadioId(id)) {
    const uuid = parsePublicRadioId(id)
    if (!uuid) return null
    const rb = await getRadioBrowserStationByUuid(uuid)
    const imageUrl = String(rb?.favicon || '').trim()
    if (!imageUrl || !/^https?:\/\//i.test(imageUrl)) return null
    const cacheKey = buildRemoteCoverCacheKey(imageUrl, preferSize)
    const cached = getCachedCover(cacheKey)
    if (cached?.buffer?.length) return cached
    const body = await fetchPicBuffer(imageUrl, { size: preferSize })
    return asImageResult(body, cacheKey)
  }

  if (!isInternetRadioId(id)) return null
  const stationId = parseInternetRadioId(id)
  const station = getStation(userId, stationId)
  if (!station) return null

  const local = resolveRadioCoverFile(userId, stationId)
  if (local && fs.existsSync(local)) {
    try {
      const buf = fs.readFileSync(local)
      if (buf?.length) {
        return { buffer: buf, mime: detectImageMime(buf) || 'image/jpeg' }
      }
    } catch { /* remote fallback */ }
  }

  const imageUrl = String(station.favicon || '').trim()
  if (!imageUrl || imageUrl.startsWith('/')) return null
  if (!/^https?:\/\//i.test(imageUrl)) return null

  const cacheKey = buildRemoteCoverCacheKey(imageUrl, preferSize)
  const cached = getCachedCover(cacheKey)
  if (cached?.buffer?.length) return cached
  const body = await fetchPicBuffer(imageUrl, { size: preferSize })
  return asImageResult(body, cacheKey)
}

function guessMimeFromUrl(url) {
  const s = String(url || '').toLowerCase()
  if (/\.m4a(\?|#|$)/.test(s) || /\.aac(\?|#|$)/.test(s)) return 'audio/aac'
  if (/\.ogg(\?|#|$)/.test(s) || /\.opus(\?|#|$)/.test(s)) return 'audio/ogg'
  if (/\.wav(\?|#|$)/.test(s)) return 'audio/wav'
  if (/\.flac(\?|#|$)/.test(s)) return 'audio/flac'
  return 'audio/mpeg'
}

function isNonAudioContentType(contentType) {
  const t = String(contentType || '').toLowerCase()
  if (!t) return false
  if (t.includes('audio/') || t.includes('application/octet-stream') || t.includes('binary')) return false
  if (t.includes('json') || t.includes('html') || t.includes('text/')) return true
  return false
}

/**
 * Subsonic stream：ir-* 我的电台 / rb-* 公共目录；多数客户端直连 streamUrl。
 * 直播禁 Range / ICY 元数据，与 Web 电台代理一致。
 */
export async function streamInternetRadio(req, res, radioSubsonicId) {
  if (isPublicRadioId(radioSubsonicId)) {
    const uuid = parsePublicRadioId(radioSubsonicId)
    if (!uuid) return { ok: false, code: 70, message: 'Station not found' }
    let rb
    try {
      rb = await getRadioBrowserStationByUuid(uuid)
    } catch (e) {
      return { ok: false, code: 0, message: e?.message || '公共目录不可用' }
    }
    if (!rb?.url) return { ok: false, code: 70, message: 'Station not found' }
    return proxyLiveStream(req, res, rb.url)
  }

  const stationId = parseInternetRadioId(radioSubsonicId)
  if (!stationId) return { ok: false, code: 70, message: 'Station not found' }
  const station = getStation(req.user.id, stationId)
  if (!station?.url) return { ok: false, code: 70, message: 'Station not found' }
  return proxyLiveStream(req, res, station.url)
}
