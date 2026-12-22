import { Router } from 'express'
import {
  INTERNAL_SETTING_KEYS,
  getMergedSettings,
  getGlobalSettings,
  isAdminOnlyUserSettingKey,
  isGlobalSettingKey,
  isInternalSettingKey,
  isUserSettingKey,
  setGlobalSettings,
  setUserSettings,
} from '../utils/userSettings.js'
import { getStoredActiveSourceIds, getUserSourcePolicy } from '../utils/activeSources.js'
import { requireAdmin } from '../middleware/auth.js'
import {
  getFfmpegRuntimeStatus,
  setFfmpegFeatureEnabled,
} from '../utils/apePlay.js'
import {
  getFfmpegSetupSnapshot,
  getFfmpegInstallStatus,
  runFfmpegInstallWizard,
} from '../utils/ffmpegInstall.js'
import { ENABLED_PLATFORMS_KEY, parseSourcePlatformMap, syncPreviewAutoCloseOverrides } from '../utils/enabledPlatforms.js'
import {
  ensureSubsonicApiKey,
  getSubsonicApiKey,
  getSubsonicAppPassword,
  rotateSubsonicApiKey,
  setSubsonicAppPassword,
} from '../utils/subsonicAuth.js'
import {
  listSubsonicCredentials,
  createSubsonicCredential,
  updateSubsonicCredential,
  deleteSubsonicCredential,
} from '../utils/subsonicCredentials.js'
import {
  getListenHostPublicStatus,
  getRuntimeListenHost,
  getServicePort,
  isNativeRuntime,
  pickLanIpv4,
  saveListenIpv6Preference,
} from '../utils/listenHostConfig.js'
import { scheduleNativeServiceRestart } from '../utils/selfRestart.js'

export const settingsRouter = Router()

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0'
}

function parseHostHeader(raw) {
  const hostHdr = String(raw || '').split(',')[0].trim()
  if (!hostHdr) return { hostname: '', port: '' }
  if (hostHdr.startsWith('[')) {
    const m = hostHdr.match(/^\[([^\]]+)\](?::(\d+))?$/)
    if (m) return { hostname: m[1], port: m[2] || '' }
  }
  const idx = hostHdr.lastIndexOf(':')
  if (idx > 0 && /^\d+$/.test(hostHdr.slice(idx + 1))) {
    return { hostname: hostHdr.slice(0, idx), port: hostHdr.slice(idx + 1) }
  }
  return { hostname: hostHdr, port: '' }
}

function formatHttpHost(hostname, port) {
  const host = String(hostname || '').includes(':') && !String(hostname).startsWith('[')
    ? `[${hostname}]`
    : String(hostname || '')
  return port ? `${host}:${port}` : host
}

/** 按当前接入请求推断第三方可连的服务根地址（公网域名/IP 优先，本机回环才退回局域网） */
function resolveAccessServerUrl(req, { port, lanIp } = {}) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim()
    .toLowerCase() || 'http'
  const hostRaw = String(req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim()
  const { hostname, port: hostPort } = parseHostHeader(hostRaw)
  if (hostname && !isLoopbackHost(hostname)) {
    return `${proto}://${formatHttpHost(hostname, hostPort)}`
  }
  const tcpHost = lanIp || '127.0.0.1'
  return `http://${tcpHost}:${port}`
}

function buildSubsonicServerUrls(req) {
  const port = getServicePort()
  const runtime = getRuntimeListenHost()
  const lanIp = pickLanIpv4()
  const lanServerUrl = `http://${lanIp || '127.0.0.1'}:${port}`
  // 按当前浏览器接入环境生成；公网打开就给公网 host，不要写死局域网 IP
  const serverUrl = resolveAccessServerUrl(req, { port, lanIp })
  const restBaseUrl = `${serverUrl}/rest`
  const webUrl = serverUrl
  const accessIsLan = Boolean(lanIp) && serverUrl.includes(lanIp)
  return {
    serverUrl,
    restBaseUrl,
    webUrl,
    lanServerUrl,
    port,
    listenHost: runtime,
    lanIp: lanIp || '',
    native: isNativeRuntime(),
    gatewayHint: isNativeRuntime()
      ? (accessIsLan
        ? '当前按局域网地址生成。若你是公网打开本页，请刷新；飞牛桌面经统一网关时，第三方 App 需能直连下方端口。'
        : '当前按你打开本页的地址生成（公网/域名）。同局域网设备也可改用局域网地址。')
      : (accessIsLan ? '' : '当前按你打开本页的地址生成；同局域网可改用局域网 IP:端口。'),
  }
}

const SENSITIVE_KEYS = new Set([
  'mail.smtp.pass',
  'subsonic.appPassword',
  'mood.llm.key.deepseek',
  'mood.llm.key.openai',
  'mood.llm.key.qwen',
])

function isMoodLlmApiKey(key) {
  return /^mood\.llm\.key\.(deepseek|openai|qwen)$/.test(String(key || ''))
}

export function sanitizeSettings(settings) {
  const out = { ...settings }
  for (const key of INTERNAL_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key)) delete out[key]
  }
  if (out['mail.smtp.pass']) out['mail.smtp.pass'] = '********'
  if (out['subsonic.appPassword']) out['subsonic.appPassword'] = '********'
  for (const key of Object.keys(out)) {
    if (isMoodLlmApiKey(key) && out[key]) out[key] = '********'
  }
  // 访客凭证仅通过 /settings/subsonic 返回，避免混入通用设置接口
  if (out['subsonic.credentials'] != null) delete out['subsonic.credentials']
  // apiKey 可在设置页展示，便于复制到客户端
  return out
}

settingsRouter.get('/', (req, res) => {
  const settings = sanitizeSettings(getMergedSettings(req.user.id))
  const effectiveSourceIds = getStoredActiveSourceIds(req.user.id)
  settings['source.policy'] = getUserSourcePolicy(req.user.id)
  settings['source.active'] = effectiveSourceIds.length ? JSON.stringify(effectiveSourceIds) : '[]'
  res.json({
    ...settings,
    _meta: {
      role: req.user.role,
      isAdmin: req.user.role === 'admin',
      mailConfigured: settings['mail.enabled'] === 'true' && Boolean(settings['mail.smtp.host']) && Boolean(settings['mail.from']),
    },
  })
})

settingsRouter.put('/', (req, res) => {
  const body = { ...req.body }
  delete body._meta

  const globalEntries = {}
  const userEntries = {}
  const denied = []
  const deniedSourceManaged = []
  const deniedLibraryRevision = []
  const ignored = []
  const skippedSensitive = []

  for (const [key, value] of Object.entries(body)) {
    if (SENSITIVE_KEYS.has(key) && (!value || value === '********')) {
      skippedSensitive.push(key)
      continue
    }

    if (isInternalSettingKey(key)) {
      denied.push(key)
      continue
    }

    if (key === 'source.policy' || key === 'source.active') {
      // 音源策略与激活列表必须通过专用接口维护，所有角色（含管理员）一律禁止经 PUT /api/settings 直写
      denied.push(key)
      deniedSourceManaged.push(key)
      continue
    }

    if (key === 'library.userDataRevision') {
      // 用户数据版本号必须通过 /api/library/user-data 专用接口维护，所有角色（含管理员）一律禁止经 PUT /api/settings 直写
      denied.push(key)
      deniedLibraryRevision.push(key)
      continue
    }

    if (isGlobalSettingKey(key)) {
      if (req.user.role !== 'admin') {
        denied.push(key)
        continue
      }
      globalEntries[key] = value
    } else if (isAdminOnlyUserSettingKey(key)) {
      if (req.user.role !== 'admin') {
        denied.push(key)
        continue
      }
      userEntries[key] = value
    } else if (isUserSettingKey(key)) {
      userEntries[key] = value
    } else {
      // 非白名单且非 app.* 的 key 丢弃并回传，避免第三方误以为已保存
      ignored.push(key)
    }
  }

  if (denied.length) {
    const onlySourceManaged = deniedSourceManaged.length === denied.length
    const onlyLibraryRevision = deniedLibraryRevision.length === denied.length
    return res.status(403).json({
      error: onlySourceManaged
        ? '音源策略与激活列表请通过 /api/source/* 或 /api/auth/users/:id/source-policy 专用接口修改'
        : (onlyLibraryRevision
          ? '用户数据版本号请通过 /api/library/user-data 专用接口维护'
          : '以下设置需要管理员权限'),
      keys: denied,
      code: 'FORBIDDEN',
      ignored,
    })
  }

  if (Object.keys(globalEntries).length) setGlobalSettings(globalEntries)
  if (Object.keys(userEntries).length) setUserSettings(req.user.id, userEntries)
  if (Object.prototype.hasOwnProperty.call(userEntries, ENABLED_PLATFORMS_KEY)) {
    syncPreviewAutoCloseOverrides(req.user.id, parseSourcePlatformMap(userEntries[ENABLED_PLATFORMS_KEY]))
  }

  const accepted = [...Object.keys(globalEntries), ...Object.keys(userEntries)]
  res.json({
    ok: true,
    accepted,
    ignored,
    ...(skippedSensitive.length ? { skippedSensitive } : {}),
    ...(ignored.length
      ? { warning: `有 ${ignored.length} 个 key 不在白名单内，未写入（客户端自定义请使用 app.* 前缀）` }
      : {}),
  })
})

/** 公网 IPv6 监听开关（飞牛原生；默认关闭） */
settingsRouter.get('/listen-host', requireAdmin, (_req, res) => {
  try {
    res.json({ ok: true, ...getListenHostPublicStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

settingsRouter.put('/listen-host', requireAdmin, (req, res) => {
  try {
    const body = req.body || {}
    const ipv6 = body.ipv6 === true || body.ipv6 === 'true' || body.ipv6 === 1 || body.ipv6 === '1'
    const result = saveListenIpv6Preference(ipv6)
    const status = getListenHostPublicStatus()
    let restart = { ok: false, reason: 'not-needed' }
    if (status.pendingRestart && isNativeRuntime()) {
      // 延迟重启，先把 JSON 响应发出去；前端本页等待服务恢复
      restart = scheduleNativeServiceRestart({
        delayMs: 900,
        reason: ipv6 ? 'listen-ipv6-on' : 'listen-ipv6-off',
      })
    }
    const tip = restart.ok
      ? '已保存，正在自动重启服务以生效…'
      : (isNativeRuntime()
        ? '已保存。自动重启未成功，请到飞牛应用中心停用再启用。'
        : '已保存。请设置 LISTEN_HOST 或重启进程后生效（当前为开发/容器环境）。')
    res.json({
      ok: true,
      ...result,
      ...status,
      restartScheduled: Boolean(restart.ok),
      restart,
      tip,
    })
  } catch (e) {
    const statusCode = e?.code === 'NO_CONFIG_PATH' ? 400 : 500
    res.status(statusCode).json({ error: e.message, code: e.code })
  }
})

/** Subsonic 连接信息（本账号） */
settingsRouter.get('/subsonic', (req, res) => {
  try {
    const apiKey = ensureSubsonicApiKey(req.user.id)
    const appPassword = getSubsonicAppPassword(req.user.id)
    const credentials = listSubsonicCredentials(req.user.id)
    const urls = buildSubsonicServerUrls(req)
    res.json({
      ok: true,
      username: req.user.username,
      hasAppPassword: Boolean(appPassword),
      /** 仅返回给当前登录用户本人，便于设置页展开查看 / 复制到客户端 */
      appPassword,
      apiKey,
      credentials,
      ...urls,
      tips: {
        password: '三种鉴权：① 密码 u+p（登录密码或连接密码）；② Token u+t+s（必须先设连接密码）；③ apiKey（OpenSubsonic；可顺带 u，勿与 p/t/s 混用）。',
        apiKey: '支持 OpenSubsonic apiKey 的客户端可只填 API Key；密码框亦可填 Key。勿与连接密码/Token 同时传。',
        token: 'Token 鉴权客户端（如 Flacbox 默认）须先设置连接密码；密码框填连接密码，不是登录密码。',
        guests: '可为家人朋友单独创建 API Key 或连接密码，随时停用或删除，不影响主凭证。',
        network: urls.gatewayHint || '服务根地址供第三方 App 使用；须能访问该主机端口。',
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 设置 / 清除 Subsonic 连接密码（Token 鉴权需要） */
settingsRouter.put('/subsonic/app-password', (req, res) => {
  try {
    const password = String(req.body?.password ?? '')
    const saved = setSubsonicAppPassword(req.user.id, password)
    res.json({ ok: true, hasAppPassword: Boolean(saved), appPassword: saved })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 轮换 API Key */
settingsRouter.post('/subsonic/api-key/rotate', (req, res) => {
  try {
    const apiKey = rotateSubsonicApiKey(req.user.id)
    res.json({ ok: true, apiKey })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 读取当前 API Key（确保已生成） */
settingsRouter.get('/subsonic/api-key', (req, res) => {
  try {
    const apiKey = getSubsonicApiKey(req.user.id) || ensureSubsonicApiKey(req.user.id)
    res.json({ ok: true, apiKey })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 访客凭证列表 */
settingsRouter.get('/subsonic/credentials', (req, res) => {
  try {
    res.json({ ok: true, credentials: listSubsonicCredentials(req.user.id) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 新增访客凭证：type=apiKey|password，name=备注；apiKey 可不填 secret（自动生成） */
settingsRouter.post('/subsonic/credentials', (req, res) => {
  try {
    const item = createSubsonicCredential(req.user.id, {
      name: req.body?.name,
      type: req.body?.type,
      secret: req.body?.secret,
    })
    res.json({ ok: true, credential: item, credentials: listSubsonicCredentials(req.user.id) })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 更新访客凭证：备注 / 启停 / 重设 secret */
settingsRouter.patch('/subsonic/credentials/:id', (req, res) => {
  try {
    const item = updateSubsonicCredential(req.user.id, req.params.id, {
      name: req.body?.name,
      enabled: req.body?.enabled,
      secret: req.body?.secret,
    })
    res.json({ ok: true, credential: item, credentials: listSubsonicCredentials(req.user.id) })
  } catch (e) {
    const status = /不存在/.test(e.message || '') ? 404 : 400
    res.status(status).json({ error: e.message })
  }
})

/** 删除访客凭证 */
settingsRouter.delete('/subsonic/credentials/:id', (req, res) => {
  try {
    deleteSubsonicCredential(req.user.id, req.params.id)
    res.json({ ok: true, credentials: listSubsonicCredentials(req.user.id) })
  } catch (e) {
    const status = /不存在/.test(e.message || '') ? 404 : 400
    res.status(status).json({ error: e.message })
  }
})

/** 管理员读取纯全局设置（已脱敏，不含内部密钥与明文密码） */
settingsRouter.get('/global', requireAdmin, (_req, res) => {
  res.json(sanitizeSettings(getGlobalSettings()))
})

/** ffmpeg 状态：是否已安装、是否已启用、安装进度 */
settingsRouter.get('/ffmpeg', async (_req, res) => {
  try {
    const status = await getFfmpegSetupSnapshot()
    res.json({ ok: true, ...status })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 重新检测系统 / 便携 ffmpeg */
settingsRouter.post('/ffmpeg/detect', async (_req, res) => {
  try {
    const status = await getFfmpegRuntimeStatus({ refresh: true })
    const setup = await getFfmpegSetupSnapshot()
    res.json({ ok: true, ...setup, ...status, install: getFfmpegInstallStatus() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 一键安装并启用（检测 → 必要时下载便携版 → 启用） */
settingsRouter.post('/ffmpeg/install', requireAdmin, async (_req, res) => {
  try {
    // 异步跑向导，立刻返回当前进度；前端轮询 /ffmpeg
    runFfmpegInstallWizard().catch(() => {})
    res.json({ ok: true, ...await getFfmpegSetupSnapshot(), install: getFfmpegInstallStatus() })
  } catch (e) {
    res.status(400).json({ error: e.message, install: getFfmpegInstallStatus() })
  }
})

settingsRouter.get('/ffmpeg/install-status', requireAdmin, (_req, res) => {
  res.json({ ok: true, install: getFfmpegInstallStatus() })
})

/** 启用：仅当已检测到 ffmpeg */
settingsRouter.post('/ffmpeg/enable', requireAdmin, async (_req, res) => {
  try {
    const status = await setFfmpegFeatureEnabled(true)
    res.json({ ok: true, ...status })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 停用 APE / 情绪分析对 ffmpeg 的使用 */
settingsRouter.post('/ffmpeg/disable', requireAdmin, async (_req, res) => {
  try {
    const status = await setFfmpegFeatureEnabled(false)
    res.json({ ok: true, ...status })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})
