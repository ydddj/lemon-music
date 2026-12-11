/**
 * 飞牛原生：TCP 监听地址（LISTEN_HOST）。
 * 默认 `::`（IPv4+IPv6 双栈，对齐 1.2.21）；网页入口走统一网关，不依赖公网直连端口。
 */
import os from 'os'

export function isNativeRuntime() {
  return String(process.env.LEMON_NATIVE || '') === '1'
}

export function normalizeListenHost(raw, { nativeFallback = true } = {}) {
  const v = String(raw || '').trim()
  if (!v) {
    if (nativeFallback && isNativeRuntime()) return '::'
    return '::'
  }
  if (v === '*' || v === '0.0.0.0' || v === '::' || v === '127.0.0.1') return v === '*' ? '0.0.0.0' : v
  return v
}

/** 当前进程实际监听（启动时读入的环境变量） */
export function getRuntimeListenHost() {
  return normalizeListenHost(process.env.LISTEN_HOST)
}

/** 选一个常见局域网 IPv4，供设置页展示连接示例 */
export function pickLanIpv4() {
  try {
    const ifaces = os.networkInterfaces()
    for (const list of Object.values(ifaces || {})) {
      for (const item of list || []) {
        if (!item || item.internal || item.family !== 'IPv4') continue
        const addr = String(item.address || '')
        if (/^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) return addr
      }
    }
    for (const list of Object.values(ifaces || {})) {
      for (const item of list || []) {
        if (!item || item.internal || item.family !== 'IPv4') continue
        return String(item.address || '')
      }
    }
  } catch {}
  return ''
}

export function getServicePort() {
  const n = Number.parseInt(String(process.env.PORT || '7983'), 10)
  return Number.isFinite(n) && n > 0 ? n : 7983
}
