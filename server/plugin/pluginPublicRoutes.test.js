import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import express from 'express'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-plugin-pub-routes-'))
const configDir = path.join(tmpRoot, 'config')
const downloadDir = path.join(tmpRoot, 'downloads')
fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(downloadDir, { recursive: true })

process.env.CONFIG_PATH = configDir
process.env.DOWNLOAD_PATH = downloadDir
process.env.LEMON_NATIVE = '1'

const { initDB, getDB } = await import('../db.js')
initDB(path.join(configDir, 'test.db'))

const { createSession, createUser } = await import('../utils/auth.js')
const { ensureSubsonicApiKey, setSubsonicAppPassword } = await import('../utils/subsonicAuth.js')
const { activatePluginDir, deactivatePluginModule } = await import('./loader.js')
const { getPluginPublicHttpRouter, listPluginPublicHttpIds } = await import('./httpRegistry.js')
const { apiRouter } = await import('../routes/index.js')

const user = createUser({ username: 'pubtester', password: 'secret-password-123', role: 'user' })
const webSession = createSession(user.id)
const apiKey = ensureSubsonicApiKey(user.id)
setSubsonicAppPassword(user.id, 'sub-app-pass-99')

function writePlugin(dirName, manifest, indexJs) {
  const dir = path.join(tmpRoot, 'plugins', dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'lemon-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
  fs.writeFileSync(path.join(dir, 'index.js'), indexJs, 'utf8')
  return dir
}

const app = express()
app.use(express.json({ limit: '1mb' }))
app.use('/api', apiRouter)

const server = http.createServer(app)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const baseUrl = `http://127.0.0.1:${port}`

test.after(async () => {
  await new Promise((resolve) => server.close(resolve))
  try { getDB()?.close() } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('未声明 routes.public 权限时拒绝注册公开路由', async () => {
  const dir = writePlugin(
    'denied-pub',
    {
      id: 'community.denied-pub',
      name: 'Denied Public',
      version: '1.0.0',
      engines: { lemonPlugin: 1 },
      main: 'index.js',
      permissions: ['routes'],
      contributes: { capabilities: ['testDeniedPub'] },
    },
    `
      import express from 'express'
      export async function activate(api) {
        const r = express.Router()
        r.get('/ping', (_req, res) => res.json({ ok: true }))
        api.registerPublicHttpRouter(r)
      }
    `,
  )

  await assert.rejects(
    () => activatePluginDir(dir),
    (err) => err?.code === 'PERMISSION_DENIED',
  )
  assert.equal(getPluginPublicHttpRouter('community.denied-pub'), null)
})

test('声明 routes.public 后公开路由免登录可达，且支持 authenticateRequest 校验与停用即卸载', async () => {
  const dir = writePlugin(
    'demo-pub',
    {
      id: 'community.demo-pub',
      name: 'Demo Public',
      version: '1.0.0',
      engines: { lemonPlugin: 1 },
      main: 'index.js',
      permissions: ['routes.public'],
      contributes: { capabilities: ['testDemoPub'] },
    },
    `
      import express from 'express'
      export async function activate(api) {
        api.registerCapabilities({ apiVersion: 1, capabilities: { testDemoPub: { ready: true } } })
        const r = express.Router()
        r.get('/health', (_req, res) => res.json({ ok: true, id: api.pluginId }))
        r.post('/whoami', (req, res) => {
          const auth = api.services.authenticateRequest(req)
          if (!auth.ok) return res.status(401).json(auth)
          res.json(auth)
        })
        api.registerPublicHttpRouter(r)
      }
    `,
  )

  await activatePluginDir(dir)
  assert.ok(listPluginPublicHttpIds().includes('community.demo-pub'))

  // 1. 公开端点免鉴权可达并带 noindex 头
  const healthRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/health`)
  assert.equal(healthRes.status, 200)
  assert.equal(healthRes.headers.get('x-robots-tag'), 'noindex, nofollow')
  assert.deepEqual(await healthRes.json(), { ok: true, id: 'community.demo-pub' })

  // 2. 受鉴权的 /ext 路由仍受全局 requireAuth 保护
  const extRes = await fetch(`${baseUrl}/api/plugins/ext/community.demo-pub/health`)
  assert.equal(extRes.status, 401)

  // 3. authenticateRequest 拒绝无凭据请求
  const anonRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/whoami`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(anonRes.status, 401)

  // 4. Web 会话 Bearer 鉴权通过且不泄露敏感字段
  const sessRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/whoami`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${webSession.token}` },
    body: JSON.stringify({}),
  })
  assert.equal(sessRes.status, 200)
  const sessJson = await sessRes.json()
  assert.deepEqual(sessJson, { ok: true, via: 'session', userId: user.id, username: 'pubtester', role: 'user' })
  assert.equal('password_hash' in sessJson, false)

  // 5. Subsonic API Key（X-API-Key Header）鉴权通过
  const keyRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/whoami`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
    body: JSON.stringify({}),
  })
  assert.equal(keyRes.status, 200)
  assert.deepEqual(await keyRes.json(), { ok: true, via: 'subsonic', userId: user.id, username: 'pubtester', role: 'user' })

  // 6. Subsonic Token (u + t + s) 鉴权通过
  const salt = 's123456'
  const token = crypto.createHash('md5').update(`sub-app-pass-99${salt}`).digest('hex')
  const tokRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/whoami`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth: { u: 'pubtester', t: token, s: salt } }),
  })
  assert.equal(tokRes.status, 200)
  assert.equal((await tokRes.json()).via, 'subsonic')

  // 7. Subsonic Password (u + enc:hex) 鉴权通过
  const hexPass = `enc:${Buffer.from('secret-password-123', 'utf8').toString('hex')}`
  const passRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/whoami`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth: { u: 'pubtester', p: hexPass } }),
  })
  assert.equal(passRes.status, 200)
  assert.equal((await passRes.json()).via, 'subsonic')

  // 8. 非法插件 ID 拒绝
  const badIdRes = await fetch(`${baseUrl}/api/plugins/pub/bad!id/health`)
  assert.equal(badIdRes.status, 400)

  // 9. 插件停用后公开路由立即返回 404
  await deactivatePluginModule(dir, 'community.demo-pub')
  assert.equal(getPluginPublicHttpRouter('community.demo-pub'), null)
  const afterRes = await fetch(`${baseUrl}/api/plugins/pub/community.demo-pub/health`)
  assert.equal(afterRes.status, 404)
})
