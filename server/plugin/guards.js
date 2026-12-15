import { getCapabilityOwner, hasCapability } from './capabilityRegistry.js'
import { isOnlineMediaBound } from './onlineMediaRegistry.js'
import { canUserAccessPlugin } from './accessControl.js'

export function pluginCapabilityDenied(capabilityId, message) {
  const err = new Error(message || `能力未启用：${capabilityId}`)
  err.status = 403
  err.code = 'PLUGIN_CAPABILITY_DISABLED'
  err.capabilityId = capabilityId
  return err
}

export function pluginAdminOnlyError(capabilityId) {
  const err = new Error('仅管理员可使用该插件')
  err.status = 403
  err.code = 'PLUGIN_ADMIN_ONLY'
  err.capabilityId = capabilityId
  return err
}

function checkCapabilityAccess(capabilityId, user) {
  if (!hasCapability(capabilityId)) return 'disabled'
  const owner = getCapabilityOwner(capabilityId)
  if (owner && !canUserAccessPlugin(owner, user)) return 'admin_only'
  return 'ok'
}

export function assertPluginCapability(capabilityId, message, user) {
  const status = checkCapabilityAccess(capabilityId, user)
  if (status === 'ok') return
  if (status === 'admin_only' && arguments.length >= 3) {
    throw pluginAdminOnlyError(capabilityId)
  }
  if (status === 'disabled') {
    throw pluginCapabilityDenied(capabilityId, message)
  }
}

function denyCapability(res, capabilityId, message) {
  return res.status(403).json({
    error: message || `请先在插件商店启用相关插件（${capabilityId}）`,
    code: 'PLUGIN_CAPABILITY_DISABLED',
    capabilityId,
  })
}

function denyAdminOnly(res, capabilityId) {
  return res.status(403).json({
    error: '仅管理员可使用该插件',
    code: 'PLUGIN_ADMIN_ONLY',
    capabilityId,
  })
}

/** Express 中间件：缺能力或无权限则 403 */
export function requirePluginCapability(capabilityId, message) {
  return (req, res, next) => {
    const status = checkCapabilityAccess(capabilityId, req.user)
    if (status === 'ok') return next()
    if (status === 'admin_only') return denyAdminOnly(res, capabilityId)
    return denyCapability(res, capabilityId, message)
  }
}

function checkAnyOnlineCapabilities(capIds, user) {
  let sawAdminOnly = false
  for (const capId of capIds) {
    const status = checkCapabilityAccess(capId, user)
    if (status === 'ok') return 'ok'
    if (status === 'admin_only') sawAdminOnly = true
  }
  if (sawAdminOnly) return 'admin_only'
  return isOnlineMediaBound() ? 'ok' : 'disabled'
}

/** 在线媒体（搜索/专辑/歌单等）：任一在线能力或已 bind 即可 */
export function requireOnlineMediaCapability(message) {
  const caps = ['onlineSearch', 'discover', 'playUrlResolve', 'onlineDownload']
  return (req, res, next) => {
    const status = checkAnyOnlineCapabilities(caps, req.user)
    if (status === 'ok') return next()
    if (status === 'admin_only') return denyAdminOnly(res, 'onlineSearch')
    return denyCapability(
      res,
      'onlineSearch',
      message || '请先在插件商店安装并启用在线音源插件',
    )
  }
}

/** 网络下载入队：onlineDownload 或在线媒体已就绪 */
export function requireOnlineDownloadCapability(message) {
  const caps = ['onlineDownload', 'playUrlResolve']
  return (req, res, next) => {
    const status = checkAnyOnlineCapabilities(caps, req.user)
    if (status === 'ok') return next()
    if (status === 'admin_only') return denyAdminOnly(res, 'onlineDownload')
    return denyCapability(
      res,
      'onlineDownload',
      message || '请先在插件商店启用在线下载能力',
    )
  }
}
