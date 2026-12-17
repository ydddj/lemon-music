/**
 * 本机试听音频缓存（浏览器 Cache Storage + 内存热缓存 + 索引）。
 * 与服务端缓存分区完全独立：
 * - 服务端：discover-feed-cache / cover-cache / 内存 URL·专辑·歌单缓存（NAS 磁盘与进程内）
 * - 本机：仅当前浏览器，清空/限额不影响服务端
 * - 按「曲目 + 音质(+smooth)」精确匹配，不拿低音质顶高音质
 * - 转码 / 直出与播放时使用的 cacheQuality 一致
 * - 容量超限按 LRU 淘汰
 *
 * 注意：Cache Storage 需要安全上下文（HTTPS / localhost）。
 * 手机用 http://192.168.x.x 访问时 caches 不可用，必须靠内存热缓存覆盖「刚播完再切回」。
 */
import { playUrlCacheKey } from './playUrlCache.js'

const CACHE_NAME = 'lemon-play-audio-v1'
const INDEX_KEY = 'lemon-play-audio-index-v1'
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024
const MAX_SINGLE_BYTES = 80 * 1024 * 1024
/** 内存热缓存：不依赖 Secure Context，覆盖局域网 HTTP 手机访问 */
const MEMORY_MAX_ENTRIES = 8
const MEMORY_MAX_BYTES = 120 * 1024 * 1024

/** @type {{ enabled: boolean, maxBytes: number }} */
let prefs = {
  enabled: true,
  maxBytes: DEFAULT_MAX_BYTES,
}

/** @type {Map<string, string>} key -> objectURL */
const liveObjectUrls = new Map()
/** @type {Map<string, { blob: Blob, bytes: number, at: number, quality: string }>} */
const memoryBlobs = new Map()
const scheduledStores = new Map()
let activeStoreJob = null

export function setPlayAudioCachePrefs({ enabled, maxBytes } = {}) {
  if (typeof enabled === 'boolean') prefs.enabled = enabled
  if (Number.isFinite(maxBytes) && maxBytes >= 32 * 1024 * 1024) {
    prefs.maxBytes = Math.min(maxBytes, 8 * 1024 * 1024 * 1024)
  }
}

export function getPlayAudioCachePrefs() {
  return { ...prefs }
}

function canUseCacheApi() {
  try {
    return typeof caches !== 'undefined' && typeof caches.open === 'function'
  } catch {
    return false
  }
}

function readIndex() {
  try {
    const raw = localStorage.getItem(INDEX_KEY)
    if (!raw) return { entries: [], totalBytes: 0 }
    const data = JSON.parse(raw)
    const entries = Array.isArray(data?.entries) ? data.entries : []
    const totalBytes = entries.reduce((s, e) => s + (Number(e.bytes) || 0), 0)
    return { entries, totalBytes }
  } catch {
    return { entries: [], totalBytes: 0 }
  }
}

function writeIndex(index) {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify({
      entries: index.entries || [],
      totalBytes: index.totalBytes || 0,
      at: Date.now(),
    }))
  } catch {}
}

function cacheRequestForKey(key) {
  // 同源伪 URL，仅作 Cache Storage 键
  return new Request(`${location.origin}/__lemon_audio_cache__/${encodeURIComponent(key)}`, {
    method: 'GET',
  })
}

export function buildPlayAudioCacheKey(item, source, quality) {
  return playUrlCacheKey(item, source, quality || '128k')
}

function revokeLiveUrl(key) {
  const u = liveObjectUrls.get(key)
  if (!u) return
  try { URL.revokeObjectURL(u) } catch {}
  liveObjectUrls.delete(key)
}

function touchMemoryBlob(key) {
  const row = memoryBlobs.get(key)
  if (!row) return
  row.at = Date.now()
  memoryBlobs.delete(key)
  memoryBlobs.set(key, row)
}

function evictMemoryToFit(needBytes) {
  let total = 0
  for (const row of memoryBlobs.values()) total += Number(row.bytes) || 0
  while (memoryBlobs.size && (memoryBlobs.size >= MEMORY_MAX_ENTRIES || total + needBytes > MEMORY_MAX_BYTES)) {
    const oldestKey = memoryBlobs.keys().next().value
    if (!oldestKey) break
    const victim = memoryBlobs.get(oldestKey)
    memoryBlobs.delete(oldestKey)
    revokeLiveUrl(oldestKey)
    total = Math.max(0, total - (Number(victim?.bytes) || 0))
  }
}

function putMemoryBlob(key, blob, quality = '') {
  if (!key || !blob?.size) return
  if (blob.size > MAX_SINGLE_BYTES) return
  evictMemoryToFit(blob.size)
  memoryBlobs.set(key, {
    blob,
    bytes: blob.size,
    at: Date.now(),
    quality: String(quality || ''),
  })
}

/**
 * 取消尚未开始的定时入库；默认不中断已在下载的任务，否则切歌会把刚听完的歌缓存掐掉。
 * @param {{ abortActive?: boolean }} [opts]
 */
export function cancelScheduledPlayAudioStores(opts = {}) {
  const abortActive = Boolean(opts?.abortActive)
  for (const [key, job] of [...scheduledStores.entries()]) {
    const started = Boolean(job?.started)
    if (started && !abortActive) continue
    if (job.timer) clearTimeout(job.timer)
    try { job.controller.abort() } catch {}
    scheduledStores.delete(key)
    if (activeStoreJob === job) activeStoreJob = null
  }
  if (abortActive) {
    activeStoreJob = null
  }
}

/**
 * 命中本地预缓存时返回 blob: URL（调用方播完可继续持有；换键时会回收旧 URL）
 */
export async function getCachedAudioObjectUrl(item, source, quality) {
  if (!prefs.enabled) return ''
  const key = buildPlayAudioCacheKey(item, source, quality)
  if (!key) return ''

  // 1) 内存热缓存（局域网 HTTP / 刚播完立刻切回）
  try {
    const mem = memoryBlobs.get(key)
    if (mem?.blob?.size) {
      touchMemoryBlob(key)
      revokeLiveUrl(key)
      const obj = URL.createObjectURL(mem.blob)
      liveObjectUrls.set(key, obj)
      return obj
    }
  } catch {}

  // 2) Cache Storage（需安全上下文）
  if (!canUseCacheApi()) return ''
  try {
    const cache = await caches.open(CACHE_NAME)
    const hit = await cache.match(cacheRequestForKey(key))
    if (!hit || !hit.ok) return ''
    const blob = await hit.blob()
    if (!blob?.size) return ''
    putMemoryBlob(key, blob, quality)
    // 刷新 LRU
    const index = readIndex()
    const row = index.entries.find((e) => e.key === key)
    if (row) {
      row.at = Date.now()
      writeIndex(index)
    }
    revokeLiveUrl(key)
    const obj = URL.createObjectURL(blob)
    liveObjectUrls.set(key, obj)
    return obj
  } catch {
    return ''
  }
}

async function evictToFit(index, needBytes) {
  if (!canUseCacheApi()) return
  const cache = await caches.open(CACHE_NAME)
  const max = prefs.maxBytes
  let total = index.totalBytes || 0
  const entries = [...(index.entries || [])].sort((a, b) => (a.at || 0) - (b.at || 0))
  while (entries.length && total + needBytes > max) {
    const victim = entries.shift()
    if (!victim?.key) continue
    try {
      await cache.delete(cacheRequestForKey(victim.key))
    } catch {}
    revokeLiveUrl(victim.key)
    total = Math.max(0, total - (Number(victim.bytes) || 0))
  }
  index.entries = entries
  index.totalBytes = total
}

async function persistBlobToCacheStorage(key, blob, quality = '') {
  if (!canUseCacheApi() || !key || !blob?.size) return false
  if (blob.size > MAX_SINGLE_BYTES) return false
  try {
    const cache = await caches.open(CACHE_NAME)
    const exists = await cache.match(cacheRequestForKey(key))
    if (exists?.ok) {
      const index = readIndex()
      const row = index.entries.find((e) => e.key === key)
      if (row) {
        row.at = Date.now()
        writeIndex(index)
      }
      return true
    }
    const index = readIndex()
    await evictToFit(index, blob.size)
    if (index.totalBytes + blob.size > prefs.maxBytes) return false
    const mime = blob.type || 'application/octet-stream'
    const body = new Response(blob, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(blob.size),
        'X-Lemon-Audio-Key': key,
        'X-Lemon-Audio-Quality': String(quality || ''),
      },
    })
    await cache.put(cacheRequestForKey(key), body)
    index.entries = index.entries.filter((e) => e.key !== key)
    index.entries.push({
      key,
      bytes: blob.size,
      quality: String(quality || ''),
      at: Date.now(),
    })
    index.totalBytes = index.entries.reduce((s, e) => s + (Number(e.bytes) || 0), 0)
    writeIndex(index)
    return true
  } catch {
    return false
  }
}

/**
 * 后台把已成功试听的音频写入本地缓存（二次拉取，不挡开播）
 * @param {{ delayMs?: number, persistEvenIfNotPlaying?: boolean, shouldStore?: () => boolean }} [opts]
 */
export function scheduleStorePlayAudio(item, source, quality, url, opts = {}) {
  if (!prefs.enabled) return
  const key = buildPlayAudioCacheKey(item, source, quality)
  const rawUrl = String(url || '').trim()
  if (!key || !rawUrl) return
  // blob/data 已经是本地；勿再存
  if (/^(blob:|data:)/i.test(rawUrl)) return
  // 已有内存命中则不必再拉
  if (memoryBlobs.get(key)?.blob?.size) {
    // 仍尝试落盘（无 Cache API 时 no-op）
    void persistBlobToCacheStorage(key, memoryBlobs.get(key).blob, quality)
    return
  }
  // 避免并发重复写入同一键；若已有任务且要求立刻入库，可缩短 delay
  const existing = scheduledStores.get(key)
  const delayRaw = Number(opts?.delayMs)
  const delayMs = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 2500
  if (existing) {
    if (delayMs === 0 && existing.timer && !existing.started) {
      clearTimeout(existing.timer)
      existing.timer = setTimeout(() => { void existing.run?.() }, 0)
    }
    return
  }

  const job = {
    timer: 0,
    controller: new AbortController(),
    started: false,
    run: null,
  }
  scheduledStores.set(key, job)

  const finish = () => {
    if (scheduledStores.get(key) === job) scheduledStores.delete(key)
    if (activeStoreJob === job) activeStoreJob = null
  }

  const run = async () => {
    job.timer = 0
    if (scheduledStores.get(key) !== job || job.controller.signal.aborted) return finish()
    try {
      // 仅在「尚未开始拉流」时检查；切歌后也应允许把上一首写完
      if (!opts.persistEvenIfNotPlaying && typeof opts.shouldStore === 'function' && !opts.shouldStore()) {
        return finish()
      }
    } catch {
      return finish()
    }
    if (activeStoreJob && activeStoreJob !== job) {
      // 有其它入库在跑：稍后再试，勿直接丢弃（否则连播时永远存不上）
      job.timer = setTimeout(() => { void run() }, 4000)
      return
    }
    activeStoreJob = job
    job.started = true
    try {
      // 已有 Cache Storage 命中
      if (canUseCacheApi()) {
        const cache = await caches.open(CACHE_NAME)
        if (job.controller.signal.aborted) return
        const exists = await cache.match(cacheRequestForKey(key))
        if (exists?.ok) {
          const blob = await exists.blob()
          if (blob?.size) putMemoryBlob(key, blob, quality)
          const index = readIndex()
          const row = index.entries.find((e) => e.key === key)
          if (row) {
            row.at = Date.now()
            writeIndex(index)
          }
          return
        }
      }

      const res = await fetch(rawUrl, {
        credentials: 'include',
        cache: 'no-store',
        signal: job.controller.signal,
      })
      if (!res.ok) return
      const len = Number(res.headers.get('content-length') || 0)
      if (len > MAX_SINGLE_BYTES) return
      const buf = await res.arrayBuffer()
      // 已开始下载：即使被标记 abort，只要数据完整仍写入（切歌 abort 不应丢掉）
      if (!buf?.byteLength || buf.byteLength > MAX_SINGLE_BYTES) return

      const mime = res.headers.get('content-type') || 'application/octet-stream'
      const blob = new Blob([buf], { type: mime })
      putMemoryBlob(key, blob, quality)
      await persistBlobToCacheStorage(key, blob, quality)
    } catch {
      // 忽略：隐私模式 / 配额 / 网络 / abort
    } finally {
      finish()
    }
  }
  job.run = run

  // 错峰：默认延后；切歌/曲终入库传 delayMs:0
  job.timer = setTimeout(() => { void run() }, delayMs)
}

export async function getPlayAudioCacheStats() {
  const index = readIndex()
  let memoryBytes = 0
  for (const row of memoryBlobs.values()) memoryBytes += Number(row.bytes) || 0
  return {
    enabled: prefs.enabled,
    maxBytes: prefs.maxBytes,
    totalBytes: index.totalBytes || 0,
    count: (index.entries || []).length,
    memoryBytes,
    memoryCount: memoryBlobs.size,
    supported: canUseCacheApi(),
    secureContext: typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false,
  }
}

export async function clearPlayAudioCache() {
  cancelScheduledPlayAudioStores({ abortActive: true })
  for (const key of [...liveObjectUrls.keys()]) revokeLiveUrl(key)
  memoryBlobs.clear()
  try {
    if (canUseCacheApi()) await caches.delete(CACHE_NAME)
  } catch {}
  writeIndex({ entries: [], totalBytes: 0 })
}

export function formatCacheBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`
  return `${(v / 1073741824).toFixed(2)} GB`
}
