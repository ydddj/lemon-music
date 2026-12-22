/**
 * Radio Browser 公共电台本地索引。
 * - 全站共享（非按用户）
 * - 搜索 / 目录优先读本地，远程结果与用户搜索结果回写
 * - 条目有 TTL，过期后由预热任务或命中时静默刷新
 */
import { getDB } from '../db.js'

/** 默认 7 天；可用 LEMON_RADIO_INDEX_TTL_MS 覆盖（最小 1 小时） */
export const RADIO_INDEX_TTL_MS = (() => {
  const raw = Number.parseInt(String(process.env.LEMON_RADIO_INDEX_TTL_MS || ''), 10)
  if (Number.isFinite(raw) && raw >= 60 * 60 * 1000) return raw
  return 7 * 24 * 60 * 60 * 1000
})()

/** 本地命中条数达到请求量的该比例时，可不阻塞等待外网 */
const LOCAL_ENOUGH_RATIO = 0.6

let tablesReady = false

export function ensureRadioBrowserIndexTables() {
  const db = getDB()
  if (!db) return
  if (tablesReady) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS radio_browser_index (
      stationuuid TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      homepage TEXT NOT NULL DEFAULT '',
      favicon TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      countrycode TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT '',
      codec TEXT NOT NULL DEFAULT '',
      bitrate INTEGER NOT NULL DEFAULT 0,
      votes INTEGER NOT NULL DEFAULT 0,
      fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_rb_index_votes ON radio_browser_index(votes DESC);
    CREATE INDEX IF NOT EXISTS idx_rb_index_cc_votes ON radio_browser_index(countrycode, votes DESC);
    CREATE INDEX IF NOT EXISTS idx_rb_index_updated ON radio_browser_index(updated_at);
    CREATE INDEX IF NOT EXISTS idx_rb_index_name ON radio_browser_index(name COLLATE NOCASE);
  `)
  tablesReady = true
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function rowToStation(row) {
  if (!row) return null
  const out = {
    stationuuid: row.stationuuid || '',
    name: row.name || '',
    url: row.url || '',
    homepage: row.homepage || '',
    favicon: row.favicon || '',
    tags: row.tags || '',
    country: row.country || '',
    countrycode: row.countrycode || '',
    language: row.language || '',
    codec: row.codec || '',
    bitrate: Number(row.bitrate) || 0,
    votes: Number(row.votes) || 0,
    source: 'radio-browser',
    updatedAt: Number(row.updated_at) || 0,
  }
  // 连通探测字段（quality 排序时 JOIN 带出）
  if (row.probe_ok != null || row.probe_latency_ms != null) {
    out.probeOk = Number(row.probe_ok) === 1
    out.probeLatencyMs = Math.max(0, Number(row.probe_latency_ms) || 0)
  }
  return out
}

function normalizeStation(input) {
  if (!input || typeof input !== 'object') return null
  const stationuuid = String(input.stationuuid || '').trim()
  const name = String(input.name || '').trim()
  const url = String(input.url_resolved || input.url || '').trim()
  if (!stationuuid || !name || !url) return null
  return {
    stationuuid,
    name: name.slice(0, 500),
    url: url.slice(0, 2000),
    homepage: String(input.homepage || '').trim().slice(0, 2000),
    favicon: String(input.favicon || '').trim().slice(0, 2000),
    tags: String(input.tags || '').trim().slice(0, 1000),
    country: String(input.country || '').trim().slice(0, 120),
    countrycode: String(input.countrycode || '').trim().toUpperCase().slice(0, 8),
    language: String(input.language || '').trim().slice(0, 120),
    codec: String(input.codec || '').trim().slice(0, 40),
    bitrate: Math.max(0, Number(input.bitrate) || 0),
    votes: Math.max(0, Number(input.votes) || 0),
  }
}

/** 批量写入 / 更新索引；返回写入条数 */
export function upsertRadioBrowserStations(list) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return 0
  const rows = (Array.isArray(list) ? list : [])
    .map(normalizeStation)
    .filter(Boolean)
  if (!rows.length) return 0
  const ts = nowSec()
  const stmt = db.prepare(`
    INSERT INTO radio_browser_index (
      stationuuid, name, url, homepage, favicon, tags,
      country, countrycode, language, codec, bitrate, votes,
      fetched_at, updated_at
    ) VALUES (
      @stationuuid, @name, @url, @homepage, @favicon, @tags,
      @country, @countrycode, @language, @codec, @bitrate, @votes,
      @ts, @ts
    )
    ON CONFLICT(stationuuid) DO UPDATE SET
      name = excluded.name,
      url = excluded.url,
      homepage = excluded.homepage,
      favicon = excluded.favicon,
      tags = excluded.tags,
      country = excluded.country,
      countrycode = excluded.countrycode,
      language = excluded.language,
      codec = excluded.codec,
      bitrate = excluded.bitrate,
      votes = excluded.votes,
      fetched_at = excluded.fetched_at,
      updated_at = excluded.updated_at
  `)
  const tx = db.transaction((items) => {
    for (const s of items) {
      stmt.run({ ...s, ts })
    }
  })
  tx(rows)
  return rows.length
}

export function getRadioBrowserIndexCount() {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return 0
  return Number(db.prepare('SELECT COUNT(*) AS c FROM radio_browser_index').get()?.c || 0)
}

export function getRadioBrowserStationFromIndex(stationuuid) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return null
  const uuid = String(stationuuid || '').trim()
  if (!uuid) return null
  const row = db.prepare('SELECT * FROM radio_browser_index WHERE stationuuid = ?').get(uuid)
  return rowToStation(row)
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

export function getRadioBrowserStationByUrlFromIndex(url) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return null
  const target = String(url || '').trim()
  if (!target) return null
  const stmt = db.prepare('SELECT * FROM radio_browser_index WHERE url = ? LIMIT 1')
  let row = stmt.get(target)
  if (!row) {
    const normalized = normalizeComparableHttpUrl(target)
    if (normalized && normalized !== target) {
      row = stmt.get(normalized)
    }
    if (!row && normalized) {
      try {
        const parsed = new URL(normalized)
        if (parsed.pathname === '/' && !parsed.search && !parsed.hash && normalized.endsWith('/')) {
          row = stmt.get(normalized.slice(0, -1))
        }
      } catch {}
    }
  }
  return rowToStation(row)
}

function escapeLike(s) {
  return String(s || '').replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * 本地索引搜索。
 * order=votes | random | quality（可用且低延迟优先，失败垫底）
 */
export function searchRadioBrowserIndex({
  q = '',
  tag = '',
  country = '',
  countrycode = '',
  limit = 40,
  offset = 0,
  order = 'votes',
  /** quality 模式下是否只要已探测可用（推荐页有足够样本时用） */
  liveOnly = false,
} = {}) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return []

  // 探测表可能尚未创建；quality 排序时惰性建表
  if (String(order || '').toLowerCase() === 'quality') {
    try {
      // 避免顶层循环依赖：仅执行 DDL
      db.exec(`
        CREATE TABLE IF NOT EXISTS radio_stream_probe (
          stationuuid TEXT PRIMARY KEY,
          url TEXT NOT NULL DEFAULT '',
          ok INTEGER NOT NULL DEFAULT 0,
          latency_ms INTEGER NOT NULL DEFAULT 0,
          fail_streak INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',
          probed_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
      `)
    } catch {}
  }

  const lim = Math.min(100, Math.max(1, Number(limit) || 40))
  const off = Math.max(0, Math.min(20000, Number(offset) || 0))
  const name = String(q || '').trim()
  const tagQ = String(tag || '').trim()
  const countryQ = String(country || '').trim()
  let codeQ = String(countrycode || '').trim().toUpperCase()
  if (!codeQ && /^[A-Z]{2}$/i.test(countryQ)) codeQ = countryQ.toUpperCase()

  const where = ['s.url != \'\'', 's.name != \'\'']
  const params = {}

  if (name) {
    where.push('(s.name LIKE @name ESCAPE \'\\\' OR s.tags LIKE @name ESCAPE \'\\\')')
    params.name = `%${escapeLike(name)}%`
  }
  if (tagQ) {
    where.push('s.tags LIKE @tag ESCAPE \'\\\'')
    params.tag = `%${escapeLike(tagQ)}%`
  }
  if (codeQ) {
    where.push('s.countrycode = @cc')
    params.cc = codeQ
  } else if (countryQ) {
    where.push('s.country LIKE @country ESCAPE \'\\\'')
    params.country = `%${escapeLike(countryQ)}%`
  }

  const orderRaw = String(order || 'votes').toLowerCase()
  const orderKey = orderRaw === 'random' || orderRaw === 'quality' ? orderRaw : 'votes'

  if (orderKey === 'quality' && liveOnly) {
    where.push('COALESCE(p.ok, 0) = 1')
  }

  let orderSql = 's.votes DESC, s.updated_at DESC'
  if (orderKey === 'random') orderSql = 'RANDOM()'
  if (orderKey === 'quality') {
    // 可用(0) → 未测(1) → 已知失败(2)；同档按延迟、票数
    orderSql = `
      CASE
        WHEN COALESCE(p.ok, 0) = 1 THEN 0
        WHEN p.probed_at IS NULL OR p.probed_at = 0 THEN 1
        ELSE 2
      END ASC,
      CASE WHEN COALESCE(p.ok, 0) = 1 THEN p.latency_ms ELSE 999999 END ASC,
      s.votes DESC,
      s.updated_at DESC
    `
  }

  const useProbe = orderKey === 'quality' || liveOnly
  const joinSql = useProbe
    ? 'LEFT JOIN radio_stream_probe p ON p.stationuuid = s.stationuuid'
    : ''
  const selectSql = useProbe
    ? `SELECT s.*,
           COALESCE(p.ok, 0) AS probe_ok,
           COALESCE(p.latency_ms, 0) AS probe_latency_ms`
    : 'SELECT s.*'

  const sql = `
    ${selectSql}
    FROM radio_browser_index s
    ${joinSql}
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderSql}
    LIMIT @lim OFFSET @off
  `
  params.lim = lim
  params.off = off
  const rows = db.prepare(sql).all(params)
  return rows.map(rowToStation).filter((s) => s.url && s.name)
}

/** 已探测可用条数（可选 scope 过滤） */
export function countLiveProbedStations({ tag = '', countrycode = '' } = {}) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return 0
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS radio_stream_probe (
      stationuuid TEXT PRIMARY KEY,
      url TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      probed_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );`)
  } catch {}
  const where = ['s.url != \'\'', 's.name != \'\'', 'COALESCE(p.ok, 0) = 1']
  const params = {}
  const tagQ = String(tag || '').trim()
  const codeQ = String(countrycode || '').trim().toUpperCase()
  if (tagQ) {
    where.push('s.tags LIKE @tag ESCAPE \'\\\'')
    params.tag = `%${escapeLike(tagQ)}%`
  }
  if (codeQ) {
    where.push('s.countrycode = @cc')
    params.cc = codeQ
  }
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS c
      FROM radio_browser_index s
      INNER JOIN radio_stream_probe p ON p.stationuuid = s.stationuuid
      WHERE ${where.join(' AND ')}
    `).get(params)
    return Number(row?.c) || 0
  } catch {
    return 0
  }
}

export function isRadioIndexFreshEnough(stationOrRow) {
  const updatedAt = Number(stationOrRow?.updatedAt || stationOrRow?.updated_at || 0)
  if (!updatedAt) return false
  return (Date.now() - updatedAt * 1000) < RADIO_INDEX_TTL_MS
}

/** 是否有足够本地结果可直接返回（避免外网超时） */
export function localIndexEnough(localList, limit) {
  const need = Math.min(100, Math.max(1, Number(limit) || 40))
  const n = Array.isArray(localList) ? localList.length : 0
  if (n <= 0) return false
  if (n >= need) return true
  // 索引已有一定规模时，部分命中也优先本地，后台再补
  const total = getRadioBrowserIndexCount()
  if (total >= 200 && n >= Math.ceil(need * LOCAL_ENOUGH_RATIO)) return true
  return false
}

export function getRadioBrowserIndexStatus() {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) {
    return { count: 0, oldestUpdatedAt: 0, newestUpdatedAt: 0, ttlMs: RADIO_INDEX_TTL_MS }
  }
  const row = db.prepare(`
    SELECT COUNT(*) AS c,
           MIN(updated_at) AS oldest,
           MAX(updated_at) AS newest
    FROM radio_browser_index
  `).get()
  return {
    count: Number(row?.c || 0),
    oldestUpdatedAt: Number(row?.oldest || 0),
    newestUpdatedAt: Number(row?.newest || 0),
    ttlMs: RADIO_INDEX_TTL_MS,
  }
}

/** 取出一批过期条目的 uuid，供静默刷新（可排除本地自建前缀，如 htfm-） */
export function listStaleRadioBrowserUuids(limit = 40, { excludePrefix = '' } = {}) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return []
  const cutoff = nowSec() - Math.floor(RADIO_INDEX_TTL_MS / 1000)
  const lim = Math.min(100, Math.max(1, Number(limit) || 40))
  const prefix = String(excludePrefix || '').trim()
  let rows
  if (prefix) {
    rows = db.prepare(`
      SELECT stationuuid FROM radio_browser_index
      WHERE updated_at < ?
        AND stationuuid NOT LIKE ?
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(cutoff, `${prefix}%`, lim)
  } else {
    rows = db.prepare(`
      SELECT stationuuid FROM radio_browser_index
      WHERE updated_at < ?
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(cutoff, lim)
  }
  return rows.map((r) => String(r.stationuuid || '').trim()).filter(Boolean)
}

/**
 * 按 uuid 前缀清理：删除不在 keepUuids 集合中的条目。
 * 用于 FM 等自建源全量同步后去掉下线台。
 */
export function pruneRadioBrowserStationsByUuidPrefix(prefix, keepUuids = []) {
  ensureRadioBrowserIndexTables()
  const db = getDB()
  if (!db) return 0
  const p = String(prefix || '').trim()
  if (!p) return 0
  const keep = new Set(
    (Array.isArray(keepUuids) ? keepUuids : [])
      .map((u) => String(u || '').trim())
      .filter(Boolean),
  )
  const rows = db.prepare(`
    SELECT stationuuid FROM radio_browser_index WHERE stationuuid LIKE ?
  `).all(`${p}%`)
  const toDelete = rows
    .map((r) => String(r.stationuuid || '').trim())
    .filter((u) => u && !keep.has(u))
  if (!toDelete.length) return 0
  const stmt = db.prepare('DELETE FROM radio_browser_index WHERE stationuuid = ?')
  const tx = db.transaction((ids) => {
    for (const id of ids) stmt.run(id)
  })
  tx(toDelete)
  return toDelete.length
}
