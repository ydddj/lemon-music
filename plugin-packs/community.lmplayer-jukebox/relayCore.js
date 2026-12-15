import crypto from 'node:crypto'

const PROTOCOL_VERSION = 1
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_ROOMS_GLOBAL = 64
const MAX_ROOMS_PER_OWNER = 3
const ROOM_IDLE_TTL_MS = 15 * 60 * 1000
const DEVICE_OFFLINE_GRACE_MS = 90 * 1000
const SNAPSHOT_FRESH_MS = 12 * 1000
const MAX_PENDING_OPS_PER_ROOM = 48
const MAX_COVER_ITEMS_PER_ROOM = 150
const MAX_COVER_BYTES_PER_ROOM = 4 * 1024 * 1024
const MAX_SINGLE_COVER_BYTES = 256 * 1024
const MAX_JSON_BODY_BYTES = 24 * 1024
const DEFAULT_POLL_WAIT_MS = 25 * 1000
const MAX_POLL_WAIT_MS = 30 * 1000

const ALLOWED_GUEST_ACTIONS = new Set([
  '/join',
  '/state',
  '/find',
  '/add',
  '/remove',
  '/cover',
  '/nick',
  '/playlists',
  '/playlist',
  '/control/request',
  '/control/release',
  '/control',
])

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex')
}

function randomRoomId(existing) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = crypto.randomBytes(6)
    let id = ''
    for (let i = 0; i < 6; i += 1) {
      id += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length]
    }
    if (!existing.has(id)) return id
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase()
}

function randomToken(bytesLen = 24) {
  return crypto.randomBytes(bytesLen).toString('base64url')
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length || ba.length === 0) return false
  return crypto.timingSafeEqual(ba, bb)
}

/**
 * 纯内存点歌中转内核（零第三方依赖，可同时供柠檬音乐插件与独立 Node 服务复用）。
 */
export function createJukeboxRelay({ mode = 'lemon-plugin', pluginVersion = '1.0.0', logger = console } = {}) {
  /** @type {Map<string, object>} */
  const rooms = new Map()
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const rateBuckets = new Map()

  function checkRateLimit(bucketKey, maxCount, windowMs) {
    const now = Date.now()
    let rec = rateBuckets.get(bucketKey)
    if (!rec || now >= rec.resetAt) {
      rec = { count: 0, resetAt: now + windowMs }
      rateBuckets.set(bucketKey, rec)
    }
    rec.count += 1
    if (rateBuckets.size > 2048) {
      for (const [k, v] of rateBuckets) {
        if (now >= v.resetAt) rateBuckets.delete(k)
      }
    }
    return rec.count <= maxCount
  }

  function clearRoomTransient(room, reasonStatus = 410, reasonMsg = '房间已刷新，请重新扫码') {
    room.coverCache.clear()
    room.coverBytes = 0
    room.inFlightCovers.clear()
    room.snapshot = null
    room.snapshotAt = 0
    room.guestMeta.clear()

    while (room.queuedOps.length > 0) {
      const op = room.queuedOps.shift()
      clearTimeout(op.timer)
      op.resolve({
        status: reasonStatus,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: reasonMsg }), 'utf8'),
      })
    }
    for (const [reqId, op] of room.dispatchedOps) {
      clearTimeout(op.timer)
      room.dispatchedOps.delete(reqId)
      op.resolve({
        status: reasonStatus,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: reasonMsg }), 'utf8'),
      })
    }
  }

  function destroyRoom(roomId, reason = 'closed') {
    const room = rooms.get(roomId)
    if (!room) return false
    rooms.delete(roomId)
    room.closed = true
    clearRoomTransient(room, 410, '本次点歌已结束')
    while (room.pollWaiters.length > 0) {
      const w = room.pollWaiters.shift()
      clearTimeout(w.timer)
      w.resolve({ closed: true, ops: [] })
    }
    if (logger?.info) logger.info(`[jukebox-relay] room ${roomId} destroyed (${reason})`)
    return true
  }

  function flushPollWaiters(room) {
    while (room.pollWaiters.length > 0 && room.queuedOps.length > 0) {
      const waiter = room.pollWaiters.shift()
      clearTimeout(waiter.timer)
      const batch = []
      while (batch.length < 6 && room.queuedOps.length > 0) {
        const op = room.queuedOps.shift()
        room.dispatchedOps.set(op.reqId, op)
        batch.push({
          reqId: op.reqId,
          path: op.path,
          key: op.key,
          body: op.bodyText,
        })
      }
      waiter.resolve({ closed: false, ops: batch })
    }
  }

  function putCoverCache(room, ref, bytes) {
    if (!ref || !Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_SINGLE_COVER_BYTES) return
    if (room.coverCache.has(ref)) {
      const prev = room.coverCache.get(ref)
      room.coverBytes -= prev.length
      room.coverCache.delete(ref)
    }
    room.coverCache.set(ref, bytes)
    room.coverBytes += bytes.length
    while (room.coverCache.size > MAX_COVER_ITEMS_PER_ROOM || room.coverBytes > MAX_COVER_BYTES_PER_ROOM) {
      const oldestKey = room.coverCache.keys().next().value
      if (!oldestKey) break
      const oldestBuf = room.coverCache.get(oldestKey)
      room.coverCache.delete(oldestKey)
      room.coverBytes -= oldestBuf ? oldestBuf.length : 0
    }
  }

  function getCoverCache(room, ref) {
    const hit = room.coverCache.get(ref)
    if (!hit) return null
    // LRU 触碰刷新
    room.coverCache.delete(ref)
    room.coverCache.set(ref, hit)
    return hit
  }

  function verifyDevice(roomId, deviceToken) {
    const id = String(roomId || '').trim().toUpperCase()
    const room = rooms.get(id)
    if (!room || room.closed) return null
    if (!safeEqual(room.deviceToken, deviceToken)) return null
    room.deviceLastSeen = Date.now()
    room.lastActivity = room.deviceLastSeen
    return room
  }

  function openRoom({ ownerId = 'anon', roomName = '', deviceLabel = '' } = {}) {
    const owner = String(ownerId || 'anon')
    const now = Date.now()

    // 限制单用户并发房间数，超出时自动回收该用户最旧房间
    const owned = [...rooms.values()]
      .filter((r) => r.ownerId === owner)
      .sort((a, b) => a.createdAt - b.createdAt)
    while (owned.length >= MAX_ROOMS_PER_OWNER) {
      const oldest = owned.shift()
      if (oldest) destroyRoom(oldest.roomId, 'owner-limit')
    }
    if (rooms.size >= MAX_ROOMS_GLOBAL) {
      const oldestGlobal = [...rooms.values()].sort((a, b) => a.lastActivity - b.lastActivity)[0]
      if (oldestGlobal) destroyRoom(oldestGlobal.roomId, 'global-limit')
    }

    const roomId = randomRoomId(rooms)
    const deviceToken = randomToken(24)
    const room = {
      roomId,
      ownerId: owner,
      deviceToken,
      roomName: String(roomName || '').slice(0, 32),
      deviceLabel: String(deviceLabel || '').slice(0, 48),
      createdAt: now,
      lastActivity: now,
      deviceLastSeen: now,
      closed: false,
      queuedOps: [],
      dispatchedOps: new Map(),
      pollWaiters: [],
      snapshot: null,
      snapshotAt: 0,
      guestMeta: new Map(),
      coverCache: new Map(),
      coverBytes: 0,
      inFlightCovers: new Map(),
    }
    rooms.set(roomId, room)
    if (logger?.info) logger.info(`[jukebox-relay] room ${roomId} opened by ${owner}`)
    return {
      roomId,
      deviceToken,
      protocol: PROTOCOL_VERSION,
      ttlSec: Math.floor(ROOM_IDLE_TTL_MS / 1000),
      graceSec: Math.floor(DEVICE_OFFLINE_GRACE_MS / 1000),
    }
  }

  function pollOps(roomId, deviceToken, waitMsRaw) {
    const room = verifyDevice(roomId, deviceToken)
    if (!room) return Promise.resolve(null)
    if (room.queuedOps.length > 0) {
      const batch = []
      while (batch.length < 6 && room.queuedOps.length > 0) {
        const op = room.queuedOps.shift()
        room.dispatchedOps.set(op.reqId, op)
        batch.push({
          reqId: op.reqId,
          path: op.path,
          key: op.key,
          body: op.bodyText,
        })
      }
      return Promise.resolve({ closed: false, ops: batch })
    }
    const waitMs = Math.max(1000, Math.min(MAX_POLL_WAIT_MS, Number(waitMsRaw) || DEFAULT_POLL_WAIT_MS))
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        timer: null,
      }
      waiter.timer = setTimeout(() => {
        const idx = room.pollWaiters.indexOf(waiter)
        if (idx >= 0) room.pollWaiters.splice(idx, 1)
        resolve({ closed: room.closed, ops: [] })
      }, waitMs)
      waiter.timer.unref?.()
      room.pollWaiters.push(waiter)
    })
  }

  function submitReply(roomId, deviceToken, reqId, status, contentType, bodyBuffer) {
    const room = verifyDevice(roomId, deviceToken)
    if (!room) return { ok: false, status: 404 }
    const op = room.dispatchedOps.get(reqId)
    if (!op) return { ok: true, stale: true }
    room.dispatchedOps.delete(reqId)
    clearTimeout(op.timer)

    const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200
    const safeType = String(contentType || 'application/json; charset=utf-8').slice(0, 120)
    const buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(String(bodyBuffer || ''), 'utf8')
    op.resolve({ status: safeStatus, contentType: safeType, body: buf })
    return { ok: true }
  }

  function updateStateSnapshot(roomId, deviceToken, payload) {
    const room = verifyDevice(roomId, deviceToken)
    if (!room) return false
    if (!payload || typeof payload !== 'object') return false
    const snap = payload.snapshot
    if (!snap || typeof snap !== 'object') return false

    room.snapshot = snap
    room.snapshotAt = Date.now()
    if (Array.isArray(payload.guests)) {
      const nextMap = new Map()
      for (const g of payload.guests) {
        if (!g || typeof g.sessionHash !== 'string' || !g.sessionHash) continue
        nextMap.set(g.sessionHash, {
          id: Number(g.id) || 0,
          name: String(g.name || ''),
          controlState: String(g.controlState || 'none'),
          pendingLeftSec: Number(g.pendingLeftSec) || 0,
          cooldownSec: Number(g.cooldownSec) || 0,
        })
      }
      room.guestMeta = nextMap
    }
    return true
  }

  function renewRoom(roomId, deviceToken) {
    const room = verifyDevice(roomId, deviceToken)
    if (!room) return false
    clearRoomTransient(room, 401, '二维码已刷新，请重新扫描')
    return true
  }

  function closeRoom(roomId, deviceToken) {
    const room = verifyDevice(roomId, deviceToken)
    if (!room) return false
    return destroyRoom(room.roomId, 'device-close')
  }

  function tryServeSnapshotState(room, sessionKey) {
    if (!room.snapshot || !sessionKey) return null
    const ageMs = Date.now() - room.snapshotAt
    if (ageMs > SNAPSHOT_FRESH_MS) return null
    const meta = room.guestMeta.get(sha256Hex(sessionKey))
    if (!meta) return null
    // 正在等待房主审批播控权时实时回源，保证倒计时与批准瞬时送达
    if (meta.controlState === 'pending') return null

    const snap = room.snapshot
    const waiting = Array.isArray(snap.waiting)
      ? snap.waiting.map((item) => ({
          ...item,
          mine: Number(item.guest) === meta.id,
        }))
      : []
    const dur = Math.max(0, Number(snap.durationMs) || 0)
    const basePos = Math.max(0, Number(snap.positionMs) || 0)
    const estPos = snap.playing && dur > 0 ? Math.min(dur, basePos + ageMs) : basePos

    const deviceOnline = (Date.now() - room.deviceLastSeen) <= 35 * 1000
    return {
      ...snap,
      guest: meta.id,
      guestName: meta.name,
      controlState: meta.controlState,
      pendingLeftSec: 0,
      cooldownSec: Math.max(0, meta.cooldownSec - Math.floor(ageMs / 1000)),
      positionMs: Math.floor(estPos),
      waiting,
      transport: 'wan',
      deviceOnline,
    }
  }

  function dispatchToDevice(room, pathName, sessionKey, bodyText, timeoutMs) {
    if (room.closed) {
      return Promise.resolve({
        status: 410,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '本次点歌已结束' }), 'utf8'),
      })
    }
    if (room.queuedOps.length + room.dispatchedOps.size >= MAX_PENDING_OPS_PER_ROOM) {
      return Promise.resolve({
        status: 429,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '当前点歌人数较多，请稍后再试' }), 'utf8'),
      })
    }
    return new Promise((resolve) => {
      const reqId = randomToken(12)
      const op = {
        reqId,
        path: pathName,
        key: String(sessionKey || ''),
        bodyText,
        createdAt: Date.now(),
        resolve,
        timer: null,
      }
      op.timer = setTimeout(() => {
        const qIdx = room.queuedOps.indexOf(op)
        if (qIdx >= 0) room.queuedOps.splice(qIdx, 1)
        room.dispatchedOps.delete(reqId)
        resolve({
          status: 504,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from(
            JSON.stringify({
              deviceOffline: true,
              error: '设备网络波动，正在重连…',
            }),
            'utf8',
          ),
        })
      }, timeoutMs)
      op.timer.unref?.()
      room.queuedOps.push(op)
      flushPollWaiters(room)
    })
  }

  async function handleGuestAction({ roomId, actionPath, sessionKey, bodyObj, clientIp }) {
    const id = String(roomId || '').trim().toUpperCase()
    const room = rooms.get(id)
    if (!room || room.closed) {
      return {
        status: 410,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '本次点歌已结束' }), 'utf8'),
      }
    }
    if (!ALLOWED_GUEST_ACTIONS.has(actionPath)) {
      return {
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '接口不存在' }), 'utf8'),
      }
    }
    const ip = String(clientIp || 'unknown')
    const limit = actionPath === '/cover' ? 120 : 60
    if (!checkRateLimit(`${id}:${ip}:${actionPath === '/cover' ? 'c' : 'a'}`, limit, 10 * 1000)) {
      return {
        status: 429,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '操作太快，请稍后再试' }), 'utf8'),
      }
    }

    room.lastActivity = Date.now()
    const bodyText = JSON.stringify(bodyObj && typeof bodyObj === 'object' ? bodyObj : {})
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_JSON_BODY_BYTES) {
      return {
        status: 413,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ error: '请求体过大' }), 'utf8'),
      }
    }

    // 1. /state 优先命中中转层房间快照，免唤醒车机 4G
    if (actionPath === '/state') {
      const fastState = tryServeSnapshotState(room, sessionKey)
      if (fastState) {
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from(JSON.stringify(fastState), 'utf8'),
          cacheHit: true,
        }
      }
    }

    // 2. /cover 优先命中房间内存封面 LRU，未命中做 Singleflight 并发合并，多乘客仅回源 1 次
    if (actionPath === '/cover') {
      const ref = String(bodyObj?.ref || '').trim()
      if (!ref || !sessionKey) {
        return {
          status: 400,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from(JSON.stringify({ error: '参数无效' }), 'utf8'),
        }
      }
      // 仅对已知合法访客会话放行缓存，避免未授权探测
      const knownSession = room.guestMeta.has(sha256Hex(sessionKey))
      if (knownSession) {
        const cached = getCoverCache(room, ref)
        if (cached) {
          return {
            status: 200,
            contentType: 'image/jpeg',
            body: cached,
            cacheHit: true,
          }
        }
      }
      const existingFlight = room.inFlightCovers.get(ref)
      if (existingFlight && knownSession) {
        return existingFlight
      }
      const flight = dispatchToDevice(room, '/cover', sessionKey, bodyText, 12 * 1000)
        .then((reply) => {
          if (reply.status === 200 && reply.contentType.startsWith('image/') && reply.body.length > 0) {
            putCoverCache(room, ref, reply.body)
          }
          return reply
        })
        .finally(() => {
          if (room.inFlightCovers.get(ref) === flight) room.inFlightCovers.delete(ref)
        })
      if (knownSession) room.inFlightCovers.set(ref, flight)
      return flight
    }

    const timeoutMs = (actionPath === '/find' || actionPath === '/playlists' || actionPath === '/playlist')
      ? 13 * 1000
      : 9500
    return dispatchToDevice(room, actionPath, sessionKey, bodyText, timeoutMs)
  }

  function hasRoom(roomId) {
    const id = String(roomId || '').trim().toUpperCase()
    const room = rooms.get(id)
    return Boolean(room && !room.closed)
  }

  function stats() {
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      mode,
      pluginVersion,
      activeRooms: rooms.size,
    }
  }

  // 定时清理超时或设备失联超 90s 的房间
  const sweepTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, room] of rooms) {
      if (now - room.deviceLastSeen > DEVICE_OFFLINE_GRACE_MS) {
        destroyRoom(id, 'device-timeout')
      } else if (now - room.lastActivity > ROOM_IDLE_TTL_MS) {
        destroyRoom(id, 'idle-ttl')
      }
    }
  }, 15 * 1000)
  sweepTimer.unref?.()

  function destroy() {
    clearInterval(sweepTimer)
    for (const id of [...rooms.keys()]) {
      destroyRoom(id, 'shutdown')
    }
    rateBuckets.clear()
  }

  return {
    openRoom,
    pollOps,
    submitReply,
    updateStateSnapshot,
    renewRoom,
    closeRoom,
    handleGuestAction,
    hasRoom,
    stats,
    destroy,
  }
}
