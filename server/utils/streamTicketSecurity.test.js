import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { initDB, getDB } from '../db.js'
import {
  createSession,
  createUser,
  deleteUser,
  updateUserByAdmin,
} from './auth.js'
import {
  ADMIN_ONLY_USER_SETTING_KEYS,
  USER_SETTING_KEYS,
  getGlobalSettings,
  getUserSettings,
  setGlobalSettings,
  setUserSettings,
} from './userSettings.js'
import {
  MAX_TICKET_TTL_SEC,
  MIN_TICKET_TTL_SEC,
  clampTicketTtl,
  createStreamTicket,
  isTicketEligibleRequest,
  ticketAllowsRequest,
  ticketClaimsFromStreamUrl,
  verifyStreamTicket,
} from './streamTicket.js'
import { setDownloadAllowed, getDownloadAllowed } from './downloadPermission.js'
import { setPathsAccessPolicy, getPathsAccessPolicy } from './filePaths.js'
import { requireAuth, requireStreamAuth } from '../middleware/auth.js'
import { apiRouter } from '../routes/index.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-sec-test-'))
const configDir = path.join(tmpRoot, 'config')
const musicDir = path.join(tmpRoot, 'music')
const sampleTrack = path.join(musicDir, 'demo.mp3')

let server
let baseUrl = ''
let adminUser
let adminToken = ''
let normalUser
let normalToken = ''
let demoteUser
let deleteTargetUser

async function apiFetch(reqPath, { method = 'GET', token = '', headers = {}, body } = {}) {
  const reqHeaders = { ...headers }
  if (token) reqHeaders.Authorization = `Bearer ${token}`
  let payload
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: reqHeaders,
    body: payload,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}

test.before(async () => {
  fs.mkdirSync(musicDir, { recursive: true })
  fs.writeFileSync(sampleTrack, Buffer.from('ID3-fake-mp3-data'))
  initDB(configDir)

  // 预先模拟旧版本遗留在 settings 表里的 stream_ticket_secret 与敏感 SMTP 密码
  getDB().prepare(
    'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
  ).run('stream_ticket_secret', 'legacy-secret-must-never-leak-0123456789abcdef')
  setGlobalSettings({
    'mail.smtp.pass': 'super-secret-smtp-password',
    'music.paths': JSON.stringify([musicDir]),
  })

  adminUser = createUser({
    username: 'sec_admin',
    password: 'password123',
    role: 'admin',
  })
  adminToken = createSession(adminUser.id).token

  normalUser = createUser({
    username: 'sec_user',
    password: 'password123',
    role: 'user',
  })
  normalToken = createSession(normalUser.id).token

  setDownloadAllowed(normalUser.id, false)
  setPathsAccessPolicy(normalUser.id, 'shared')
  setUserSettings(normalUser.id, {
    'subsonic.appPassword': 'my-subsonic-pass',
    'subsonic.credentials': JSON.stringify([{ id: 'c1', secret: 'guest-secret' }]),
    'subsonic.roles': JSON.stringify({ adminRole: false, downloadRole: false }),
    'music.pathsPersonal': JSON.stringify(['/safe/personal']),
    'download.savePathPersonal': '/safe/dl',
  })

  demoteUser = createUser({
    username: 'sec_demote',
    password: 'password123',
    role: 'admin',
  })
  deleteTargetUser = createUser({
    username: 'sec_delete',
    password: 'password123',
    role: 'user',
  })

  const app = express()
  app.use(express.json())
  app.use('/api/v1', apiRouter)
  app.use('/api', apiRouter)

  server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${addr.port}`
})

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve))
  }
  try {
    getDB()?.close?.()
  } catch {}
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('BUG-001: settings endpoints never leak stream_ticket_secret or plaintext passwords', async () => {
  // 迁移前 getGlobalSettings() 也不应暴露遗留的 stream_ticket_secret
  assert.equal(Object.prototype.hasOwnProperty.call(getGlobalSettings(), 'stream_ticket_secret'), false)

  const userRes = await apiFetch('/api/settings', { token: normalToken })
  assert.equal(userRes.status, 200)
  assert.equal(Object.prototype.hasOwnProperty.call(userRes.json, 'stream_ticket_secret'), false)
  assert.equal(userRes.json['mail.smtp.pass'], '********')
  assert.equal(userRes.json['subsonic.appPassword'], '********')
  assert.equal(Object.prototype.hasOwnProperty.call(userRes.json, 'subsonic.credentials'), false)

  const globalRes = await apiFetch('/api/settings/global', { token: adminToken })
  assert.equal(globalRes.status, 200)
  assert.equal(Object.prototype.hasOwnProperty.call(globalRes.json, 'stream_ticket_secret'), false)
  assert.equal(globalRes.json['mail.smtp.pass'], '********')

  // 触发签票后，旧密钥应迁移至 internal_secrets 并从 settings 表删除
  const ticket = createStreamTicket({
    userId: normalUser.id,
    scope: 'proxy',
  })
  assert.ok(ticket)
  const inSettings = getDB().prepare("SELECT value FROM settings WHERE key = 'stream_ticket_secret'").get()
  const inInternal = getDB().prepare("SELECT value FROM internal_secrets WHERE key = 'stream_ticket_secret'").get()
  assert.equal(inSettings, undefined)
  assert.equal(inInternal?.value, 'legacy-secret-must-never-leak-0123456789abcdef')

  // 禁止任何人通过 PUT /api/settings 改写 stream_ticket_secret
  const tamperAdmin = await apiFetch('/api/settings', {
    method: 'PUT',
    token: adminToken,
    body: { stream_ticket_secret: 'attacker-controlled-secret' },
  })
  assert.equal(tamperAdmin.status, 403)
  const afterInternal = getDB().prepare("SELECT value FROM internal_secrets WHERE key = 'stream_ticket_secret'").get()
  assert.equal(afterInternal?.value, 'legacy-secret-must-never-leak-0123456789abcdef')
})

test('BUG-001: ticketAllowsRequest strictly enforces route whitelist, scope, and resource binding', () => {
  const localClaims = { userId: normalUser.id, scope: 'local', path: sampleTrack }
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: sampleTrack },
    }),
    true,
  )
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'HEAD',
      baseUrl: '/api/v1',
      path: '/play/local-smooth',
      query: { path: sampleTrack },
    }),
    true,
  )
  // 缺失 path/trackId 不得回落 true
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: {},
    }),
    false,
  )
  // 路径不匹配或数组参数污染拒绝
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: '/etc/passwd' },
    }),
    false,
  )
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: [sampleTrack, '/etc/passwd'] },
    }),
    false,
  )
  // POST 方法一律拒绝
  assert.equal(
    ticketAllowsRequest(localClaims, {
      method: 'POST',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: sampleTrack },
    }),
    false,
  )

  // proxy 票据不得借查询串子串绕过访问管理接口
  const proxyClaims = { userId: adminUser.id, scope: 'proxy' }
  assert.equal(
    ticketAllowsRequest(proxyClaims, {
      method: 'GET',
      baseUrl: '/api/auth',
      path: '/users',
      originalUrl: '/api/auth/users?x=/play/proxy',
      query: { x: '/play/proxy' },
    }),
    false,
  )
  assert.equal(
    ticketAllowsRequest(proxyClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/proxy',
      query: { url: 'https://example.com/a.mp3' },
    }),
    true,
  )

  // cover 票据按端点区分 path 绑定，拒绝查询串绕过
  const remoteCoverClaims = { userId: normalUser.id, scope: 'cover' }
  assert.equal(
    ticketAllowsRequest(remoteCoverClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/cover-img',
      query: { url: 'https://example.com/cover.jpg' },
    }),
    true,
  )
  assert.equal(
    ticketAllowsRequest(remoteCoverClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/tag/cover',
      query: { path: sampleTrack },
    }),
    false,
  )
  assert.equal(
    ticketAllowsRequest(remoteCoverClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/settings',
      originalUrl: '/api/settings?x=/tag/cover',
      query: { x: '/tag/cover' },
    }),
    false,
  )
  const localCoverClaims = { userId: normalUser.id, scope: 'cover', path: sampleTrack }
  assert.equal(
    ticketAllowsRequest(localCoverClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/tag/cover',
      query: { path: sampleTrack },
    }),
    true,
  )
  assert.equal(
    ticketAllowsRequest(localCoverClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/cover-img',
      query: { url: 'https://example.com/cover.jpg' },
    }),
    false,
  )

  // cast 票据严格匹配 castId 与音视频/封面路径
  const castId = '0123456789abcdef0123'
  const castClaims = { userId: normalUser.id, scope: 'cast', path: castId }
  assert.equal(
    ticketAllowsRequest(castClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: `/play/cast/${castId}/audio.mp3`,
      query: {},
    }),
    true,
  )
  assert.equal(
    ticketAllowsRequest(castClaims, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/cast/fedcba9876543210fedc/audio.mp3',
      query: {},
    }),
    false,
  )

  // 空 scope / stream / 未知 scope 一律默认拒绝
  assert.equal(
    ticketAllowsRequest({ userId: adminUser.id, scope: '' }, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: sampleTrack },
    }),
    false,
  )
  assert.equal(
    ticketAllowsRequest({ userId: adminUser.id, scope: 'stream' }, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: sampleTrack },
    }),
    false,
  )
  assert.equal(
    ticketAllowsRequest({ userId: adminUser.id, scope: 'unknown' }, {
      method: 'GET',
      baseUrl: '/api',
      path: '/play/local',
      query: { path: sampleTrack },
    }),
    false,
  )
  assert.equal(
    isTicketEligibleRequest({
      method: 'GET',
      baseUrl: '/api',
      path: '/play/../auth/users',
    }),
    false,
  )
})

test('BUG-001: media tickets are rejected on management/business APIs via HTTP', async () => {
  const adminProxyTicket = createStreamTicket({
    userId: adminUser.id,
    role: 'admin',
    scope: 'proxy',
  })
  const adminLocalTicket = createStreamTicket({
    userId: adminUser.id,
    role: 'admin',
    scope: 'local',
    path: sampleTrack,
  })
  assert.ok(adminProxyTicket && adminLocalTicket)

  // 管理与业务 API 一律拒绝媒体票据（即使携带诱导查询串）
  const r1 = await apiFetch(`/api/auth/users?x=/play/proxy&ticket=${encodeURIComponent(adminProxyTicket)}`)
  assert.equal(r1.status, 401)

  const r2 = await apiFetch(`/api/settings?x=/play/proxy&ticket=${encodeURIComponent(adminProxyTicket)}`)
  assert.equal(r2.status, 401)

  const r3 = await apiFetch(`/api/settings/global?ticket=${encodeURIComponent(adminProxyTicket)}`)
  assert.equal(r3.status, 401)

  const r4 = await apiFetch(`/api/plugins?ticket=${encodeURIComponent(adminProxyTicket)}`)
  assert.equal(r4.status, 401)

  const r5 = await apiFetch('/api/play/ticket', {
    method: 'POST',
    headers: { 'x-stream-ticket': adminProxyTicket },
    body: { url: '/api/play/proxy?url=https://example.com/a.mp3' },
  })
  assert.equal(r5.status, 401)

  // 合法的本地播放票据带匹配 path 可正常访问 /api/play/local
  const okPlay = await apiFetch(
    `/api/play/local?path=${encodeURIComponent(sampleTrack)}&ticket=${encodeURIComponent(adminLocalTicket)}`,
  )
  assert.equal(okPlay.status, 200)

  // 同一个本地播放票据缺失 path 参数必须被拒绝 403
  const missingPath = await apiFetch(
    `/api/play/local?ticket=${encodeURIComponent(adminLocalTicket)}`,
  )
  assert.equal(missingPath.status, 403)
})

test('BUG-001: POST /api/play/ticket clamps ttlSec, validates URL, and keeps ticket consistent', async () => {
  assert.equal(clampTicketTtl(9999999), MAX_TICKET_TTL_SEC)
  assert.equal(clampTicketTtl(5), MIN_TICKET_TTL_SEC)
  assert.equal(clampTicketTtl(undefined), MAX_TICKET_TTL_SEC)
  assert.equal(ticketClaimsFromStreamUrl('/api/play/local'), null)
  assert.equal(ticketClaimsFromStreamUrl('/api/tag/cover'), null)
  assert.equal(ticketClaimsFromStreamUrl('/api/settings'), null)

  const issued = await apiFetch('/api/play/ticket', {
    method: 'POST',
    token: normalToken,
    body: {
      url: `/api/play/local?path=${encodeURIComponent(sampleTrack)}`,
      ttlSec: 99999999,
    },
  })
  assert.equal(issued.status, 200)
  assert.equal(issued.json.ok, true)
  assert.equal(issued.json.expiresIn, MAX_TICKET_TTL_SEC)
  const claims = verifyStreamTicket(issued.json.ticket)
  assert.ok(claims)
  assert.equal(claims.scope, 'local')
  const nowSec = Math.floor(Date.now() / 1000)
  assert.ok(claims.exp - nowSec <= MAX_TICKET_TTL_SEC + 2)
  assert.ok(claims.exp - nowSec >= MAX_TICKET_TTL_SEC - 5)

  // 响应中的 ticket 与 url 内嵌票据一致
  const parsedUrl = new URL(issued.json.url, 'http://local.invalid')
  assert.equal(parsedUrl.searchParams.get('ticket'), issued.json.ticket)

  // 拒绝缺少路径参数的 local URL
  const badLocal = await apiFetch('/api/play/ticket', {
    method: 'POST',
    token: normalToken,
    body: { url: '/api/play/local' },
  })
  assert.equal(badLocal.status, 400)
})

test('BUG-001: ticket auth verifies live DB user existence and role (demoted/deleted user)', () => {
  const demoteTicket = createStreamTicket({
    userId: demoteUser.id,
    role: 'admin',
    scope: 'local',
    path: sampleTrack,
  })
  // 将管理员降权为普通用户
  updateUserByAdmin(demoteUser.id, { role: 'user' })

  const reqDemoted = {
    method: 'GET',
    baseUrl: '/api',
    path: '/play/local',
    query: { path: sampleTrack, ticket: demoteTicket },
    headers: {},
  }
  let nextCalled = false
  requireStreamAuth(reqDemoted, {
    status() { throw new Error('unexpected error response') },
  }, () => {
    nextCalled = true
  })
  assert.equal(nextCalled, true)
  assert.equal(reqDemoted.user.id, demoteUser.id)
  assert.equal(reqDemoted.user.role, 'user')

  // 已删除用户的旧票据立即失效
  const deletedTicket = createStreamTicket({
    userId: deleteTargetUser.id,
    role: 'user',
    scope: 'local',
    path: sampleTrack,
  })
  deleteUser(deleteTargetUser.id)

  let statusCode = 0
  let errBody = null
  requireStreamAuth({
    method: 'GET',
    baseUrl: '/api',
    path: '/play/local',
    query: { path: sampleTrack, ticket: deletedTicket },
    headers: {},
  }, {
    status(code) {
      statusCode = code
      return {
        json(payload) {
          errBody = payload
          return payload
        },
      }
    },
  }, () => {
    throw new Error('deleted user ticket must not pass')
  })
  assert.equal(statusCode, 401)
  assert.equal(errBody?.code, 'STREAM_TICKET_USER_INVALID')

  // requireAuth 自身对任何携带票据的请求都拒绝（无会话令牌）
  let authStatus = 0
  requireAuth({
    method: 'GET',
    baseUrl: '/api',
    path: '/play/local',
    query: { path: sampleTrack, ticket: demoteTicket },
    headers: {},
  }, {
    append() {},
    clearCookie() {},
    setHeader() {},
    getHeader() {},
    status(code) {
      authStatus = code
      return { json(p) { return p } }
    },
  }, () => {
    throw new Error('requireAuth must never accept stream tickets')
  })
  assert.equal(authStatus, 401)
})

test('BUG-002: PUT /api/settings blocks normal user from modifying admin-only policy keys', async () => {
  const policyKeys = [
    'paths.accessPolicy',
    'download.pathPolicy',
    'paths.mode',
    'download.usePersonalSavePath',
    'music.pathsPersonal',
    'download.savePathPersonal',
    'download.allowed',
    'subsonic.roles',
  ]
  for (const key of policyKeys) {
    assert.equal(ADMIN_ONLY_USER_SETTING_KEYS.has(key), true)
    assert.equal(USER_SETTING_KEYS.has(key), false)
  }

  const beforeSettings = getUserSettings(normalUser.id)
  const tamperRes = await apiFetch('/api/settings', {
    method: 'PUT',
    token: normalToken,
    body: {
      'ui.theme': 'light',
      'download.allowed': 'true',
      'paths.accessPolicy': 'choose',
      'download.pathPolicy': 'choose',
      'paths.mode': 'personal',
      'download.usePersonalSavePath': 'true',
      'music.pathsPersonal': JSON.stringify(['/']),
      'download.savePathPersonal': '/tmp',
      'subsonic.roles': JSON.stringify({ adminRole: true }),
    },
  })
  assert.equal(tamperRes.status, 403)
  assert.equal(tamperRes.json.code, 'FORBIDDEN')
  for (const key of policyKeys) {
    assert.ok(tamperRes.json.keys.includes(key), `expected ${key} in denied keys`)
  }

  // 数据库中的策略值与普通偏好均未被写入
  const afterSettings = getUserSettings(normalUser.id)
  assert.deepEqual(afterSettings, beforeSettings)
  assert.equal(getDownloadAllowed(normalUser.id), false)
  assert.equal(getPathsAccessPolicy(normalUser.id), 'shared')

  // 普通用户正常个人偏好仍可修改
  const okPref = await apiFetch('/api/settings', {
    method: 'PUT',
    token: normalToken,
    body: {
      'ui.theme': 'light',
      'app.testClient.accent': 'green',
    },
  })
  assert.equal(okPref.status, 200)
  assert.equal(okPref.json.ok, true)
  const updatedUserSettings = getUserSettings(normalUser.id)
  assert.equal(updatedUserSettings['ui.theme'], 'light')
  assert.equal(updatedUserSettings['app.testClient.accent'], 'green')

  // 管理员用户管理接口 PATCH /api/auth/users/:id 仍可正常修改策略键
  const adminPatch = await apiFetch(`/api/auth/users/${normalUser.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: {
      pathsAccessPolicy: 'choose',
      allowDownload: true,
    },
  })
  assert.equal(adminPatch.status, 200)
  assert.equal(adminPatch.json.ok, true)
  assert.equal(getPathsAccessPolicy(normalUser.id), 'choose')
  assert.equal(getDownloadAllowed(normalUser.id), true)
})
