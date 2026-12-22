/**
 * 试听片段 / 不完整音轨检测
 * 试听源返回的音频「总时长」本身常为短片段，可据此在落盘前拦截。
 */
import needle from 'needle'
import { buildMusicCdnHeaders } from './musicCdnHeaders.js'
import { assertSafeDownloadUrl } from './downloadQuality.js'
import { assertPublicHttpUrl, createPinnedAgent, SafeHttpUrlError } from './safeHttpUrl.js'

export function parseDurationMsToSeconds(value) {
  if (value == null || value === '') return 0
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n / 1000
}

export function resolveExpectedDurationSeconds(input = {}) {
  if (input == null) return 0
  if (typeof input !== 'object') return parseDurationSeconds(input)
  const fromMs = parseDurationMsToSeconds(input.durationMs)
  if (fromMs > 0) return fromMs
  const fromInterval = parseDurationSeconds(input.interval)
  if (fromInterval > 0) return fromInterval
  return parseDurationSeconds(input.duration)
}

export function parseDurationSeconds(value) {
  if (value == null || value === '') return 0
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return 0
    // 大于 10000 多半是毫秒
    return value > 10000 ? value / 1000 : value
  }
  const str = String(value).trim()
  if (!str) return 0
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str)
    if (!Number.isFinite(n) || n <= 0) return 0
    return n > 10000 ? n / 1000 : n
  }
  const parts = str.split(':').map((p) => Number(p))
  if (!parts.length || parts.some((p) => !Number.isFinite(p))) return 0
  if (parts.length === 1) return parts[0]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

/**
 * @param {number} actualSec 音源/文件给出的总时长
 * @param {number} expectedSec 曲目录入的完整时长（搜索结果等）
 * @param {{ absoluteShort?: boolean, forDownload?: boolean }} [opts]
 * @returns {{ isPreview: true, actualSec: number, expectedSec: number } | null}
 */
export function detectPreviewClip(actualSec, expectedSec, opts = {}) {
  const actual = Number(actualSec) || 0
  const expected = Number(expectedSec) || 0
  if (actual <= 0) return null

  const forDownload = Boolean(opts.forDownload || opts.absoluteShort)

  // 有完整参考时长：实际明显偏短 → 试听 / 不完整
  if (expected >= 45) {
    const ratio = actual / expected
    const shortfall = expected - actual

    if (forDownload) {
      // 下载从严：比完整短 ≥30 秒，且不足约 65% → 不落盘
      if (shortfall >= 30 && ratio < 0.65) return pack(actual, expected)
      // 常见 VIP 约 60～95 秒试听，完整曲 ≥2 分钟
      if (expected >= 120 && actual <= 95 && ratio < 0.55) return pack(actual, expected)
    } else {
      // 播放提示：覆盖约 1 分钟试听 vs 完整曲
      if (shortfall >= 25 && ratio < 0.55) return pack(actual, expected)
      if (expected >= 90 && actual <= 70 && ratio < 0.5) return pack(actual, expected)
    }
  }

  // 无可靠完整时长时：下载仍拦截「本身就很短」的资源
  if (forDownload && actual > 0 && actual <= 50) {
    if (!expected || expected <= 55 || actual < expected * 0.55) {
      return pack(actual, expected)
    }
  } else if (!forDownload && opts.absoluteShort !== false && actual > 0 && actual <= 35) {
    if (!expected || expected <= 45 || actual < expected * 0.5) {
      return pack(actual, expected)
    }
  }

  return null
}

function pack(actual, expected) {
  return {
    isPreview: true,
    actualSec: Math.max(1, Math.round(actual)),
    expectedSec: expected > 0 ? Math.round(expected) : 0,
  }
}

export function formatPreviewClipMessage(info, { forDownload = false } = {}) {
  const actual = info?.actualSec || 0
  const expected = info?.expectedSec || 0
  const expectedText = expected > 0 ? `（完整约 ${formatClock(expected)}）` : ''
  if (forDownload) {
    return `检测为试听时长约 ${formatClock(actual)}${expectedText}，与完整曲相差较多，已取消下载。请更换音源后重试`
  }
  return `当前音源仅支持试听约 ${formatClock(actual)}${expectedText}，完整播放请更换或激活其他音源`
}

function formatClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const r = s % 60
  return r ? `${m} 分 ${r} 秒` : `${m} 分钟`
}

export async function probeFileDurationSeconds(filePath) {
  if (!filePath) return 0
  try {
    const { parseFile } = await import('music-metadata')
    // 先读容器头（FLAC STREAMINFO / WAV 等），避免默认扫整轨；跳过封面减轻 NAS 磁盘抖动
    const quick = await parseFile(filePath, { duration: false, skipCovers: true })
    let d = Number(quick?.format?.duration) || 0
    if (d > 0) return d
    // 无头时长时（部分 VBR MP3）再估全文件；仅作后台补全，调用方不应阻塞开播
    const full = await parseFile(filePath, { duration: true, skipCovers: true })
    d = Number(full?.format?.duration) || 0
    return d > 0 ? d : 0
  } catch {
    return 0
  }
}

function createProbeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('探测已中止')
  err.name = 'AbortError'
  return err
}

function isAbortLikeError(err, signal) {
  return Boolean(
    signal?.aborted
    || err?.name === 'AbortError'
    || err?.code === 'SOURCE_POLICY_DISABLED'
    || err?.code === 'ABORTED',
  )
}

/**
 * 流式单跳探测远程音频头部字节（follow_max: 0）：
 * - 3xx 仅读 Location 立即中止底层请求（零体缓冲），由外层逐跳做 SSRF + 加密容器校验；
 * - 200/206 最多收集 maxBytes 即中止请求，避免忽略 Range 的 CDN 撑爆内存；
 * - 支持 AbortSignal 实时中止挂起探测请求。
 */
function fetchProbeHop(url, { headers, timeoutMs, maxBytes, agent, signal = null }) {
  if (signal?.aborted) return Promise.reject(createProbeAbortError(signal))
  return new Promise((resolve, reject) => {
    let settled = false
    let statusCode = 0
    let respHeaders = {}
    const chunks = []
    let collected = 0
    const lookup = agent?.options?.lookup

    const stream = needle.get(url, {
      headers,
      follow_max: 0,
      open_timeout: timeoutMs,
      response_timeout: timeoutMs,
      read_timeout: timeoutMs,
      compressed: true,
      ...(agent ? { agent } : {}),
      ...(lookup ? { lookup } : {}),
    })

    const stopReq = () => {
      try { stream.request?.destroy?.() } catch {}
      try { stream.request?.abort?.() } catch {}
      try { stream.resume?.() } catch {}
    }

    const onAbort = () => {
      // 先 settle 为中止错误再销毁底层请求，避免 needle 抢先抛出普通 socket 错误
      done(createProbeAbortError(signal))
      stopReq()
    }

    const done = (err, result) => {
      if (settled) return
      settled = true
      if (signal) {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
      if (err) reject(err)
      else resolve(result)
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    stream.on('header', (code, hdrs) => {
      if (settled) return
      statusCode = Number(code) || 0
      respHeaders = hdrs || {}
      if (statusCode >= 300 && statusCode < 400) {
        const location = String(respHeaders.location || '').trim()
        stopReq()
        done(null, { statusCode, headers: respHeaders, redirectTo: location, body: Buffer.alloc(0) })
        return
      }
      if (statusCode !== 200 && statusCode !== 206) {
        stopReq()
        done(null, { statusCode, headers: respHeaders, redirectTo: '', body: Buffer.alloc(0) })
      }
    })

    stream.on('data', (chunk) => {
      if (settled) return
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const remain = maxBytes - collected
      if (remain > 0) {
        chunks.push(b.length > remain ? b.subarray(0, remain) : b)
        collected += Math.min(b.length, remain)
      }
      if (collected >= maxBytes) {
        stopReq()
        done(null, {
          statusCode,
          headers: respHeaders,
          redirectTo: '',
          body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
        })
      }
    })

    stream.on('done', (err) => {
      if (settled) return
      if (err && collected === 0) {
        done(err)
        return
      }
      done(null, {
        statusCode,
        headers: respHeaders,
        redirectTo: '',
        body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
      })
    })

    stream.on('err', (err) => {
      if (settled) return
      done(err)
    })

    stream.on('error', (err) => {
      if (settled) return
      done(err)
    })
  })
}

/**
 * 落盘前探测远程音频自带的总时长（Range 拉头部解析，不完整下载；逐跳执行 SSRF 与加密容器校验）
 * @param {string} url
 * @param {{ timeoutMs?: number, maxBytes?: number, maxRedirects?: number, source?: string, quality?: string, headers?: Record<string, string>, assertUrlFn?: (url: string) => Promise<any>, signal?: AbortSignal | null }} [opts]
 */
export async function probeRemoteAudioDurationSeconds(url, {
  timeoutMs = 12000,
  maxBytes = 512 * 1024,
  maxRedirects = 5,
  source = '',
  quality = '',
  headers: extraHeaders = {},
  assertUrlFn = assertPublicHttpUrl,
  signal = null,
} = {}) {
  if (signal?.aborted) throw createProbeAbortError(signal)
  if (!url || typeof url !== 'string') return 0
  const cap = Math.max(64 * 1024, maxBytes)
  const reqHeaders = buildMusicCdnHeaders(source, {
    Range: `bytes=0-${cap - 1}`,
    ...extraHeaders,
  })

  let validatedObj = null
  let current = await assertSafeDownloadUrl(url, {
    assertUrlFn,
    onValidated: (v) => { validatedObj = v },
  })
  if (signal?.aborted) throw createProbeAbortError(signal)
  let finalResp = null

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (signal?.aborted) throw createProbeAbortError(signal)
    let resp
    try {
      resp = await fetchProbeHop(current, {
        headers: reqHeaders,
        timeoutMs,
        maxBytes: cap,
        agent: createPinnedAgent(validatedObj),
        signal,
      })
    } catch (e) {
      if (isAbortLikeError(e, signal)) {
        throw (signal?.aborted ? createProbeAbortError(signal) : e)
      }
      return 0
    }
    if (signal?.aborted) throw createProbeAbortError(signal)
    const status = resp.statusCode || 0
    if (status >= 300 && status < 400) {
      if (!resp.redirectTo) {
        throw new SafeHttpUrlError('重定向缺少 Location')
      }
      if (hop >= maxRedirects) {
        throw new SafeHttpUrlError('重定向次数过多')
      }
      let nextUrl
      try {
        nextUrl = new URL(resp.redirectTo, current).href
      } catch {
        throw new SafeHttpUrlError('重定向目标 URL 无效')
      }
      validatedObj = null
      current = await assertSafeDownloadUrl(nextUrl, {
        assertUrlFn,
        onValidated: (v) => { validatedObj = v },
      })
      continue
    }
    finalResp = resp
    break
  }

  if (signal?.aborted) throw createProbeAbortError(signal)
  if (!finalResp) return 0
  const status = finalResp.statusCode || 0
  if (status !== 200 && status !== 206) return 0

  try {
    const buf = finalResp.body
    if (!buf?.length) return 0

    const { parseBuffer } = await import('music-metadata')
    if (signal?.aborted) throw createProbeAbortError(signal)
    const metadata = await parseBuffer(buf, {
      mimeType: guessMimeFromUrl(current, finalResp.headers?.['content-type'], quality),
      size: buf.length,
      duration: true,
    })
    if (signal?.aborted) throw createProbeAbortError(signal)
    const d = Number(metadata?.format?.duration) || 0
    return d > 0 ? d : 0
  } catch (e) {
    if (isAbortLikeError(e, signal)) {
      throw (signal?.aborted ? createProbeAbortError(signal) : e)
    }
    if (e instanceof SafeHttpUrlError || e?.code === 'ENCRYPTED_AUDIO_URL') throw e
    return 0
  }
}

function guessMimeFromUrl(url, contentType, quality = '') {
  const q = String(quality || '').toLowerCase()
  if (/atmos|dolby|m4a|aac/i.test(q)) return 'audio/mp4'
  if (q.includes('flac') || /hires|master/i.test(q)) return 'audio/flac'
  const ct = String(contentType || '').split(';')[0].trim()
  if (ct && /^audio\//i.test(ct) && !/mpeg|mp3/i.test(ct)) return ct
  const lower = String(url).toLowerCase()
  if (lower.includes('.flac')) return 'audio/flac'
  if (lower.includes('.m4a') || lower.includes('.mp4')) return 'audio/mp4'
  if (lower.includes('.ogg') || lower.includes('.opus')) return 'audio/ogg'
  if (lower.includes('.wav')) return 'audio/wav'
  if (lower.includes('.aac')) return 'audio/aac'
  if (ct && /^audio\//i.test(ct)) return ct
  return 'audio/mpeg'
}

/** 统一判定：优先远程/文件给出的总时长 */
export function assertNotPreviewClip(actualSec, expectedSec, { forDownload = false } = {}) {
  const preview = detectPreviewClip(actualSec, expectedSec, {
    absoluteShort: forDownload,
    forDownload,
  })
  if (!preview) return null
  const err = new Error(formatPreviewClipMessage(preview, { forDownload }))
  err.code = 'PREVIEW_CLIP'
  err.preview = preview
  return err
}
