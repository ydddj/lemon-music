import fs from 'fs'
import NodeID3 from 'node-id3'
import { detectImageMime } from './fetchPic.js'
import { normalizeArtistForWrite } from './artistTag.js'

const VALID_ID3_FRAME_ID_RE = /^[A-Z0-9]{4}$/

function wavUnverifiedError(message) {
  return Object.assign(new Error(message || 'WAV 结构或 ID3 标签无法完整解析，已取消写入'), {
    code: 'WAV_READ_UNVERIFIED',
  })
}

function readSyncsafeUint32(buf, offset) {
  if (offset + 4 > buf.length) return -1
  const b0 = buf[offset]
  const b1 = buf[offset + 1]
  const b2 = buf[offset + 2]
  const b3 = buf[offset + 3]
  if ((b0 & 0x80) || (b1 & 0x80) || (b2 & 0x80) || (b3 & 0x80)) return -1
  return (b0 << 21) | (b1 << 14) | (b2 << 7) | b3
}

function writeSyncsafeUint32(value, buf, offset) {
  const n = Math.max(0, value >>> 0)
  buf[offset] = (n >>> 21) & 0x7f
  buf[offset + 1] = (n >>> 14) & 0x7f
  buf[offset + 2] = (n >>> 7) & 0x7f
  buf[offset + 3] = n & 0x7f
}

/**
 * 解析 ID3v2.3 / ID3v2.4 原始帧列表（零损保留未知帧与未修改帧原始字节）。
 * 无法安全解析（损坏/截断/不支持版本/含全局 unsynchronisation）时返回 { ok: false, error }。
 */
export function parseId3v2RawFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    return { ok: false, error: 'ID3 块长度不足 10 字节' }
  }
  if (buf.slice(0, 3).toString('ascii') !== 'ID3') {
    return { ok: false, error: '缺少 ID3v2 头部标识' }
  }
  const major = buf[3]
  const revision = buf[4]
  const flags = buf[5]
  if (major !== 3 && major !== 4) {
    return { ok: false, error: `不支持的 ID3v2.${major} 版本` }
  }
  // 全局 unsynchronisation 标志开启时帧字节经过转义，避免错误重组损坏未知帧
  if ((flags & 0x80) !== 0) {
    return { ok: false, error: '不支持含全局 unsynchronisation 标记的 ID3v2 块' }
  }
  const tagSize = readSyncsafeUint32(buf, 6)
  if (tagSize < 0) {
    return { ok: false, error: 'ID3v2 头部 syncsafe 长度无效' }
  }
  const end = 10 + tagSize
  if (end > buf.length) {
    return { ok: false, error: 'ID3v2 块内容被截断' }
  }

  let offset = 10
  if ((flags & 0x40) !== 0) {
    // Extended header
    if (offset + 4 > end) {
      return { ok: false, error: 'ID3v2 扩展头截断' }
    }
    if (major === 3) {
      const extSize = buf.readUInt32BE(offset)
      offset += 4 + extSize
    } else {
      const extSize = readSyncsafeUint32(buf, offset)
      if (extSize < 6) return { ok: false, error: 'ID3v2.4 扩展头长度无效' }
      offset += extSize
    }
    if (offset > end) {
      return { ok: false, error: 'ID3v2 扩展头越界' }
    }
  }

  const frames = []
  while (offset + 10 <= end) {
    if (buf[offset] === 0x00) {
      // Padding 区域：剩余字节应均为 0
      for (let i = offset; i < end; i += 1) {
        if (buf[i] !== 0x00) {
          return { ok: false, error: 'ID3v2 padding 区域存在非零脏数据' }
        }
      }
      offset = end
      break
    }
    const id = buf.slice(offset, offset + 4).toString('ascii')
    if (!VALID_ID3_FRAME_ID_RE.test(id)) {
      return { ok: false, error: `非法 ID3v2 帧标识: ${id}` }
    }
    const frameSize = major === 4
      ? readSyncsafeUint32(buf, offset + 4)
      : buf.readUInt32BE(offset + 4)
    if (frameSize <= 0 || offset + 10 + frameSize > end) {
      return { ok: false, error: `ID3v2 帧 ${id} 长度非法或截断` }
    }
    const raw = Buffer.from(buf.slice(offset, offset + 10 + frameSize))
    frames.push({
      id,
      size: frameSize,
      raw,
      major,
    })
    offset += 10 + frameSize
  }

  if (offset < end) {
    // 不足 10 字节的尾部必须是 0 填充
    for (let i = offset; i < end; i += 1) {
      if (buf[i] !== 0x00) {
        return { ok: false, error: 'ID3v2 尾部存在残缺帧数据' }
      }
    }
  }

  return {
    ok: true,
    major,
    revision,
    frames,
  }
}

const MAX_SYNCSAFE_UINT32 = 0x0fffffff
const V23_INCOMPATIBLE_WITH_V24_IDS = new Set([
  'EQUA', 'RVAD', 'IPLS', 'TDAT', 'TIME', 'TRDA', 'TORY', 'TSIZ',
])
const V24_ONLY_FRAME_IDS = new Set([
  'RVA2', 'EQU2', 'SEEK', 'SIGN', 'ASPI',
  'TDRC', 'TDOR', 'TDEN', 'TDRL', 'TDTG',
  'TIPL', 'TMCL', 'TMOO', 'TPRO',
  'TSOA', 'TSOP', 'TSOT', 'TSST',
])
const ID3_ENCODED_TEXT_PREFIX_IDS = new Set([
  'WXXX', 'USLT', 'COMM', 'APIC', 'SYLT', 'USER', 'OWNE', 'COMR', 'GEOB',
])

function buildId3v2BufferFromRawFrames(frames, major = 3) {
  if (!frames.length) return null
  const body = Buffer.concat(frames.map((f) => f.raw))
  if (body.length > MAX_SYNCSAFE_UINT32) {
    throw wavUnverifiedError('ID3v2 标签总长度超出 syncsafe 上限，已取消写入')
  }
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 3, 'ascii')
  header[3] = major === 4 ? 4 : 3
  header[4] = 0
  header[5] = 0
  writeSyncsafeUint32(body.length, header, 6)
  return Buffer.concat([header, body])
}

/**
 * 在 ID3v2.3 / ID3v2.4 之间统一转换帧头（长度编码 + 标志位 + 兼容帧 ID）。
 * 遇无法无损转换的标志位、编码或帧类型时直接 fail-closed 抛 WAV_READ_UNVERIFIED（LH15-R1-P2-1）。
 */
export function convertId3v2FrameVersion(frame, fromMajor, toMajor) {
  if (!frame || !Buffer.isBuffer(frame.raw) || frame.raw.length <= 10) {
    throw wavUnverifiedError('ID3v2 帧结构无效，无法转换')
  }
  const id = String(frame.id || frame.raw.slice(0, 4).toString('ascii'))
  if (!VALID_ID3_FRAME_ID_RE.test(id)) {
    throw wavUnverifiedError(`非法 ID3v2 帧标识：${id}`)
  }
  const payloadSize = frame.raw.length - 10
  if (payloadSize <= 0) {
    throw wavUnverifiedError(`ID3v2 帧 ${id} 负载为空`)
  }
  const flag0 = frame.raw[8]
  const flag1 = frame.raw[9]

  if (fromMajor === toMajor) {
    const encodedSize = toMajor === 4
      ? readSyncsafeUint32(frame.raw, 4)
      : frame.raw.readUInt32BE(4)
    if (encodedSize !== payloadSize) {
      throw wavUnverifiedError(`ID3v2.${toMajor} 帧 ${id} 长度编码与实际负载不一致`)
    }
    return {
      id,
      size: payloadSize,
      raw: Buffer.from(frame.raw),
      major: toMajor,
    }
  }

  if (fromMajor === 3 && toMajor === 4) {
    if ((flag0 & 0x1f) !== 0) {
      throw wavUnverifiedError(`ID3v2.3 帧 ${id} 含未定义状态标志位，无法无损转换至 v2.4`)
    }
    if (flag1 !== 0) {
      throw wavUnverifiedError(`ID3v2.3 帧 ${id} 含压缩/加密/分组格式标志位，无法无损转换至 v2.4`)
    }
    if (V23_INCOMPATIBLE_WITH_V24_IDS.has(id)) {
      throw wavUnverifiedError(`ID3v2.3 帧 ${id} 在 v2.4 中不兼容，无法无损转换`)
    }
    if (payloadSize > MAX_SYNCSAFE_UINT32) {
      throw wavUnverifiedError(`ID3v2.3 帧 ${id} 长度超出 v2.4 syncsafe 上限`)
    }
    const raw = Buffer.from(frame.raw)
    const nextId = id === 'TYER' ? 'TDRC' : id
    if (nextId !== id) {
      raw.write(nextId, 0, 4, 'ascii')
    }
    writeSyncsafeUint32(payloadSize, raw, 4)
    // v2.3 status flags bits 7/6/5 -> v2.4 status flags bits 6/5/4
    raw[8] = (flag0 & 0xe0) >>> 1
    raw[9] = 0
    return {
      id: nextId,
      size: payloadSize,
      raw,
      major: 4,
    }
  }

  if (fromMajor === 4 && toMajor === 3) {
    if ((flag0 & 0x8f) !== 0) {
      throw wavUnverifiedError(`ID3v2.4 帧 ${id} 含未定义状态标志位，无法无损转换至 v2.3`)
    }
    if (flag1 !== 0) {
      throw wavUnverifiedError(`ID3v2.4 帧 ${id} 含格式标志位（压缩/加密/分组/反同步/DLI），无法无损转换至 v2.3`)
    }
    if (V24_ONLY_FRAME_IDS.has(id)) {
      throw wavUnverifiedError(`ID3v2.4 专用帧 ${id} 无法无损降级至 v2.3`)
    }
    if (id.startsWith('T') || ID3_ENCODED_TEXT_PREFIX_IDS.has(id)) {
      const encodingByte = frame.raw[10]
      if (encodingByte !== 0x00 && encodingByte !== 0x01) {
        throw wavUnverifiedError(`ID3v2.4 帧 ${id} 使用 v2.3 不支持的文本编码 0x${encodingByte.toString(16)}`)
      }
    }
    const raw = Buffer.from(frame.raw)
    raw.writeUInt32BE(payloadSize, 4)
    // v2.4 status flags bits 6/5/4 -> v2.3 status flags bits 7/6/5
    raw[8] = (flag0 & 0x70) << 1
    raw[9] = 0
    return {
      id,
      size: payloadSize,
      raw,
      major: 3,
    }
  }

  throw wavUnverifiedError(`不支持的 ID3v2 版本转换：v2.${fromMajor} -> v2.${toMajor}`)
}

function inspectInfoListBody(body) {
  if (!Buffer.isBuffer(body) || body.length < 4) {
    return { ok: false, map: {}, error: 'LIST/INFO 块长度不足' }
  }
  const map = {}
  let off = 4
  while (off + 8 <= body.length) {
    const key = body.slice(off, off + 4).toString('ascii')
    const size = body.readUInt32LE(off + 4)
    const start = off + 8
    const end = start + size
    if (end > body.length) {
      return { ok: false, map, error: `LIST/INFO 子块 ${key} 截断` }
    }
    let text = body.slice(start, end).toString('utf8')
    const z = text.indexOf('\0')
    if (z >= 0) text = text.slice(0, z)
    map[key] = text
    off = end + (size % 2)
  }
  if (off < body.length) {
    // 尾部超过 1 字节填充视为残缺子块
    const rem = body.length - off
    if (rem > 1 || body[off] !== 0x00) {
      return { ok: false, map, error: 'LIST/INFO 存在残缺子块' }
    }
  }
  return { ok: true, map }
}

/**
 * 轻量校验 WAV 文件（路径、Buffer 或已打开只读 fd）RIFF / fmt / data / LIST INFO / id3 结构完整性。
 * 传路径或 fd 时仅跳读 chunk header 与元数据块，不把整块 PCM data 读入内存；传入外部 fd 时绝不按路径重开或关闭该句柄。
 */
export function validateWavStructure(filePathOrBufferOrFd) {
  const isBuf = Buffer.isBuffer(filePathOrBufferOrFd)
  const externalFd = typeof filePathOrBufferOrFd === 'number'
    ? filePathOrBufferOrFd
    : (filePathOrBufferOrFd && typeof filePathOrBufferOrFd === 'object' && typeof filePathOrBufferOrFd.fd === 'number'
      ? filePathOrBufferOrFd.fd
      : null)
  let ownedFd = null
  let activeFd = externalFd
  try {
    let totalSize = 0
    const readRange = (offset, length) => {
      if (isBuf) {
        return filePathOrBufferOrFd.subarray(offset, offset + length)
      }
      const buf = Buffer.alloc(length)
      let totalRead = 0
      while (totalRead < length) {
        const bytesRead = fs.readSync(activeFd, buf, totalRead, length - totalRead, offset + totalRead)
        if (bytesRead <= 0) break
        totalRead += bytesRead
      }
      return buf.subarray(0, totalRead)
    }

    if (isBuf) {
      totalSize = filePathOrBufferOrFd.length
    } else if (externalFd !== null) {
      totalSize = fs.fstatSync(externalFd).size
    } else {
      ownedFd = fs.openSync(filePathOrBufferOrFd, 'r')
      activeFd = ownedFd
      totalSize = fs.fstatSync(ownedFd).size
    }

    if (totalSize < 12) {
      return { ok: false, error: '不是有效的 WAV 文件（长度不足 12 字节）' }
    }
    const header = readRange(0, 12)
    if (header.length < 12 || header.slice(0, 4).toString('ascii') !== 'RIFF' || header.slice(8, 12).toString('ascii') !== 'WAVE') {
      return { ok: false, error: '不是有效的 WAV 文件（缺少 RIFF/WAVE 头）' }
    }

    const riffDeclaredSize = header.readUInt32LE(4)
    const riffEnd = 8 + riffDeclaredSize
    if (riffDeclaredSize < 4 || riffEnd > totalSize) {
      return { ok: false, error: 'WAV RIFF 头部声明长度越界或文件截断' }
    }

    let offset = 12
    let hasFmt = false
    let hasData = false
    let sampleRate = 0
    let channels = 0
    let bitsPerSample = 0
    let hasId3 = false
    let id3Ok = true

    while (offset + 8 <= riffEnd) {
      const ch = readRange(offset, 8)
      if (ch.length < 8) {
        return { ok: false, error: 'WAV RIFF 块头截断' }
      }
      const id = ch.slice(0, 4).toString('ascii')
      const size = ch.readUInt32LE(4)
      const start = offset + 8
      const end = start + size
      if (end > riffEnd || end > totalSize) {
        return { ok: false, error: `WAV 块 ${id} 长度越界或截断` }
      }

      if (id === 'fmt ') {
        if (size < 16) {
          return { ok: false, error: 'WAV fmt 块长度不足 16 字节' }
        }
        const fmtBody = readRange(start, 16)
        channels = fmtBody.readUInt16LE(2)
        sampleRate = fmtBody.readUInt32LE(4)
        bitsPerSample = fmtBody.readUInt16LE(14)
        if (channels <= 0 || sampleRate <= 0) {
          return { ok: false, error: 'WAV fmt 块音频参数无效' }
        }
        hasFmt = true
      } else if (id === 'data') {
        hasData = true
      } else if (id === 'LIST' && size >= 4) {
        const listType = readRange(start, 4).toString('ascii')
        if (listType === 'INFO') {
          if (size > 8 * 1024 * 1024) {
            return { ok: false, error: 'WAV LIST/INFO 块体积异常' }
          }
          const infoBody = readRange(start, size)
          const infoRes = inspectInfoListBody(infoBody)
          if (!infoRes.ok) {
            return { ok: false, error: infoRes.error }
          }
        }
      } else if (id === 'id3 ' || id === 'ID3 ') {
        hasId3 = true
        if (size > 32 * 1024 * 1024) {
          return { ok: false, error: 'WAV ID3 块体积异常', hasId3: true, id3Ok: false }
        }
        const id3Body = readRange(start, size)
        const parsedId3 = parseId3v2RawFrames(id3Body)
        if (!parsedId3.ok) {
          id3Ok = false
          return { ok: false, error: parsedId3.error, hasFmt, hasData, hasId3: true, id3Ok: false }
        }
      }

      offset = end + (size % 2)
    }

    if (offset < riffEnd) {
      const rem = riffEnd - offset
      if (rem > 1) {
        return { ok: false, error: 'WAV 存在未完整解析的尾部数据块' }
      }
    }

    if (!hasFmt || !hasData) {
      return { ok: false, error: 'WAV 缺少必要音频块（fmt/data）', hasFmt, hasData }
    }

    return {
      ok: true,
      hasFmt,
      hasData,
      sampleRate,
      channels,
      bitsPerSample,
      hasId3,
      id3Ok,
    }
  } catch (e) {
    return { ok: false, error: e?.message || 'WAV 结构读取失败' }
  } finally {
    if (ownedFd !== null) {
      try { fs.closeSync(ownedFd) } catch {}
    }
  }
}

/**
 * 写入 WAV 标签：RIFF INFO（标题/歌手等）+ 增量更新 id3 块（保留未知/未修改帧如 TRCK/TPOS/TXXX/ReplayGain）
 * 使用原子替换，避免半写入损坏文件。
 *
 * @param {string} filePath
 * @param {object} meta
 * @param {{ decodePicInput?: Function, atomicReplaceFile?: Function, requireVerifiedWavRead?: boolean }} [options]
 */
export function writeWavMeta(filePath, meta = {}, {
  decodePicInput,
  atomicReplaceFile,
  requireVerifiedWavRead = false,
} = {}) {
  const data = fs.readFileSync(filePath)
  if (data.length < 12 || data.slice(0, 4).toString('ascii') !== 'RIFF' || data.slice(8, 12).toString('ascii') !== 'WAVE') {
    throw requireVerifiedWavRead ? wavUnverifiedError('不是有效的 WAV 文件') : new Error('不是有效的 WAV 文件')
  }

  const parsedRiff = parseRiffChunks(data)
  if (requireVerifiedWavRead && !parsedRiff.ok) {
    throw wavUnverifiedError(parsedRiff.error)
  }

  const chunks = parsedRiff.chunks
  const fmtChunk = chunks.find((c) => c.id === 'fmt ')
  const dataChunk = chunks.find((c) => c.id === 'data')
  if (!fmtChunk || !dataChunk) {
    const msg = 'WAV 缺少必要音频块，已取消写入'
    throw requireVerifiedWavRead ? wavUnverifiedError(msg) : new Error(msg)
  }
  if (requireVerifiedWavRead) {
    if (fmtChunk.body.length < 16) {
      throw wavUnverifiedError('WAV fmt 块长度不足 16 字节')
    }
    const channels = fmtChunk.body.readUInt16LE(2)
    const sampleRate = fmtChunk.body.readUInt32LE(4)
    if (channels <= 0 || sampleRate <= 0) {
      throw wavUnverifiedError('WAV fmt 块音频参数无效')
    }
  }

  const infoRes = readInfoMap(chunks)
  if (requireVerifiedWavRead && !infoRes.ok) {
    throw wavUnverifiedError(infoRes.error)
  }
  const infoMap = infoRes.map
  applyInfoField(infoMap, 'INAM', meta.title)
  if (meta.artist !== undefined) {
    applyInfoField(infoMap, 'IART', normalizeArtistForWrite(meta.artist).display)
  }
  applyInfoField(infoMap, 'IPRD', meta.album)
  applyInfoField(infoMap, 'ICRD', meta.year != null ? String(meta.year) : undefined)
  applyInfoField(infoMap, 'IGNR', meta.genre)
  applyInfoField(infoMap, 'ICMT', meta.comment)

  // 保留所有非 LIST/INFO 且非 id3 的 RIFF 块（fmt、data、fact、cue、bext、smpl、LIST/adtl 等）
  const keepChunks = chunks.filter((c) => c.id !== 'LIST' || c.listType !== 'INFO')
  const existingId3Chunks = keepChunks.filter((c) => c.id === 'id3 ' || c.id === 'ID3 ')
  const withoutId3 = keepChunks.filter((c) => c.id !== 'id3 ' && c.id !== 'ID3 ')

  // 解析既有 id3 块，增量保留全部未知/未修改帧；若存在混合 v2.3/v2.4 块，统一升格至 v2.4 以无损兼容全部帧与编码
  let targetMajor = 3
  const existingFrames = []
  let hasValidExistingId3 = false
  for (const id3c of existingId3Chunks) {
    const parsedId3 = parseId3v2RawFrames(id3c.body)
    if (!parsedId3.ok) {
      if (requireVerifiedWavRead) {
        throw wavUnverifiedError(`既有 WAV ID3 块无法完整解析，已拒绝覆盖写入：${parsedId3.error}`)
      }
      continue
    }
    hasValidExistingId3 = true
    if (parsedId3.major === 4) {
      targetMajor = 4
    }
    for (const frame of parsedId3.frames) {
      existingFrames.push({
        ...frame,
        major: parsedId3.major,
      })
    }
  }

  const picBuf = decodePicInput ? decodePicInput(meta.pic) : null
  const clearPic = meta.clearPicture === true || meta.pic === ''
  const wantId3 = hasValidExistingId3
    || meta.lyric !== undefined
    || Boolean(picBuf)
    || clearPic
    || meta.title !== undefined
    || meta.artist !== undefined
    || meta.albumArtist !== undefined
    || meta.album !== undefined
    || meta.year !== undefined
    || meta.genre !== undefined
    || meta.comment !== undefined

  let id3Chunk = null
  if (wantId3) {
    id3Chunk = buildMergedWavId3Chunk(meta, picBuf, clearPic, {
      existingFrames,
      major: targetMajor,
    })
  }

  const infoChunk = buildInfoListChunk(infoMap)
  const ordered = []
  let insertedInfo = false
  for (const c of withoutId3) {
    if (!insertedInfo && (c.id === 'data' || c.id === 'fmt ')) {
      if (infoChunk) ordered.push(infoChunk)
      insertedInfo = true
    }
    ordered.push(c)
  }
  if (!insertedInfo && infoChunk) ordered.push(infoChunk)
  if (id3Chunk) ordered.push(id3Chunk)

  const rebuilt = rebuildRiffWave(ordered)
  // 写回前对完整重建的 WAV/ID3 缓冲区执行严格结构校验，杜绝写出非法帧或损坏容器（LH15-R1-P2-1）
  const rebuiltCheck = validateWavStructure(rebuilt)
  if (!rebuiltCheck.ok) {
    throw wavUnverifiedError(`重建后的 WAV/ID3 结构校验失败，已取消写入：${rebuiltCheck.error}`)
  }

  if (atomicReplaceFile) atomicReplaceFile(filePath, rebuilt)
  else {
    const tmp = `${filePath}.lemon-wav-tmp`
    try {
      fs.writeFileSync(tmp, rebuilt)
      fs.renameSync(tmp, filePath)
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch {}
      throw e
    }
  }
}

function applyInfoField(map, key, value) {
  if (value === undefined) return
  const text = value == null ? '' : String(value)
  if (!text) delete map[key]
  else map[key] = text
}

function parseRiffChunks(data) {
  const riffDeclaredSize = data.readUInt32LE(4)
  const riffEnd = 8 + riffDeclaredSize
  let ok = riffDeclaredSize >= 4 && riffEnd <= data.length
  let error = ok ? '' : 'WAV RIFF 头部声明长度越界或文件截断'
  const limit = ok ? riffEnd : data.length

  const chunks = []
  let offset = 12
  while (offset + 8 <= limit) {
    const id = data.slice(offset, offset + 4).toString('ascii')
    const size = data.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size
    if (end > limit) {
      ok = false
      error = `WAV 块 ${id} 长度越界或截断`
      break
    }
    const body = data.slice(start, end)
    const rawSlice = data.slice(offset, Math.min(data.length, end + (size % 2)))
    const expectedRawLen = 8 + size + (size % 2)
    const raw = rawSlice.length === expectedRawLen
      ? rawSlice
      : Buffer.concat([data.slice(offset, end), Buffer.alloc(expectedRawLen - (end - offset))])
    const chunk = { id, size, body, raw }
    if (id === 'LIST' && body.length >= 4) {
      chunk.listType = body.slice(0, 4).toString('ascii')
    }
    chunks.push(chunk)
    offset = end + (size % 2)
  }
  if (ok && offset < limit && (limit - offset) > 1) {
    ok = false
    error = 'WAV 存在未完整解析的尾部数据块'
  }
  return { ok, error, chunks }
}

function readInfoMap(chunks) {
  const map = {}
  let ok = true
  let error = ''
  for (const c of chunks) {
    if (c.id !== 'LIST' || c.listType !== 'INFO') continue
    const inspected = inspectInfoListBody(c.body)
    if (!inspected.ok) {
      ok = false
      error = inspected.error || 'LIST/INFO 块解析失败'
    }
    Object.assign(map, inspected.map)
  }
  return { ok, error, map }
}

function buildInfoListChunk(infoMap) {
  const entries = Object.entries(infoMap).filter(([, v]) => v != null && String(v).length)
  if (!entries.length) return null
  const parts = [Buffer.from('INFO', 'ascii')]
  for (const [key, value] of entries) {
    const text = Buffer.from(String(value), 'utf8')
    const payload = Buffer.concat([text, Buffer.alloc(1)]) // NUL
    const size = payload.length
    const header = Buffer.alloc(8)
    header.write(key.slice(0, 4).padEnd(4, ' '), 0, 4, 'ascii')
    header.writeUInt32LE(size, 4)
    parts.push(header, payload)
    if (size % 2) parts.push(Buffer.alloc(1))
  }
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(8)
  header.write('LIST', 0, 4, 'ascii')
  header.writeUInt32LE(body.length, 4)
  const pad = body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
  return { id: 'LIST', size: body.length, body, listType: 'INFO', raw: Buffer.concat([header, body, pad]) }
}

function buildMergedWavId3Chunk(meta, picBuf, clearPic, { existingFrames = [], major = 3 } = {}) {
  const replacedIds = new Set()
  const patchTags = {}

  if (meta.title !== undefined) {
    replacedIds.add('TIT2')
    if (meta.title != null && String(meta.title) !== '') patchTags.title = String(meta.title)
  }
  if (meta.artist !== undefined) {
    replacedIds.add('TPE1')
    const display = meta.artist != null ? normalizeArtistForWrite(meta.artist).display : ''
    if (display) patchTags.artist = display
  }
  if (meta.albumArtist !== undefined) {
    replacedIds.add('TPE2')
    const display = meta.albumArtist != null ? normalizeArtistForWrite(meta.albumArtist).display : ''
    if (display) patchTags.performerInfo = display
  }
  if (meta.album !== undefined) {
    replacedIds.add('TALB')
    if (meta.album != null && String(meta.album) !== '') patchTags.album = String(meta.album)
  }
  if (meta.year !== undefined) {
    replacedIds.add('TYER')
    replacedIds.add('TDRC')
    if (meta.year != null && String(meta.year) !== '') patchTags.year = String(meta.year)
  }
  if (meta.genre !== undefined) {
    replacedIds.add('TCON')
    if (meta.genre != null && String(meta.genre) !== '') patchTags.genre = String(meta.genre)
  }
  if (meta.comment !== undefined) {
    replacedIds.add('COMM')
    // 与 MP3 相同：COMM 必须带 language，否则中文描述会乱码
    if (meta.comment != null && String(meta.comment) !== '') {
      patchTags.comment = { language: 'chi', text: String(meta.comment) }
    }
  }
  if (meta.lyric !== undefined) {
    replacedIds.add('USLT')
    if (meta.lyric != null && String(meta.lyric) !== '') {
      patchTags.unsynchronisedLyrics = { language: 'chi', text: String(meta.lyric) }
    }
  }
  if (picBuf) {
    replacedIds.add('APIC')
    patchTags.image = {
      mime: detectImageMime(picBuf),
      type: { id: 3, name: 'front cover' },
      description: 'Cover',
      imageBuffer: picBuf,
    }
  } else if (clearPic) {
    // 仅在显式 clearPicture / pic === '' 时移除封面帧；未传 pic 时完整保留原有 APIC 帧
    replacedIds.add('APIC')
  }

  const rawPreservedFrames = existingFrames.filter((f) => !replacedIds.has(f.id))
  if (major === 4) {
    const hasTyer = rawPreservedFrames.some((f) => f.id === 'TYER')
    const hasTdrc = rawPreservedFrames.some((f) => f.id === 'TDRC')
    if (hasTyer && hasTdrc) {
      throw wavUnverifiedError('混合 ID3 块同时存在 TYER 与 TDRC 年份帧，无法无损合并，已取消写入')
    }
  }
  const preservedFrames = rawPreservedFrames.map((f) => convertId3v2FrameVersion(f, f.major || major, major))

  let newFrames = []
  if (Object.keys(patchTags).length > 0) {
    const created = NodeID3.create(patchTags)
    if (!Buffer.isBuffer(created) || created.length <= 10) {
      throw wavUnverifiedError('生成新 ID3v2 标签块失败，已取消写入')
    }
    const parsedNew = parseId3v2RawFrames(created)
    if (!parsedNew.ok) {
      throw wavUnverifiedError(`生成的新 ID3v2 标签块校验失败：${parsedNew.error}`)
    }
    newFrames = parsedNew.frames.map((f) => convertId3v2FrameVersion(f, parsedNew.major, major))
  }

  const mergedFrames = [...preservedFrames, ...newFrames]
  const id3 = buildId3v2BufferFromRawFrames(mergedFrames, major)
  if (!id3?.length) return null

  const verifiedId3 = parseId3v2RawFrames(id3)
  if (!verifiedId3.ok || verifiedId3.major !== major || verifiedId3.frames.length !== mergedFrames.length) {
    throw wavUnverifiedError(`重建 ID3v2.${major} 标签自检失败：${verifiedId3.error || '帧数量不一致'}`)
  }

  const header = Buffer.alloc(8)
  header.write('id3 ', 0, 4, 'ascii')
  header.writeUInt32LE(id3.length, 4)
  const pad = id3.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
  return { id: 'id3 ', size: id3.length, body: id3, raw: Buffer.concat([header, id3, pad]) }
}

function rebuildRiffWave(chunks) {
  const bodies = chunks.map((c) => c.raw || (() => {
    const header = Buffer.alloc(8)
    header.write(c.id, 0, 4, 'ascii')
    header.writeUInt32LE(c.body.length, 4)
    const pad = c.body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)
    return Buffer.concat([header, c.body, pad])
  })())
  const content = Buffer.concat(bodies)
  const out = Buffer.alloc(12 + content.length)
  out.write('RIFF', 0, 4, 'ascii')
  out.writeUInt32LE(4 + content.length, 4)
  out.write('WAVE', 8, 4, 'ascii')
  content.copy(out, 12)
  return out
}
