/**
 * 播客公共目录本地索引（全站共享）。
 * 来源：getpodcast.xyz / shenglianfm.com，仅存元数据 + RSS，不缓存音频。
 */
import { createHash } from 'crypto'
import { getDB } from '../db.js'

let tablesReady = false

export function ensurePodcastCatalogTables() {
  const db = getDB()
  if (!db) return
  if (tablesReady) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS podcast_catalog_index (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      rss_url TEXT NOT NULL DEFAULT '',
      site_url TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT '',
      popularity INTEGER NOT NULL DEFAULT 0,
      fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_pod_cat_source ON podcast_catalog_index(source);
    CREATE INDEX IF NOT EXISTS idx_pod_cat_title ON podcast_catalog_index(title COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_pod_cat_popularity ON podcast_catalog_index(popularity DESC);
    CREATE INDEX IF NOT EXISTS idx_pod_cat_rss ON podcast_catalog_index(rss_url);
  `)
  tablesReady = true
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function escapeLike(s) {
  return String(s || '').replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export function catalogIdFor(source, externalId, rssUrl) {
  // 有 externalId 时不把 rssUrl 编进主键，便于把不可达代理源改写成官方 RSS 后覆盖同条
  const base = externalId
    ? `${source}|${externalId}`
    : `${source}|${rssUrl || ''}`
  const hash = createHash('sha1').update(base).digest('hex').slice(0, 24)
  return `pc-${hash}`
}

/** 按 RSS 精确查找目录项（用于订阅时回退 iTunes ID） */
export function findPodcastCatalogByRss(rssUrl) {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) return null
  const url = String(rssUrl || '').trim()
  if (!url) return null
  const row = db.prepare(`
    SELECT * FROM podcast_catalog_index WHERE rss_url = ? LIMIT 1
  `).get(url)
  return rowToEntry(row)
}

export function findPodcastCatalogByExternal(source, externalId) {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) return null
  const src = String(source || '').trim()
  const ext = String(externalId || '').trim()
  if (!src || !ext) return null
  const row = db.prepare(`
    SELECT * FROM podcast_catalog_index WHERE source = ? AND external_id = ? LIMIT 1
  `).get(src, ext)
  return rowToEntry(row)
}

export function extractItunesIdFromTags(tags) {
  const raw = Array.isArray(tags) ? tags.join(',') : String(tags || '')
  const m = raw.match(/(?:^|,)\s*itunes:(\d{5,15})\s*(?=,|$)/i)
  return m?.[1] || ''
}

export function extractPodwiseExternalId(rssUrl) {
  const m = String(rssUrl || '').match(/rssgen\.podwise\.ai\/rss\/xyz\/([a-zA-Z0-9_-]+)/i)
  return m?.[1] || ''
}

function normalizeEntry(input) {
  if (!input || typeof input !== 'object') return null
  const source = String(input.source || '').trim().slice(0, 40)
  const rssUrl = String(input.rssUrl || input.rss_url || '').trim().slice(0, 2000)
  const title = String(input.title || '').trim().slice(0, 500)
  if (!source || !rssUrl || !title) return null
  if (!/^https?:\/\//i.test(rssUrl)) return null
  const externalId = String(input.externalId || input.external_id || input.id || '').trim().slice(0, 120)
  return {
    id: catalogIdFor(source, externalId, rssUrl),
    source,
    external_id: externalId,
    title,
    author: String(input.author || '').trim().slice(0, 300),
    description: String(input.description || '').trim().slice(0, 4000),
    image_url: String(input.imageUrl || input.image_url || input.cover || '').trim().slice(0, 2000),
    rss_url: rssUrl,
    site_url: String(input.siteUrl || input.site_url || input.link || '').trim().slice(0, 2000),
    tags: Array.isArray(input.tags)
      ? input.tags.map((t) => String(t || '').trim()).filter(Boolean).join(',').slice(0, 500)
      : String(input.tags || '').trim().slice(0, 500),
    platform: String(input.platform || '').trim().slice(0, 80),
    popularity: Math.max(0, Number(input.popularity) || 0),
  }
}

function rowToEntry(row) {
  if (!row) return null
  return {
    id: row.id,
    source: row.source || '',
    externalId: row.external_id || '',
    title: row.title || '',
    author: row.author || '',
    description: row.description || '',
    imageUrl: row.image_url || '',
    rssUrl: row.rss_url || '',
    siteUrl: row.site_url || '',
    tags: row.tags || '',
    platform: row.platform || '',
    popularity: Number(row.popularity) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

/** 批量写入；同 id 覆盖。返回写入条数 */
export function upsertPodcastCatalogEntries(list) {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) return 0
  const rows = (Array.isArray(list) ? list : []).map(normalizeEntry).filter(Boolean)
  if (!rows.length) return 0
  const ts = nowSec()
  const stmt = db.prepare(`
    INSERT INTO podcast_catalog_index (
      id, source, external_id, title, author, description, image_url,
      rss_url, site_url, tags, platform, popularity, fetched_at, updated_at
    ) VALUES (
      @id, @source, @external_id, @title, @author, @description, @image_url,
      @rss_url, @site_url, @tags, @platform, @popularity, @ts, @ts
    )
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      external_id = excluded.external_id,
      title = excluded.title,
      author = excluded.author,
      description = excluded.description,
      image_url = excluded.image_url,
      rss_url = excluded.rss_url,
      site_url = excluded.site_url,
      tags = excluded.tags,
      platform = excluded.platform,
      popularity = excluded.popularity,
      fetched_at = excluded.fetched_at,
      updated_at = excluded.updated_at
  `)
  const tx = db.transaction((items) => {
    for (const row of items) stmt.run({ ...row, ts })
  })
  tx(rows)
  return rows.length
}

export function getPodcastCatalogCount({ source = '' } = {}) {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) return 0
  const src = String(source || '').trim()
  if (src) {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM podcast_catalog_index WHERE source = ?').get(src)?.c || 0)
  }
  return Number(db.prepare('SELECT COUNT(*) AS c FROM podcast_catalog_index').get()?.c || 0)
}

export function searchPodcastCatalog({
  q = '',
  source = '',
  tag = '',
  limit = 40,
  offset = 0,
} = {}) {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) return []
  const lim = Math.min(100, Math.max(1, Number(limit) || 40))
  const off = Math.max(0, Math.min(20000, Number(offset) || 0))
  const where = ["rss_url != ''", "title != ''"]
  const params = {}
  const name = String(q || '').trim()
  const src = String(source || '').trim()
  const tagQ = String(tag || '').trim()
  if (name) {
    where.push('(title LIKE @q ESCAPE \'\\\' OR author LIKE @q ESCAPE \'\\\' OR tags LIKE @q ESCAPE \'\\\')')
    params.q = `%${escapeLike(name)}%`
  }
  if (src) {
    where.push('source = @src')
    params.src = src
  }
  if (tagQ) {
    where.push('tags LIKE @tag ESCAPE \'\\\'')
    params.tag = `%${escapeLike(tagQ)}%`
  }
  params.lim = lim
  params.off = off
  const rows = db.prepare(`
    SELECT * FROM podcast_catalog_index
    WHERE ${where.join(' AND ')}
    ORDER BY popularity DESC, updated_at DESC
    LIMIT @lim OFFSET @off
  `).all(params)
  return rows.map(rowToEntry).filter((e) => e.rssUrl && e.title)
}

export function getPodcastCatalogStatus() {
  ensurePodcastCatalogTables()
  const db = getDB()
  if (!db) {
    return { count: 0, bySource: {}, newestUpdatedAt: 0 }
  }
  const count = getPodcastCatalogCount()
  const bySource = {}
  try {
    const rows = db.prepare(`
      SELECT source, COUNT(*) AS c FROM podcast_catalog_index GROUP BY source
    `).all()
    for (const r of rows) bySource[r.source] = Number(r.c) || 0
  } catch {}
  const newest = Number(db.prepare('SELECT MAX(updated_at) AS t FROM podcast_catalog_index').get()?.t || 0)
  return { count, bySource, newestUpdatedAt: newest }
}
