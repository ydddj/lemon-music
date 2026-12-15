import { domainToASCII } from 'node:url'
import { assertPublicHttpUrl, SafeHttpUrlError } from './safeHttpUrl.js'
import { isEncryptedAudioUrl } from './sourceResult.js'

/** 音质从高到低 */
export const QUALITY_LADDER = [
  'master',
  'atmos_plus',
  'atmos',
  'hires',
  'flac24bit',
  'flac',
  '320k',
  '128k',
]

export const QUALITY_LABELS = {
  '128k': '128K',
  '320k': '320K',
  flac: 'FLAC',
  flac24bit: 'FLAC Hi-Res',
  hires: 'Hi-Res',
  atmos: '杜比全景声',
  atmos_plus: '杜比全景声 Plus',
  master: '超清母带',
}

export function qualityLabel(q) {
  return QUALITY_LABELS[q] || q || ''
}

/**
 * 在可用音质中找比当前更低的一档；无列表时按标准阶梯降一级。
 * @param {string} current
 * @param {string[]} [available]
 */
export function qualityRank(q) {
  const key = String(q || '').trim().toLowerCase()
  if (!key) return 999
  if (key === '192k') return QUALITY_LADDER.indexOf('320k') + 0.5
  const idx = QUALITY_LADDER.indexOf(key)
  return idx === -1 ? 999 : idx
}

/** 是否允许使用该音质（不低于最低档；index 越小音质越高） */
export function isQualityWithinFloor(quality, floor) {
  if (!floor) return true
  return qualityRank(quality) <= qualityRank(floor)
}

export function getNextLowerQuality(current, available, floor = '') {
  const cur = String(current || '').trim()
  if (!cur) return ''

  const pool = Array.isArray(available) && available.length
    ? available.map(String)
    : QUALITY_LADDER

  const ordered = QUALITY_LADDER.filter(q => pool.includes(q) || q === cur)
  const idx = ordered.indexOf(cur)
  let next = ''
  if (idx === -1) {
    // 未知音质：尝试直接落到 320k / 128k
    if (pool.includes('320k') && cur !== '320k') next = '320k'
    else if (pool.includes('128k') && cur !== '128k') next = '128k'
    else {
      const ladderIdx = QUALITY_LADDER.indexOf(cur)
      if (ladderIdx >= 0 && ladderIdx < QUALITY_LADDER.length - 1) {
        next = QUALITY_LADDER[ladderIdx + 1]
      }
    }
  } else if (idx < ordered.length - 1) {
    next = ordered[idx + 1] || ''
  }

  // 列表声明的音质常不完整（只标 flac）：仍按标准阶梯允许降到有损档
  if (!next) {
    const ladderIdx = QUALITY_LADDER.indexOf(cur)
    if (ladderIdx >= 0 && ladderIdx < QUALITY_LADDER.length - 1) {
      next = QUALITY_LADDER[ladderIdx + 1] || ''
    }
  }

  if (!next) return ''
  if (floor && !isQualityWithinFloor(next, floor)) return ''
  return next
}

export function formatMissingQualityError(preferred, floor = '', reason = '') {
  const want = qualityLabel(preferred) || preferred || '目标'
  const floorText = floor ? qualityLabel(floor) || floor : ''
  const detail = reason ? `（${String(reason).slice(0, 160)}）` : ''
  if (floorText && floorText !== want) {
    return `无要求的音质：无法获取 ${want}，且不低于 ${floorText} 的音质也不可用${detail}`
  }
  return `无要求的音质：无法获取 ${want}${detail}`
}

export function isRateLimitedError(error) {
  const text = `${error?.message || ''} ${error?.code || ''} ${error || ''}`
  return /HTTP\s*429|statusCode[:\s]*429|\b429\b|请求过于频繁/i.test(text)
}

export function downloadRetryDelayMs(attempt, error, baseMs = 1200) {
  const n = Math.max(1, Number(attempt) || 1)
  if (isRateLimitedError(error)) return Math.min(5000 * n, 20000)
  return baseMs * n
}

export function isRetryableDownloadError(error) {
  const message = error?.message || String(error || '')
  const code = error?.code || ''
  const text = `${message} ${code}`
  if (isNoActiveSourceError(error)) return false
  if (code === 'RANGE_RESET' || code === 'STREAM_TRUNCATED') return true
  if (code === 'URL_NOT_PUBLIC' || code === 'ENCRYPTED_AUDIO_URL' || error instanceof SafeHttpUrlError) return true
  // 假无损 / 实测音质未达门槛 / 试听片段 / 上游错曲：换其他激活音源再试同一音质
  if (code === 'FAKE_LOSSLESS' || /假无损|假 FLAC|不是有效 FLAC|不是 FLAC/i.test(message)) return true
  if (code === 'QUALITY_FLOOR_NOT_MET' || /实测音质未达到门槛/i.test(message)) return true
  if (code === 'PREVIEW_CLIP' || /仅提供约.*试听片段|时长不完整/i.test(message)) return true
  if (code === 'WRONG_AUDIO' || /疑似错曲|上游返回错曲/i.test(message)) return true
  // 单源拒绝 / 链接失效：同档换其它激活音源再试
  if (/HTTP\s*40[134]|statusCode[:\s]*40[134]|\b40[134]\b|拒绝访问|下载响应异常/i.test(text)) return true
  if (/HTTP\s*429|statusCode[:\s]*429|\b429\b|请求过于频繁/i.test(text)) return true
  if (/socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|Premature close/i.test(text)) return true
  if (/timeout|timed out|请求超时|后端失败/i.test(text) && !/音源初始化超时/i.test(text)) return true
  if (/获取.*音质.*失败|获取播放链接失败|未获取到URL|获取URL失败/i.test(text)) return true
  return false
}

export function isNoActiveSourceError(error) {
  const text = `${error?.message || ''} ${error?.code || ''} ${error || ''}`
  return /没有激活的音源|没有可用的音源|NO_ACTIVE_SOURCE/i.test(text)
}

/**
 * 聚合/上游音源在单次取链内已明确穷尽全部内部后端或宣告无可用源：
 * 对该音源同平台无须再跑 1/3 → 2/3 → 3/3 原位死重试，应立即记负反馈并切换下一音源/平台。
 */
export function isSourceExhaustedError(error) {
  const message = error?.message || String(error || '')
  const code = error?.code || ''
  if (code === 'SOURCE_EXHAUSTED' || code === 'ENCRYPTED_AUDIO_URL') return true
  return /所有后端均失败|全部后端.*失败|所有上游.*失败|没有可用的音源|没有可用的插件音源|音源均不可用|全部音源.*失败|无可用后端|所有接口均失败/i.test(message)
}

/**
 * 对上游音源返回的 http(s) 下载 URL 做幂等安全编码：
 * - 仅转义 path/query/hash 中未转义的非 ASCII（中文/韩文/日文/emoji）与空白/RFC 非法 ASCII 字符；
 * - 对含非 ASCII 的主机名使用 domainToASCII 转 Punycode，且完整保留显式端口与 userinfo（绝不静默剥离凭据，交由下游安全校验明确拒接）；
 * - 绝不对已存在的 %XX 签名参数做二次 %25 编码，也不破坏 ? & = / : 等分隔符；
 * - 非 http(s) 协议原样返回，保持下游协议与 SSRF 校验语义不变。
 */
export function encodeDownloadUrlSafe(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return trimmed
  const match = trimmed.match(/^(https?:\/\/)([^/?#]+)([\s\S]*)$/i)
  if (!match) return trimmed
  const scheme = match[1]
  const authority = match[2]
  const suffix = match[3] || ''

  const atIdx = authority.lastIndexOf('@')
  const userinfoPart = atIdx >= 0 ? authority.slice(0, atIdx + 1) : ''
  let hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority

  if (hostPort && !hostPort.startsWith('[') && /[^\u0000-\u007f]/.test(hostPort)) {
    const portMatch = hostPort.match(/^(.*?)(:\d+)$/)
    const hostOnly = portMatch ? portMatch[1] : hostPort
    const explicitPort = portMatch ? portMatch[2] : ''
    try {
      const asciiHost = domainToASCII(hostOnly)
      if (asciiHost) hostPort = asciiHost + explicitPort
    } catch {
      // 保持原样交由下游校验拒接
    }
  }

  const encodedSuffix = suffix.replace(
    /[\u0000-\u0020\u007f"<>\\^`{|}]|[^\u0000-\u007f]/gu,
    (ch) => {
      try {
        return encodeURIComponent(ch)
      } catch {
        return ''
      }
    },
  )
  return scheme + userinfoPart + hostPort + encodedSuffix
}

/**
 * 生产下载链统一 URL 安全校验：
 * 1. 幂等安全编码；
 * 2. 拦截非 http(s) 协议；
 * 3. 拦截 LH-07 平台专有加密音频容器（mgg/mflac/qmc/ncm 等，含双重编码与代理包裹）；
 * 4. 校验公网可达性（防 SSRF：拦截本机/私网/云元数据/userinfo/内网 DNS 解析）。
 * @param {string} rawUrl
 * @param {{ assertUrlFn?: (url: string) => Promise<any> }} [opts]
 * @returns {Promise<string>}
 */
export async function assertSafeDownloadUrl(rawUrl, { assertUrlFn = assertPublicHttpUrl, onValidated } = {}) {
  const safeUrl = encodeDownloadUrlSafe(rawUrl)
  if (!safeUrl || !/^https?:\/\//i.test(safeUrl)) {
    throw new SafeHttpUrlError('仅允许 http/https')
  }
  if (isEncryptedAudioUrl(safeUrl)) {
    const err = new Error('音源返回了平台加密音频容器（如 mgg/mflac/qmc/ncm 等），无法直接下载，将自动尝试其它音源')
    err.code = 'ENCRYPTED_AUDIO_URL'
    throw err
  }
  const validated = await assertUrlFn(safeUrl)
  if (typeof onValidated === 'function') onValidated(validated)
  return safeUrl
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
