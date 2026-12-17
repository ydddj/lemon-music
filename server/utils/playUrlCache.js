/** 试听链接内存缓存（平台 CDN 链接通常很快失效，不宜缓存太久） */
const PLAY_URL_TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 120

/**
 * @typedef {{ id: string, name: string, switched: boolean, fromId: string|null, fromName: string|null }} CachedSourceInfo
 * @typedef {{ url: string, expiresAt: number, sourceId: string, platform: string, sourceInfo: CachedSourceInfo|null }} PlayUrlCacheEntry
 */

/** @type {Map<string, PlayUrlCacheEntry>} */
const cache = new Map()
/** @type {Map<string, Promise<PlayUrlCacheEntry|null>>} */
const inflightFetches = new Map()
/** @type {Map<string, number>} per-key 单调 epoch，防止慢速老 inflight 覆盖期间清理或新写入的缓存 */
const keyEpochs = new Map()
let nextEpochSeq = 0

function getKeyEpoch(key) {
  return key ? (keyEpochs.get(key) || 0) : 0
}

function bumpKeyEpoch(key) {
  if (!key) return 0
  const seq = ++nextEpochSeq
  if (keyEpochs.has(key)) keyEpochs.delete(key)
  keyEpochs.set(key, seq)
  if (keyEpochs.size > MAX_ENTRIES * 4) {
    for (const k of keyEpochs.keys()) {
      if (keyEpochs.size <= MAX_ENTRIES * 2) break
      if (!cache.has(k) && !inflightFetches.has(k)) {
        keyEpochs.delete(k)
      }
    }
  }
  return seq
}

function sanitizeSourceInfo(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id) return null
  return {
    id,
    name: String(raw.name || id).trim() || id,
    switched: Boolean(raw.switched),
    fromId: raw.fromId ? String(raw.fromId).trim() : null,
    fromName: raw.fromName ? String(raw.fromName).trim() : null,
  }
}

function cloneEntry(entry) {
  if (!entry) return null
  return {
    url: entry.url,
    expiresAt: entry.expiresAt,
    sourceId: entry.sourceId || '',
    platform: entry.platform || '',
    sourceInfo: entry.sourceInfo ? { ...entry.sourceInfo } : null,
  }
}

export function buildPlayUrlCacheKey(source, songId, quality = '128k', sourceApiId = '') {
  const provider = String(sourceApiId || '').trim()
  return `${source || ''}:${songId || ''}:${quality || '128k'}${provider ? `@${encodeURIComponent(provider)}` : ''}`
}

/** QQ/酷狗等 vkey 更短命，缩短缓存降低「死链复播」 */
export function playUrlTtlForSource(source = '') {
  const s = String(source || '').toLowerCase().trim()
  if (s === 'tx' || s === 'kg') return 2.5 * 60 * 1000
  if (s === 'wy' || s === 'kw' || s === 'mg') return 4 * 60 * 1000
  return PLAY_URL_TTL_MS
}

export function getCachedPlayUrlEntry(key) {
  if (!key) return null
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    cache.delete(key)
    return null
  }
  return cloneEntry(entry)
}

export function getCachedPlayUrl(key) {
  const entry = getCachedPlayUrlEntry(key)
  return entry ? entry.url : ''
}

export function setCachedPlayUrl(key, url, ttlOrOpts = PLAY_URL_TTL_MS, extraOpts = null) {
  if (!key || !url) return
  let ttlMs = PLAY_URL_TTL_MS
  let opts = {}
  if (typeof ttlOrOpts === 'number') {
    ttlMs = Number.isFinite(ttlOrOpts) ? ttlOrOpts : PLAY_URL_TTL_MS
    if (extraOpts && typeof extraOpts === 'object') opts = extraOpts
  } else if (ttlOrOpts && typeof ttlOrOpts === 'object') {
    opts = ttlOrOpts
    if (opts.ttlMs != null && Number.isFinite(Number(opts.ttlMs))) {
      ttlMs = Number(opts.ttlMs)
    }
  }
  const sourceInfo = sanitizeSourceInfo(opts.sourceInfo)
  const sourceId = String(opts.sourceId || sourceInfo?.id || '').trim()
  const platform = String(opts.platform || '').trim().toLowerCase()
  const entry = {
    url: String(url),
    expiresAt: Date.now() + ttlMs,
    sourceId,
    platform,
    sourceInfo,
  }
  if (cache.has(key)) cache.delete(key)
  cache.set(key, entry)
  bumpKeyEpoch(key)
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
}

export function clearCachedPlayUrl(key) {
  if (!key) return
  cache.delete(key)
  inflightFetches.delete(key)
  bumpKeyEpoch(key)
}

export function clearCachedPlayUrlsBySource(sourceId, platform = '') {
  const sid = String(sourceId || '').trim()
  if (!sid) return 0
  const plat = String(platform || '').trim().toLowerCase()
  let removed = 0
  for (const [key, entry] of cache.entries()) {
    if (entry.sourceId !== sid) continue
    if (plat) {
      const entryPlat = entry.platform || String(key).split(':')[0].toLowerCase()
      if (entryPlat !== plat) continue
    }
    cache.delete(key)
    inflightFetches.delete(key)
    bumpKeyEpoch(key)
    removed += 1
  }
  return removed
}

export function trimPlayUrlCache(keepEntries = 40) {
  if (keepEntries <= 0) {
    for (const key of new Set([...cache.keys(), ...inflightFetches.keys()])) {
      bumpKeyEpoch(key)
    }
    cache.clear()
    inflightFetches.clear()
    return
  }
  while (cache.size > keepEntries) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
}

export function getPlayUrlCacheStats() {
  return { size: cache.size, maxEntries: MAX_ENTRIES, inflight: inflightFetches.size }
}

function normalizeFetchedResult(result) {
  if (!result) return null
  if (typeof result === 'string') {
    return result ? { url: result, sourceId: '', platform: '', sourceInfo: null } : null
  }
  if (typeof result === 'object' && result.url) {
    return {
      url: String(result.url),
      ttlMs: result.ttlMs,
      sourceId: result.sourceId,
      platform: result.platform,
      sourceInfo: result.sourceInfo,
    }
  }
  return null
}

/**
 * 合并同一首歌的并发取链请求并返回完整缓存条目（含 sourceInfo）。
 * @param {string} key
 * @param {() => Promise<string | { url: string, ttlMs?: number, sourceId?: string, platform?: string, sourceInfo?: CachedSourceInfo|null }>} fetcher 应返回原始 CDN 直链或含元数据对象
 * @param {{ bypassCache?: boolean, ttlMs?: number }} [opts]
 */
export async function getOrFetchPlayUrlEntry(key, fetcher, { bypassCache = false, ttlMs } = {}) {
  if (!bypassCache) {
    const cached = getCachedPlayUrlEntry(key)
    if (cached) return { ...cached, cached: true }

    const pending = inflightFetches.get(key)
    if (pending) {
      const shared = await pending
      return shared ? { ...cloneEntry(shared), cached: false } : null
    }
  }

  const fallbackTtlMs = Number(ttlMs) > 0 ? Number(ttlMs) : PLAY_URL_TTL_MS
  const startEpoch = getKeyEpoch(key)
  const promise = Promise.resolve()
    .then(fetcher)
    .then((raw) => {
      const normalized = normalizeFetchedResult(raw)
      if (!normalized?.url) return null
      const effectiveTtlMs = normalized.ttlMs != null && Number.isFinite(Number(normalized.ttlMs))
        ? Number(normalized.ttlMs)
        : fallbackTtlMs
      // 仅当期间未发生 clear / bypassCache 新写入时回写缓存，防止慢速老 inflight 覆盖新缓存
      if (getKeyEpoch(key) === startEpoch) {
        setCachedPlayUrl(key, normalized.url, { ...normalized, ttlMs: effectiveTtlMs })
        const stored = getCachedPlayUrlEntry(key)
        if (stored) return stored
      }
      const sourceInfo = sanitizeSourceInfo(normalized.sourceInfo)
      return {
        url: normalized.url,
        expiresAt: Date.now() + effectiveTtlMs,
        sourceId: String(normalized.sourceId || sourceInfo?.id || '').trim(),
        platform: String(normalized.platform || '').trim().toLowerCase(),
        sourceInfo,
      }
    })
    .finally(() => {
      if (!bypassCache && inflightFetches.get(key) === promise) {
        inflightFetches.delete(key)
      }
    })

  if (!bypassCache) inflightFetches.set(key, promise)
  const entry = await promise
  return entry ? { ...cloneEntry(entry), cached: false } : null
}

/**
 * 合并同一首歌的并发取链请求（向后兼容，返回 URL 字符串）。
 * @param {string} key
 * @param {() => Promise<string>} fetcher 应返回「原始 CDN 直链」
 * @param {{ bypassCache?: boolean, ttlMs?: number }} [opts]
 */
export async function getOrFetchPlayUrl(key, fetcher, opts = {}) {
  const entry = await getOrFetchPlayUrlEntry(key, fetcher, opts)
  return entry?.url || ''
}
