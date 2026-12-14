import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import needle from 'needle'
import { getDB } from '../db.js'
import { getAppCacheSubdir } from './appPaths.js'
import {
  ensureRadioBrowserIndexTables,
  getRadioBrowserIndexCount,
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

function looksLikePlaylistUrl(url) {
  const path = String(url || '').split('?')[0].toLowerCase()
  return /\.(m3u8?|pls)$/i.test(path)
}

function parsePlaylistBody(text, baseUrl = '') {
  const body = String(text || '').replace(/^\uFEFF/, '')
  const urls = []
  const push = (raw) => {
    let u = String(raw || '').trim()
    if (!u || u.startsWith('#')) return
    if (baseUrl && !/^https?:\/\//i.test(u)) {
      try { u = new URL(u, baseUrl).toString() } catch { return }
    }
    if (!/^https?:\/\//i.test(u)) return
    urls.push(u)
  }

  if (/^\s*\[playlist\]/im.test(body)) {
    for (const line of body.split(/\r?\n/)) {
      const m = /^\s*File\d+\s*=\s*(.+)\s*$/i.exec(line)
      if (m) push(m[1])
    }
  } else {
    for (const line of body.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      push(t)
    }
  }
  return urls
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

function isHlsUrl(url) {
  return /\.m3u8(\?|#|$)/i.test(String(url || '').split('#')[0])
}

/**
 * 解析直链 / m3u / pls，返回可播的 http(s) 音频流地址。
 * 浏览器 <audio> 无法直接播 HLS（m3u8），遇到则换列表里的非 HLS 项或明确报错。
 */
export async function resolveStreamUrl(inputUrl) {
  const url = normalizeHttpUrl(inputUrl)
  if (!url) throw new Error('流地址无效，需为 http(s) 链接')
  const { assertPublicHttpUrl } = await import('./safeHttpUrl.js')
  await assertPublicHttpUrl(url)

  if (!looksLikePlaylistUrl(url)) {
    if (isHlsUrl(url)) {
      throw new Error('该电台为 HLS 流，当前播放器暂不支持，请换台或改用直链')
    }
    return url
  }

  const text = await fetchText(url)
  const candidates = parsePlaylistBody(text, url)
  if (!candidates.length) throw new Error('播放列表中没有可用的音频地址')

  const pickPlayable = (list) => {
    const nonHls = list.find((u) => !isHlsUrl(u) && !looksLikePlaylistUrl(u))
    if (nonHls) return nonHls
    const nestedPls = list.find((u) => looksLikePlaylistUrl(u) && !isHlsUrl(u))
    return nestedPls || ''
  }

  // 嵌套一层 m3u/pls
  let chosen = pickPlayable(candidates)
  if (!chosen) {
    const first = candidates[0]
    if (looksLikePlaylistUrl(first) && first !== url && !isHlsUrl(first)) {
      const nested = await fetchText(first)
      const nestedUrls = parsePlaylistBody(nested, first)
      chosen = pickPlayable(nestedUrls) || nestedUrls.find((u) => !isHlsUrl(u)) || ''
    }
  }
  if (!chosen) {
    if (candidates.some(isHlsUrl) || isHlsUrl(url)) {
      throw new Error('该电台为 HLS 流，当前播放器暂不支持，请换台或改用直链')
    }
    chosen = candidates[0]
  }
  if (isHlsUrl(chosen)) {
    throw new Error('该电台为 HLS 流，当前播放器暂不支持，请换台或改用直链')
  }
  await assertPublicHttpUrl(chosen)
  return chosen
}

export async function addStation(userId, payload = {}) {
  ensureRadioTables()
  const db = getDB()
  if (!db) throw new Error('数据库不可用')

  const url = normalizeHttpUrl(payload.url)
  if (!url) throw new Error('请填写有效的流地址（http/https）')

  let name = String(payload.name || '').trim()
  if (!name) {
    try { name = new URL(url).hostname || '未命名电台' } catch { name = '未命名电台' }
  }

  const homepage = normalizeHttpUrl(payload.homepage) || ''
  const coverRaw = String(payload.favicon || payload.cover || payload.imageUrl || '').trim()
  const tags = String(payload.tags || '').trim().slice(0, 200)
  const source = payload.source === 'radio-browser' ? 'radio-browser' : 'user'
  const externalId = String(payload.externalId || payload.stationuuid || '').trim().slice(0, 80)

  // 添加前尝试解析，尽早发现坏链（直链跳过网络探测，仅解析播放列表）
  if (looksLikePlaylistUrl(url)) {
    await resolveStreamUrl(url)
  }

  const existing = db.prepare(
    'SELECT * FROM radio_stations WHERE user_id = ? AND url = ?',
  ).get(String(userId), url)
  if (existing) {
    // 已存在时若带了新封面，允许覆盖封面
    if (coverRaw) {
      return updateStation(userId, existing.id, { favicon: coverRaw })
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
  const orderKey = String(order || 'votes').toLowerCase() === 'random' ? 'random' : 'votes'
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
 */
export async function searchRadioBrowserDetailed(opts = {}) {
  const args = normalizeSearchArgs(opts)
  const query = {
    q: args.name,
    tag: args.tagQ,
    country: args.countryQ,
    countrycode: args.codeQ,
    limit: args.lim,
    offset: args.off,
    order: args.orderKey,
  }

  let local = []
  try {
    local = searchRadioBrowserIndex(query)
  } catch {}
  const localUuids = new Set(local.map((s) => s.stationuuid).filter(Boolean))

  if (localIndexEnough(local, args.lim)) {
    const stale = local.some((s) => !isRadioIndexFreshEnough(s))
    if (stale || args.orderKey === 'random') {
      scheduleSoftRemoteRefresh(query)
    }
    const data = local.slice(0, args.lim)
    return {
      data,
      meta: buildSearchMeta({ data, from: 'local', localInPage: data.length }),
    }
  }

  try {
    const remote = await fetchRadioBrowserRemote(query)
    if (remote.length) {
      // 同步回写公共电台索引，确保客户端拿到搜索结果后立刻点播时服务端可按索引验真
      try { upsertRadioBrowserStations(remote) } catch {}
    }
    if (remote.length) {
      const localInPage = remote.filter((s) => localUuids.has(s.stationuuid)).length
      return {
        data: remote,
        meta: buildSearchMeta({ data: remote, from: 'remote', localInPage }),
      }
    }
    const data = local.slice(0, args.lim)
    return {
      data,
      meta: buildSearchMeta({ data, from: 'local-fallback', localInPage: data.length }),
    }
  } catch (e) {
    if (local.length) {
      const data = local.slice(0, args.lim)
      return {
        data,
        meta: buildSearchMeta({ data, from: 'local-fallback', localInPage: data.length }),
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
 * 公共目录快捷入口：hot=全球热门，cn=国内（countrycode=CN）
 */
export async function listPublicRadioCatalog({ scope = 'hot', limit = 40, offset = 0 } = {}) {
  const next = String(scope || 'hot').toLowerCase() === 'cn' ? 'cn' : 'hot'
  return searchRadioBrowser({
    countrycode: next === 'cn' ? 'CN' : '',
    limit: next === 'cn' ? (limit || 48) : (limit || 24),
    offset,
  })
}
