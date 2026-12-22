import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import needle from 'needle'
import { getDB } from '../db.js'
import { getAppCacheSubdir } from './appPaths.js'
import {
  ensureRadioBrowserIndexTables,
  getRadioBrowserIndexCount,
  getRadioBrowserStationByUrlFromIndex,
  getRadioBrowserStationFromIndex,
  isRadioIndexFreshEnough,
  localIndexEnough,
  searchRadioBrowserIndex,
  upsertRadioBrowserStations,
} from './radioBrowserIndex.js'

const PLAYLIST_MAX_BYTES = 2 * 1024 * 1024
const PLAYLIST_TIMEOUT_MS = 20000
const RB_TIMEOUT_MS = 15000
const RB_USER_AGENT = 'LemonMusic/1.0 (https://github.com/jia070310/lemon-muisc)'

let rbBaseCache = { url: '', at: 0 }

function radioCoverDir(userId) {
  return getAppCacheSubdir(path.join('radio-covers', String(userId || 'anon')))
}

function radioCoverFilePath(userId, stationId, ext = '.jpg') {
  const safeExt = /^\.(jpe?g|png|webp|gif)$/i.test(ext) ? ext.toLowerCase().replace('jpeg', 'jpg') : '.jpg'
  return path.join(radioCoverDir(userId), `${stationId}${safeExt}`)
}

export function resolveRadioCoverFile(userId, stationId) {
  const dir = radioCoverDir(userId)
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif']) {
    const fp = path.join(dir, `${stationId}${ext}`)
    try {
      if (fs.existsSync(fp)) return fp
    } catch {}
  }
  return ''
}

function removeRadioCoverFiles(userId, stationId) {
  const dir = radioCoverDir(userId)
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif']) {
    try { fs.unlinkSync(path.join(dir, `${stationId}${ext}`)) } catch {}
  }
}

function parseDataImage(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i)
  if (!m) return null
  const mime = m[1].toLowerCase()
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
  if (!buf.length || buf.length > 6 * 1024 * 1024) return null
  const ext = mime.includes('png') ? '.png'
    : mime.includes('webp') ? '.webp'
      : mime.includes('gif') ? '.gif'
        : '.jpg'
  return { buf, ext }
}

function customCoverApiUrl(stationId) {
  return `/api/radio/stations/${encodeURIComponent(stationId)}/cover?v=${Date.now()}`
}

function applyCoverValue(userId, stationId, raw) {
  const value = String(raw || '').trim()
  if (!value) {
    removeRadioCoverFiles(userId, stationId)
    return ''
  }
  if (/^data:image\//i.test(value)) {
    const parsed = parseDataImage(value)
    if (!parsed) throw new Error('封面图片无效或过大（最大 6MB）')
    removeRadioCoverFiles(userId, stationId)
    const fp = radioCoverFilePath(userId, stationId, parsed.ext)
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    fs.writeFileSync(fp, parsed.buf)
    return customCoverApiUrl(stationId)
  }
  if (/^https?:\/\//i.test(value)) {
    removeRadioCoverFiles(userId, stationId)
    return value.slice(0, 2000)
  }
  if (value.startsWith('/api/radio/stations/')) {
    return value.slice(0, 500)
  }
  throw new Error('封面请使用图片链接，或上传本地图片')
}

export function ensureRadioTables() {
  const db = getDB()
  if (!db) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS radio_stations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      homepage TEXT DEFAULT '',
      favicon TEXT DEFAULT '',
      tags TEXT DEFAULT '',
      source TEXT DEFAULT 'user',
      external_id TEXT DEFAULT '',
      created_at INTEGER DEFAULT (unixepoch()),
      UNIQUE(user_id, url)
    );
    CREATE INDEX IF NOT EXISTS idx_radio_stations_user ON radio_stations(user_id, created_at DESC);
  `)
  ensureRadioBrowserIndexTables()
}

function rowToStation(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name || '',
    url: row.url || '',
    homepage: row.homepage || '',
    favicon: row.favicon || '',
    tags: row.tags || '',
    source: row.source || 'user',
    externalId: row.external_id || '',
    addedAt: Number(row.created_at) || 0,
  }
}

export function listStations(userId) {
  ensureRadioTables()
  const db = getDB()
  if (!db) return []
  const rows = db.prepare(
    'SELECT * FROM radio_stations WHERE user_id = ? ORDER BY created_at DESC',
  ).all(String(userId))
  return rows.map(rowToStation)
}

export function getStation(userId, stationId) {
  ensureRadioTables()
  const db = getDB()
  if (!db) return null
  const row = db.prepare(
    'SELECT * FROM radio_stations WHERE user_id = ? AND id = ?',
  ).get(String(userId), String(stationId || '').trim())
  return rowToStation(row)
}

export function getStationForUser(userId, stationId) {
  return getStation(userId, stationId)
}

function normalizeHttpUrl(raw) {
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

const IMPORT_PLAYLIST_MAX_STATIONS = 500

function playlistPathname(url) {
  try {
    return new URL(String(url || '')).pathname.toLowerCase()
  } catch {
    return String(url || '').split(/[?#]/)[0].toLowerCase()
  }
}

function looksLikePlaylistUrl(url) {
  return /\.(m3u8?|pls)$/i.test(playlistPathname(url))
}

/** 分类电台列表（.m3u / .pls），不含 HLS 媒体清单 .m3u8 */
export function isStationListPlaylistUrl(url) {
  const p = playlistPathname(url)
  if (/\.m3u8$/i.test(p)) return false
  return /\.m3u$/i.test(p) || /\.pls$/i.test(p)
}

export function isHlsStreamUrl(url) {
  return /\.m3u8(\?|#|$)/i.test(String(url || '').split('#')[0])
}

function isHlsUrl(url) {
  return isHlsStreamUrl(url)
}

/** HLS 媒体/主播放列表特征（勿当「多台导入」） */
function isHlsMediaOrMasterPlaylist(text) {
  return /#EXT-X-(TARGETDURATION|MEDIA-SEQUENCE|STREAM-INF|KEY|MAP|ENDLIST|PLAYLIST-TYPE|BYTERANGE|DISCONTINUITY)/i
    .test(String(text || ''))
}

function resolvePlaylistHref(raw, baseUrl = '') {
  let u = String(raw || '').trim()
  if (!u || u.startsWith('#')) return ''
  if (baseUrl && !/^https?:\/\//i.test(u)) {
    try { u = new URL(u, baseUrl).toString() } catch { return '' }
  }
  if (!/^https?:\/\//i.test(u)) return ''
  return u
}

function parsePlaylistBody(text, baseUrl = '') {
  return parsePlaylistEntries(text, baseUrl).map((e) => e.url).filter(Boolean)
}

/**
 * 解析 m3u / pls 为电台条目（含 EXTINF 名称、封面、分组）。
 * @returns {{ name: string, url: string, favicon: string, tags: string }[]}
 */
export function parsePlaylistEntries(text, baseUrl = '') {
  const body = String(text || '').replace(/^\uFEFF/, '')
  const entries = []

  if (/^\s*\[playlist\]/im.test(body)) {
    /** @type {Map<number, { url?: string, name?: string }>} */
    const byIdx = new Map()
    const touch = (idx) => {
      let row = byIdx.get(idx)
      if (!row) {
        row = {}
        byIdx.set(idx, row)
      }
      return row
    }
    for (const line of body.split(/\r?\n/)) {
      const file = /^\s*File(\d+)\s*=\s*(.+)\s*$/i.exec(line)
      if (file) {
        const url = resolvePlaylistHref(file[2], baseUrl)
        if (url) touch(Number(file[1])).url = url
        continue
      }
      const title = /^\s*Title(\d+)\s*=\s*(.+)\s*$/i.exec(line)
      if (title) {
        touch(Number(title[1])).name = String(title[2] || '').trim()
      }
    }
    const idxs = [...byIdx.keys()].sort((a, b) => a - b)
    for (const i of idxs) {
      const row = byIdx.get(i)
      if (!row?.url) continue
      entries.push({
        name: row.name || '',
        url: row.url,
        favicon: '',
        tags: '',
      })
    }
    return entries
  }

  let pending = null
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    if (/^#EXTINF:/i.test(t)) {
      const comma = t.indexOf(',')
      const meta = comma >= 0 ? t.slice(8, comma) : t.slice(8)
      const name = comma >= 0 ? t.slice(comma + 1).trim() : ''
      const logo = /(?:tvg-logo|logo)="([^"]*)"/i.exec(meta)?.[1]
        || /(?:tvg-logo|logo)=([^\s,]+)/i.exec(meta)?.[1]
        || ''
      const group = /group-title="([^"]*)"/i.exec(meta)?.[1]
        || /group-title=([^\s,]+)/i.exec(meta)?.[1]
        || ''
      pending = {
        name,
        favicon: logo ? resolvePlaylistHref(logo, baseUrl) || logo : '',
        tags: group,
      }
      continue
    }
    if (t.startsWith('#')) continue
    const url = resolvePlaylistHref(t, baseUrl)
    if (!url) {
      pending = null
      continue
    }
    entries.push({
      name: pending?.name || '',
      url,
      favicon: pending?.favicon || '',
      tags: pending?.tags || '',
    })
    pending = null
  }
  return entries
}

async function fetchText(url) {
  const { assertPublicHttpUrl, safeNeedleGet } = await import('./safeHttpUrl.js')
  await assertPublicHttpUrl(url)
  const res = await safeNeedleGet(url, {
    open_timeout: PLAYLIST_TIMEOUT_MS,
    response_timeout: PLAYLIST_TIMEOUT_MS,
    compressed: true,
    headers: {
      'User-Agent': RB_USER_AGENT,
      Accept: '*/*',
    },
  })
  if (res.statusCode >= 400) {
    throw new Error(`拉取失败 HTTP ${res.statusCode}`)
  }
  let buf = res.body
  if (Buffer.isBuffer(buf)) {
    if (buf.length > PLAYLIST_MAX_BYTES) buf = buf.subarray(0, PLAYLIST_MAX_BYTES)
    return buf.toString('utf8')
  }
  return String(buf || '')
}

function shouldImportAsStationList(url, text, entries) {
  if (!entries?.length) return false
  if (isHlsUrl(url) || isHlsMediaOrMasterPlaylist(text)) return false
  if (isStationListPlaylistUrl(url)) return true
  // 无扩展名但含多条带名称的 EXTINF 流（同类分类列表）
  return entries.length > 1 && entries.some((e) => e.name)
}

/**
 * 网关式电台地址（如 radio.0472.org/?id=）本身不像 m3u8，跟随跳转后才是 HLS。
 * 必须拿到最终 URL 作为分片相对路径的 base，否则会一直缓冲。
 */
async function resolveOpaqueGatewayStream(url) {
  const { assertPublicHttpUrl, safeNeedleRequest } = await import('./safeHttpUrl.js')
  await assertPublicHttpUrl(url)
  const res = await safeNeedleRequest('get', url, null, {
    open_timeout: 12_000,
    response_timeout: 12_000,
    compressed: true,
    decode_body: false,
    headers: {
      'User-Agent': RB_USER_AGENT,
      Accept: '*/*',
      Range: 'bytes=0-8191',
      'Icy-MetaData': '1',
    },
  }, { maxRedirects: 6 })
  const status = Number(res?.statusCode) || 0
  if (status === 401 || status === 403 || status === 404 || status >= 500) {
    throw new Error(`电台流不可用（HTTP ${status}）`)
  }
  const finalUrl = String(res?.finalUrl || url).trim() || url
  let body = res?.body
  if (typeof body === 'string') body = Buffer.from(body)
  if (!Buffer.isBuffer(body)) body = Buffer.alloc(0)
  const head = body.subarray(0, Math.min(body.length, 256)).toString('utf8')
  const headers = res?.headers || {}
  const ct = String(headers['content-type'] || headers['Content-Type'] || '')
  const hlsBody = /^\s*#EXTM3U/im.test(head) || isHlsMediaOrMasterPlaylist(head)
  const hlsType = /mpegurl|m3u8/i.test(ct)
  if (isHlsUrl(finalUrl) || hlsBody || hlsType) return finalUrl
  return finalUrl
}

function looksLikeOpaqueRadioGateway(url) {
  try {
    const u = new URL(String(url || ''))
    const host = u.hostname.toLowerCase()
    if (host === 'radio.0472.org' || host.endsWith('.0472.org')) return true
    // 无明确扩展名的查询型网关（?id= / ?channel=）
    if (!/\.(mp3|aac|m4a|ogg|opus|flac|m3u8?|pls)(\?|#|$)/i.test(u.pathname + u.search)) {
      if (/[?&](id|channel|sid|stream)=/i.test(u.search)) return true
    }
  } catch {}
  return false
}

/**
 * 解析直链 / m3u / pls，返回可播的 http(s) 音频流地址（含 HLS .m3u8，由前端 hls.js 播放）。
 */
export async function resolveStreamUrl(inputUrl) {
  const url = normalizeHttpUrl(inputUrl)
  if (!url) throw new Error('流地址无效，需为 http(s) 链接')
  const { assertPublicHttpUrl } = await import('./safeHttpUrl.js')
  await assertPublicHttpUrl(url)

  // 已是 HLS 清单：原样返回，交给播放端
  if (isHlsUrl(url) && !isStationListPlaylistUrl(url)) {
    return url
  }

  // 网关跳转型：先解析到真实 HLS/音频，避免当普通代理一直缓冲
  if (!looksLikePlaylistUrl(url) && looksLikeOpaqueRadioGateway(url)) {
    return resolveOpaqueGatewayStream(url)
  }

  if (!looksLikePlaylistUrl(url)) {
    return url
  }

  const text = await fetchText(url)
  const entries = parsePlaylistEntries(text, url)
  const candidates = entries.map((e) => e.url).filter(Boolean)
  if (!candidates.length) throw new Error('播放列表中没有可用的音频地址')

  // 分类多台列表不应被「取第一条」当单台流；调用方应走 import
  if (shouldImportAsStationList(url, text, entries)) {
    throw new Error('这是电台列表地址，请使用「导入播放列表」批量添加')
  }

  const pickPlayable = (list) => {
    // 优先普通直链，其次允许 HLS
    const nonPlaylist = list.find((u) => !looksLikePlaylistUrl(u) || isHlsUrl(u))
    if (nonPlaylist) return nonPlaylist
    const nestedPls = list.find((u) => looksLikePlaylistUrl(u) && !isHlsUrl(u))
    return nestedPls || ''
  }

  let chosen = pickPlayable(candidates)
  if (!chosen) {
    const first = candidates[0]
    if (looksLikePlaylistUrl(first) && first !== url && !isHlsUrl(first)) {
      const nested = await fetchText(first)
      const nestedUrls = parsePlaylistBody(nested, first)
      chosen = pickPlayable(nestedUrls) || nestedUrls[0] || ''
    }
  }
  if (!chosen) chosen = candidates[0]
  await assertPublicHttpUrl(chosen)
  return chosen
}

/**
 * 从分类 .m3u / .pls（如 live.hacks.tools 电台分类）批量导入「我的电台」。
 */
export async function importStationsFromPlaylist(userId, playlistUrl, opts = {}) {
  ensureRadioTables()
  const url = normalizeHttpUrl(playlistUrl)
  if (!url) throw new Error('请填写有效的播放列表地址（http/https）')

  const text = await fetchText(url)
  const entries = parsePlaylistEntries(text, url)
  if (!entries.length) throw new Error('播放列表中没有可用的电台地址')
  if (isHlsUrl(url) || isHlsMediaOrMasterPlaylist(text)) {
    throw new Error('这是 HLS 流地址，请作为单个电台添加，而不是导入列表')
  }

  const limit = Math.min(
    IMPORT_PLAYLIST_MAX_STATIONS,
    Math.max(1, Number(opts.limit) || IMPORT_PLAYLIST_MAX_STATIONS),
  )
  const slice = entries.slice(0, limit)
  const stations = []
  let added = 0
  let skipped = 0

  for (const entry of slice) {
    const existed = Boolean(getStationByUrl(userId, entry.url))
    const st = await addStation(userId, {
      name: entry.name || opts.name || '',
      url: entry.url,
      favicon: entry.favicon || opts.favicon || '',
      tags: entry.tags || opts.tags || '',
      homepage: opts.homepage || '',
      source: 'user',
      skipResolve: true,
      forceSingle: true,
      // EXTINF 已带台名/封面，避免每条再打 Radio Browser
      skipEnrich: true,
    })
    if (existed) skipped += 1
    else added += 1
    if (st) stations.push(st)
  }

  return {
    added,
    skipped,
    total: entries.length,
    imported: stations.length,
    truncated: entries.length > limit,
    stations,
  }
}

function getStationByUrl(userId, streamUrl) {
  const db = getDB()
  if (!db) return null
  const url = normalizeHttpUrl(streamUrl)
  if (!url) return null
  const row = db.prepare(
    'SELECT * FROM radio_stations WHERE user_id = ? AND url = ?',
  ).get(String(userId), url)
  return row ? rowToStation(row) : null
}

/** 名称是否像「未填 / 仅域名」——添加时可被目录反查覆盖 */
function looksLikePlaceholderStationName(name, url) {
  const n = String(name || '').trim()
  if (!n || n === '未命名电台') return true
  try {
    const host = new URL(url).hostname || ''
    if (host && (n === host || n === host.replace(/^www\./i, ''))) return true
  } catch {}
  // 无中文的纯域名样式（如误用其它站 hostname 当台名）也视为占位
  if (!/[\u4e00-\u9fff]/.test(n) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(n)) return true
  return false
}

/** 国内 FM 分类列表（含 tvg-logo）；用于单台 m3u8 反查台名/封面。与公共目录 FM 同源，不含电视 IPTV */
const CN_RADIO_CATALOG_URLS = [
  'https://cdn.jsdelivr.net/gh/fanmingming/live@master/radio/m3u/fm.m3u',
  'https://live.hacks.tools/radio/categories/综合广播.m3u',
  'https://live.hacks.tools/radio/categories/音乐广播.m3u',
  'https://live.hacks.tools/radio/categories/交通广播.m3u',
]
const CN_RADIO_CATALOG_TTL_MS = 12 * 60 * 60 * 1000
/** @type {{ at: number, byUrl: Map<string, { name: string, favicon: string, tags: string }> } | null} */
let cnRadioCatalogCache = null

async function loadCnRadioCatalogByUrl() {
  const now = Date.now()
  if (cnRadioCatalogCache && now - cnRadioCatalogCache.at < CN_RADIO_CATALOG_TTL_MS) {
    return cnRadioCatalogCache.byUrl
  }
  /** @type {Map<string, { name: string, favicon: string, tags: string }>} */
  const byUrl = new Map()
  await Promise.all(CN_RADIO_CATALOG_URLS.map(async (listUrl) => {
    try {
      const text = await fetchText(listUrl)
      for (const entry of parsePlaylistEntries(text, listUrl)) {
        const key = normalizeHttpUrl(entry.url) || entry.url
        if (!key || byUrl.has(key)) continue
        byUrl.set(key, {
          name: entry.name || '',
          favicon: entry.favicon || '',
          tags: entry.tags || '',
        })
      }
    } catch {}
  }))
  cnRadioCatalogCache = { at: now, byUrl }
  return byUrl
}

async function lookupRadioBrowserMetaByUrl(url) {
  try {
    const local = getRadioBrowserStationByUrlFromIndex(url)
    if (local?.name || local?.favicon || local?.homepage) {
      return {
        name: local.name || '',
        favicon: local.favicon || '',
        homepage: local.homepage || '',
        tags: local.tags || '',
        externalId: local.stationuuid || '',
      }
    }
  } catch {}

  try {
    const base = await pickRadioBrowserBase()
    const res = await needle(
      'get',
      `${base}/json/stations/byurl?url=${encodeURIComponent(url)}`,
      null,
      {
        open_timeout: RB_TIMEOUT_MS,
        response_timeout: RB_TIMEOUT_MS,
        compressed: true,
        json: true,
        headers: { 'User-Agent': RB_USER_AGENT, Accept: 'application/json' },
      },
    )
    const list = Array.isArray(res.body) ? res.body : []
    const first = list[0]
    if (!first) return null
    const mapped = mapRbStation(first)
    try { upsertRadioBrowserStations([mapped]) } catch {}
    return {
      name: mapped.name || '',
      favicon: mapped.favicon || '',
      homepage: mapped.homepage || '',
      tags: mapped.tags || '',
      externalId: mapped.stationuuid || '',
    }
  } catch {
    return null
  }
}

/**
 * 按流地址补全台名 / 封面 / 主页 / 标签。
 * 单台 .m3u8 本身通常无封面；优先国内分类列表的 tvg-logo，其次 Radio Browser。
 */
export async function enrichStationMetaFromUrl(url, {
  needName = true,
  needCover = true,
  needHomepage = true,
  needTags = true,
} = {}) {
  const out = { name: '', favicon: '', homepage: '', tags: '', externalId: '' }
  const target = normalizeHttpUrl(url)
  if (!target) return out

  if (needName || needCover || needTags) {
    try {
      const catalog = await loadCnRadioCatalogByUrl()
      const hit = catalog.get(target)
      if (hit) {
        if (needName && hit.name) out.name = hit.name
        if (needCover && hit.favicon) out.favicon = hit.favicon
        if (needTags && hit.tags) out.tags = hit.tags
      }
    } catch {}
  }

  if (
    (needName && !out.name)
    || (needCover && !out.favicon)
    || (needHomepage && !out.homepage)
    || (needTags && !out.tags)
  ) {
    const rb = await lookupRadioBrowserMetaByUrl(target)
    if (rb) {
      if (!out.name && rb.name) out.name = rb.name
      if (!out.favicon && rb.favicon) out.favicon = rb.favicon
      if (!out.homepage && rb.homepage) out.homepage = rb.homepage
      if (!out.tags && rb.tags) out.tags = rb.tags
      if (rb.externalId) out.externalId = rb.externalId
    }
  }

  // Radio Browser 常无 favicon：有中文台名时猜测 fanmingming 图床（添加时只存链接，不强制探测）
  if (!out.favicon && out.name && /[\u4e00-\u9fff]/.test(out.name)) {
    out.favicon = `https://live.fanmingming.com/radio/${encodeURIComponent(out.name)}.png`
  }

  return out
}

export async function addStation(userId, payload = {}) {
  ensureRadioTables()
  const db = getDB()
  if (!db) throw new Error('数据库不可用')

  const url = normalizeHttpUrl(payload.url)
  if (!url) throw new Error('请填写有效的流地址（http/https）')

  // 分类列表 URL：自动批量导入（也可走 /stations/import）
  if (!payload.skipResolve && !payload.forceSingle) {
    if (isStationListPlaylistUrl(url) || (looksLikePlaylistUrl(url) && !isHlsUrl(url))) {
      try {
        const text = await fetchText(url)
        const entries = parsePlaylistEntries(text, url)
        if (shouldImportAsStationList(url, text, entries)) {
          const result = await importStationsFromPlaylist(userId, url, {
            name: payload.name,
            favicon: payload.favicon || payload.cover || payload.imageUrl,
            tags: payload.tags,
            homepage: payload.homepage,
          })
          // 兼容旧客户端：data 仍给第一台；附带 import 汇总
          const first = result.stations[0] || null
          if (!first) throw new Error('播放列表中没有可用的电台地址')
          first._import = {
            added: result.added,
            skipped: result.skipped,
            total: result.total,
            imported: result.imported,
            truncated: result.truncated,
          }
          return first
        }
      } catch (e) {
        // 非「应导入列表」的错误继续走单台逻辑；列表专用错误直接抛出
        if (/电台列表|导入|没有可用的电台|HLS 流地址/.test(String(e?.message || ''))) throw e
        // 拉取失败时若明确是 .m3u/.pls 列表地址，仍抛出
        if (isStationListPlaylistUrl(url)) throw e
      }
    }
  }

  let name = String(payload.name || '').trim()
  let homepage = normalizeHttpUrl(payload.homepage) || ''
  let coverRaw = String(payload.favicon || payload.cover || payload.imageUrl || '').trim()
  let tags = String(payload.tags || '').trim().slice(0, 200)
  const source = payload.source === 'radio-browser' ? 'radio-browser' : 'user'
  let externalId = String(payload.externalId || payload.stationuuid || '').trim().slice(0, 80)

  // 单台直链 / m3u8：未填名称或封面时，按流地址反查台名与 logo
  const wantAutoName = !name || looksLikePlaceholderStationName(name, url)
  const wantAutoCover = !coverRaw
  if (!payload.skipEnrich && (wantAutoName || wantAutoCover || !homepage || !tags)) {
    try {
      const enriched = await enrichStationMetaFromUrl(url, {
        needName: wantAutoName,
        needCover: wantAutoCover,
        needHomepage: !homepage,
        needTags: !tags,
      })
      if (wantAutoName && enriched.name) name = enriched.name
      if (wantAutoCover && enriched.favicon) coverRaw = enriched.favicon
      if (!homepage && enriched.homepage) homepage = normalizeHttpUrl(enriched.homepage) || enriched.homepage
      if (!tags && enriched.tags) tags = String(enriched.tags).trim().slice(0, 200)
      if (!externalId && enriched.externalId) externalId = String(enriched.externalId).slice(0, 80)
    } catch {}
  }

  if (!name) {
    try { name = new URL(url).hostname || '未命名电台' } catch { name = '未命名电台' }
  }

  // 添加前校验：HLS 只做公网检查；普通播放列表尝试解析到可播地址
  if (!payload.skipResolve) {
    if (isHlsUrl(url)) {
      const { assertPublicHttpUrl } = await import('./safeHttpUrl.js')
      await assertPublicHttpUrl(url)
    } else if (looksLikePlaylistUrl(url)) {
      await resolveStreamUrl(url)
    }
  }

  const existing = db.prepare(
    'SELECT * FROM radio_stations WHERE user_id = ? AND url = ?',
  ).get(String(userId), url)
  if (existing) {
    // 已存在：补全缺失的名称/封面/主页/标签（不覆盖用户已填内容）
    const patch = {}
    if (coverRaw && !existing.favicon) patch.favicon = coverRaw
    if (name && looksLikePlaceholderStationName(existing.name, existing.url) && !looksLikePlaceholderStationName(name, url)) {
      patch.name = name
    }
    if (homepage && !existing.homepage) patch.homepage = homepage
    if (tags && !existing.tags) patch.tags = tags
    if (Object.keys(patch).length) {
      return updateStation(userId, existing.id, patch)
    }
    return rowToStation(existing)
  }

  const id = randomUUID()
  let favicon = ''
  if (coverRaw && !/^data:image\//i.test(coverRaw)) {
    favicon = applyCoverValue(userId, id, coverRaw)
  }

  db.prepare(`
    INSERT INTO radio_stations (id, user_id, name, url, homepage, favicon, tags, source, external_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, String(userId), name, url, homepage, favicon, tags, source, externalId)

  if (coverRaw && /^data:image\//i.test(coverRaw)) {
    const local = applyCoverValue(userId, id, coverRaw)
    db.prepare('UPDATE radio_stations SET favicon = ? WHERE id = ? AND user_id = ?')
      .run(local, id, String(userId))
  }

  return getStation(userId, id)
}

export function updateStation(userId, stationId, patch = {}) {
  ensureRadioTables()
  const db = getDB()
  if (!db) throw new Error('数据库不可用')
  const uid = String(userId)
  const id = String(stationId || '').trim()
  const current = getStation(uid, id)
  if (!current) throw new Error('电台不存在')

  let nextName = current.name
  let nextUrl = current.url
  let nextHomepage = current.homepage
  let nextFavicon = current.favicon
  let nextTags = current.tags

  if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
    nextName = String(patch.name || '').trim() || current.name
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'url')) {
    const u = normalizeHttpUrl(patch.url)
    if (!u) throw new Error('请填写有效的流地址（http/https）')
    if (u !== current.url) {
      const clash = db.prepare(
        'SELECT id FROM radio_stations WHERE user_id = ? AND url = ? AND id != ?',
      ).get(uid, u, id)
      if (clash) throw new Error('该流地址已在列表中')
      nextUrl = u
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'homepage')) {
    nextHomepage = normalizeHttpUrl(patch.homepage) || ''
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
    nextTags = String(patch.tags || '').trim().slice(0, 200)
  }
  if (
    Object.prototype.hasOwnProperty.call(patch, 'favicon')
    || Object.prototype.hasOwnProperty.call(patch, 'cover')
    || Object.prototype.hasOwnProperty.call(patch, 'imageUrl')
  ) {
    const raw = patch.favicon ?? patch.cover ?? patch.imageUrl
    nextFavicon = applyCoverValue(uid, id, raw)
  }
  if (patch.clearCover) {
    nextFavicon = applyCoverValue(uid, id, '')
  }

  db.prepare(`
    UPDATE radio_stations
    SET name = ?, url = ?, homepage = ?, favicon = ?, tags = ?
    WHERE id = ? AND user_id = ?
  `).run(nextName, nextUrl, nextHomepage, nextFavicon, nextTags, id, uid)

  return getStation(uid, id)
}

export function removeStation(userId, stationId) {
  ensureRadioTables()
  const db = getDB()
  if (!db) return false
  const uid = String(userId)
  const id = String(stationId || '').trim()
  const info = db.prepare(
    'DELETE FROM radio_stations WHERE user_id = ? AND id = ?',
  ).run(uid, id)
  if (info.changes) removeRadioCoverFiles(uid, id)
  return info.changes > 0
}

export function stationToTrack(station) {
  if (!station) return null
  return {
    id: station.id,
    radioStationId: station.id,
    name: station.name || '网络电台',
    singer: '直播',
    album: station.tags || '网络电台',
    albumName: station.tags || '网络电台',
    picUrl: station.favicon || '',
    img: station.favicon || '',
    source: 'radio',
    homepage: station.homepage || '',
    streamUrl: station.url || '',
    isLive: true,
    duration: 0,
  }
}

async function pickRadioBrowserBase() {
  const now = Date.now()
  if (rbBaseCache.url && now - rbBaseCache.at < 30 * 60 * 1000) return rbBaseCache.url
  try {
    const res = await needle('get', 'https://all.api.radio-browser.info/json/servers', null, {
      open_timeout: RB_TIMEOUT_MS,
      response_timeout: RB_TIMEOUT_MS,
      compressed: true,
      headers: { 'User-Agent': RB_USER_AGENT, Accept: 'application/json' },
    })
    const list = Array.isArray(res.body) ? res.body : []
    const name = list.find((s) => s?.name)?.name
    if (name) {
      rbBaseCache = { url: `https://${name}`, at: now }
      return rbBaseCache.url
    }
  } catch {}
  rbBaseCache = { url: 'https://de1.api.radio-browser.info', at: now }
  return rbBaseCache.url
}

function mapRbStation(s) {
  return {
    stationuuid: s.stationuuid || '',
    name: s.name || '',
    url: s.url_resolved || s.url || '',
    homepage: s.homepage || '',
    favicon: s.favicon || '',
    tags: s.tags || '',
    country: s.country || '',
    countrycode: s.countrycode || '',
    language: s.language || '',
    codec: s.codec || '',
    bitrate: Number(s.bitrate) || 0,
    votes: Number(s.votes) || 0,
    source: 'radio-browser',
  }
}

function normalizeSearchArgs({
  q = '',
  tag = '',
  country = '',
  countrycode = '',
  limit = 40,
  offset = 0,
  order = 'votes',
} = {}) {
  const name = String(q || '').trim()
  const tagQ = String(tag || '').trim()
  const countryQ = String(country || '').trim()
  let codeQ = String(countrycode || '').trim().toUpperCase()
  if (!codeQ && /^[A-Z]{2}$/i.test(countryQ)) codeQ = countryQ.toUpperCase()
  const rawOrder = String(order || 'votes').toLowerCase()
  const orderKey = rawOrder === 'random' || rawOrder === 'quality' ? rawOrder : 'votes'
  const lim = Math.min(100, Math.max(1, Number(limit) || 40))
  const off = Math.max(0, Math.min(5000, Number(offset) || 0))
  return { name, tagQ, countryQ, codeQ, orderKey, lim, off }
}

/** 仅打 Radio Browser 外网（预热 / 补全用） */
export async function fetchRadioBrowserRemote({
  q = '',
  tag = '',
  country = '',
  countrycode = '',
  limit = 40,
  offset = 0,
  order = 'votes',
} = {}) {
  const { name, tagQ, countryQ, codeQ, orderKey, lim, off } = normalizeSearchArgs({
    q, tag, country, countrycode, limit, offset, order,
  })
  const base = await pickRadioBrowserBase()
  const params = new URLSearchParams()
  params.set('hidebroken', 'true')
  params.set('order', orderKey)
  if (orderKey === 'votes') params.set('reverse', 'true')
  params.set('limit', String(!name && !tagQ && !codeQ && !countryQ ? Math.min(60, lim) : lim))
  if (off > 0) params.set('offset', String(off))
  if (name) params.set('name', name)
  if (tagQ) params.set('tag', tagQ)
  if (codeQ) params.set('countrycode', codeQ)
  else if (countryQ) params.set('country', countryQ)

  const url = `${base}/json/stations/search?${params.toString()}`
  const res = await needle('get', url, null, {
    open_timeout: RB_TIMEOUT_MS,
    response_timeout: RB_TIMEOUT_MS,
    compressed: true,
    headers: { 'User-Agent': RB_USER_AGENT, Accept: 'application/json' },
  })
  if (res.statusCode >= 400) {
    throw new Error(`Radio Browser 不可用（HTTP ${res.statusCode}）`)
  }
  const list = Array.isArray(res.body) ? res.body : []
  return list
    .map(mapRbStation)
    .filter((s) => s.url && s.name)
}

function scheduleIndexUpsert(list) {
  if (!Array.isArray(list) || !list.length) return
  setImmediate(() => {
    try { upsertRadioBrowserStations(list) } catch {}
  })
}

function scheduleSoftRemoteRefresh(query) {
  setImmediate(() => {
    fetchRadioBrowserRemote(query)
      .then((list) => { try { upsertRadioBrowserStations(list) } catch {} })
      .catch(() => {})
  })
}

function buildSearchMeta({
  data = [],
  from = 'remote',
  localInPage = 0,
} = {}) {
  const resultCount = Array.isArray(data) ? data.length : 0
  const safeLocal = Math.max(0, Math.min(resultCount, Number(localInPage) || 0))
  return {
    indexCount: getRadioBrowserIndexCount(),
    resultCount,
    localInPage: safeLocal,
    remoteInPage: Math.max(0, resultCount - safeLocal),
    from, // local | remote | local-fallback
    servedFromLocal: from === 'local' || from === 'local-fallback',
  }
}

/**
 * 带元信息的搜索（Web 用）：含本地索引总量、本页本地命中数。
 * 无关键词的浏览推荐默认按连通延迟（quality）排序。
 */
export async function searchRadioBrowserDetailed(opts = {}) {
  const args = normalizeSearchArgs(opts)
  // 浏览推荐（无关键词 / 无指定 tag 检索）：优先 quality
  const browsing = !args.name && !args.tagQ
  const orderKey = browsing && args.orderKey === 'votes' ? 'quality' : args.orderKey
  const rankedByLatency = orderKey === 'quality'

  let liveOnly = false
  if (rankedByLatency) {
    try {
      const { countLiveProbedStations } = await import('./radioBrowserIndex.js')
      const liveCount = countLiveProbedStations({
        countrycode: args.codeQ,
      })
      // 可用样本够一页时，推荐只推已连通的
      liveOnly = liveCount >= Math.min(args.lim, 12)
    } catch {}
  }

  const query = {
    q: args.name,
    tag: args.tagQ,
    country: args.countryQ,
    countrycode: args.codeQ,
    limit: args.lim,
    offset: args.off,
    order: orderKey,
    liveOnly,
  }

  let local = []
  try {
    local = searchRadioBrowserIndex(query)
  } catch {}
  const localUuids = new Set(local.map((s) => s.stationuuid).filter(Boolean))

  if (localIndexEnough(local, args.lim) || (rankedByLatency && local.length > 0)) {
    const stale = local.some((s) => !isRadioIndexFreshEnough(s))
    if (!rankedByLatency && (stale || args.orderKey === 'random')) {
      scheduleSoftRemoteRefresh({ ...query, order: 'votes', liveOnly: false })
    }
    const data = local.slice(0, args.lim)
    return {
      data,
      meta: {
        ...buildSearchMeta({ data, from: 'local', localInPage: data.length }),
        rankedBy: rankedByLatency ? 'latency' : (orderKey === 'random' ? 'random' : 'votes'),
        liveOnly,
      },
    }
  }

  try {
    const remote = await fetchRadioBrowserRemote({
      ...query,
      order: orderKey === 'quality' ? 'votes' : orderKey,
      liveOnly: false,
    })
    if (remote.length) {
      // 同步回写公共电台索引，确保客户端拿到搜索结果后立刻点播时服务端可按索引验真
      try { upsertRadioBrowserStations(remote) } catch {}
    }
    if (remote.length) {
      const localInPage = remote.filter((s) => localUuids.has(s.stationuuid)).length
      return {
        data: remote,
        meta: {
          ...buildSearchMeta({ data: remote, from: 'remote', localInPage }),
          rankedBy: 'votes',
          liveOnly: false,
        },
      }
    }
    const data = local.slice(0, args.lim)
    return {
      data,
      meta: {
        ...buildSearchMeta({ data, from: 'local-fallback', localInPage: data.length }),
        rankedBy: rankedByLatency ? 'latency' : 'votes',
        liveOnly,
      },
    }
  } catch (e) {
    if (local.length) {
      const data = local.slice(0, args.lim)
      return {
        data,
        meta: {
          ...buildSearchMeta({ data, from: 'local-fallback', localInPage: data.length }),
          rankedBy: rankedByLatency ? 'latency' : 'votes',
          liveOnly,
        },
      }
    }
    throw e
  }
}

/**
 * 公共目录 / 搜索：优先本地索引，避免外网超时；
 * 本地不够再打 Radio Browser，并把结果（含用户搜索）回写索引。
 */
export async function searchRadioBrowser(opts = {}) {
  const { data } = await searchRadioBrowserDetailed(opts)
  return data
}

/** 仅外网按 uuid 拉取（预热刷新用） */
export async function getRadioBrowserStationByUuidRemote(stationuuid) {
  const uuid = String(stationuuid || '').trim()
  if (!uuid) return null
  const base = await pickRadioBrowserBase()
  const url = `${base}/json/stations/byuuid?uuids=${encodeURIComponent(uuid)}`
  const res = await needle('get', url, null, {
    open_timeout: RB_TIMEOUT_MS,
    response_timeout: RB_TIMEOUT_MS,
    compressed: true,
    headers: { 'User-Agent': RB_USER_AGENT, Accept: 'application/json' },
  })
  if (res.statusCode >= 400) {
    throw new Error(`Radio Browser 不可用（HTTP ${res.statusCode}）`)
  }
  const list = Array.isArray(res.body) ? res.body : []
  const mapped = list.map(mapRbStation).filter((s) => s.url && s.name)
  return mapped.find((s) => s.stationuuid === uuid) || mapped[0] || null
}

/** 按 stationuuid 取单台（封面 / stream 代理用） */
export async function getRadioBrowserStationByUuid(stationuuid) {
  const uuid = String(stationuuid || '').trim()
  if (!uuid) return null
  const local = getRadioBrowserStationFromIndex(uuid)
  // 国内 FM（htfm-*）只存在于本地索引，勿打 Radio Browser
  if (uuid.startsWith('htfm-')) return local
  if (local && isRadioIndexFreshEnough(local)) return local
  try {
    const remote = await getRadioBrowserStationByUuidRemote(uuid)
    if (remote) scheduleIndexUpsert([remote])
    return remote || local || null
  } catch (e) {
    if (local) return local
    throw e
  }
}

/**
 * 公共目录快捷入口：hot=全球热门，cn=国内（countrycode=CN），fm=国内 FM（hacks.tools 同源）
 * 浏览态按连通延迟（quality）排序；可用样本足够时只推已连通台。
 */
export async function listPublicRadioCatalog({ scope = 'hot', limit = 40, offset = 0 } = {}) {
  const next = String(scope || 'hot').toLowerCase()
  const lim = next === 'hot' ? (limit || 24) : (limit || 48)
  const off = Math.max(0, Number(offset) || 0)

  if (next === 'fm') {
    const { HACKS_FM_TAG } = await import('./hacksFmCatalog.js')
    const { searchRadioBrowserIndex, countLiveProbedStations } = await import('./radioBrowserIndex.js')
    const liveCount = countLiveProbedStations({ tag: HACKS_FM_TAG })
    const liveOnly = liveCount >= Math.min(lim, 12)
    return searchRadioBrowserIndex({
      tag: HACKS_FM_TAG,
      limit: lim,
      offset: off,
      order: 'quality',
      liveOnly,
    })
  }

  const countrycode = next === 'cn' ? 'CN' : ''
  const { data } = await searchRadioBrowserDetailed({
    countrycode,
    limit: lim,
    offset: off,
    order: 'quality',
  })
  return data
}
