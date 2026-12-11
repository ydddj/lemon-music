/**
 * Audiobookshelf 兼容层：箭头「有声书」→ 柠檬播客（book 库）。
 * 须在箭头中单独添加类型为 Audiobookshelf 的服务器；Subsonic 连接不会出现有声书。
 */
import { Router } from 'express'
import {
  createSession,
  deleteSession,
  findUserByUsername,
  getSession,
  toPublicUser,
  verifyPassword,
} from '../utils/auth.js'
import { hasCapability } from '../plugin/capabilityRegistry.js'
import { authenticateSubsonic } from '../utils/subsonicAuth.js'
import {
  getEpisodeForUser,
  getProgress,
  listEpisodes,
  refreshAllFeeds,
  upsertProgress,
} from '../utils/podcastStore.js'
import { coverArtForPodcast, streamPodcastEpisode } from '../utils/subsonicPodcast.js'
import { podcastChannelIdOf, podcastEpisodeIdOf } from '../utils/subsonicIds.js'
import {
  ABS_COMPAT_VERSION,
  ABS_LIBRARY_ID,
  absLibrary,
  absServerSettings,
  buildPlaySession,
  getAbsEpisode,
  getAbsItem,
  getAbsProgressFor,
  listAbsItems,
  listAbsMediaProgress,
  mapAbsoluteTimeToEpisode,
  parseAbsEpisodeId,
  parseAbsItemId,
  personalizedShelves,
  toAbsMediaProgress,
} from '../utils/absMap.js'

export const absRootRouter = Router()
export const absApiRouter = Router()
export const absStreamRouter = Router()

/** @type {Map<string, { userId: string, libraryItemId: string, episodeId: string, lemonEpisodeId: string, updatedAt: number }>} */
const playSessions = new Map()
const PLAY_SESSION_TTL_MS = 6 * 60 * 60 * 1000
const ABS_LOGIN_WINDOW_MS = 60_000
const ABS_LOGIN_MAX_ATTEMPTS = 8
const absLoginAttempts = new Map()

function prunePlaySessions(now = Date.now()) {
  for (const [id, sess] of playSessions) {
    if (!sess?.updatedAt || now - sess.updatedAt > PLAY_SESSION_TTL_MS) {
      playSessions.delete(id)
    }
  }
}

function getAbsClientKey(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

function checkAbsLoginRateLimit(req) {
  const key = getAbsClientKey(req)
  const now = Date.now()
  const record = absLoginAttempts.get(key)
  if (!record || now - record.start > ABS_LOGIN_WINDOW_MS) {
    absLoginAttempts.set(key, { start: now, count: 0 })
    return true
  }
  return record.count < ABS_LOGIN_MAX_ATTEMPTS
}

function recordAbsLoginAttempt(req, success) {
  const key = getAbsClientKey(req)
  if (success) {
    absLoginAttempts.delete(key)
    return
  }
  const now = Date.now()
  const record = absLoginAttempts.get(key)
  if (!record || now - record.start > ABS_LOGIN_WINDOW_MS) {
    absLoginAttempts.set(key, { start: now, count: 1 })
    return
  }
  record.count += 1
  if (absLoginAttempts.size > 2000) {
    for (const [k, v] of absLoginAttempts) {
      if (now - v.start > ABS_LOGIN_WINDOW_MS) absLoginAttempts.delete(k)
    }
  }
}

function assertAbsPodcastCapability(res) {
  if (hasCapability('podcast')) return true
  res.status(403).json({
    error: '播客插件已停用，请在插件商店启用',
    code: 'PLUGIN_CAPABILITY_DISABLED',
    capabilityId: 'podcast',
  })
  return false
}

function extractBearer(req) {
  const header = req.headers.authorization || ''
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  if (typeof req.query?.token === 'string') return req.query.token.trim()
  return ''
}

function resolveAbsUser(token) {
  if (!token) return null
  const session = getSession(token)
  if (session?.user) return session.user
  const viaKey = authenticateSubsonic({ apiKey: token })
  if (viaKey.ok && viaKey.user) return viaKey.user
  return null
}

function requireAbsAuth(req, res, next) {
  const token = extractBearer(req)
  const user = resolveAbsUser(token)
  if (!user?.id) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  req.absToken = token
  req.user = user
  next()
}

function claimAbsApiPaths(req, res, next) {
  const p = req.path || ''
  const claimed = p === '/authorize'
    || p === '/me'
    || p.startsWith('/me/')
    || p.startsWith('/libraries')
    || p.startsWith('/items')
    || p.startsWith('/session')
  if (!claimed) return next('router')
  return requireAbsAuth(req, res, next)
}

function buildAbsUserPayload(user, token) {
  return {
    id: String(user.id),
    username: user.username,
    type: user.role === 'admin' ? 'root' : 'user',
    token,
    accessToken: token,
    refreshToken: token,
    mediaProgress: listAbsMediaProgress(user.id),
    seriesHideFromContinueListening: [],
    bookmarks: [],
    isActive: true,
    isLocked: false,
    lastSeen: Date.now(),
    createdAt: Date.now(),
    permissions: {
      download: true,
      update: false,
      delete: false,
      upload: false,
      accessAllLibraries: true,
      accessAllTags: true,
      accessExplicitContent: true,
    },
    librariesAccessible: [],
    itemTagsAccessible: [],
  }
}

function loginResponse(user, token) {
  return {
    user: buildAbsUserPayload(user, token),
    userDefaultLibraryId: ABS_LIBRARY_ID,
    serverSettings: absServerSettings(),
    Source: 'lemon-music',
  }
}

function tryLoginWithApiKey(password) {
  const viaKey = authenticateSubsonic({ apiKey: String(password || '').trim() })
  if (viaKey.ok && viaKey.authUser) return viaKey.authUser
  return null
}

function saveBookProgress(userId, libraryItemId, absoluteSec, isFinished = false) {
  const feedId = parseAbsItemId(libraryItemId)
  if (!feedId) return null
  const data = listEpisodes(userId, feedId, { page: 1, limit: 200 })
  const episodes = data?.episodes || []
  if (!episodes.length) return null
  const mapped = mapAbsoluteTimeToEpisode(episodes, absoluteSec)
  if (!mapped?.episode) return null
  const dur = Math.max(0, Number(mapped.episode.duration) || 0)
  const saved = upsertProgress(userId, mapped.episode.id, {
    positionSec: mapped.positionSec,
    durationSec: dur,
    completed: Boolean(isFinished) || (dur > 30 && mapped.positionSec >= dur * 0.92),
    reset: true,
  })
  return toAbsMediaProgress(userId, { ...mapped.episode, progress: saved })
}

// ——— Root ———

absRootRouter.post('/login', (req, res) => {
  try {
    if (!checkAbsLoginRateLimit(req)) {
      return res.status(429).json({ error: 'Too many login attempts' })
    }
    if (!assertAbsPodcastCapability(res)) return undefined

    const username = String(req.body?.username || '').trim()
    const password = String(req.body?.password || '')
    if (!password && !username) {
      recordAbsLoginAttempt(req, false)
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (!username || username.toLowerCase() === 'apikey' || username.toLowerCase() === 'token') {
      const byKey = tryLoginWithApiKey(password)
      if (byKey) {
        recordAbsLoginAttempt(req, true)
        const session = createSession(byKey.id, true)
        return res.json(loginResponse(toPublicUser(byKey), session.token))
      }
    }

    if (!username || !password) {
      recordAbsLoginAttempt(req, false)
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const user = findUserByUsername(username)
    if (!user) {
      const byKey = tryLoginWithApiKey(password)
      if (byKey) {
        recordAbsLoginAttempt(req, true)
        const session = createSession(byKey.id, true)
        return res.json(loginResponse(toPublicUser(byKey), session.token))
      }
      recordAbsLoginAttempt(req, false)
      return res.status(401).json({ error: 'Unauthorized' })
    }

    let ok = verifyPassword(password, user.password_hash)
    if (!ok) {
      const sub = authenticateSubsonic({ u: username, p: password })
      ok = Boolean(sub.ok)
    }
    if (!ok) {
      const byKey = tryLoginWithApiKey(password)
      if (byKey) {
        recordAbsLoginAttempt(req, true)
        const session = createSession(byKey.id, true)
        return res.json(loginResponse(toPublicUser(byKey), session.token))
      }
      recordAbsLoginAttempt(req, false)
      return res.status(401).json({ error: 'Unauthorized' })
    }
    recordAbsLoginAttempt(req, true)
    const session = createSession(user.id, true)
    return res.json(loginResponse(toPublicUser(user), session.token))
  } catch (e) {
    return res.status(500).json({ error: e?.message || 'Login failed' })
  }
})

absRootRouter.post('/logout', (req, res) => {
  const token = extractBearer(req)
  if (token) deleteSession(token)
  prunePlaySessions()
  res.json({})
})

absRootRouter.get('/status', (_req, res) => {
  res.json({
    isInit: true,
    language: 'zh-cn',
    serverVersion: ABS_COMPAT_VERSION,
  })
})

absRootRouter.get('/ping', (_req, res) => {
  res.json({ success: true })
})

// ——— /api/* ———

absApiRouter.use(claimAbsApiPaths)
absApiRouter.use((req, res, next) => {
  if (!assertAbsPodcastCapability(res)) return undefined
  prunePlaySessions()
  return next()
})

absApiRouter.get('/authorize', (req, res) => {
  res.json(loginResponse(req.user, req.absToken))
})

absApiRouter.get('/me', (req, res) => {
  res.json(buildAbsUserPayload(req.user, req.absToken))
})

absApiRouter.get('/me/items-in-progress', (req, res) => {
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10))
  const progressList = listAbsMediaProgress(req.user.id).slice(0, limit)
  const libraryItems = progressList
    .map((p) => getAbsItem(req.user.id, p.libraryItemId, { expanded: true, token: req.absToken }))
    .filter(Boolean)
  res.json({ libraryItems })
})

absApiRouter.get('/libraries', (_req, res) => {
  res.json({ libraries: [absLibrary()] })
})

absApiRouter.get('/libraries/:id', (req, res) => {
  if (req.params.id !== ABS_LIBRARY_ID) return res.status(404).json({ error: 'Library not found' })
  res.json(absLibrary())
})

absApiRouter.get('/libraries/:id/items', (req, res) => {
  if (req.params.id !== ABS_LIBRARY_ID) return res.status(404).json({ error: 'Library not found' })
  const limit = Number(req.query.limit) || 50
  const page = Number(req.query.page) || 0
  const minified = String(req.query.minified || '') === '1'
  res.json(listAbsItems(req.user.id, { limit, page, minified, token: req.absToken }))
})

absApiRouter.get('/libraries/:id/personalized', (req, res) => {
  if (req.params.id !== ABS_LIBRARY_ID) return res.status(404).json({ error: 'Library not found' })
  res.json(personalizedShelves(req.user.id, req.absToken))
})

absApiRouter.get('/libraries/:id/filterdata', (req, res) => {
  if (req.params.id !== ABS_LIBRARY_ID) return res.status(404).json({ error: 'Library not found' })
  res.json({
    authors: [],
    genres: ['Audiobook', 'Podcast'],
    tags: [],
    series: [],
    narrators: [],
    languages: [],
    publishers: [],
    publishedDecades: [],
  })
})

absApiRouter.post('/libraries/:id/scan', async (req, res) => {
  if (req.params.id !== ABS_LIBRARY_ID) return res.status(404).json({ error: 'Library not found' })
  try {
    await refreshAllFeeds(req.user.id)
  } catch (e) {
    console.warn('[abs] scan', e?.message || e)
  }
  res.json({})
})

absApiRouter.get('/items/:id', (req, res) => {
  const expanded = String(req.query.expanded || '1') !== '0'
  const item = getAbsItem(req.user.id, req.params.id, { expanded, token: req.absToken })
  if (!item) return res.status(404).json({ error: 'Item not found' })
  res.json(item)
})

absApiRouter.get('/items/:id/cover', async (req, res) => {
  const feedId = parseAbsItemId(req.params.id)
  if (!feedId) return res.status(404).end()
  try {
    const cover = await coverArtForPodcast(req.user.id, podcastChannelIdOf(feedId), req.query.width)
    if (!cover?.buffer?.length) return res.status(404).end()
    res.set('Cache-Control', 'private, max-age=86400')
    res.type(cover.mime || 'image/jpeg')
    return res.send(cover.buffer)
  } catch {
    return res.status(404).end()
  }
})

absApiRouter.get('/items/:itemId/episode/:episodeId', (req, res) => {
  const ep = getAbsEpisode(req.user.id, req.params.itemId, req.params.episodeId)
  if (!ep) return res.status(404).json({ error: 'Episode not found' })
  res.json(ep)
})

absApiRouter.post('/items/:id/play', (req, res) => {
  const itemId = req.params.id
  const item = getAbsItem(req.user.id, itemId, { expanded: true, token: req.absToken })
  if (!item) return res.status(404).json({ error: 'Item not found' })
  if (!(item.media?.tracks || []).length) {
    return res.status(404).json({ error: 'No chapters' })
  }
  const prog = getAbsProgressFor(req.user.id, itemId)
  const session = buildPlaySession(req.user.id, item, {
    currentTime: prog?.currentTime || 0,
    token: req.absToken,
  })
  prunePlaySessions()
  playSessions.set(session.id, {
    userId: req.user.id,
    libraryItemId: itemId,
    episodeId: '',
    lemonEpisodeId: '',
    updatedAt: Date.now(),
  })
  return res.json(session)
})

absApiRouter.post('/items/:id/play/:episodeId', (req, res) => {
  const itemId = req.params.id
  const episodeId = req.params.episodeId
  const item = getAbsItem(req.user.id, itemId, { expanded: true, token: req.absToken })
  if (!item) return res.status(404).json({ error: 'Item not found' })
  const episode = getAbsEpisode(req.user.id, itemId, episodeId)
  if (!episode) return res.status(404).json({ error: 'Episode not found' })
  const lemonId = episode._lemonEpisodeId || parseAbsEpisodeId(episodeId)
  const p = lemonId ? getProgress(req.user.id, lemonId) : null
  const session = buildPlaySession(req.user.id, item, {
    episode,
    currentTime: p?.positionSec || 0,
    token: req.absToken,
  })
  prunePlaySessions()
  playSessions.set(session.id, {
    userId: req.user.id,
    libraryItemId: itemId,
    episodeId,
    lemonEpisodeId: lemonId || '',
    updatedAt: Date.now(),
  })
  return res.json(session)
})

function syncSessionProgress(userId, sess, body) {
  const currentTime = Number(body?.currentTime)
  if (!Number.isFinite(currentTime)) return
  const libraryItemId = sess?.libraryItemId || String(body?.libraryItemId || '')
  const episodeId = sess?.episodeId || String(body?.episodeId || '')
  const isFinished = Boolean(body?.isFinished)

  if (episodeId) {
    const lemonEpisodeId = sess?.lemonEpisodeId || parseAbsEpisodeId(episodeId)
    if (!lemonEpisodeId) return
    const ep = getEpisodeForUser(userId, lemonEpisodeId)
    upsertProgress(userId, lemonEpisodeId, {
      positionSec: currentTime,
      durationSec: Number(body?.duration) || Number(ep?.duration) || 0,
      completed: isFinished,
      reset: true,
    })
    return
  }
  if (libraryItemId) {
    saveBookProgress(userId, libraryItemId, currentTime, isFinished)
  }
}

absApiRouter.post('/session/:id/sync', (req, res) => {
  const sess = playSessions.get(req.params.id)
  if (sess && sess.userId !== req.user.id) {
    return res.status(404).json({ error: 'Session not found' })
  }
  syncSessionProgress(req.user.id, sess || null, req.body || {})
  if (sess) {
    sess.updatedAt = Date.now()
    playSessions.set(req.params.id, sess)
  }
  res.json({ success: true, timeListened: Number(req.body?.timeListened) || 0 })
})

absApiRouter.post('/session/:id/close', (req, res) => {
  prunePlaySessions()
  const sess = playSessions.get(req.params.id)
  if (!sess || sess.userId !== req.user.id) {
    return res.status(404).json({ error: 'Session not found' })
  }
  syncSessionProgress(req.user.id, sess, req.body || {})
  playSessions.delete(req.params.id)
  res.json({})
})

absApiRouter.get('/me/progress/:libraryItemId/:episodeId', (req, res) => {
  const progress = getAbsProgressFor(req.user.id, req.params.libraryItemId, req.params.episodeId)
  if (!progress) return res.status(404).json({ error: 'No progress' })
  res.json(progress)
})

absApiRouter.get('/me/progress/:libraryItemId', (req, res) => {
  const progress = getAbsProgressFor(req.user.id, req.params.libraryItemId)
  if (!progress) return res.status(404).json({ error: 'No progress' })
  res.json(progress)
})

absApiRouter.patch('/me/progress/:libraryItemId/:episodeId', (req, res) => {
  const lemonEpisodeId = parseAbsEpisodeId(req.params.episodeId)
  if (!lemonEpisodeId) return res.status(404).json({ error: 'Episode not found' })
  const ep = getEpisodeForUser(req.user.id, lemonEpisodeId)
  if (!ep) return res.status(404).json({ error: 'Episode not found' })
  const feedId = parseAbsItemId(req.params.libraryItemId)
  if (feedId && ep.feedId !== feedId) return res.status(404).json({ error: 'Episode not found' })

  const currentTime = Number(req.body?.currentTime)
  const saved = upsertProgress(req.user.id, lemonEpisodeId, {
    positionSec: Number.isFinite(currentTime) ? currentTime : 0,
    durationSec: Number(req.body?.duration) || Number(ep.duration) || 0,
    completed: Boolean(req.body?.isFinished),
    reset: true,
  })
  res.json(toAbsMediaProgress(req.user.id, { ...ep, progress: saved }) || {})
})

absApiRouter.patch('/me/progress/:libraryItemId', (req, res) => {
  const currentTime = Number(req.body?.currentTime)
  const progress = saveBookProgress(
    req.user.id,
    req.params.libraryItemId,
    Number.isFinite(currentTime) ? currentTime : 0,
    Boolean(req.body?.isFinished),
  )
  if (!progress) return res.status(404).json({ error: 'Item not found' })
  res.json(progress)
})

absApiRouter.patch('/me/progress/batch/update', (req, res) => {
  const list = Array.isArray(req.body) ? req.body : []
  for (const row of list) {
    const libraryItemId = String(row?.libraryItemId || '')
    if (!libraryItemId) continue
    if (row?.episodeId) {
      const lemonEpisodeId = parseAbsEpisodeId(row.episodeId)
      if (!lemonEpisodeId) continue
      const ep = getEpisodeForUser(req.user.id, lemonEpisodeId)
      if (!ep) continue
      upsertProgress(req.user.id, lemonEpisodeId, {
        positionSec: Number(row.currentTime) || 0,
        durationSec: Number(row.duration) || Number(ep.duration) || 0,
        completed: Boolean(row.isFinished),
        reset: true,
      })
    } else {
      saveBookProgress(req.user.id, libraryItemId, Number(row.currentTime) || 0, Boolean(row.isFinished))
    }
  }
  res.json({})
})

// ——— Stream ———

async function handleAbsStream(req, res) {
  const raw = String(req.params.episodeAbsId || '')
  const lemonId = parseAbsEpisodeId(raw) || raw
  if (!lemonId) {
    return res.status(404).type('text/plain').send('Not found')
  }
  const result = await streamPodcastEpisode(req, res, podcastEpisodeIdOf(lemonId))
  if (!result?.ok && !res.headersSent) {
    res.status(404).type('text/plain').send(result?.message || 'Not found')
  }
}

absStreamRouter.get('/:episodeAbsId', requireAbsAuth, handleAbsStream)
absStreamRouter.head('/:episodeAbsId', requireAbsAuth, handleAbsStream)
