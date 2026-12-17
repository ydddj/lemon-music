import { getTrackFilePath } from './trackPath.js'
import { stripStreamAuth } from './streamAuth.js'

const PLAY_URL_TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 80

/** @type {Map<string, { url: string, expiresAt: number }>} */
const cache = new Map()
/** 直连失败时回退代理：key → { proxyUrl, directUrl, mode } */
const companions = new Map()

export function playUrlCacheKey(item, source, quality = '128k', sourceApiId = '') {
  const filePath = getTrackFilePath(item)
  if (filePath) return `local:${filePath}:${quality}`
  const songId = item?.songId || item?.songmid || item?.hash || item?.copyrightId || item?.musicId || item?.id || ''
  const src = item?.source || source || ''
  const provider = String(sourceApiId || '').trim()
  return `${src}:${songId}:${quality}${provider ? `:api:${encodeURIComponent(provider)}` : ''}`
}

export function playUrlTtlForSource(source = '') {
  const s = String(source || '').toLowerCase().trim()
  if (s === 'tx' || s === 'kg') return 2.5 * 60 * 1000
  if (s === 'wy' || s === 'kw' || s === 'mg') return 4 * 60 * 1000
  return PLAY_URL_TTL_MS
}

export function setPlayUrlCompanion(key, info) {
  if (!key || !info) return
  companions.set(key, {
    proxyUrl: String(info.proxyUrl || '').trim(),
    directUrl: String(info.directUrl || '').trim(),
    mode: String(info.mode || '').trim(),
    sourceApiId: String(info.sourceApiId || '').trim(),
  })
  if (companions.size > MAX_ENTRIES) {
    const oldest = companions.keys().next().value
    if (oldest) companions.delete(oldest)
  }
}

export function getPlayUrlCompanion(key) {
  return companions.get(key) || null
}

export function clearPlayUrlCompanion(key) {
  if (key) companions.delete(key)
}

export function getCachedPlayUrl(item, source, quality = '128k', sourceApiId = '') {
  const key = playUrlCacheKey(item, source, quality, sourceApiId)
  const entry = cache.get(key)
  if (!entry) return ''
  if (Date.now() > entry.expiresAt) {
    cache.delete(key)
    return ''
  }
  return entry.url
}

export function setCachedPlayUrl(item, source, quality, url, sourceApiId = '') {
  if (!url) return
  const key = playUrlCacheKey(item, source, quality, sourceApiId)
  const src = item?.source || source || ''
  cache.set(key, {
    url: stripStreamAuth(url),
    expiresAt: Date.now() + playUrlTtlForSource(src),
  })
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
}

export function rememberLoadedPlayUrl(item, source, url, quality = '128k', sourceApiId = '') {
  if (url) setCachedPlayUrl(item, source, quality, url, sourceApiId)
}

export function clearCachedPlayUrl(item, source, quality = '128k', sourceApiId = '') {
  const key = playUrlCacheKey(item, source, quality, sourceApiId)
  cache.delete(key)
  clearPlayUrlCompanion(key)
}
