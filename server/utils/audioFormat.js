import fs from 'fs'

/** 需要真实无损容器的音质（禁止用 MP3/M4A 冒充 FLAC）
 * 注意：atmos / atmos_plus 实际为杜比 AAC/M4A，不算此类。
 */
export function isLosslessQuality(quality) {
  const q = String(quality || '').toLowerCase()
  if (q.includes('atmos')) return false
  return q.includes('flac')
    || q.includes('hires')
    || q.includes('master')
}

/** 杜比全景声等以 M4A/AAC 封装的音质 */
export function isM4aQuality(quality) {
  const q = String(quality || '').toLowerCase()
  return q.includes('atmos') || q === 'm4a' || q === 'aac' || q.includes('dolby')
}

/** 浏览器 <audio> 通常无法直出的 ISO BMFF 编码 / 品牌 */
const M4A_UNPLAYABLE_CODECS = new Set([
  'alac', // Apple Lossless
  'ec-3', // Dolby Digital Plus（Atmos 常用）
  'ac-3', // Dolby Digital
  'mlpa', // TrueHD
  'dtsc', 'dtsh', 'dtse', 'dtsl', // DTS 族
])
const M4A_UNPLAYABLE_BRANDS = new Set(['dby1', 'db4h', 'db4a'])
const M4A_CONTAINER_ATOMS = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'mp4a', 'enca', 'wave',
])

function readAscii4(buf, offset) {
  if (offset + 4 > buf.length) return ''
  return buf.toString('ascii', offset, offset + 4)
}

/** 解析 ftyp 品牌，避免封面二进制误伤 */
function readFtypBrands(buf) {
  if (buf.length < 16 || readAscii4(buf, 4) !== 'ftyp') return []
  const size = buf.readUInt32BE(0)
  if (size < 16) return []
  const end = Math.min(size, buf.length)
  const brands = [readAscii4(buf, 8)]
  for (let i = 16; i + 4 <= end; i += 4) {
    brands.push(readAscii4(buf, i))
  }
  return brands.filter(Boolean)
}

/**
 * 浅解析 ISO BMFF：只认「size + type」原子，不扫封面 JPEG 里的偶然四字节。
 * moov 被截断时仍进入容器，避免大封面把 alac 挤出首包探测窗口。
 */
function findUnplayableM4aCodec(buf) {
  const brands = readFtypBrands(buf)
  for (const b of brands) {
    if (M4A_UNPLAYABLE_BRANDS.has(b) || M4A_UNPLAYABLE_CODECS.has(b)) return b
  }

  const stack = [{ start: 0, end: buf.length, depth: 0 }]
  while (stack.length) {
    const { start, end, depth } = stack.pop()
    if (depth > 12) continue
    let i = start
    while (i + 8 <= end) {
      let size = buf.readUInt32BE(i)
      const type = readAscii4(buf, i + 4)
      let header = 8
      if (size === 1) {
        if (i + 16 > end) break
        const high = buf.readUInt32BE(i + 8)
        const low = buf.readUInt32BE(i + 12)
        size = high > 0 ? (end - i) : low
        header = 16
      } else if (size === 0) {
        size = end - i
      }
      if (size < header) break

      const truncated = i + size > end
      const boxEnd = truncated ? end : i + size

      if (M4A_UNPLAYABLE_CODECS.has(type)) return type

      if (M4A_CONTAINER_ATOMS.has(type)) {
        let child = i + header
        // stsd: version/flags(4) + entry_count(4)
        if (type === 'stsd') child = Math.min(i + header + 8, boxEnd)
        // mp4a/enca 样本描述：跳过固定头再看子原子（可能挂 wave/alac）
        if (type === 'mp4a' || type === 'enca') child = Math.min(i + header + 28, boxEnd)
        if (child < boxEnd) stack.push({ start: child, end: boxEnd, depth: depth + 1 })
      }

      // mdat 无编码信息；截断盒也无法再跳到下一兄弟
      if (type === 'mdat' || truncated) break
      i += size
    }
  }
  return ''
}

function readFileSlice(filePath, offset, length) {
  const buf = Buffer.alloc(length)
  const fd = fs.openSync(filePath, 'r')
  try {
    const n = fs.readSync(fd, buf, 0, length, offset)
    return n === length ? buf : buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

/** 按 ftyp 后的 moov 声明大小读全（含大内嵌封面），上限 2MB */
function readM4aProbeBuffer(filePath, fileSize) {
  const headLen = Math.min(fileSize, 64 * 1024)
  const head = readFileSlice(filePath, 0, headLen)
  let offset = 0
  let sawMdatBeforeMoov = false
  while (offset + 8 <= head.length) {
    let boxSize = head.readUInt32BE(offset)
    const type = readAscii4(head, offset + 4)
    let header = 8
    if (boxSize === 1) {
      if (offset + 16 > head.length) break
      const high = head.readUInt32BE(offset + 8)
      const low = head.readUInt32BE(offset + 12)
      boxSize = high > 0 ? (fileSize - offset) : low
      header = 16
    } else if (boxSize === 0) {
      boxSize = fileSize - offset
    }
    if (boxSize < header) break

    if (type === 'moov') {
      const want = Math.min(boxSize, 2 * 1024 * 1024, fileSize - offset)
      if (want <= head.length - offset) return head.subarray(offset, offset + want)
      return readFileSlice(filePath, offset, want)
    }
    if (type === 'mdat') {
      sawMdatBeforeMoov = true
      break
    }
    if (offset + boxSize > head.length) break
    offset += boxSize
  }

  // moov 在文件尾：扫最后 1MB
  if (sawMdatBeforeMoov && fileSize > headLen) {
    const tailLen = Math.min(fileSize, 1024 * 1024)
    const tail = readFileSlice(filePath, fileSize - tailLen, tailLen)
    const needle = Buffer.from('moov')
    let idx = 0
    while (idx >= 0) {
      idx = tail.indexOf(needle, idx)
      if (idx < 0) break
      if (idx >= 4) {
        const size = tail.readUInt32BE(idx - 4)
        if (size >= 8 && size <= 2 * 1024 * 1024) {
          return tail.subarray(idx - 4)
        }
      }
      idx += 1
    }
    return Buffer.concat([head, tail])
  }

  // 回退：扩大首包到 2MB（覆盖「moov 很大 + 封面」）
  const fallbackLen = Math.min(fileSize, 2 * 1024 * 1024)
  if (fallbackLen > head.length) return readFileSlice(filePath, 0, fallbackLen)
  return head
}

/**
 * M4A/MP4 是否含浏览器难直出的编码（需 ffmpeg 转 AAC）。
 * 浅解析 box，不跑 ffprobe；避免内嵌封面导致误判。
 */
export function m4aNeedsBrowserTranscode(filePath) {
  const p = String(filePath || '')
  if (!p) return false
  const lower = p.toLowerCase()
  if (!(/\.(m4a|mp4|m4b)$/i.test(lower))) return false
  let size = 0
  try {
    size = fs.statSync(p).size || 0
  } catch {
    return false
  }
  if (size < 16) return false
  try {
    const buf = readM4aProbeBuffer(p, size)
    return Boolean(findUnplayableM4aCodec(buf))
  } catch {
    return false
  }
}

export function createFakeLosslessError(detail = '') {
  const hint = detail ? `（${String(detail).slice(0, 120)}）` : ''
  const err = new Error(`音源返回了假无损文件${hint}，已拒绝保存`)
  err.code = 'FAKE_LOSSLESS'
  return err
}

/**
 * 解析 ID3v2 头部并计算标签结束偏移；无法识别合法 synchsafe 尺寸时返回 -1。
 * @param {Buffer} buf
 */
function resolveId3v2EndOffset(buf) {
  if (!buf || buf.length < 10) return -1
  if (buf.subarray(0, 3).toString('ascii') !== 'ID3') return -1
  if ((buf[6] & 0x80) || (buf[7] & 0x80) || (buf[8] & 0x80) || (buf[9] & 0x80)) {
    return -1
  }
  const tagSize = ((buf[6] & 0x7f) << 21)
    | ((buf[7] & 0x7f) << 14)
    | ((buf[8] & 0x7f) << 7)
    | (buf[9] & 0x7f)
  const hasFooter = (buf[5] & 0x10) !== 0
  return 10 + tagSize + (hasFooter ? 10 : 0)
}

/**
 * 读取文件头判断容器类型（不解析完整元数据）
 * @returns {'flac'|'mp3'|'ogg'|'wav'|'m4a'|'ape'|'unknown'}
 */
export function detectAudioContainer(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 'unknown'
  const buf = Buffer.alloc(256)
  let n = 0
  let afterId3 = null
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0)
      if (n >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
        const next = resolveId3v2EndOffset(buf.subarray(0, n))
        // 带大 ID3v2（如封面/扩展标签）的真 FLAC：跳过整个标签再读取真实容器魔数
        if (next >= n && next <= 32 * 1024 * 1024) {
          const tail = Buffer.alloc(64)
          const tailN = fs.readSync(fd, tail, 0, tail.length, next)
          if (tailN >= 4) afterId3 = tail.subarray(0, tailN)
        }
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return 'unknown'
  }
  if (n < 4) return 'unknown'

  if (afterId3) {
    const inner = detectAudioContainerFromBuffer(afterId3)
    if (inner !== 'unknown') return inner
    return 'mp3'
  }
  return detectAudioContainerFromBuffer(buf.subarray(0, n))
}

/**
 * 从缓冲区识别容器。部分音源会在 FLAC 前塞 ID3，需跳过后再认 fLaC。
 * @returns {'flac'|'mp3'|'ogg'|'wav'|'m4a'|'ape'|'unknown'}
 */
export function detectAudioContainerFromBuffer(buf) {
  if (!buf || buf.length < 4) return 'unknown'

  let offset = 0
  // ID3v2：跳过标签再判（否则带标签的真 FLAC 会被误判成 MP3）
  if (buf.subarray(0, 3).toString('ascii') === 'ID3' && buf.length >= 10) {
    const next = resolveId3v2EndOffset(buf)
    if (next > 0 && next < buf.length) offset = next
  }

  const slice = (start, len) => buf.subarray(offset + start, offset + start + len)
  const head = slice(0, 4)
  if (head.length < 4) {
    // 只有 ID3、后面读不到：按 mp3 处理
    if (offset > 0) return 'mp3'
    return 'unknown'
  }

  if (head.toString('ascii') === 'fLaC') return 'flac'
  if (head.toString('ascii') === 'OggS') {
    // Ogg 容器封装 FLAC（\x7fFLAC）：识别为 flac，避免把 Ogg FLAC 误判为有损
    if (buf.length >= offset + 27) {
      const segCount = buf[offset + 26]
      const payloadOffset = offset + 27 + segCount
      if (buf.length >= payloadOffset + 5
        && buf[payloadOffset] === 0x7f
        && buf.subarray(payloadOffset + 1, payloadOffset + 5).toString('ascii') === 'FLAC') {
        return 'flac'
      }
    }
    return 'ogg'
  }
  if (head.toString('ascii') === 'RIFF' && buf.length >= offset + 12 && slice(8, 4).toString('ascii') === 'WAVE') {
    return 'wav'
  }
  if (head.toString('ascii') === 'MAC ') return 'ape'
  if (slice(0, 3).toString('ascii') === 'ID3') return 'mp3'
  // MPEG frame sync
  if (buf[offset] === 0xff && (buf[offset + 1] & 0xe0) === 0xe0) return 'mp3'
  // ISO BMFF (m4a/mp4): ....ftyp
  if (buf.length >= offset + 8 && slice(4, 4).toString('ascii') === 'ftyp') return 'm4a'
  return 'unknown'
}

/**
 * 无损音质落盘后校验：必须是真实 FLAC（或明显的无损容器）。
 * QQ 等音源偶发返回「假 flac」（实为 MP3）却带 .flac 后缀。
 */
export function assertLosslessFile(filePath, quality) {
  if (!isLosslessQuality(quality)) return

  const kind = detectAudioContainer(filePath)
  if (kind === 'flac') {
    // 时长较长却极小：常见假文件/截断（可选加固）
    try {
      const size = fs.statSync(filePath).size
      if (size > 0 && size < 256 * 1024) {
        throw createFakeLosslessError(`文件过小 ${Math.round(size / 1024)}KB，不像完整 FLAC`)
      }
    } catch (e) {
      if (e?.code === 'FAKE_LOSSLESS') throw e
    }
    return
  }

  if (kind === 'mp3') {
    throw createFakeLosslessError('文件头为 MP3/ID3，不是 FLAC')
  }
  if (kind === 'm4a') {
    throw createFakeLosslessError('文件头为 M4A/MP4，不是 FLAC')
  }
  if (kind === 'ogg' || kind === 'wav') {
    // 少数音源用其它无损封装；若用户点的是 flac 档，仍视为不符
    throw createFakeLosslessError(`文件头为 ${kind.toUpperCase()}，不是 FLAC`)
  }
  throw createFakeLosslessError('无法识别为有效 FLAC')
}

/**
 * 响应头粗检：拦截明显不是音频的错误页与明确有损 AAC MIME。
 * 注：
 * - 部分国内 CDN 会把真实 FLAC 标成 audio/mpeg / octet-stream；
 * - audio/ogg / application/ogg 是容器格式，可能承载 Ogg FLAC（\x7fFLAC）；
 * 因此 audio/mpeg 与 audio/ogg 均交由首包魔数 inspectLosslessFirstChunk() 联合判定，避免误杀真无损。
 */
export function assertLosslessContentType(contentType, quality) {
  if (!isLosslessQuality(quality)) return
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim()
  if (!ct) return
  if (/^(text\/|application\/(json|xml|javascript)|image\/)/.test(ct)) {
    throw createFakeLosslessError(`Content-Type=${ct}（像是错误页而非音频）`)
  }
  if (/^audio\/(aac|x-aac)$/.test(ct)) {
    throw createFakeLosslessError(`Content-Type=${ct}（明确为有损音频，不是无损）`)
  }
}

/**
 * 流式首包（offset === 0）无损早停校验：
 * - 仅对需要真无损容器的档位生效（atmos / atmos_plus / 320k / 128k 直接放行）
 * - fLaC / RIFF..WAVE / MAC  / FRM8 / DSD  直接放行
 * - ftyp（MP4/M4A）：保守放行交由落盘后 assertLosslessFile() 兜底，避免误杀真 ALAC / 杜比
 * - OggS 容器：检查首个 Ogg 页 payload；识别 \x7fFLAC 放行，仅明确为 \x01vorbis / OpusHead 时提前拒接，无法确认则交落盘兜底
 * - ID3v2 头：仅当紧随帧头落在当前首包缓冲窗口内（<= 256B）且确认为非 fLaC（如 MP3 帧）时提前拒接；
 *   超大 ID3v2（如带封面/扩展标签的 FLAC）无法在首包判定时保守放行交落盘 assertLosslessFile() 兜底
 * - MPEG/ADTS 帧同步、HTML/XML/JSON 文本错误页，或明确有损 Content-Type 且首包非无损魔数 → 立即抛 FAKE_LOSSLESS
 * @param {Buffer} buf
 * @param {string} quality
 * @param {string} [contentType]
 * @returns {{ decision: 'pass' | 'need_more' | 'reject', error?: Error, container?: string }}
 */
export function inspectLosslessFirstChunk(buf, quality, contentType = '') {
  if (!isLosslessQuality(quality)) return { decision: 'pass' }
  const b = Buffer.isBuffer(buf) ? buf : Buffer.alloc(0)
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim()

  if (ct && /^(text\/|application\/(json|xml|javascript)|image\/)/.test(ct)) {
    return {
      decision: 'reject',
      error: createFakeLosslessError(`Content-Type=${ct}（像是错误页而非音频）`),
    }
  }
  if (ct && /^audio\/(aac|x-aac)$/.test(ct)) {
    return {
      decision: 'reject',
      error: createFakeLosslessError(`Content-Type=${ct}（明确为有损音频，不是无损）`),
    }
  }
  if (b.length < 4) return { decision: 'need_more' }

  const head4 = b.subarray(0, 4).toString('ascii')

  // 明确真无损容器魔数：即使国内 CDN 错标 Content-Type: audio/mpeg 也立即放行
  if (head4 === 'fLaC') return { decision: 'pass', container: 'flac' }
  if (head4 === 'MAC ') return { decision: 'pass', container: 'ape' }
  if (head4 === 'FRM8' || head4 === 'DSD ') return { decision: 'pass', container: 'dsd' }
  if (head4 === 'RIFF') {
    if (b.length < 12) return { decision: 'need_more' }
    if (b.subarray(8, 12).toString('ascii') === 'WAVE') {
      return { decision: 'pass', container: 'wav' }
    }
  }

  // ISO BMFF (M4A/MP4)：前 64 字节无法可靠区分 ALAC/杜比 与 AAC，保守放行交由落盘后 assertLosslessFile 兜底
  if (b.length >= 8 && b.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { decision: 'pass', container: 'm4a' }
  }
  if (b.length < 8 && b[0] === 0x00 && b[1] === 0x00) {
    return { decision: 'need_more' }
  }

  // Ogg 容器：解析首页 page_segments 定位 payload，区分 Ogg FLAC 与有损 Vorbis / Opus
  if (head4 === 'OggS') {
    if (b.length < 27) return { decision: 'need_more' }
    const pageSegments = b[26]
    const payloadOffset = 27 + pageSegments
    // 超过首包检查缓冲（256B）无法定位完整编码标识：保守交由落盘验证
    if (payloadOffset + 8 > 256) {
      return { decision: 'pass', container: 'ogg' }
    }
    if (b.length < payloadOffset + 8) return { decision: 'need_more' }
    const payload = b.subarray(payloadOffset, payloadOffset + 8)
    if (payload[0] === 0x7f && payload.subarray(1, 5).toString('ascii') === 'FLAC') {
      return { decision: 'pass', container: 'flac' }
    }
    if (payload[0] === 0x01 && payload.subarray(1, 7).toString('ascii') === 'vorbis') {
      return {
        decision: 'reject',
        container: 'ogg',
        error: createFakeLosslessError('首包为 Ogg Vorbis 有损音频，不是无损音频'),
      }
    }
    if (payload.toString('ascii') === 'OpusHead') {
      return {
        decision: 'reject',
        container: 'ogg',
        error: createFakeLosslessError('首包为 Ogg Opus 有损音频，不是无损音频'),
      }
    }
    // 未知 Ogg 负载：无法在有限前缀确认是否有损，保守交由落盘验证
    return { decision: 'pass', container: 'ogg' }
  }

  // ID3v2 头：若跳过小标签后在首包缓冲内可确认紧随帧头，则精确判定；大标签超出缓冲上限时保守交由落盘验证
  if (b.subarray(0, 3).toString('ascii') === 'ID3') {
    if (b.length < 10) return { decision: 'need_more' }
    const next = resolveId3v2EndOffset(b)
    if (next < 10 || next > 252) {
      // 大 ID3v2（带封面/扩展标签的真 FLAC）或非标准头无法在首包缓冲内确认：保守放行交落盘 assertLosslessFile() 兜底
      return { decision: 'pass', container: 'id3_deferred' }
    }
    if (b.length < next + 4) return { decision: 'need_more' }
    if (b.subarray(next, next + 4).toString('ascii') === 'fLaC') {
      return { decision: 'pass', container: 'flac' }
    }
    return {
      decision: 'reject',
      container: 'mp3',
      error: createFakeLosslessError('首包为 MP3/ID3，不是无损音频'),
    }
  }

  // MPEG / ADTS 帧同步（MP3 / AAC）
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    return {
      decision: 'reject',
      container: 'mp3',
      error: createFakeLosslessError('首包为 MP3/AAC 帧，不是无损音频'),
    }
  }

  // HTML / XML / JSON 错误文本响应
  const headText = b.subarray(0, Math.min(b.length, 32)).toString('utf8').trimStart().toLowerCase()
  if (
    headText.startsWith('<!doctype')
    || headText.startsWith('<html')
    || headText.startsWith('<?xml')
    || (headText.startsWith('{') && headText.includes('"'))
  ) {
    return {
      decision: 'reject',
      error: createFakeLosslessError('首包为非音频错误文本，不是无损音频'),
    }
  }

  if (b.length < 16) return { decision: 'need_more' }

  // 明确有损 Content-Type 且首包非无损容器魔数
  if (ct && /^audio\/(mpeg|mp3|aac|x-aac)$/.test(ct)) {
    return {
      decision: 'reject',
      error: createFakeLosslessError(`Content-Type=${ct} 且首包非无损容器`),
    }
  }

  return { decision: 'pass' }
}

/** 容器类型 → 建议扩展名（含点） */
export function extForAudioContainer(kind) {
  const map = {
    flac: '.flac',
    mp3: '.mp3',
    ogg: '.ogg',
    wav: '.wav',
    m4a: '.m4a',
    ape: '.ape',
  }
  return map[String(kind || '').toLowerCase()] || ''
}

/**
 * 检查扩展名为 .flac 的文件是否为伪无损（文件头不符或过小）。
 * @returns {{ fake: boolean, kind: string, size: number, reason: string, suggestedExt: string, issue: string }}
 */
export function inspectFakeFlacFile(filePath) {
  const kind = detectAudioContainer(filePath)
  let size = 0
  try {
    size = fs.statSync(filePath).size || 0
  } catch {
    return {
      fake: true,
      kind: 'unknown',
      size: 0,
      reason: '无法读取文件',
      suggestedExt: '',
      issue: 'unreadable',
    }
  }

  const suggestedExt = extForAudioContainer(kind)

  if (kind === 'flac') {
    if (size > 0 && size < 256 * 1024) {
      return {
        fake: true,
        kind,
        size,
        reason: `文件过小 ${Math.round(size / 1024)}KB，不像完整 FLAC`,
        suggestedExt: '.flac',
        issue: 'tiny',
      }
    }
    return { fake: false, kind, size, reason: '', suggestedExt: '.flac', issue: '' }
  }

  if (kind === 'mp3' || kind === 'm4a' || kind === 'ogg' || kind === 'wav' || kind === 'ape') {
    return {
      fake: true,
      kind,
      size,
      reason: `文件头为 ${kind.toUpperCase()}，不是 FLAC`,
      suggestedExt,
      issue: 'mismatch',
    }
  }

  return {
    fake: true,
    kind: 'unknown',
    size,
    reason: '无法识别为有效 FLAC',
    suggestedExt: '',
    issue: 'unknown',
  }
}

/**
 * 异步读取文件头判断容器类型（基于 fs.promises.open，不阻塞 Node 事件循环）
 * @returns {Promise<{ kind: 'flac'|'mp3'|'ogg'|'wav'|'m4a'|'ape'|'unknown', size: number, readable: boolean }>}
 */
export async function detectAudioContainerAsync(filePath) {
  if (!filePath) return { kind: 'unknown', size: 0, readable: false }
  const buf = Buffer.alloc(256)
  let fh = null
  let size = 0
  let n = 0
  let afterId3 = null
  try {
    fh = await fs.promises.open(filePath, 'r')
    const st = await fh.stat()
    size = st.size || 0
    const res = await fh.read(buf, 0, buf.length, 0)
    n = res.bytesRead || 0
    if (n >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
      const next = resolveId3v2EndOffset(buf.subarray(0, n))
      if (next >= n && next <= 32 * 1024 * 1024) {
        const tail = Buffer.alloc(64)
        const tailRes = await fh.read(tail, 0, tail.length, next)
        if ((tailRes.bytesRead || 0) >= 4) afterId3 = tail.subarray(0, tailRes.bytesRead)
      }
    }
  } catch {
    return { kind: 'unknown', size: 0, readable: false }
  } finally {
    if (fh) {
      try { await fh.close() } catch {}
    }
  }
  if (n < 4) return { kind: 'unknown', size, readable: true }
  if (afterId3) {
    const inner = detectAudioContainerFromBuffer(afterId3)
    return { kind: inner !== 'unknown' ? inner : 'mp3', size, readable: true }
  }
  return { kind: detectAudioContainerFromBuffer(buf.subarray(0, n)), size, readable: true }
}

/**
 * 异步检查扩展名为 .flac 的文件是否为伪无损（文件头不符或过小），避免同步 openSync/readSync 堵死事件循环。
 */
export async function inspectFakeFlacFileAsync(filePath) {
  const { kind, size, readable } = await detectAudioContainerAsync(filePath)
  if (!readable) {
    return {
      fake: true,
      kind: 'unknown',
      size: 0,
      reason: '无法读取文件',
      suggestedExt: '',
      issue: 'unreadable',
    }
  }

  const suggestedExt = extForAudioContainer(kind)

  if (kind === 'flac') {
    if (size > 0 && size < 256 * 1024) {
      return {
        fake: true,
        kind,
        size,
        reason: `文件过小 ${Math.round(size / 1024)}KB，不像完整 FLAC`,
        suggestedExt: '.flac',
        issue: 'tiny',
      }
    }
    return { fake: false, kind, size, reason: '', suggestedExt: '.flac', issue: '' }
  }

  if (kind === 'mp3' || kind === 'm4a' || kind === 'ogg' || kind === 'wav' || kind === 'ape') {
    return {
      fake: true,
      kind,
      size,
      reason: `文件头为 ${kind.toUpperCase()}，不是 FLAC`,
      suggestedExt,
      issue: 'mismatch',
    }
  }

  return {
    fake: true,
    kind: 'unknown',
    size,
    reason: '无法识别为有效 FLAC',
    suggestedExt: '',
    issue: 'unknown',
  }
}
