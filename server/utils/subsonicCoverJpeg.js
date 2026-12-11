import { spawn } from 'child_process'
import { detectImageMime, probeImageSize } from './fetchPic.js'
import { resolveFfmpegBin } from './apePlay.js'

/**
 * Subsonic 客户端（尤其音流）对 webp 封面兼容差；统一尽量转成 JPEG。
 * @param {{ buffer: Buffer, mime?: string } | null} cover
 * @returns {Promise<{ buffer: Buffer, mime: string } | null>}
 */
export async function ensureSubsonicCoverJpeg(cover) {
  if (!cover?.buffer?.length) return null
  const mime = String(cover.mime || detectImageMime(cover.buffer) || 'image/jpeg').toLowerCase()
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return { buffer: cover.buffer, mime: 'image/jpeg' }
  }
  // png/gif 多数客户端能显示；webp/avif 优先转 jpeg
  if (mime === 'image/png' || mime === 'image/gif') {
    return { buffer: cover.buffer, mime }
  }

  try {
    const bin = await resolveFfmpegBin()
    if (!bin) return { buffer: cover.buffer, mime }
    const out = await ffmpegBufferToJpeg(bin, cover.buffer)
    if (out?.length) return { buffer: out, mime: 'image/jpeg' }
  } catch {
    /* keep original */
  }
  return { buffer: cover.buffer, mime }
}

/**
 * FLAC 内嵌封面：WebP/AVIF 尽量转 JPEG，并带上真实宽高（避免 Chromium demux 失败）。
 * @param {Buffer} buffer
 * @returns {Promise<{ buffer: Buffer, mime: string, width: number, height: number, depth: number } | null>}
 */
export async function prepareFlacEmbedCover(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null
  const converted = await ensureSubsonicCoverJpeg({
    buffer,
    mime: detectImageMime(buffer),
  })
  const outBuf = converted?.buffer?.length ? converted.buffer : buffer
  const mime = String(converted?.mime || detectImageMime(outBuf) || 'image/jpeg')
  const size = probeImageSize(outBuf) || probeImageSize(buffer)
  return {
    buffer: outBuf,
    mime,
    width: Math.max(0, Number(size?.width) || 0),
    height: Math.max(0, Number(size?.height) || 0),
    depth: Math.max(1, Number(size?.depth) || 24),
  }
}

function ffmpegBufferToJpeg(bin, input) {
  return new Promise((resolve) => {
    const chunks = []
    const child = spawn(bin, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-pix_fmt', 'yuvj420p',
      '-f', 'image2',
      '-c:v', 'mjpeg',
      '-q:v', '3',
      'pipe:1',
    ], { windowsHide: true })
    let settled = false
    let timer = null
    const done = (buf) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      resolve(buf)
    }
    child.stdout.on('data', (c) => chunks.push(c))
    child.stdin?.on?.('error', () => {})
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (code === 0 && chunks.length) done(Buffer.concat(chunks))
      else done(null)
    })
    timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      done(null)
    }, 8000)
    timer.unref?.()
    try {
      child.stdin.end(input)
    } catch {
      done(null)
    }
  })
}
