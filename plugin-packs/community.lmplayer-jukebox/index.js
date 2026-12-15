import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJukeboxRelay } from './relayCore.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.join(__dirname, 'web')

const MIME_BY_FILE = {
  'index.html': 'text/html; charset=utf-8',
  'room.css': 'text/css; charset=utf-8',
  'room.js': 'application/javascript; charset=utf-8',
  'logo.png': 'image/png',
}

let activeRelay = null

function readWebAsset(name) {
  const safe = path.basename(String(name || ''))
  if (!MIME_BY_FILE[safe]) return null
  const filePath = path.join(WEB_DIR, safe)
  if (!fs.existsSync(filePath)) return null
  return {
    contentType: MIME_BY_FILE[safe],
    data: fs.readFileSync(filePath),
  }
}

function renderExpiredPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>LMPlayer · 扫码点歌</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090a0f;color:#f5f5f7;font:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;padding:24px}
  .card{max-width:340px;text-align:center;padding:28px 22px;border-radius:24px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10)}
  h1{font-size:18px;margin:0 0 8px}
  p{font-size:13.5px;color:rgba(245,245,247,.62);margin:0;line-height:1.6}
</style>
</head>
<body>
  <div class="card">
    <h1>本次点歌已结束</h1>
    <p>当前房间不存在或已关闭，请重新扫描大屏或车机上的点歌二维码。</p>
  </div>
</body>
</html>`
}

export async function activate(api) {
  if (activeRelay) {
    activeRelay.destroy()
    activeRelay = null
  }
  const relay = createJukeboxRelay({
    mode: 'lemon-plugin',
    pluginVersion: '1.0.2',
    logger: api.log,
  })
  activeRelay = relay

  api.registerCapabilities({
    apiVersion: 1,
    capabilities: {
      jukeboxRelay: {
        protocol: 1,
        getStats: () => relay.stats(),
      },
    },
  })

  const router = express.Router()

  // 健康探测（客户端自动识别中转插件是否就绪）
  router.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json(relay.stats())
  })

  // 1. 设备建房（优先通过宿主受控鉴权服务校验房主 Subsonic / Web 身份；仅当显式配置环境变量 LM_JUKEBOX_RELAY_SECRET 时也允许密钥鉴权以便本地联调/跨服中转）
  router.post('/device/open', (req, res) => {
    const auth = api.services.authenticateRequest(req)
    let ownerId = auth?.ok ? auth.userId : ''
    if (!ownerId) {
      const envSecret = String(process.env.LM_JUKEBOX_RELAY_SECRET || '').trim()
      const reqSecret = String(req.headers['x-relay-secret'] || '').trim()
      if (envSecret && reqSecret) {
        const a = Buffer.from(envSecret, 'utf8')
        const b = Buffer.from(reqSecret, 'utf8')
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          ownerId = 'relay-secret'
        }
      }
    }
    if (!ownerId) {
      return res.status(401).json({ error: auth?.message || '需要登录或有效 Subsonic 凭据' })
    }
    const opened = relay.openRoom({
      ownerId,
      roomName: req.body?.roomName,
      deviceLabel: req.body?.deviceLabel,
    })
    res.setHeader('Cache-Control', 'no-store')
    return res.json(opened)
  })

  // 2. 设备长轮询取待处理访客请求
  router.get('/device/poll', async (req, res) => {
    const roomId = String(req.query.room || '').trim().toUpperCase()
    const deviceToken = String(req.headers['x-device-token'] || '').trim()
    const waitMs = Number(req.query.wait || 25) * 1000
    const result = await relay.pollOps(roomId, deviceToken, waitMs)
    if (!result) return res.status(404).json({ error: '房间不存在或令牌无效' })
    res.setHeader('Cache-Control', 'no-store')
    return res.json(result)
  })

  // 3. 设备回传处理结果（支持 JSON 与原始二进制 image/jpeg 封面）
  router.post(
    '/device/reply',
    express.raw({ type: ['image/*', 'application/octet-stream'], limit: '512kb' }),
    (req, res) => {
      const roomId = String(req.headers['x-room-id'] || req.query.room || '').trim().toUpperCase()
      const deviceToken = String(req.headers['x-device-token'] || '').trim()
      const reqId = String(req.headers['x-req-id'] || '').trim()
      const status = Number.parseInt(String(req.headers['x-status'] || '200'), 10)
      const contentType = String(req.headers['x-reply-type'] || req.headers['content-type'] || 'application/json; charset=utf-8')
      if (!reqId) return res.status(400).json({ error: '缺少 X-Req-Id' })

      const bodyBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}), 'utf8')
      const out = relay.submitReply(roomId, deviceToken, reqId, status, contentType, bodyBuf)
      if (!out.ok) return res.status(out.status || 404).json({ error: '房间不存在或令牌无效' })
      return res.json({ ok: true })
    },
  )

  // 4. 设备推送房间快照（供中转层直接响应访客 /state，减少车机 4G 唤醒）
  router.post('/device/state', (req, res) => {
    const roomId = String(req.headers['x-room-id'] || req.body?.roomId || '').trim().toUpperCase()
    const deviceToken = String(req.headers['x-device-token'] || '').trim()
    const ok = relay.updateStateSnapshot(roomId, deviceToken, req.body)
    if (!ok) return res.status(404).json({ error: '房间不存在或令牌无效' })
    return res.json({ ok: true })
  })

  // 5. 设备刷新二维码（清空中转层访客缓存与封面缓存）
  router.post('/device/renew', (req, res) => {
    const roomId = String(req.headers['x-room-id'] || req.body?.roomId || '').trim().toUpperCase()
    const deviceToken = String(req.headers['x-device-token'] || '').trim()
    if (!relay.renewRoom(roomId, deviceToken)) {
      return res.status(404).json({ error: '房间不存在或令牌无效' })
    }
    return res.json({ ok: true })
  })

  // 6. 设备主动结束点歌
  router.post('/device/close', (req, res) => {
    const roomId = String(req.headers['x-room-id'] || req.body?.roomId || '').trim().toUpperCase()
    const deviceToken = String(req.headers['x-device-token'] || '').trim()
    relay.closeRoom(roomId, deviceToken)
    return res.json({ ok: true })
  })

  // 7. 访客静态资源（支持相对路径 ../assets/room.css）
  router.get('/assets/:file', (req, res) => {
    const asset = readWebAsset(req.params.file)
    if (!asset || req.params.file === 'index.html') {
      return res.status(404).type('text').send('Not Found')
    }
    res.setHeader('Content-Type', asset.contentType)
    res.setHeader('Cache-Control', 'public, max-age=600')
    return res.send(asset.data)
  })

  // 8. 访客点歌入口页：/api/plugins/pub/community.lmplayer-jukebox/r/:roomId (兼容尾部斜杠 /r/:roomId/)
  router.get('/r/:roomId', (req, res) => {
    const roomId = String(req.params.roomId || '').trim().toUpperCase()
    res.setHeader('Cache-Control', 'no-store')
    if (!relay.hasRoom(roomId)) {
      return res.status(410).type('html').send(renderExpiredPage())
    }
    const htmlAsset = readWebAsset('index.html')
    if (!htmlAsset) {
      return res.status(500).type('text').send('Missing web/index.html')
    }
    // 动态将资源相对路径重写为 ../assets/...（兼容带尾部斜杠的 /r/:roomId/ → ../../assets/...）并附带版本防旧缓存
    const assetBase = req.path.endsWith('/') ? '../../assets/' : '../assets/'
    const ver = '1.0.2'
    const html = htmlAsset.data
      .toString('utf8')
      .replace('href="/logo.png"', `href="${assetBase}logo.png"`)
      .replaceAll('src="/logo.png"', `src="${assetBase}logo.png"`)
      .replace('href="room.css"', `href="${assetBase}room.css?v=${ver}"`)
      .replace('src="room.js"', `src="${assetBase}room.js?v=${ver}"`)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    return res.send(html)
  })

  // 9. 访客点歌业务转发：POST /g/:roomId/:action (支持 /control/request 等两段路径)
  const handleGuest = async (req, res) => {
    const roomId = String(req.params.roomId || '').trim().toUpperCase()
    const actionPart = req.params.sub
      ? `/${req.params.action}/${req.params.sub}`
      : `/${req.params.action}`
    const sessionKey = String(req.headers['x-room'] || '').trim()
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown'
    const reply = await relay.handleGuestAction({
      roomId,
      actionPath: actionPart,
      sessionKey,
      bodyObj: req.body,
      clientIp,
    })
    res.setHeader('Content-Type', reply.contentType)
    res.setHeader('Cache-Control', actionPart === '/cover' && reply.status === 200 ? 'private, max-age=300' : 'no-store')
    if (reply.cacheHit) res.setHeader('X-Relay-Cache', 'HIT')
    return res.status(reply.status).send(reply.body)
  }
  router.post('/g/:roomId/:action', handleGuest)
  router.post('/g/:roomId/:action/:sub', handleGuest)

  api.registerPublicHttpRouter(router)
  api.log.info('已启用外网扫码点歌中转插件（Protocol v1）')
}

export async function deactivate() {
  if (activeRelay) {
    activeRelay.destroy()
    activeRelay = null
  }
}
