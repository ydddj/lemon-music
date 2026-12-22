/**
 * 播客公共目录同步：
 * - getpodcast.xyz：首页嵌入的 featured / rightNow / promoted（含可订阅 RSS）
 * - shenglianfm.com：分类页 RSC 卡片 + sitemap 详情页慢速补全
 * 绝不碰电视 IPTV；只收集播客 RSS 元数据。
 */
import { getDB } from '../db.js'
import {
  upsertPodcastCatalogEntries,
  getPodcastCatalogCount,
  getPodcastCatalogStatus,
} from './podcastCatalogIndex.js'
import {
  isPodwiseRssUrl,
  preferReachablePodcastRss,
} from './podcastRss.js'

/** 清掉仍指向不可达 podwise 代理的旧 GetPodcast 行（id 规则变更后的残留） */
function pruneUnreachableGetPodcastRows() {
  const db = getDB()
  if (!db) return 0
  try {
    const info = db.prepare(`
      DELETE FROM podcast_catalog_index
      WHERE source = ?
        AND rss_url LIKE '%rssgen.podwise.ai%'
    `).run(SOURCE_GETPODCAST)
    return Number(info?.changes || 0)
  } catch {
    return 0
  }
}

const SYNC_INTERVAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_PODCAST_CATALOG_INTERVAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 60_000) return raw
  return 6 * 60 * 60 * 1000
})()

const SYNC_BOOT_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_PODCAST_CATALOG_BOOT_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 4 * 60 * 1000
})()

const SYNC_INITIAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_PODCAST_CATALOG_INITIAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 20_000
})()

/** 每轮从 sitemap 补抓的详情页数量（慢速） */
const DETAIL_BATCH = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_PODCAST_CATALOG_DETAIL_BATCH || ''), 10)
  if (Number.isFinite(raw) && raw >= 1 && raw <= 40) return raw
  return 12
})()

const SOURCE_GETPODCAST = 'getpodcast'
const SOURCE_SHENGLIAN = 'shenglian'

const SHENGLIAN_CATEGORY_PAGES = [
  'https://shenglianfm.com/podcasts',
  'https://shenglianfm.com/podcasts/news',
  'https://shenglianfm.com/podcasts/tech',
  'https://shenglianfm.com/podcasts/business',
  'https://shenglianfm.com/podcasts/education',
  'https://shenglianfm.com/podcasts/health',
  'https://shenglianfm.com/podcasts/story',
  'https://shenglianfm.com/podcasts/arts',
  'https://shenglianfm.com/podcasts/sports',
  'https://shenglianfm.com/podcasts/society',
]

let timer = null
let started = false
let running = false
let lastRunAt = 0
let lastError = ''
let lastUpserted = 0
let sitemapCursor = 0
/** @type {string[]} */
let sitemapIdsCache = []
let sitemapCacheAt = 0

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchText(url, { maxBytes = 3_000_000, accept = '*/*' } = {}) {
  const { assertPublicHttpUrl, safeNeedleGet } = await import('./safeHttpUrl.js')
  await assertPublicHttpUrl(url)
  const res = await safeNeedleGet(url, {
    open_timeout: 25_000,
    response_timeout: 25_000,
    compressed: true,
    headers: {
      'User-Agent': 'LemonMusic/1.0 (+podcast-catalog; https://github.com/jia070310/lemon-music)',
      Accept: accept,
      Referer: new URL(url).origin + '/',
    },
  })
  if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`)
  let buf = res.body
  if (Buffer.isBuffer(buf)) {
    if (buf.length > maxBytes) buf = buf.subarray(0, maxBytes)
    return buf.toString('utf8')
  }
  return String(buf || '')
}

function extractJsonArrayAfterKey(html, key) {
  const marker = `"${key}":[`
  const i = html.indexOf(marker)
  if (i < 0) return null
  const start = i + marker.length - 1
  let depth = 0
  for (let j = start; j < html.length; j++) {
    const ch = html[j]
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, j + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function mapGetPodcastItem(raw, bucket = '') {
  const rssUrl = String(raw?.rssUrl || '').trim()
  const title = String(raw?.title || '').trim()
  if (!rssUrl || !title || raw?.isPaid) return null
  const tags = Array.isArray(raw?.tags) ? raw.tags.map(String) : []
  if (bucket) tags.push(bucket)
  const itunesId = String(raw?.itunesId || '').trim()
  if (itunesId && /^\d{5,15}$/.test(itunesId)) tags.push(`itunes:${itunesId}`)
  return {
    source: SOURCE_GETPODCAST,
    externalId: String(raw?.id || raw?.itunesId || '').trim(),
    title,
    author: String(raw?.author || '').trim(),
    description: String(raw?.description || '').trim(),
    imageUrl: String(raw?.cover || '').trim(),
    rssUrl,
    siteUrl: String(raw?.link || '').trim(),
    tags,
    platform: String(raw?.platform || 'getpodcast').trim(),
    popularity: Math.max(0, Number(raw?.popularity) || 0),
    itunesId,
  }
}

/** podwise 代理不可达时，用 itunesId 换成 Apple 给出的真实 RSS */
async function rewriteGetPodcastRss(items) {
  const list = Array.isArray(items) ? items : []
  const out = []
  for (let i = 0; i < list.length; i += 6) {
    const chunk = list.slice(i, i + 6)
    const resolved = await Promise.all(chunk.map(async (item) => {
      if (!item?.itunesId || !isPodwiseRssUrl(item.rssUrl)) return item
      const rssUrl = await preferReachablePodcastRss(item.rssUrl, { itunesId: item.itunesId })
      return rssUrl && rssUrl !== item.rssUrl ? { ...item, rssUrl } : item
    }))
    out.push(...resolved)
    if (i + 6 < list.length) await delay(120)
  }
  return out.map(({ itunesId, ...rest }) => rest)
}

/** 抓取 getpodcast.xyz 首页嵌入目录 */
export async function fetchGetPodcastCatalog() {
  const html = await fetchText('https://getpodcast.xyz/', { accept: 'text/html' })
  const out = []
  const seen = new Set()
  for (const key of ['featured', 'rightNow', 'promoted']) {
    const arr = extractJsonArrayAfterKey(html, key)
    if (!Array.isArray(arr)) continue
    for (const raw of arr) {
      const mapped = mapGetPodcastItem(raw, key)
      if (!mapped) continue
      const k = mapped.externalId || mapped.rssUrl
      if (seen.has(k)) continue
      seen.add(k)
      out.push(mapped)
    }
  }
  return rewriteGetPodcastRss(out)
}

function unescapeFlight(raw) {
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return String(raw || '')
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
}

/** 从声链分类页 RSC 提取卡片（含 RSS） */
export function extractShengLianCardsFromHtml(html) {
  const pushes = [...String(html || '').matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)]
  const blob = pushes.map((m) => unescapeFlight(m[1])).join('\n')
  const items = []
  const seen = new Set()
  const cardRe = /\["\$","div","([^"]+)",\{"className":"flex items-start[\s\S]*?\{"url":"([^"]+)","name":"([^"]+)"\}/g
  let m
  while ((m = cardRe.exec(blob))) {
    const id = m[1]
    const rssUrl = String(m[2] || '').trim()
    const name = String(m[3] || '').trim()
    if (!rssUrl || !/^https?:\/\//i.test(rssUrl) || seen.has(rssUrl)) continue
    const chunk = m[0]
    const titles = [...chunk.matchAll(/"children":"([^"]{2,100})"/g)]
      .map((x) => x[1])
      .filter((t) => t && !t.startsWith('@') && !/^https?:/.test(t) && t !== '声链' && !/更新于/.test(t))
    const title = titles.find((t) => /[\u4e00-\u9fff]/.test(t) || t.length >= 4) || name
    if (!title || title === '声链') continue
    const img = chunk.match(/"src":"(https:\/\/[^"]+)"/)?.[1] || ''
    const author = [...chunk.matchAll(/"children":"(@[^"]{1,60})"/g)].map((x) => x[1].replace(/^@/, ''))[0] || ''
    const tags = [...chunk.matchAll(/"span","([^"]{1,20})",\{"className":"rounded bg-brand/g)].map((x) => x[1])
    seen.add(rssUrl)
    items.push({
      source: SOURCE_SHENGLIAN,
      externalId: id,
      title,
      author,
      description: '',
      imageUrl: img,
      rssUrl,
      siteUrl: `https://shenglianfm.com/podcast/${encodeURIComponent(id)}`,
      tags,
      platform: 'shenglian',
      popularity: 1000,
    })
  }
  return items
}

export async function fetchShengLianCategoryCatalog() {
  const out = []
  const seen = new Set()
  for (const pageUrl of SHENGLIAN_CATEGORY_PAGES) {
    try {
      const html = await fetchText(pageUrl, { accept: 'text/html' })
      for (const item of extractShengLianCardsFromHtml(html)) {
        if (seen.has(item.rssUrl)) continue
        seen.add(item.rssUrl)
        out.push(item)
      }
      await delay(400)
    } catch (e) {
      console.warn('[podcast-catalog] shenglian page fail', pageUrl, e?.message || e)
    }
  }
  return out
}

async function loadShengLianSitemapIds() {
  const now = Date.now()
  if (sitemapIdsCache.length && now - sitemapCacheAt < 12 * 60 * 60 * 1000) {
    return sitemapIdsCache
  }
  const xml = await fetchText('https://shenglianfm.com/sitemap.xml', {
    accept: 'application/xml,text/xml,*/*',
    maxBytes: 2_000_000,
  })
  const ids = [...xml.matchAll(/https:\/\/shenglianfm\.com\/podcast\/([^<\s/]+)/g)]
    .map((m) => decodeURIComponent(m[1]))
    .filter(Boolean)
  sitemapIdsCache = [...new Set(ids)]
  sitemapCacheAt = now
  return sitemapIdsCache
}

function parseShengLianDetail(html, id) {
  const title = html.match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1]?.trim()
    || html.match(/<title>([^·<]+)/)?.[1]?.trim()
    || ''
  const rss = [...html.matchAll(/https?:\/\/[^"'<\s]+\.xml/g)]
    .map((m) => m[0])
    .find((u) => !/sitemap/i.test(u))
    || ''
  const image = html.match(/https:\/\/is\d+-ssl\.mzstatic\.com[^"'<\s]+/)?.[0]
    || html.match(/property="og:image" content="([^"]+)"/)?.[1]
    || ''
  const desc = html.match(/<meta name="description" content="([^"]*)"/)?.[1] || ''
  const author = html.match(/class="[^"]*text-ink-soft[^"]*"[^>]*>\s*([^<]{2,80})\s*</)?.[1]?.trim() || ''
  if (!title || !rss) return null
  return {
    source: SOURCE_SHENGLIAN,
    externalId: id,
    title,
    author: author && author !== title ? author : '',
    description: desc,
    imageUrl: image,
    rssUrl: rss,
    siteUrl: `https://shenglianfm.com/podcast/${encodeURIComponent(id)}`,
    tags: [],
    platform: 'shenglian',
    popularity: 800,
  }
}

/** 从 sitemap 慢速补全详情（每轮一批） */
export async function fetchShengLianDetailBatch() {
  const ids = await loadShengLianSitemapIds()
  if (!ids.length) return []
  const out = []
  for (let n = 0; n < DETAIL_BATCH; n++) {
    if (sitemapCursor >= ids.length) sitemapCursor = 0
    const id = ids[sitemapCursor]
    sitemapCursor += 1
    try {
      const html = await fetchText(`https://shenglianfm.com/podcast/${encodeURIComponent(id)}`, {
        accept: 'text/html',
      })
      const item = parseShengLianDetail(html, id)
      if (item) out.push(item)
    } catch {}
    await delay(350)
  }
  return out
}

export async function syncPodcastCatalogOnce({ withDetails = true } = {}) {
  if (running) return { skipped: true, reason: 'busy' }
  running = true
  lastError = ''
  lastUpserted = 0
  try {
    let total = 0
    try {
      const gp = await fetchGetPodcastCatalog()
      total += upsertPodcastCatalogEntries(gp)
      const pruned = pruneUnreachableGetPodcastRows()
      console.log(`[podcast-catalog] getpodcast +${gp.length} prune=${pruned}`)
    } catch (e) {
      console.warn('[podcast-catalog] getpodcast failed:', e?.message || e)
      lastError = e?.message || String(e)
    }

    try {
      const sl = await fetchShengLianCategoryCatalog()
      total += upsertPodcastCatalogEntries(sl)
      console.log(`[podcast-catalog] shenglian categories +${sl.length}`)
    } catch (e) {
      console.warn('[podcast-catalog] shenglian categories failed:', e?.message || e)
      lastError = e?.message || String(e)
    }

    if (withDetails) {
      try {
        const details = await fetchShengLianDetailBatch()
        total += upsertPodcastCatalogEntries(details)
        console.log(`[podcast-catalog] shenglian details +${details.length} @${sitemapCursor}`)
      } catch (e) {
        console.warn('[podcast-catalog] shenglian details failed:', e?.message || e)
      }
    }

    lastUpserted = total
    lastRunAt = Date.now()
    const status = getPodcastCatalogStatus()
    console.log(`[podcast-catalog] sync done upsert=${total} total=${status.count}`)
    return { upserted: total, ...status }
  } catch (e) {
    lastError = e?.message || String(e)
    console.warn('[podcast-catalog] sync failed:', lastError)
    throw e
  } finally {
    running = false
  }
}

export function getPodcastCatalogSyncStatus() {
  return {
    started,
    running,
    intervalMs: SYNC_INTERVAL_MS,
    lastRunAt,
    lastError,
    lastUpserted,
    sitemapCursor,
    sitemapSize: sitemapIdsCache.length,
    detailBatch: DETAIL_BATCH,
    count: getPodcastCatalogCount(),
    ...getPodcastCatalogStatus(),
  }
}

export function startPodcastCatalogWarm() {
  if (started) return
  started = true
  const boot = () => {
    syncPodcastCatalogOnce({ withDetails: true }).catch(() => {})
    timer = setInterval(() => {
      syncPodcastCatalogOnce({ withDetails: true }).catch(() => {})
    }, SYNC_INTERVAL_MS)
    timer.unref?.()
  }
  if (SYNC_INITIAL_MS <= 0) boot()
  else setTimeout(boot, SYNC_INITIAL_MS).unref?.()
  console.log(
    `[podcast-catalog] scheduler armed (first in ${Math.round(SYNC_INITIAL_MS / 1000)}s, every ${Math.round(SYNC_INTERVAL_MS / 60000)}min)`,
  )
}

export function stopPodcastCatalogWarm() {
  started = false
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

export function getPodcastCatalogBootDelayMs() {
  return SYNC_BOOT_MS
}

export { SOURCE_GETPODCAST, SOURCE_SHENGLIAN }
