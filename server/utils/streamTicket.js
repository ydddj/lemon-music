import { createHmac, timingSafeEqual, randomBytes } from 'crypto'
import path from 'path'
import { getDB } from '../db.js'

export const MIN_TICKET_TTL_SEC = 60
export const MAX_TICKET_TTL_SEC = 1800
export const MAX_CAST_TICKET_TTL_SEC = 4 * 60 * 60
const DEFAULT_TTL_SEC = MAX_TICKET_TTL_SEC
const SECRET_KEY = 'stream_ticket_secret'

export const ALLOWED_TICKET_SCOPES = new Set(['local', 'proxy', 'cover', 'cast'])

const LOCAL_MEDIA_PATHS = new Set([
  '/play/local',
  '/play/local-ape',
  '/play/local-smooth',
  '/play/dlna.mp3',
])

const PROXY_MEDIA_PATHS = new Set([
  '/play/proxy',
  '/play/proxy.mp3',
  '/play/hls',
])

const CAST_MEDIA_RE = /^\/play\/cast\/([a-f0-9]{16,})\/(?:audio\.mp3|cover\.jpg)$/i
const API_PREFIX_RE = /^\/api(?:\/v1)?(\/.*)$/

/** DB 未就绪时使用进程内固定密钥，避免签发与校验不一致 */
let memorySecret = ''

function b64url(buf) {
  return Buffer.from(buf).toString('base64url')
}

function fromB64url(str) {
  return Buffer.from(String(str || ''), 'base64url')
}

function ensureInternalSecretsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS internal_secrets (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
}

function getOrCreateSecret() {
  if (process.env.LEMON_STREAM_SECRET) {
    return String(process.env.LEMON_STREAM_SECRET)
  }
  const db = getDB()
  if (!db) {
    if (!memorySecret) memorySecret = randomBytes(32).toString('hex')
    return memorySecret
  }
  try {
    ensureInternalSecretsTable(db)
    const existing = db.prepare('SELECT value FROM internal_secrets WHERE key = ?').get(SECRET_KEY)
    if (existing?.value) {
      // 确保旧版遗留在 settings 表的密钥被清除
      try {
        db.prepare('DELETE FROM settings WHERE key = ?').run(SECRET_KEY)
      } catch {}
      return String(existing.value)
    }

    // 兼容旧部署：若 settings 表已有历史密钥，迁移至 internal_secrets 并从 settings 删除
    let secret = ''
    try {
      const legacy = db.prepare('SELECT value FROM settings WHERE key = ?').get(SECRET_KEY)
      if (legacy?.value) {
        secret = String(legacy.value)
        db.prepare('DELETE FROM settings WHERE key = ?').run(SECRET_KEY)
      }
    } catch {}

    if (!secret) {
      secret = memorySecret || randomBytes(32).toString('hex')
    }
    memorySecret = secret
    db.prepare(
      'INSERT INTO internal_secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(SECRET_KEY, secret)
    return secret
  } catch {
    if (!memorySecret) memorySecret = randomBytes(32).toString('hex')
    return memorySecret
  }
}

/** 钳制媒体票有效期（秒），默认上限 1800s，cast 投屏上限 4h */
export function clampTicketTtl(ttlSec, { maxTtlSec = MAX_TICKET_TTL_SEC, defaultTtlSec = DEFAULT_TTL_SEC } = {}) {
  const cap = Math.max(MIN_TICKET_TTL_SEC, Math.floor(Number(maxTtlSec) || MAX_TICKET_TTL_SEC))
  const fallback = Math.min(cap, Math.max(MIN_TICKET_TTL_SEC, Math.floor(Number(defaultTtlSec) || DEFAULT_TTL_SEC)))
  const raw = Number(ttlSec)
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return Math.min(cap, Math.max(MIN_TICKET_TTL_SEC, Math.floor(raw)))
}

/**
 * 签发短时效媒体票（HMAC）。payload 含 userId、scope、可选 path、exp。
 * @param {{ userId: string, role?: string, path?: string, scope?: string, ttlSec?: number }} opts
 */
export function createStreamTicket(opts = {}) {
  const userId = String(opts.userId || '').trim()
  const scope = String(opts.scope || '').trim()
  if (!userId || !ALLOWED_TICKET_SCOPES.has(scope)) return ''
  const boundPath = opts.path ? String(opts.path).trim() : ''
  if ((scope === 'local' || scope === 'cast') && !boundPath) return ''

  const maxTtlSec = scope === 'cast' ? MAX_CAST_TICKET_TTL_SEC : MAX_TICKET_TTL_SEC
  const ttl = clampTicketTtl(opts.ttlSec, { maxTtlSec, defaultTtlSec: DEFAULT_TTL_SEC })
  const exp = Math.floor(Date.now() / 1000) + ttl
  const body = {
    uid: userId,
    role: opts.role || 'user',
    path: boundPath || undefined,
    scope,
    exp,
  }
  const payload = b64url(JSON.stringify(body))
  const sig = createHmac('sha256', getOrCreateSecret()).update(payload).digest('base64url')
  return `${payload}.${sig}`
}

/**
 * @returns {{ userId: string, role: string, path?: string, scope: string, exp: number } | null}
 */
export function verifyStreamTicket(ticket) {
  const raw = String(ticket || '').trim()
  if (!raw) return null
  const parts = raw.split('.')
  if (parts.length !== 2) return null
  const [payload, sig] = parts
  if (!payload || !sig) return null
  try {
    const expect = createHmac('sha256', getOrCreateSecret()).update(payload).digest('base64url')
    const a = Buffer.from(sig)
    const b = Buffer.from(expect)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    const body = JSON.parse(fromB64url(payload).toString('utf8'))
    const exp = Number(body.exp) || 0
    if (exp < Math.floor(Date.now() / 1000)) return null
    const userId = String(body.uid || '').trim()
    const scope = String(body.scope || '').trim()
    if (!userId || !ALLOWED_TICKET_SCOPES.has(scope)) return null
    const boundPath = body.path ? String(body.path).trim() : undefined
    return {
      userId,
      role: body.role || 'user',
      path: boundPath,
      scope,
      exp,
    }
  } catch {
    return null
  }
}

function hasUnsafePathTokens(rawPath) {
  const s = String(rawPath || '')
  return (
    !s
    || s.includes('\0')
    || s.includes('\\')
    || /(?:^|\/)\.\.(?:\/|$)/.test(s)
    || /%2e/i.test(s)
    || /%2f/i.test(s)
    || /%5c/i.test(s)
  )
}

function normalizeApiSubPath(rawPath) {
  if (hasUnsafePathTokens(rawPath)) return ''
  let normalized = String(rawPath).replace(/\/{2,}/g, '/')
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  const m = normalized.match(API_PREFIX_RE)
  return m ? m[1] : ''
}

/** 从流式 URL 提取 path / scope，用于签发票；不支持的路径返回 null */
export function ticketClaimsFromStreamUrl(url) {
  const raw = String(url || '').trim()
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return null
  try {
    const u = new URL(raw, 'http://local.invalid')
    if (u.hostname !== 'local.invalid') return null
    const rawPathname = raw.split(/[?#]/, 1)[0]
    const subPath = normalizeApiSubPath(rawPathname)
    if (!subPath) return null

    if (PROXY_MEDIA_PATHS.has(subPath)) {
      return { scope: 'proxy' }
    }
    if (subPath === '/play/cover-img') {
      return { scope: 'cover' }
    }
    if (subPath === '/tag/cover') {
      const p = String(u.searchParams.get('path') || u.searchParams.get('file') || '').trim()
      return p ? { path: p, scope: 'cover' } : null
    }
    if (LOCAL_MEDIA_PATHS.has(subPath)) {
      const p = String(u.searchParams.get('path') || '').trim()
      if (p) return { path: p, scope: 'local' }
      const trackId = String(u.searchParams.get('trackId') || '').trim()
      if (trackId) return { path: trackId, scope: 'local' }
      return null
    }
    return null
  } catch {
    return null
  }
}

/** 提取请求标准化后的 API 子路径（仅基于 req.baseUrl + req.path，不读取查询串） */
export function extractApiSubPath(req) {
  const hasBase = typeof req?.baseUrl === 'string' && req.baseUrl.length > 0
  const hasPath = typeof req?.path === 'string' && req.path.length > 0
  let rawPath = ''
  if (hasBase || hasPath) {
    rawPath = `${req.baseUrl || ''}${req.path || ''}`
  } else {
    const rawUrl = String(req?.originalUrl || req?.url || '')
    rawPath = rawUrl.split(/[?#]/, 1)[0]
  }
  return normalizeApiSubPath(rawPath)
}

/** 判断请求路由与方法是否属于允许媒体票据鉴权的白名单媒体端点 */
export function isTicketEligibleRequest(req) {
  const method = String(req?.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const subPath = extractApiSubPath(req)
  if (!subPath) return false
  return (
    LOCAL_MEDIA_PATHS.has(subPath)
    || PROXY_MEDIA_PATHS.has(subPath)
    || subPath === '/play/cover-img'
    || subPath === '/tag/cover'
    || CAST_MEDIA_RE.test(subPath)
  )
}

function ticketPathMatches(claimsPath, reqPath) {
  if (!claimsPath || !reqPath) return false
  try {
    return path.resolve(String(claimsPath)) === path.resolve(String(reqPath))
  } catch {
    return String(claimsPath) === String(reqPath)
  }
}

/**
 * 校验票据是否允许访问当前请求（严格按路由白名单 + scope + 资源绑定校验，默认拒绝）。
 */
export function ticketAllowsRequest(claims, req) {
  if (!claims || typeof claims !== 'object') return false
  const method = String(req?.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false

  const subPath = extractApiSubPath(req)
  if (!subPath) return false

  const query = req?.query || {}
  if (Array.isArray(query.path) || Array.isArray(query.file) || Array.isArray(query.trackId)) {
    return false
  }
  const qPath = typeof query.path === 'string' ? query.path.trim() : ''
  const qFile = typeof query.file === 'string' ? query.file.trim() : ''
  if (qPath && qFile && !ticketPathMatches(qPath, qFile)) {
    return false
  }
  const reqPath = qPath || qFile
  const reqTrackId = typeof query.trackId === 'string' ? query.trackId.trim() : ''

  const scope = String(claims.scope || '').trim()
  const claimsPath = claims.path ? String(claims.path).trim() : ''

  if (scope === 'proxy') {
    return PROXY_MEDIA_PATHS.has(subPath)
  }

  if (scope === 'cast') {
    const m = subPath.match(CAST_MEDIA_RE)
    return Boolean(m && claimsPath && m[1].toLowerCase() === claimsPath.toLowerCase())
  }

  if (scope === 'cover') {
    if (subPath === '/tag/cover') {
      return Boolean(claimsPath && reqPath && ticketPathMatches(claimsPath, reqPath))
    }
    if (subPath === '/play/cover-img') {
      return !claimsPath
    }
    return false
  }

  if (scope === 'local') {
    if (!LOCAL_MEDIA_PATHS.has(subPath)) return false
    if (!claimsPath) return false
    if (reqTrackId) {
      return !reqPath && claimsPath === reqTrackId
    }
    if (reqPath) {
      return ticketPathMatches(claimsPath, reqPath)
    }
    return false
  }

  return false
}
