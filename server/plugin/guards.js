import { hasCapability } from './capabilityRegistry.js'
import { isOnlineMediaBound } from './onlineMediaRegistry.js'

export function pluginCapabilityDenied(capabilityId, message) {
  const err = new Error(message || `能力未启用：${capabilityId}`)
  err.status = 403
  err.code = 'PLUGIN_CAPABILITY_DISABLED'
  err.capabilityId = capabilityId
  return err
}

export function assertPluginCapability(capabilityId, message) {
  if (hasCapability(capabilityId)) return
  throw pluginCapabilityDenied(capabilityId, message)
}

function denyCapability(res, capabilityId, message) {
  return res.status(403).json({
    error: message || `请先在插件商店启用相关插件（${capabilityId}）`,
    code: 'PLUGIN_CAPABILITY_DISABLED',
    capabilityId,
  })
}

/** Express 中间件：缺能力则 403 */
export function requirePluginCapability(capabilityId, message) {
  return (_req, res, next) => {
    if (hasCapability(capabilityId)) return next()
    return denyCapability(res, capabilityId, message)
  }
}

/** 在线媒体（搜索/专辑/歌单等）：任一在线能力或已 bind 即可 */
export function requireOnlineMediaCapability(message) {
  return (_req, res, next) => {
    if (
      isOnlineMediaBound()
      || hasCapability('onlineSearch')
      || hasCapability('discover')
      || hasCapability('playUrlResolve')
      || hasCapability('onlineDownload')
    ) {
      return next()
    }
    return denyCapability(
      res,
      'onlineSearch',
      message || '请先在插件商店安装并启用在线音源插件',
    )
  }
}

/** 网络下载入队：onlineDownload 或在线媒体已就绪 */
export function requireOnlineDownloadCapability(message) {
  return (_req, res, next) => {
    if (
      hasCapability('onlineDownload')
      || isOnlineMediaBound()
      || hasCapability('playUrlResolve')
    ) {
      return next()
    }
    return denyCapability(
      res,
      'onlineDownload',
      message || '请先在插件商店启用在线下载能力',
    )
  }
}
