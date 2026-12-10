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
  getRuntimeListenHost,
  getServicePort,
  isNativeRuntime,
  pickLanIpv4,
} from '../utils/listenHostConfig.js'

export const settingsRouter = Router()

function buildSubsonicServerUrls(req) {
  const port = getServicePort()
  const runtime = getRuntimeListenHost()
  const lanIp = pickLanIpv4()
  const tcpHost = lanIp || '127.0.0.1'
  // 第三方 App 认 host:port；网页入口走统一网关
  const serverUrl = `http://${tcpHost}:${port}`
  const restBaseUrl = `${serverUrl}/rest`
  const hostHdr = String(req.get('host') || '').split(',')[0].trim()
  const proto = req.protocol || 'http'
  const webUrl = hostHdr ? `${proto}://${hostHdr}` : ''
  return {
    serverUrl,
    restBaseUrl,
    webUrl,
    port,
    listenHost: runtime,
    lanIp: lanIp || '',
    native: isNativeRuntime(),
    gatewayHint: isNativeRuntime()
      ? '飞牛桌面/App 经统一网关 /app/lemon-music 在系统浏览器打开；Amcfy 等第三方请用下方「服务根地址」（局域网 IP:端口）。'
      : '',
  }
}

const SENSITIVE_KEYS = new Set(['mail.smtp.pass', 'subsonic.appPassword'])

export function sanitizeSettings(settings) {
  const out = { ...settings }
  for (const key of INTERNAL_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key)) delete out[key]
  }
  if (out['mail.smtp.pass']) out['mail.smtp.pass'] = '********'
  if (out['subsonic.appPassword']) out['subsonic.appPassword'] = '********'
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
        password: '三种鉴权：① 密码 u+p（登录密码或连接密码）；② Token u+t+s（必须先设连接密码）；③ apiKey（OpenSubsonic，勿与 u/p/t/s 混用）。',
        apiKey: '支持 OpenSubsonic apiKey 的客户端可只填 API Key，无需用户名密码。',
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
