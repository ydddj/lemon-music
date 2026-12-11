/** 从音源脚本 musicUrl 返回值中解析可播放/下载链接 */
export function extractMusicUrl(data) {
  if (data == null || data === '') return ''

  if (typeof data === 'string') {
    const trimmed = data.trim()
    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/api/play/')) return trimmed
    return ''
  }

  if (typeof data !== 'object') return ''

  const direct = [data.url, data.musicUrl, data.link, data.playUrl, data.src]
    .find((v) => typeof v === 'string' && v.trim())
  if (direct) return direct.trim()

  if (data.data != null) return extractMusicUrl(data.data)
  if (data.body != null) return extractMusicUrl(data.body)

  return ''
}

/**
 * 部分付费音源在密钥失效 / 客户端被拒时仍返回 200，但链接是固定占位 mp3（无法真正播放）。
 * @see ikun v3 → cdn-img.gitcode.com/...mp3?response-content-type=audio/mpeg
 */
export function isPlaceholderMusicUrl(url = '') {
  const u = String(url || '').trim()
  if (!u) return false
  if (/cdn-img\.gitcode\.com\/.+\.mp3/i.test(u)) return true
  if (/response-content-type=audio\/mpeg/i.test(u) && /gitcode\.com/i.test(u)) return true
  return false
}

/**
 * 平台专有加密音频容器扩展名：浏览器与常规播放器无法直接解码播放，取链阶段直接拦截并自动换源。
 */
const ENCRYPTED_AUDIO_EXT_RE = /\.(?:mgg|mflac|qmc0|qmc3|qmcflac|qmcogg|kgm|kgma|vpr|ncm|kwm|tm0|tm2|tm3|tm6)$/i

function decodePathnameSafe(rawPath) {
  let cur = String(rawPath || '')
  for (let i = 0; i < 2; i += 1) {
    let next = cur
    try {
      next = decodeURIComponent(cur)
    } catch {
      next = cur.replace(/%([0-9a-fA-F]{2})/g, (m, hex) => {
        try {
          return decodeURIComponent(m)
        } catch {
          return String.fromCharCode(parseInt(hex, 16))
        }
      })
    }
    if (next === cur) break
    cur = next
  }
  return cur.trim()
}

export function isEncryptedAudioUrl(url = '') {
  const raw = String(url || '').trim()
  if (!raw) return false
  try {
    const u = new URL(raw, 'http://lemon.local')
    if (u.pathname === '/api/play/proxy' || u.pathname === '/api/v1/play/proxy') {
      const inner = u.searchParams.get('url')
      if (inner && inner !== raw) return isEncryptedAudioUrl(inner)
    }
    const decodedPath = decodePathnameSafe(u.pathname).replace(/\/+$/, '')
    return ENCRYPTED_AUDIO_EXT_RE.test(decodedPath)
  } catch {
    const pathPart = raw.split(/[?#]/)[0]
    const decodedPath = decodePathnameSafe(pathPart).replace(/\/+$/, '')
    return ENCRYPTED_AUDIO_EXT_RE.test(decodedPath)
  }
}

export function assertMusicUrl(data) {
  const url = extractMusicUrl(data)
  if (!url) throw new Error('未获取到URL')
  if (isPlaceholderMusicUrl(url)) {
    throw new Error('音源返回了无效占位链接（密钥可能失效、额度用尽，或该源拒绝当前客户端）。请在设置中检查音源密钥，或换其它音源重试')
  }
  if (isEncryptedAudioUrl(url)) {
    const err = new Error('音源返回了平台加密音频容器（如 mgg/mflac/qmc/ncm 等），无法直接播放，将自动尝试其它音源')
    err.code = 'ENCRYPTED_AUDIO_URL'
    throw err
  }
  return url
}
