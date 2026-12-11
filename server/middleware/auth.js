import { findUserById, getSession, toPublicUser } from '../utils/auth.js'
import { getAuthCookieToken, setAuthCookie, clearAuthCookie } from '../utils/authCookie.js'
import {
  isTicketEligibleRequest,
  ticketAllowsRequest,
  verifyStreamTicket,
} from '../utils/streamTicket.js'

function extractToken(req) {
  const header = req.headers.authorization || ''
  if (header.startsWith('Bearer ')) {
    const bearer = header.slice(7).trim()
    if (bearer) return bearer
  }
  if (typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim()
  }
  return getAuthCookieToken(req)
}

function extractTicket(req) {
  if (typeof req.query?.ticket === 'string' && req.query.ticket.trim()) {
    return req.query.ticket.trim()
  }
  const header = req.headers['x-stream-ticket']
  if (typeof header === 'string' && header.trim()) return header.trim()
  return ''
}

function refreshAuthCookie(res, token, session) {
  if (!res || !token || !session?.expiresAt) return
  const maxAge = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000))
  setAuthCookie(res, token, maxAge)
}

function tryAuthWithTicket(req, res) {
  const ticket = extractTicket(req)
  if (!ticket) return false
  if (!isTicketEligibleRequest(req)) {
    return res.status(403).json({ error: '该接口不支持媒体票据鉴权', code: 'STREAM_TICKET_MISMATCH' })
  }
  const claims = verifyStreamTicket(ticket)
  if (!claims) {
    return res.status(401).json({ error: '媒体票无效或已过期', code: 'STREAM_TICKET_INVALID' })
  }
  if (!ticketAllowsRequest(claims, req)) {
    return res.status(403).json({ error: '媒体票与请求资源不匹配', code: 'STREAM_TICKET_MISMATCH' })
  }
  const dbUser = findUserById(claims.userId)
  if (!dbUser) {
    return res.status(401).json({ error: '媒体票关联用户不存在或已失效', code: 'STREAM_TICKET_USER_INVALID' })
  }
  req.streamTicket = claims
  // 始终以数据库实时用户状态与角色为准，不信任票据内缓存的 role
  req.user = toPublicUser(dbUser)
  req.authToken = null
  return true
}

/** 标准会话鉴权：禁止接受媒体票据访问管理与业务 API */
export function requireAuth(req, res, next) {
  const token = extractToken(req)
  const session = getSession(token)
  if (!session) {
    clearAuthCookie(res)
    return res.status(401).json({ error: '未登录或登录已过期', code: 'UNAUTHORIZED' })
  }
  req.authToken = token
  req.user = session.user
  refreshAuthCookie(res, token, session)
  next()
}

/** 媒体播放/封面/代理专用鉴权：仅允许白名单媒体 GET/HEAD 端点验签媒体票，否则回退会话鉴权 */
export function requireStreamAuth(req, res, next) {
  const ticketHandled = tryAuthWithTicket(req, res)
  if (ticketHandled === true) return next()
  if (ticketHandled) return // already sent error response
  return requireAuth(req, res, next)
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限', code: 'FORBIDDEN' })
  }
  next()
}

export function optionalAuth(req, res, next) {
  const ticket = extractTicket(req)
  if (ticket && isTicketEligibleRequest(req)) {
    const claims = verifyStreamTicket(ticket)
    if (claims && ticketAllowsRequest(claims, req)) {
      const dbUser = findUserById(claims.userId)
      if (dbUser) {
        req.streamTicket = claims
        req.user = toPublicUser(dbUser)
        return next()
      }
    }
  }
  const token = extractToken(req)
  const session = getSession(token)
  if (session) {
    req.authToken = token
    req.user = session.user
    refreshAuthCookie(res, token, session)
  }
  next()
}

export { extractToken, extractTicket }
