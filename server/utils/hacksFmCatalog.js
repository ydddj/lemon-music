/**
 * 国内 FM 收音机公共目录（来自 iptv.hacks.tools「FM 收音机源」同源数据）。
 * - 只拉取 radio/m3u 电台列表，绝不碰 IPTV 电视直播源
 * - 写入 radio_browser_index，uuid 前缀 htfm-，tags 含 hacks-fm
 * - 定时全量刷新，过期条目按前缀清理
 */
import { createHash } from 'crypto'
import {
  upsertRadioBrowserStations,
  pruneRadioBrowserStationsByUuidPrefix,
  getRadioBrowserIndexCount,
} from './radioBrowserIndex.js'

export const HACKS_FM_UUID_PREFIX = 'htfm-'
export const HACKS_FM_TAG = 'hacks-fm'

/** 与 iptv.hacks.tools FM 区同源：fanmingming/live 的电台 m3u（非电视） */
const FM_PLAYLIST_URLS = [
  // iptv.hacks.tools「FM 收音机源」同源（fanmingming/live），仅电台 m3u，不含电视 IPTV
  'https://cdn.jsdelivr.net/gh/fanmingming/live@master/radio/m3u/fm.m3u',
  'https://cdn.jsdelivr.net/gh/fanmingming/live@master/radio/m3u/index.m3u',
]

/** 默认 6 小时（站点自称数小时更新）；可用环境变量覆盖 */
const SYNC_INTERVAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_HACKS_FM_INTERVAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 60_000) return raw
  return 6 * 60 * 60 * 1000
})()

const SYNC_BOOT_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_HACKS_FM_BOOT_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 3 * 60 * 1000
})()

const SYNC_INITIAL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_HACKS_FM_INITIAL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return 30_000
})()

let timer = null
let started = false
let running = false
let lastRunAt = 0
let lastError = ''
let lastUpserted = 0
let lastPruned = 0
let lastSourceUrl = ''
let lastStationCount = 0

function fmStationUuid(url) {
  const hash = createHash('sha1').update(String(url || '').trim()).digest('hex').slice(0, 32)
  return `${HACKS_FM_UUID_PREFIX}${hash}`
}

function buildTags(groupTitle) {
  const group = String(groupTitle || '').trim()
  if (!group) return HACKS_FM_TAG
  if (group === HACKS_FM_TAG) return HACKS_FM_TAG
  return `${HACKS_FM_TAG},${group}`
}

function isOverseasGroup(group) {
  return /境外|国际|海外/i.test(String(group || ''))
}

function mapEntryToStation(entry, index) {
  const url = String(entry?.url || '').trim()
  const name = String(entry?.name || '').trim()
  if (!url || !name) return null
  const group = String(entry?.tags || '').trim()
  const overseas = isOverseasGroup(group)
  return {
    stationuuid: fmStationUuid(url),
    name,
    url,
    homepage: '',
    favicon: String(entry?.favicon || '').trim(),
    tags: buildTags(group),
    country: overseas ? '' : 'China',
    countrycode: overseas ? '' : 'CN',
    language: overseas ? '' : 'chinese',
    codec: /\.m3u8(\?|#|$)/i.test(url.split('#')[0]) ? 'HLS' : '',
    bitrate: 0,
    // 适度票数：进得了国内目录，但不压过 Radio Browser 热门
    votes: Math.max(1, 40 - Math.floor(index / 40)),
  }
}

async function fetchFmPlaylistText() {
  const { parsePlaylistEntries } = await import('./radioStore.js')
  const { assertPublicHttpUrl, safeNeedleGet } = await import('./safeHttpUrl.js')
  let lastErr = null
  for (const listUrl of FM_PLAYLIST_URLS) {
    try {
      await assertPublicHttpUrl(listUrl)
      const res = await safeNeedleGet(listUrl, {
        open_timeout: 25_000,
        response_timeout: 25_000,
        compressed: true,
        headers: {
          'User-Agent': 'LemonMusic/1.0 (+https://github.com/jia070310/lemon-music; radio-fm-catalog)',
          Accept: '*/*',
        },
      })
      if (res.statusCode >= 400) {
        lastErr = new Error(`HTTP ${res.statusCode}`)
        continue
      }
      let buf = res.body
      if (Buffer.isBuffer(buf)) {
        if (buf.length > 2 * 1024 * 1024) buf = buf.subarray(0, 2 * 1024 * 1024)
        buf = buf.toString('utf8')
      } else {
        buf = String(buf || '')
      }
      if (!/#EXTINF:/i.test(buf)) {
        lastErr = new Error('not an m3u playlist')
        continue
      }
      const entries = parsePlaylistEntries(buf, listUrl)
      if (!entries.length) {
        lastErr = new Error('empty playlist')
        continue
      }
      return { listUrl, entries }
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('无法拉取 FM 电台列表')
}

/** 立刻同步一次；返回写入条数 */
export async function syncHacksFmCatalogOnce() {
  if (running) return { skipped: true, reason: 'busy' }
  running = true
  lastError = ''
  try {
    const { listUrl, entries } = await fetchFmPlaylistText()
    const stations = []
    const seenUrl = new Set()
    for (let i = 0; i < entries.length; i++) {
      const mapped = mapEntryToStation(entries[i], i)
      if (!mapped) continue
      const key = mapped.url
      if (seenUrl.has(key)) continue
      seenUrl.add(key)
      stations.push(mapped)
    }
    lastUpserted = upsertRadioBrowserStations(stations)
    lastPruned = pruneRadioBrowserStationsByUuidPrefix(
      HACKS_FM_UUID_PREFIX,
      stations.map((s) => s.stationuuid),
    )
    lastSourceUrl = listUrl
    lastStationCount = stations.length
    lastRunAt = Date.now()
    console.log(
      `[hacks-fm] sync +${lastUpserted} prune=${lastPruned} stations=${stations.length} src=${listUrl}`,
    )
    return {
      upserted: lastUpserted,
      pruned: lastPruned,
      stations: stations.length,
      sourceUrl: listUrl,
    }
  } catch (e) {
    lastError = e?.message || String(e)
    console.warn('[hacks-fm] sync failed:', lastError)
    throw e
  } finally {
    running = false
  }
}

export function getHacksFmCatalogStatus() {
  return {
    started,
    running,
    intervalMs: SYNC_INTERVAL_MS,
    lastRunAt,
    lastError,
    lastUpserted,
    lastPruned,
    lastSourceUrl,
    lastStationCount,
    indexCount: getRadioBrowserIndexCount(),
    uuidPrefix: HACKS_FM_UUID_PREFIX,
    tag: HACKS_FM_TAG,
  }
}

export function startHacksFmCatalogWarm() {
  if (started) return
  started = true
  const boot = () => {
    syncHacksFmCatalogOnce().catch(() => {})
    timer = setInterval(() => {
      syncHacksFmCatalogOnce().catch(() => {})
    }, SYNC_INTERVAL_MS)
    timer.unref?.()
  }
  const delay = Math.max(0, SYNC_INITIAL_MS)
  if (delay <= 0) boot()
  else setTimeout(boot, delay).unref?.()
  console.log(
    `[hacks-fm] scheduler armed (first in ${Math.round(delay / 1000)}s, every ${Math.round(SYNC_INTERVAL_MS / 60000)}min; process boot delay separate)`,
  )
}

export function stopHacksFmCatalogWarm() {
  started = false
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

