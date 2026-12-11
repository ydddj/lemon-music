import NodeID3 from 'node-id3'
import fs from 'fs'
import path from 'path'
import { Readable } from 'stream'
import { detectImageMime } from './utils/fetchPic.js'
import { prepareFlacEmbedCover } from './utils/subsonicCoverJpeg.js'
import { normalizeLyricText, pickBestLyricText } from './utils/lyric.js'
import { writeWavMeta, validateWavStructure } from './utils/wavTag.js'
import { writeApeMeta } from './utils/apeTag.js'
import { writeM4aMeta, canWriteM4aExt } from './utils/m4aTag.js'
import { writeDsfMeta, writeDffMeta } from './utils/dsdTag.js'
import { joinArtists, normalizeArtistForWrite } from './utils/artistTag.js'

function pathForbiddenError(message = '目标路径无权访问或为不允许的符号链接') {
  return Object.assign(new Error(message), { code: 'PATH_FORBIDDEN' })
}

function fileChangedToctouError(message = '目标文件在写入期间已变更，已取消写入') {
  return Object.assign(new Error(message), { code: 'FILE_CHANGED_TOCTOU' })
}

function atomicReplaceFailedError(message, cause) {
  return Object.assign(new Error(message || '受保护原子替换失败，已终止写入'), {
    code: 'ATOMIC_REPLACE_FAILED',
    ...(cause ? { cause, originalCode: cause.code } : {}),
  })
}

function isRealPathWithinRoot(realTarget, realRoot) {
  if (!realTarget || !realRoot) return false
  if (process.platform === 'win32') {
    const tLow = realTarget.toLowerCase()
    const rLow = realRoot.toLowerCase()
    if (tLow === rLow) return true
    const prefix = rLow.endsWith(path.sep) ? rLow : `${rLow}${path.sep}`
    return tLow.startsWith(prefix)
  }
  if (realTarget === realRoot) return true
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`
  return realTarget.startsWith(prefix)
}

function resolveRealRoots(allowedRoots) {
  if (!Array.isArray(allowedRoots) || !allowedRoots.length) return []
  const out = []
  const seen = new Set()
  for (const raw of allowedRoots) {
    const s = String(raw || '').trim()
    if (!s || s.includes('\0')) continue
    let realRoot = ''
    try {
      realRoot = fs.realpathSync(s)
    } catch {
      continue
    }
    if (realRoot && !seen.has(realRoot)) {
      seen.add(realRoot)
      out.push(realRoot)
    }
  }
  return out
}

/**
 * 采集普通文件稳定身份（lstat，不跟随符号链接），供写标提交点 TOCTOU 复核使用（LS-R1-P1-3）。
 */
export function captureFileIdentity(filePath) {
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
    throw pathForbiddenError('无效的文件路径')
  }
  let lst
  try {
    lst = fs.lstatSync(filePath)
  } catch (e) {
    if (e?.code === 'ENOENT') throw fileChangedToctouError('目标文件不存在')
    throw pathForbiddenError('无法读取目标文件状态')
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw pathForbiddenError('拒绝操作符号链接或非普通文件')
  }
  return {
    dev: Number(lst.dev),
    ino: Number(lst.ino),
    size: Number(lst.size),
    mtimeMs: Number(lst.mtimeMs),
  }
}

/**
 * 写入前与原子替换提交点复核目标文件绑定（LS-R1-P1-3）：
 * - 非符号链接（lstat）且为普通文件；
 * - 若传入 allowedRoots，realpath（文件本身与父目录）必须落于允许根目录之内；
 * - 若传入 expectedIdentity，dev/ino/size/mtimeMs 必须与实测一致，否则抛 FILE_CHANGED_TOCTOU。
 */
export function assertWriteTargetBinding(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
    throw pathForbiddenError('无效的文件路径')
  }
  const hasExpectedIdentity = options.expectedIdentity !== undefined && options.expectedIdentity !== null
  const hasAllowedRoots = options.allowedRoots !== undefined && options.allowedRoots !== null
  const rejectSymlink = options.rejectSymlink === true || hasExpectedIdentity || hasAllowedRoots
  if (!rejectSymlink) return null

  let lst
  try {
    lst = fs.lstatSync(filePath)
  } catch (e) {
    if (hasExpectedIdentity && e?.code === 'ENOENT') {
      throw fileChangedToctouError('目标文件在写入期间已移除')
    }
    throw pathForbiddenError('目标文件不可访问')
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw pathForbiddenError('拒绝写入符号链接或非普通文件')
  }

  let realTarget = ''
  let realParent = ''
  try {
    realTarget = fs.realpathSync(filePath)
    realParent = fs.realpathSync(path.dirname(filePath))
  } catch {
    throw pathForbiddenError('无法解析目标文件真实路径')
  }

  if (hasAllowedRoots) {
    const roots = resolveRealRoots(options.allowedRoots)
    if (!roots.length) {
      throw pathForbiddenError('缺少有效的允许根目录配置')
    }
    const insideAllowed = roots.some(
      (root) => isRealPathWithinRoot(realTarget, root) && isRealPathWithinRoot(realParent, root),
    )
    if (!insideAllowed) {
      throw pathForbiddenError('目标文件超出允许根目录范围')
    }
  }

  if (hasExpectedIdentity) {
    const exp = options.expectedIdentity
    if (!exp || typeof exp !== 'object') {
      throw fileChangedToctouError('无效的 expectedIdentity 绑定参数')
    }
    const checks = []
    if (exp.dev !== undefined && exp.dev !== null) {
      const n = Number(exp.dev)
      if (!Number.isFinite(n)) throw fileChangedToctouError('expectedIdentity.dev 无效')
      checks.push(Number(lst.dev) === n)
    }
    if (exp.ino !== undefined && exp.ino !== null) {
      const n = Number(exp.ino)
      if (!Number.isFinite(n)) throw fileChangedToctouError('expectedIdentity.ino 无效')
      checks.push(Number(lst.ino) === n)
    }
    if (exp.size !== undefined && exp.size !== null) {
      const n = Number(exp.size)
      if (!Number.isFinite(n)) throw fileChangedToctouError('expectedIdentity.size 无效')
      checks.push(Number(lst.size) === n)
    }
    if (exp.mtimeMs !== undefined && exp.mtimeMs !== null) {
      const n = Number(exp.mtimeMs)
      if (!Number.isFinite(n)) throw fileChangedToctouError('expectedIdentity.mtimeMs 无效')
      checks.push(Math.abs(Number(lst.mtimeMs) - n) <= 1)
    }
    if (!checks.length || checks.some((ok) => !ok)) {
      throw fileChangedToctouError('目标文件身份与预期不一致（FILE_CHANGED_TOCTOU）')
    }
  }

  return {
    dev: Number(lst.dev),
    ino: Number(lst.ino),
    size: Number(lst.size),
    mtimeMs: Number(lst.mtimeMs),
    realParent,
    realTarget,
  }
}

/**
 * 写入音频内嵌标签，兼容两种签名：
 * - writeMeta(filePath, ext, meta, options)
 * - writeMeta(filePath, meta, options)
 *
 * @param {string} filePath
 * @param {string|object} extOrMeta
 * @param {object} [metaOrOptions]
 * @param {{
 *   writeExternalLrc?: boolean,
 *   expectedIdentity?: { dev?: number, ino?: number, size?: number, mtimeMs?: number },
 *   allowedRoots?: string[],
 *   requireVerifiedWavRead?: boolean,
 *   rejectSymlink?: boolean,
 * }} [maybeOptions]
 */
export async function writeMeta(filePath, extOrMeta, metaOrOptions = {}, maybeOptions = {}) {
  let ext = ''
  let meta = {}
  let options = {}
  if (typeof extOrMeta === 'string') {
    ext = extOrMeta.trim().toLowerCase()
    meta = metaOrOptions || {}
    options = maybeOptions || {}
  } else {
    ext = path.extname(String(filePath || '')).toLowerCase()
    meta = extOrMeta || {}
    options = metaOrOptions || {}
  }
  if (!ext) ext = path.extname(String(filePath || '')).toLowerCase()
  if (ext && !ext.startsWith('.')) ext = `.${ext}`

  const hasGuard = Boolean(
    options.expectedIdentity !== undefined
    || options.allowedRoots !== undefined
    || options.rejectSymlink === true,
  )
  const runGuard = () => (hasGuard ? assertWriteTargetBinding(filePath, options) : null)

  // 写入前首检（非符号链接 / 允许根目录 / 预期文件身份），并锁定已核验真实目录与真实目标路径
  const initialBinding = runGuard()

  const guardedReplace = (targetPath, buffer) => atomicReplaceFile(targetPath, buffer, {
    beforeCommit: runGuard,
    strictAtomic: hasGuard,
    verifiedDir: initialBinding?.realParent,
    verifiedTarget: initialBinding?.realTarget,
    renameSyncImpl: options.renameSyncImpl,
  })

  if (ext === '.mp3') {
    await Promise.resolve(writeMp3Meta(filePath, meta, { atomicReplace: guardedReplace }))
  } else if (ext === '.flac') {
    await writeFlacMeta(filePath, meta, { atomicReplace: guardedReplace })
  } else if (ext === '.wav') {
    await writeWavMeta(filePath, meta, {
      decodePicInput,
      atomicReplaceFile: guardedReplace,
      requireVerifiedWavRead: options.requireVerifiedWavRead === true,
    })
  } else if (ext === '.ape') {
    await writeApeMeta(filePath, meta, { decodePicInput, atomicReplaceFile: guardedReplace })
  } else if (ext === '.dsf') {
    await writeDsfMeta(filePath, meta, { decodePicInput, atomicReplaceFile: guardedReplace })
  } else if (ext === '.dff') {
    await writeDffMeta(filePath, meta, { decodePicInput, atomicReplaceFile: guardedReplace })
  } else if (canWriteM4aExt(ext)) {
    await writeM4aMeta(filePath, meta, {
      decodePicInput,
      beforeCommit: runGuard,
      strictAtomic: hasGuard,
      verifiedDir: initialBinding?.realParent,
      verifiedTarget: initialBinding?.realTarget,
      renameSyncImpl: options.renameSyncImpl,
    })
  } else {
    throw new Error(`暂不支持 ${ext} 格式写入标签`)
  }
  // 各格式内嵌歌词可能被截断；同名 .lrc 作为可靠旁路（可关闭）
  if (options.writeExternalLrc !== false && meta?.lyric != null) {
    writeExternalLrc(filePath, meta.lyric, options)
  }
}

function decodePicInput(pic) {
  if (!pic) return null
  if (Buffer.isBuffer(pic)) return pic
  if (typeof pic === 'string') {
    const m = pic.match(/^data:[^;]+;base64,(.+)$/)
    if (m) return Buffer.from(m[1], 'base64')
    return Buffer.from(pic, 'base64')
  }
  return null
}

/** 重写前保留的既有 ID3 字段（避免 removeTags 后丢曲目号等） */
const MP3_PRESERVE_KEYS = [
  'title', 'artist', 'album', 'performerInfo', 'year', 'genre', 'comment',
  'trackNumber', 'partOfSet', 'composer', 'conductor', 'remixArtist',
  'originalArtist', 'publisher', 'contentGroup', 'bpm', 'length',
  'unsynchronisedLyrics', 'image',
]

function pickPreservedMp3Tags(prev = {}) {
  const out = {}
  if (!prev || typeof prev !== 'object') return out
  for (const key of MP3_PRESERVE_KEYS) {
    if (prev[key] == null || prev[key] === '') continue
    out[key] = prev[key]
  }
  if (out.comment != null) {
    const text = typeof out.comment === 'string' ? out.comment : (out.comment?.text || '')
    out.comment = { language: 'chi', text: String(text || '') }
  }
  if (out.unsynchronisedLyrics != null && typeof out.unsynchronisedLyrics === 'string') {
    out.unsynchronisedLyrics = { language: 'chi', text: out.unsynchronisedLyrics }
  }
  return out
}

function writeMp3Meta(filePath, meta, { atomicReplace = atomicReplaceFile } = {}) {
  // 先读旧标签再在内存整表重写后原子替换：避免原地 removeTags/write 竞争且支持提交点 TOCTOU 复核
  const rawBuf = fs.readFileSync(filePath)
  let prev = {}
  try { prev = NodeID3.read(rawBuf) || {} } catch { prev = {} }
  const tags = pickPreservedMp3Tags(prev)

  if (meta.title != null) tags.title = meta.title
  if (meta.artist != null) {
    // ID3v2.3 / node-id3：写展示串「A / B」（规范多值需 v2.4 NUL，库支持有限）
    tags.artist = normalizeArtistForWrite(meta.artist).display
  }
  if (meta.albumArtist != null) {
    // TPE2：专辑艺术家
    tags.performerInfo = normalizeArtistForWrite(meta.albumArtist).display
  }
  if (meta.album != null) tags.album = meta.album
  if (meta.year != null) tags.year = String(meta.year)
  if (meta.genre != null) tags.genre = meta.genre
  // node-id3：comment 必须带 language，否则 UTF-16 BOM 会占掉 language 字节，读写乱码
  if (meta.comment != null) tags.comment = { language: 'chi', text: String(meta.comment) }

  const picBuf = decodePicInput(meta.pic)
  if (picBuf) {
    tags.image = {
      mime: detectImageMime(picBuf),
      type: { id: 3, name: 'front cover' },
      description: 'Cover',
      imageBuffer: picBuf,
    }
  } else if (meta.clearPicture === true || meta.pic === '') {
    delete tags.image
  }

  if (meta.lyric != null) {
    tags.unsynchronisedLyrics = {
      language: 'chi',
      text: meta.lyric,
    }
  }

  const cleanBuf = NodeID3.removeTagsFromBuffer(rawBuf)
  const audioBody = Buffer.isBuffer(cleanBuf) ? cleanBuf : rawBuf
  const nextBuf = NodeID3.write(tags, audioBody)
  if (!Buffer.isBuffer(nextBuf)) {
    throw new Error(typeof nextBuf === 'object' ? JSON.stringify(nextBuf) : 'MP3 标签写入失败')
  }
  atomicReplace(filePath, nextBuf)
}

async function writeFlacMeta(filePath, meta, { atomicReplace = atomicReplaceFile } = {}) {
  const data = fs.readFileSync(filePath)
  if (data.slice(0, 4).toString() !== 'fLaC') throw new Error('不是有效的 FLAC 文件')

  const parsed = parseFlacBlocks(data)
  if (!parsed.audioData?.length) {
    throw new Error('FLAC 元数据解析失败（音频流为空），已取消写入以免损坏文件')
  }

  // 合并已有 Vorbis 注释：只更新本次提交的字段，避免丢掉曲目号等其它标签
  // 值可为 string | string[]（ARTIST 等多值）
  const tags = {}
  const oldComment = parsed.blocks.find((b) => b.type === 4)
  if (oldComment) Object.assign(tags, parseVorbisCommentBlock(oldComment.data))

  const applyField = (key, value) => {
    if (value === undefined) return
    const text = value == null ? '' : String(value)
    if (!text) delete tags[key]
    else tags[key] = text
  }
  applyField('TITLE', meta.title)
  if (meta.artist !== undefined) {
    const { artists } = normalizeArtistForWrite(meta.artist)
    if (!artists?.length) delete tags.ARTIST
    else tags.ARTIST = artists
  }
  if (meta.albumArtist !== undefined) {
    const { artists } = normalizeArtistForWrite(meta.albumArtist)
    if (!artists?.length) delete tags.ALBUMARTIST
    else tags.ALBUMARTIST = artists
  }
  applyField('ALBUM', meta.album)
  applyField('DATE', meta.year)
  applyField('GENRE', meta.genre)
  applyField('COMMENT', meta.comment)
  applyField('LYRICS', meta.lyric)

  const comments = vorbisTagsToComments(tags)
  let picEmbed = null
  const clearPic = meta.clearPicture === true || meta.pic === ''
  const rawPic = decodePicInput(meta.pic)
  if (rawPic) {
    // WebP 等转 JPEG，并写入真实宽高；宽高为 0 时 Chromium 无法 demux 原 FLAC
    picEmbed = await prepareFlacEmbedCover(rawPic)
    if (!picEmbed?.buffer?.length || !(picEmbed.width > 0 && picEmbed.height > 0)) {
      console.warn('[meta] skip FLAC cover embed: missing image dimensions (would break browser playback)')
      picEmbed = null
    }
  } else if (!clearPic) {
    // 顺带修复已有「宽高为 0」的封面（历史写入会导致浏览器原格式无法播放）
    const oldPicBlock = parsed.blocks.find((b) => b.type === 6 && b.data?.length > 32)
    const oldPic = oldPicBlock ? parseFlacPictureBlock(oldPicBlock.data) : null
    if (oldPic?.buffer?.length && !(oldPic.width > 0 && oldPic.height > 0)) {
      picEmbed = await prepareFlacEmbedCover(oldPic.buffer)
      if (!picEmbed?.buffer?.length || !(picEmbed.width > 0 && picEmbed.height > 0)) {
        console.warn('[meta] skip repairing FLAC cover: still missing image dimensions')
        picEmbed = null
      }
    }
  }

  if (comments.length === 0 && !picEmbed && !clearPic && !oldComment) {
    // 无任何变更
    return
  }

  const newFile = rebuildFlacBlocks(parsed, comments, picEmbed, { clearPic })
  atomicReplace(filePath, newFile)
}

/** Vorbis 注释：多值字段展开为多条 KEY=value */
function vorbisTagsToComments(tags) {
  const comments = []
  for (const [k, v] of Object.entries(tags)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        const text = item == null ? '' : String(item).trim()
        if (text) comments.push(`${k}=${text}`)
      }
    } else {
      const text = v == null ? '' : String(v)
      if (text) comments.push(`${k}=${text}`)
    }
  }
  return comments
}

/**
 * 先写临时文件再替换，避免写入中断导致音频损坏；支持提交点 beforeCommit 强复核。
 * - strictAtomic === true（受保护写入）：暂存与最终替换严格绑定同一已核验真实目录，
 *   renameSync 失败时直接 fail-closed 报错并清理临时文件，严禁回退 copyFileSync 原地覆盖（LH15-R1-P1-1）。
 */
function atomicReplaceFile(filePath, buffer, {
  beforeCommit,
  strictAtomic = false,
  verifiedDir = '',
  verifiedTarget = '',
  renameSyncImpl = fs.renameSync,
} = {}) {
  let targetDir = path.dirname(filePath)
  let commitTarget = filePath
  if (strictAtomic) {
    try {
      targetDir = verifiedDir || fs.realpathSync(path.dirname(filePath))
      commitTarget = verifiedTarget || path.join(targetDir, path.basename(filePath))
    } catch {
      throw pathForbiddenError('无法解析受保护写入目标真实目录')
    }
    if (path.dirname(commitTarget) !== targetDir) {
      throw fileChangedToctouError('目标文件真实目录与已核验目录不一致，已取消写入')
    }
  }
  const base = path.basename(commitTarget)
  const tmp = path.join(
    targetDir,
    `.${base}.lemon-tag-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  const doRename = typeof renameSyncImpl === 'function' ? renameSyncImpl : fs.renameSync
  try {
    fs.writeFileSync(tmp, buffer)
    const commitBinding = typeof beforeCommit === 'function' ? beforeCommit() : null
    if (strictAtomic && commitBinding) {
      if (commitBinding.realParent && commitBinding.realParent !== targetDir) {
        throw fileChangedToctouError('目标目录在提交前已变更，已取消写入')
      }
      if (commitBinding.realTarget && commitBinding.realTarget !== commitTarget) {
        throw fileChangedToctouError('目标文件真实路径在提交前已变更，已取消写入')
      }
    }
    if (strictAtomic) {
      try {
        doRename(tmp, commitTarget)
      } catch (renameErr) {
        throw atomicReplaceFailedError(
          `受保护写标原子替换失败（已禁止非原子回退）：${renameErr?.message || renameErr}`,
          renameErr,
        )
      }
      return
    }
    try {
      doRename(tmp, commitTarget)
    } catch {
      fs.copyFileSync(tmp, commitTarget)
      try { fs.unlinkSync(tmp) } catch {}
    }
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

function parseFlacBlocks(data) {
  const blocks = []
  let offset = 4
  let isLast = false

  while (!isLast && offset + 4 <= data.length) {
    const header = data[offset]
    isLast = (header & 0x80) !== 0
    const type = header & 0x7f
    const length = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]
    offset += 4
    if (length < 0 || offset + length > data.length) {
      throw new Error('FLAC 元数据块长度异常，已取消写入')
    }
    // 元数据块类型仅 0–6 为常用；异常类型且已越过合理头区域时停止，避免把音频当元数据
    if (type > 126) {
      throw new Error('FLAC 元数据损坏，已取消写入')
    }
    blocks.push({ type, data: data.slice(offset, offset + length) })
    offset += length
  }

  if (!blocks.length) throw new Error('FLAC 缺少元数据块')
  // STREAMINFO 必须存在
  if (!blocks.some((b) => b.type === 0)) {
    throw new Error('FLAC 缺少 STREAMINFO，已取消写入')
  }

  return { blocks, audioData: data.slice(offset) }
}

function buildVorbisCommentBlock(comments) {
  const vendor = Buffer.from('lx-music-nas')
  const parts = [Buffer.alloc(4), vendor, Buffer.alloc(4)]
  parts[0].writeUInt32LE(vendor.length)
  parts[2].writeUInt32LE(comments.length)

  for (const comment of comments) {
    const cb = Buffer.from(comment, 'utf-8')
    const cl = Buffer.alloc(4)
    cl.writeUInt32LE(cb.length)
    parts.push(cl, cb)
  }

  return { type: 4, data: Buffer.concat(parts) }
}

/**
 * 播放前修复 FLAC 内嵌封面：宽高为 0 / 空 MIME 会导致 Chromium demux 失败，只能转码才能播。
 * 就地改写文件；已检查过的路径按 mtime 跳过。
 * @param {string} filePath
 * @returns {Promise<{ repaired: boolean, reason?: string }>}
 */
const flacCoverRepairMemo = new Map()

/** 只读 FLAC 元数据头，避免播放前整文件进内存拖死首包 */
function readFlacMetadataPrefix(filePath, maxBytes = 1024 * 1024) {
  const st = fs.statSync(filePath)
  const fd = fs.openSync(filePath, 'r')
  try {
    const n = Math.min(st.size, Math.max(64 * 1024, maxBytes))
    const buf = Buffer.alloc(n)
    fs.readSync(fd, buf, 0, n, 0)
    return { buf, size: st.size, mtimeMs: st.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

/** 解析元数据块；若前缀不够完整返回 incomplete */
function parseFlacMetadataPrefix(data) {
  if (!data || data.length < 8 || data.slice(0, 4).toString() !== 'fLaC') {
    throw new Error('不是有效的 FLAC 文件')
  }
  const blocks = []
  let offset = 4
  let isLast = false
  while (!isLast && offset + 4 <= data.length) {
    const header = data[offset]
    isLast = (header & 0x80) !== 0
    const type = header & 0x7f
    const length = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]
    offset += 4
    if (length < 0 || offset + length > data.length) {
      return { blocks, incomplete: true, metaEnd: offset - 4 }
    }
    if (type > 126) throw new Error('FLAC 元数据损坏')
    blocks.push({ type, data: data.slice(offset, offset + length) })
    offset += length
  }
  if (!blocks.some((b) => b.type === 0)) throw new Error('FLAC 缺少 STREAMINFO')
  return { blocks, incomplete: !isLast, metaEnd: offset }
}

export async function ensureFlacCoverSafeForBrowser(filePath) {
  const abs = path.resolve(String(filePath || ''))
  if (!abs || path.extname(abs).toLowerCase() !== '.flac') {
    return { repaired: false, reason: 'not-flac' }
  }
  let st
  try {
    st = fs.statSync(abs)
  } catch {
    return { repaired: false, reason: 'missing' }
  }
  const memo = flacCoverRepairMemo.get(abs)
  if (memo && memo.mtimeMs === st.mtimeMs && memo.size === st.size) {
    return { repaired: false, reason: 'cached-ok' }
  }

  let head
  try {
    // 常见封面 <100KB；不够再扩到 4MB，仍远小于整轨读入
    head = readFlacMetadataPrefix(abs, 1024 * 1024)
    let meta = parseFlacMetadataPrefix(head.buf)
    if (meta.incomplete) {
      head = readFlacMetadataPrefix(abs, 4 * 1024 * 1024)
      meta = parseFlacMetadataPrefix(head.buf)
    }
    if (meta.incomplete) {
      // 元数据异常大：跳过以免拖死首包；下次标签写入仍会修
      flacCoverRepairMemo.set(abs, { mtimeMs: st.mtimeMs, size: st.size })
      return { repaired: false, reason: 'meta-too-large' }
    }

    const picBlocks = meta.blocks.filter((b) => b.type === 6 && b.data?.length > 16)
    if (!picBlocks.length) {
      flacCoverRepairMemo.set(abs, { mtimeMs: st.mtimeMs, size: st.size })
      return { repaired: false, reason: 'no-picture' }
    }

    let needRepair = false
    let firstPic = null
    for (const b of picBlocks) {
      const pic = parseFlacPictureBlock(b.data)
      if (!pic?.buffer?.length) {
        needRepair = true
        continue
      }
      if (!firstPic) firstPic = pic
      const mime = String(pic.mime || '').toLowerCase()
      if (!(pic.width > 0 && pic.height > 0) || !mime || mime === '-->' || /webp|avif/i.test(mime)) {
        needRepair = true
      }
    }
    if (!needRepair) {
      flacCoverRepairMemo.set(abs, { mtimeMs: st.mtimeMs, size: st.size })
      return { repaired: false, reason: 'already-ok' }
    }

    let picEmbed = null
    if (firstPic?.buffer?.length) {
      picEmbed = await prepareFlacEmbedCover(firstPic.buffer)
      if (!picEmbed?.buffer?.length || !(picEmbed.width > 0 && picEmbed.height > 0)) {
        picEmbed = null
      }
    }

    // 仅修复路径才读整文件重写
    const full = fs.readFileSync(abs)
    const parsed = parseFlacBlocks(full)
    const blocks = parsed.blocks.filter((b) => b.type !== 6)
    if (picEmbed) blocks.push(buildPictureBlock(picEmbed))
    const out = rebuildFlacFromBlocks(parsed, blocks)
    atomicReplaceFile(abs, out)
    const st2 = fs.statSync(abs)
    flacCoverRepairMemo.set(abs, { mtimeMs: st2.mtimeMs, size: st2.size })
    return { repaired: true, reason: picEmbed ? 'rewrote-picture' : 'stripped-picture' }
  } catch (e) {
    return { repaired: false, reason: e?.message || 'repair-failed' }
  }
}

/** 解析已有 FLAC PICTURE 块（用于修复宽高为 0 的历史封面） */
function parseFlacPictureBlock(block) {
  if (!Buffer.isBuffer(block) || block.length < 32) return null
  try {
    let off = 4 // skip picture type
    const mimeLen = block.readUInt32BE(off); off += 4
    if (mimeLen < 0 || off + mimeLen + 4 > block.length) return null
    const mime = block.slice(off, off + mimeLen).toString('ascii'); off += mimeLen
    const descLen = block.readUInt32BE(off); off += 4
    if (descLen < 0 || off + descLen + 20 > block.length) return null
    off += descLen
    const width = block.readUInt32BE(off); off += 4
    const height = block.readUInt32BE(off); off += 4
    const depth = block.readUInt32BE(off); off += 4
    off += 4 // colors
    const dataLen = block.readUInt32BE(off); off += 4
    if (dataLen <= 0 || off + dataLen > block.length) return null
    const buffer = block.slice(off, off + dataLen)
    return { mime: mime || detectImageMime(buffer), width, height, depth, buffer }
  } catch {
    return null
  }
}

/**
 * @param {Buffer|{ buffer: Buffer, mime?: string, width?: number, height?: number, depth?: number }} pic
 */
function buildPictureBlock(pic) {
  const picBuf = Buffer.isBuffer(pic)
    ? pic
    : (Buffer.isBuffer(pic?.buffer) ? pic.buffer : Buffer.from(pic?.buffer || []))
  const mimeStr = String(pic?.mime || detectImageMime(picBuf) || 'image/jpeg')
  const mime = Buffer.from(mimeStr)
  const desc = Buffer.from('')
  const width = Math.max(0, Number(pic?.width) || 0)
  const height = Math.max(0, Number(pic?.height) || 0)
  const depth = Math.max(1, Number(pic?.depth) || 24)

  const header = Buffer.alloc(32 + mime.length + desc.length)
  let off = 0
  header.writeUInt32BE(3, off); off += 4
  header.writeUInt32BE(mime.length, off); off += 4
  mime.copy(header, off); off += mime.length
  header.writeUInt32BE(desc.length, off); off += 4
  header.writeUInt32BE(width, off); off += 4
  header.writeUInt32BE(height, off); off += 4
  header.writeUInt32BE(depth, off); off += 4
  header.writeUInt32BE(0, off); off += 4
  header.writeUInt32BE(picBuf.length, off); off += 4

  return { type: 6, data: Buffer.concat([header, picBuf]) }
}

function rebuildFlacFromBlocks(parsed, blocks) {
  const parts = [Buffer.from('fLaC')]
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const isLast = i === blocks.length - 1
    const header = Buffer.alloc(4)
    header[0] = (isLast ? 0x80 : 0) | b.type
    header[1] = (b.data.length >> 16) & 0xff
    header[2] = (b.data.length >> 8) & 0xff
    header[3] = b.data.length & 0xff
    parts.push(header, b.data)
  }
  parts.push(parsed.audioData)
  return Buffer.concat(parts)
}

function rebuildFlacBlocks(parsed, comments, pic, { clearPic = false } = {}) {
  let { blocks } = parsed

  // 始终替换 Vorbis Comment；封面仅在明确更换/清除时才动，避免「只改标题却删掉封面」
  blocks = blocks.filter((b) => b.type !== 4)
  if (clearPic || pic) {
    blocks = blocks.filter((b) => b.type !== 6)
  }

  if (comments.length > 0) {
    blocks.push(buildVorbisCommentBlock(comments))
  }

  if (pic) {
    blocks.push(buildPictureBlock(pic))
  }

  return rebuildFlacFromBlocks(parsed, blocks)
}

function extractCommentText(comments) {
  if (!comments?.length) return ''
  const c = comments[0]
  if (typeof c === 'string') return normalizeTagText(c)
  return normalizeTagText(c?.text || '')
}

/** 修复 ID3 等标签 UTF-8 被误读为 Latin-1 的乱码（支持整段或夹杂片段） */
export function normalizeTagText(value) {
  if (value == null) return ''
  let s = String(value).trim()
  if (!s) return ''
  if (/[\u4e00-\u9fff]/.test(s) && !isLikelyTagMojibake(s)) return s
  if (/[ÃÂÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿÎÐÑ]/.test(s)) {
    try {
      const fixed = Buffer.from(s, 'latin1').toString('utf8').trim()
      if (fixed && !fixed.includes('\uFFFD') && /[\u4e00-\u9fff]/.test(fixed) && !isLikelyTagMojibake(fixed)) {
        return fixed
      }
    } catch {}
  }
  // 片段修复：前缀序号 + 乱码正文（如「02. Îòô.ûå」）
  const m = s.match(/^(\d{1,3}[\s._\-)]+)(.+)$/)
  if (m) {
    const rest = normalizeTagText(m[2])
    if (rest && rest !== m[2] && /[\u4e00-\u9fff]/.test(rest)) return `${m[1]}${rest}`.trim()
  }
  return s
}

function normalizeMetaFields(meta, { keepAlbumSameAsTitle = false } = {}) {
  const title = normalizeTagText(meta.title)
  let album = normalizeTagText(meta.album)
  const artist = joinArtists(normalizeTagText(meta.artist))
  const albumArtist = joinArtists(normalizeTagText(meta.albumArtist))
  const genre = normalizeTagText(meta.genre)
  const comment = normalizeTagText(meta.comment)
  // 仅在没有明确 ALBUM 标签、且专辑疑似由标题回填时清空
  if (!keepAlbumSameAsTitle && album && title && album === title) album = ''
  return {
    ...meta,
    title,
    artist,
    albumArtist,
    album,
    genre,
    comment,
  }
}

function formatFromPath(filePath, container = '') {
  const ext = (filePath || '').match(/\.([^.]+)$/)?.[1]
  if (ext) return ext.toUpperCase()
  const c = String(container || '').trim()
  return c ? c.toUpperCase() : ''
}

function extractLyricText(metadata, filePath) {
  const parts = []
  for (const item of metadata.common.lyrics || []) {
    if (typeof item === 'string') parts.push(item)
    else if (item?.text) parts.push(item.text)
    else if (Array.isArray(item?.syncText) && item.syncText.length) {
      parts.push(item.syncText.map(s => {
        if (typeof s === 'string') return s
        const text = s?.text || ''
        const time = Number(s?.time)
        if (!text || !Number.isFinite(time)) return text
        const total = Math.max(0, time)
        const min = Math.floor(total / 60)
        const sec = Math.floor(total % 60)
        const ms = Math.round((total % 1) * 1000)
        const stamp = ms
          ? `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0').slice(0, 2)}]`
          : `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}]`
        return `${stamp}${text}`
      }).join('\n'))
    }
  }
  let lyric = parts.join('\n').trim()

  if (!lyric && filePath.toLowerCase().endsWith('.mp3')) {
    try {
      const tags = NodeID3.read(filePath)
      const unsync = tags?.unsynchronisedLyrics
      if (typeof unsync === 'string') lyric = unsync
      else if (unsync?.text) lyric = unsync.text
      if (!lyric) {
        const sync = tags?.synchronisedLyrics
        const syncText = typeof sync === 'string' ? sync : sync?.text
        if (syncText) lyric = syncText
      }
    } catch {}
  }

  if (filePath.toLowerCase().endsWith('.flac')) {
    const native = readFlacNativeTags(filePath)
    lyric = pickBestLyricText(lyric, native?.lyric)
  }

  // 同名 .lrc 优先取更完整的一份（内嵌 USLT 常被截断）
  lyric = pickBestLyricText(lyric, readExternalLrc(filePath))

  return normalizeLyricText(lyric)
}

function syncsafeSize(buf, start) {
  return ((buf[start] & 0x7f) << 21)
    | ((buf[start + 1] & 0x7f) << 14)
    | ((buf[start + 2] & 0x7f) << 7)
    | (buf[start + 3] & 0x7f)
}

/** 一次扫描 MP3 ID3 标签，检测 APIC / USLT / SYLT 等帧，并尽量恢复 COMM 描述 */
function scanMp3Id3Frames(filePath) {
  const result = { hasApic: false, hasUslt: false, comment: '' }
  const fd = fs.openSync(filePath, 'r')
  try {
    const header = Buffer.alloc(10)
    if (fs.readSync(fd, header, 0, 10, 0) < 10) return result
    if (header.toString('ascii', 0, 3) !== 'ID3') return result
    const versionMajor = header[3]
    const tagSize = syncsafeSize(header, 6)
    const toRead = Math.min(tagSize, 2 * 1024 * 1024)
    const tagData = Buffer.alloc(toRead)
    const read = fs.readSync(fd, tagData, 0, toRead, 10)
    let offset = 0
    while (offset + 10 <= read) {
      const frameId = tagData.toString('ascii', offset, offset + 4)
      if (!/^[A-Z0-9]{4}$/.test(frameId)) break
      const frameSize = versionMajor === 4
        ? syncsafeSize(tagData, offset + 4)
        : tagData.readUInt32BE(offset + 4)
      if (frameId === 'APIC' && frameSize > 0) result.hasApic = true
      if ((frameId === 'USLT' || frameId === 'SYLT') && frameSize > 0) result.hasUslt = true
      if (frameId === 'COMM' && frameSize > 1 && !result.comment) {
        const body = tagData.subarray(offset + 10, offset + 10 + frameSize)
        result.comment = decodeId3CommentBody(body)
      }
      if (result.hasApic && result.hasUslt && result.comment) break
      const next = offset + 10 + frameSize
      if (frameSize <= 0 || next > read) break
      offset = next
    }
    return result
  } catch {
    return result
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 解析 ID3 COMM 帧正文。
 * node-id3 在缺少 language 时会写成：01 FF FE 00 00 FF FE <utf16 text>
 * （BOM 占掉 language），标准库读出会乱码；这里兼容两种布局。
 */
function decodeUtf16Buffer(buf, littleEndian) {
  if (!buf?.length) return ''
  if (littleEndian) return buf.toString('utf16le')
  const swapped = Buffer.alloc(buf.length - (buf.length % 2))
  for (let i = 0; i + 1 < swapped.length; i += 2) {
    swapped[i] = buf[i + 1]
    swapped[i + 1] = buf[i]
  }
  return swapped.toString('utf16le')
}

function decodeId3CommentBody(body) {
  if (!body?.length) return ''
  const enc = body[0]
  try {
    if (enc === 0 || enc === 3) {
      // ISO-8859-1 / UTF-8：language(3) + short\0 + text
      let p = 4
      while (p < body.length && body[p] !== 0) p += 1
      p += 1
      const text = enc === 3
        ? body.subarray(p).toString('utf8')
        : body.subarray(p).toString('latin1')
      return text.replace(/\0+$/g, '').trim()
    }
    if (enc === 1 || enc === 2) {
      // UTF-16：正常为 language(3) + short\0\0 + text
      // 异常（缺 language）：BOM 紧跟 encoding → 01 FF FE 00 00 [FF FE] text
      let p = 1
      const langLooksBom = body[1] === 0xff && body[2] === 0xfe
      const langLooksBeBom = body[1] === 0xfe && body[2] === 0xff
      if (!langLooksBom && !langLooksBeBom) p = 4
      // 跳过 short description（UTF-16 双字节空终止）
      if (body[p] === 0xff && body[p + 1] === 0xfe) p += 2
      else if (body[p] === 0xfe && body[p + 1] === 0xff) p += 2
      while (p + 1 < body.length && !(body[p] === 0 && body[p + 1] === 0)) p += 2
      p += 2
      if (p >= body.length) return ''
      let textBuf = body.subarray(p)
      let le = enc === 1
      if (textBuf[0] === 0xff && textBuf[1] === 0xfe) {
        le = true
        textBuf = textBuf.subarray(2)
      } else if (textBuf[0] === 0xfe && textBuf[1] === 0xff) {
        le = false
        textBuf = textBuf.subarray(2)
      }
      return decodeUtf16Buffer(textBuf, le).replace(/\0+$/g, '').trim()
    }
  } catch {}
  return ''
}

function isBrokenId3Language(lang) {
  const s = String(lang || '')
  if (!s) return true
  // 正常 language 为 3 位字母（eng/chi/...）；BOM 误入会变成 ÿþ 等
  return !/^[a-z]{3}$/i.test(s.slice(0, 3)) || /[ÿþ\u0000\ufeff]/.test(s)
}

function preferReadableComment(primary, recovered) {
  return preferReadableTag(primary, recovered)
}

/** 两路标签择优：优先可读中文 / 非乱码；并列时取 primary（应为 NodeID3） */
function preferReadableTag(primary, fallback) {
  const a = normalizeTagText(primary)
  const b = normalizeTagText(fallback)
  if (!b) return a
  if (!a) return b
  const aBad = isLikelyTagMojibake(a)
  const bBad = isLikelyTagMojibake(b)
  if (!aBad && bBad) return a
  if (aBad && !bBad) return b
  if (/[\u4e00-\u9fff]/.test(a) && !aBad) return a
  if (/[\u4e00-\u9fff]/.test(b) && !bBad) return b
  return a || b
}

/** 粗检：大量冷僻/符号混排的「假中文」乱码，或 UTF-8 被当成 Latin-1 */
function isLikelyCommentMojibake(text) {
  return isLikelyTagMojibake(text)
}

export function isLikelyTagMojibake(text) {
  const s = String(text || '')
  if (!s) return false
  // UTF-8 被当成 Latin-1 的典型字节痕迹（且几乎无汉字）
  if (/[ÃÂÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ]/.test(s)
    && !/[\u4e00-\u9fff]/.test(s)) {
    return true
  }
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  const weird = (s.match(/[\u0100-\u024f\u1100-\u11ff\u3040-\u30ff\ua000-\uffff∏⁑⧈]/g) || []).length
  // 正常中文几乎全是常用汉字；乱码里冷僻字/假名/符号占比高
  return weird > Math.max(3, cjk * 0.35)
}

/** @deprecated 使用 scanMp3Id3Frames */
function mp3HasPictureFrame(filePath) {
  return scanMp3Id3Frames(filePath).hasApic
}

/** 轻量检测 FLAC 是否含 PICTURE 元数据块 */
function flacHasPictureBlock(filePath) {
  try {
    const stat = fs.statSync(filePath)
    // 封面块可能在靠后的 metadata 中，探测窗口过小会漏检 → 标签列表误报「缺失」
    const readLen = Math.min(stat.size, 4 * 1024 * 1024)
    const data = Buffer.alloc(readLen)
    const fd = fs.openSync(filePath, 'r')
    try {
      fs.readSync(fd, data, 0, readLen, 0)
    } finally {
      fs.closeSync(fd)
    }
    if (data.slice(0, 4).toString() !== 'fLaC') return false
    const parsed = parseFlacBlocks(data)
    return parsed.blocks.some((b) => b.type === 6 && b.data.length > 0)
  } catch {
    return false
  }
}

/**
 * 同步检测是否含内嵌封面；返回 null 表示需走 music-metadata 回退
 * @returns {boolean | null}
 */
function hasEmbeddedPictureSync(filePath) {
  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  if (ext === '.mp3') return mp3HasPictureFrame(filePath)
  if (ext === '.flac') return flacHasPictureBlock(filePath)
  return null
}

async function hasEmbeddedPicture(filePath) {
  const quick = hasEmbeddedPictureSync(filePath)
  if (quick !== null) return quick
  const { parseFile } = await import('music-metadata')
  const metadata = await parseFile(filePath, { duration: false })
  return Boolean(metadata.common.picture?.[0]?.data?.length)
}

function hasExternalLrc(filePath) {
  const lrcPath = filePath.replace(/\.[^.]+$/, '.lrc')
  if (lrcPath === filePath) return false
  try {
    return fs.existsSync(lrcPath) && fs.statSync(lrcPath).size > 0
  } catch {
    return false
  }
}

function externalLrcPath(filePath) {
  const lrcPath = filePath.replace(/\.[^.]+$/, '.lrc')
  return lrcPath !== filePath ? lrcPath : ''
}

function readExternalLrc(filePath) {
  const lrcPath = externalLrcPath(filePath)
  if (!lrcPath) return ''
  try {
    if (!fs.existsSync(lrcPath)) return ''
    return normalizeLyricText(fs.readFileSync(lrcPath, 'utf-8'))
  } catch {
    return ''
  }
}

/** 写入同名 .lrc，避免 ID3 USLT 容量/编码截断导致歌词残缺 */
function writeExternalLrc(filePath, lyric, options = {}) {
  const lrcPath = externalLrcPath(filePath)
  if (!lrcPath) return
  const text = normalizeLyricText(lyric)
  if (!text) return
  const hasAllowedRoots = options?.allowedRoots !== undefined && options?.allowedRoots !== null
  const guarded = hasAllowedRoots || options?.rejectSymlink === true || options?.expectedIdentity !== undefined
  if (guarded) {
    let realParent = ''
    try {
      realParent = fs.realpathSync(path.dirname(lrcPath))
    } catch {
      throw pathForbiddenError('无法解析 .lrc 目录真实路径')
    }
    if (hasAllowedRoots) {
      const roots = resolveRealRoots(options.allowedRoots)
      if (!roots.length) throw pathForbiddenError('缺少有效的允许根目录配置')
      if (!roots.some((root) => isRealPathWithinRoot(realParent, root))) {
        throw pathForbiddenError('.lrc 目标目录超出允许根目录范围')
      }
    }
    const checkLrcTarget = () => {
      try {
        const lst = fs.lstatSync(lrcPath)
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw pathForbiddenError('拒绝写入符号链接 .lrc 文件')
        }
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e
      }
      const curParent = fs.realpathSync(path.dirname(lrcPath))
      if (curParent !== realParent) {
        throw fileChangedToctouError('.lrc 目标目录在写入前已变更')
      }
      return { realParent: curParent, realTarget: path.join(curParent, path.basename(lrcPath)) }
    }
    checkLrcTarget()
    atomicReplaceFile(lrcPath, Buffer.from(`${text}\n`, 'utf-8'), {
      beforeCommit: checkLrcTarget,
      strictAtomic: true,
      verifiedDir: realParent,
      verifiedTarget: path.join(realParent, path.basename(lrcPath)),
      renameSyncImpl: options?.renameSyncImpl,
    })
    return
  }
  fs.writeFileSync(lrcPath, `${text}\n`, 'utf-8')
}

function parseVorbisCommentBlock(blockData) {
  const tags = {}
  if (!blockData?.length || blockData.length < 8) return tags
  /** 可重复出现的字段 → 读成数组 */
  const MULTI = new Set(['ARTIST', 'ALBUMARTIST', 'PERFORMER', 'GENRE'])
  try {
    let offset = 0
    const vendorLen = blockData.readUInt32LE(offset)
    offset += 4 + vendorLen
    if (offset + 4 > blockData.length) return tags
    const count = blockData.readUInt32LE(offset)
    offset += 4
    for (let i = 0; i < count && offset + 4 <= blockData.length; i++) {
      const len = blockData.readUInt32LE(offset)
      offset += 4
      if (len <= 0 || offset + len > blockData.length) break
      const raw = blockData.toString('utf-8', offset, offset + len)
      offset += len
      const eq = raw.indexOf('=')
      if (eq <= 0) continue
      const key = raw.slice(0, eq).toUpperCase()
      const val = raw.slice(eq + 1).trim()
      if (!val) continue
      if (MULTI.has(key)) {
        if (!tags[key]) tags[key] = [val]
        else if (Array.isArray(tags[key])) tags[key].push(val)
        else tags[key] = [tags[key], val]
      } else if (!tags[key]) {
        tags[key] = val
      }
    }
  } catch {}
  return tags
}

function vorbisArtistDisplay(tags) {
  const raw = tags?.ARTIST
  if (Array.isArray(raw)) return joinArtists(raw)
  return joinArtists(raw || '')
}

function vorbisAlbumArtistDisplay(tags) {
  const raw = tags?.ALBUMARTIST || tags?.['ALBUM ARTIST']
  if (Array.isArray(raw)) return joinArtists(raw)
  return joinArtists(raw || '')
}

function readFlacNativeTags(filePath) {
  try {
    const stat = fs.statSync(filePath)
    const readLen = Math.min(stat.size, 1024 * 1024)
    const data = Buffer.alloc(readLen)
    const fd = fs.openSync(filePath, 'r')
    try {
      fs.readSync(fd, data, 0, readLen, 0)
    } finally {
      fs.closeSync(fd)
    }
    if (data.slice(0, 4).toString() !== 'fLaC') return null
    const parsed = parseFlacBlocks(data)
    const commentBlock = parsed.blocks.find(b => b.type === 4)
    const tags = commentBlock ? parseVorbisCommentBlock(commentBlock.data) : {}
    const lyricKeyOrder = ['SYNCEDLYRICS', 'LYRICS', 'LYRIC', 'LRC', 'UNSYNCEDLYRICS', 'DESCRIPTION']
    const rawLyric = lyricKeyOrder.map(k => {
      const v = tags[k]
      return Array.isArray(v) ? v[0] : v
    }).find(Boolean) || ''
    const lyric = normalizeLyricText(rawLyric)
    return {
      title: normalizeTagText(Array.isArray(tags.TITLE) ? tags.TITLE[0] : tags.TITLE),
      artist: normalizeTagText(vorbisArtistDisplay(tags)),
      albumArtist: normalizeTagText(vorbisAlbumArtistDisplay(tags)),
      album: normalizeTagText(Array.isArray(tags.ALBUM) ? tags.ALBUM[0] : tags.ALBUM),
      year: normalizeTagText(Array.isArray(tags.DATE) ? tags.DATE[0] : (tags.DATE || tags.YEAR)),
      genre: normalizeTagText(Array.isArray(tags.GENRE) ? joinArtists(tags.GENRE) : tags.GENRE),
      comment: normalizeTagText(Array.isArray(tags.COMMENT) ? tags.COMMENT[0] : (tags.COMMENT || tags.DESCRIPTION)),
      lyric,
      hasPicture: parsed.blocks.some(b => b.type === 6 && b.data.length > 0),
      hasLyrics: Boolean(lyric) || hasExternalLrc(filePath),
    }
  } catch {
    return null
  }
}

function readMp3NativeTags(filePath) {
  try {
    const tags = NodeID3.read(filePath)
    if (!tags || typeof tags !== 'object') return null
    const unsync = tags.unsynchronisedLyrics
    const lyricText = typeof unsync === 'string' ? unsync : (unsync?.text || '')
    const syncLyric = tags.synchronisedLyrics
    const syncText = typeof syncLyric === 'string' ? syncLyric : (syncLyric?.text || '')
    const lyric = (lyricText || syncText || '').trim()
    const frames = scanMp3Id3Frames(filePath)
    const hasPicture = Boolean(tags.image?.imageBuffer?.length) || frames.hasApic
    const hasLyrics = Boolean(lyric) || frames.hasUslt || hasExternalLrc(filePath)
    let comment = normalizeTagText(tags.comment?.text || tags.comment)
    // 缺 language 写入的 COMM：node-id3 / music-metadata 都会读乱；从原始帧恢复
    if (frames.comment) {
      if (isBrokenId3Language(tags.comment?.language) || !comment || isLikelyCommentMojibake(comment)) {
        // language 异常时以原始帧为准（库读出的 text 几乎总是错的）
        comment = isBrokenId3Language(tags.comment?.language)
          ? frames.comment
          : preferReadableComment(comment, frames.comment)
      }
    }
    comment = normalizeTagText(comment)
    return {
      title: normalizeTagText(tags.title),
      artist: normalizeTagText(joinArtists(tags.artist)),
      albumArtist: normalizeTagText(joinArtists(tags.performerInfo)),
      album: normalizeTagText(tags.album),
      year: tags.year != null ? String(tags.year) : '',
      genre: normalizeTagText(tags.genre),
      comment,
      lyric,
      hasPicture,
      hasLyrics,
    }
  } catch {
    return null
  }
}

function mergeNativeMeta(base, native, { lite = false } = {}) {
  if (!native) return base
  // MP3 重复帧时：NodeID3 取第一帧（整理后写入的正确值），music-metadata 取最后一帧（残留乱码）。
  // 文本字段必须以 native(NodeID3) 优先，否则库缓存/列表会显示乱码或「整理后没变化」。
  const lyric = lite
    ? (base.lyric || '')
    : preferReadableTag(native.lyric, base.lyric)
  return {
    ...base,
    title: preferReadableTag(native.title, base.title),
    artist: preferReadableTag(native.artist, base.artist),
    albumArtist: preferReadableTag(native.albumArtist, base.albumArtist),
    album: preferReadableTag(native.album, base.album),
    year: native.year || base.year || '',
    genre: preferReadableTag(native.genre, base.genre),
    comment: preferReadableComment(native.comment, base.comment),
    lyric,
    hasPicture: Boolean(base.hasPicture || native.hasPicture),
    hasLyrics: Boolean(base.hasLyrics || native.hasLyrics || (!lite && lyric)),
  }
}

function probeLyricText(filePath, metadata) {
  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  let lyric = ''
  if (metadata) lyric = extractLyricText(metadata, filePath)
  if (!lyric && ext === '.mp3') {
    try {
      const tags = NodeID3.read(filePath)
      const unsync = tags?.unsynchronisedLyrics
      const text = typeof unsync === 'string' ? unsync : (unsync?.text || '')
      if (text?.trim()) lyric = normalizeLyricText(text)
    } catch {}
  }
  if (ext === '.flac') {
    const native = readFlacNativeTags(filePath)
    lyric = pickBestLyricText(lyric, native?.lyric)
  }
  return lyric
}

async function resolveEmbeddedAssets(base, filePath, metadata, { lite = false } = {}) {
  if (lite) {
    if (!base.hasPicture) {
      try { base.hasPicture = await hasEmbeddedPicture(filePath) } catch {}
    }
    if (!base.hasLyrics) {
      if (metadata) {
        const flags = detectEmbeddedFlagsLite(metadata, filePath)
        base.hasLyrics = flags.hasLyrics
      }
      if (!base.hasLyrics) base.hasLyrics = hasExternalLrc(filePath)
    }
    base.lyric = ''
    base.pictureBase64 = ''
    base.pictureMime = ''
    return
  }

  const lyricText = base.lyric?.trim() || probeLyricText(filePath, metadata)
  base.hasLyrics = Boolean(base.hasLyrics || lyricText || hasExternalLrc(filePath))
  if (!lite && lyricText) base.lyric = lyricText

  if (!base.hasPicture) {
    try { base.hasPicture = await hasEmbeddedPicture(filePath) } catch {}
  }
  if (!base.hasPicture || (!lite && !base.pictureBase64)) {
    try {
      const cover = await readEmbeddedCover(filePath)
      if (cover?.buffer?.length) {
        base.hasPicture = true
        if (!lite) {
          base.pictureMime = cover.mime
          base.pictureBase64 = `data:${cover.mime};base64,${cover.buffer.toString('base64')}`
        }
      }
    } catch {}
  }
}

function readNativeTags(filePath) {
  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  if (ext === '.mp3') return readMp3NativeTags(filePath)
  if (ext === '.flac') return readFlacNativeTags(filePath)
  return null
}

async function parseFileWithRetry(filePath, options = {}, retries = 2) {
  const { parseFile } = await import('music-metadata')
  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await parseFile(filePath, options)
    } catch (e) {
      lastErr = e
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)))
      }
    }
  }
  throw lastErr
}

function readFdExactAsync(fd, uint8Array, offset, length, position) {
  return new Promise((resolve, reject) => {
    let totalRead = 0
    const step = () => {
      if (totalRead >= length) {
        resolve({ bytesRead: totalRead, buffer: uint8Array })
        return
      }
      fs.read(fd, uint8Array, offset + totalRead, length - totalRead, position + totalRead, (err, bytesRead) => {
        if (err) {
          reject(err)
          return
        }
        if (bytesRead <= 0) {
          resolve({ bytesRead: totalRead, buffer: uint8Array })
          return
        }
        totalRead += bytesRead
        if (totalRead >= length) {
          resolve({ bytesRead: totalRead, buffer: uint8Array })
        } else {
          step()
        }
      })
    }
    step()
  })
}

/**
 * 基于已打开 fd 构造只读 Readable 流（LH15-R3-P2-1）：
 * - 通过显式 position 参数的 fs.read() 读取字节，绝不修改偏移且绝不关闭调用方 fd；
 * - 即使提前 stream.destroy() 也不会触发 fs.close(fd)，并等待在途 fs.read 收尾防 close 竞态。
 */
function createNonClosingFdReadStream(fd, { start = 0, chunkSize = 64 * 1024 } = {}) {
  let position = Number.isSafeInteger(start) && start >= 0 ? start : 0
  let reading = false
  let closed = false
  let pendingDestroy = null

  const flushDestroy = () => {
    if (!reading && pendingDestroy) {
      const { err, cb } = pendingDestroy
      pendingDestroy = null
      cb(err)
    }
  }

  return new Readable({
    highWaterMark: chunkSize,
    read(size) {
      if (closed || reading) return
      reading = true
      const toRead = Math.max(1, Math.min(Number(size) || chunkSize, chunkSize))
      const buf = Buffer.allocUnsafe(toRead)
      fs.read(fd, buf, 0, toRead, position, (err, bytesRead) => {
        reading = false
        if (closed) {
          flushDestroy()
          return
        }
        if (err) {
          this.destroy(err)
          return
        }
        if (bytesRead <= 0) {
          this.push(null)
          return
        }
        position += bytesRead
        this.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
      })
    },
    destroy(err, cb) {
      closed = true
      if (reading) {
        pendingDestroy = { err, cb }
      } else {
        cb(err)
      }
    },
  })
}

async function parseFromFdOnce(fd, filePath, options = {}, { size, forceStreamFallback = false } = {}) {
  const fileInfo = {
    path: String(filePath || ''),
    ...(Number.isFinite(Number(size)) && Number(size) >= 0 ? { size: Number(size) } : {}),
  }
  const mm = await import('music-metadata')
  let FileTokenizer = null
  if (!forceStreamFallback) {
    try {
      const strtok = await import('strtok3')
      FileTokenizer = strtok.FileTokenizer || null
    } catch {
      FileTokenizer = null
    }
  }

  // 优先基于已打开 fd 构造支持随机访问的只读 Tokenizer（不关闭调用方 fd，全程零按路径重开）
  if (!forceStreamFallback && typeof FileTokenizer === 'function' && typeof mm.parseFromTokenizer === 'function') {
    const nonClosingFdHandle = {
      read(uint8Array, offset, length, position) {
        return readFdExactAsync(fd, uint8Array, offset, length, position)
      },
      close() {
        return Promise.resolve()
      },
    }
    const tokenizer = new FileTokenizer(nonClosingFdHandle, { fileInfo })
    try {
      return await mm.parseFromTokenizer(tokenizer, options)
    } finally {
      try { await tokenizer.close() } catch {}
    }
  }

  // 兜底：基于同一 fd 构造绝不关闭调用方 fd 的自定义只读 Readable 流交由 parseStream（仍绝不按路径重开）
  const stream = createNonClosingFdReadStream(fd, { start: 0 })
  try {
    return await mm.parseStream(stream, fileInfo, options)
  } finally {
    await new Promise((resolve) => {
      if (stream.closed) {
        resolve()
        return
      }
      stream.on('error', () => {})
      stream.once('close', resolve)
      try {
        stream.destroy()
      } catch {
        resolve()
      }
    })
  }
}

async function parseFromFdWithRetry(fd, filePath, options = {}, { size, retries = 2, forceStreamFallback = false } = {}) {
  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await parseFromFdOnce(fd, filePath, options, { size, forceStreamFallback })
    } catch (e) {
      lastErr = e
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
      }
    }
  }
  throw lastErr
}

/**
 * 基于已打开的只读文件句柄 fd 探测音频编码、采样率、位深、码率与时长（LH15-R2-P1-2 / LH15-R3-P2-1）：
 * - 全程仅读取调用方提供的 fd 字节，绝不按 filePath 重新打开文件，也不读取 .lrc / 封面 / 原生文本标签；
 * - filePath 仅用作扩展名提示与 format 兜底名称；
 * - 对 WAV 复用同一 fd 执行严格结构校验，防止截断/损坏 WAV 误报 probeOk: true；
 * - 无论走 FileTokenizer 还是流式回退分支，均绝不关闭调用方持有的 fd。
 */
export async function probeAudioFormatFromFd(fd, filePath = '', { size, forceStreamFallback = false } = {}) {
  const safePath = String(filePath || '')
  const ext = safePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  let effectiveSize = Number(size)
  if (!Number.isFinite(effectiveSize) || effectiveSize < 0) {
    effectiveSize = Number(fs.fstatSync(fd).size) || 0
  }

  const base = {
    duration: 0,
    bitrate: 0,
    sampleRate: 0,
    bitsPerSample: 0,
    format: formatFromPath(safePath, ''),
    codec: '',
    container: '',
    lossless: null,
    probeOk: false,
  }

  let metadata = null
  try {
    metadata = await parseFromFdWithRetry(fd, safePath, {
      skipCovers: true,
      duration: true,
    }, { size: effectiveSize, forceStreamFallback })
    if (metadata?.format) {
      base.duration = Number(metadata.format.duration) || 0
      base.bitrate = Number(metadata.format.bitrate) || 0
      base.sampleRate = Number(metadata.format.sampleRate) || 0
      base.bitsPerSample = Number(metadata.format.bitsPerSample) || 0
      base.format = formatFromPath(safePath, metadata.format.container)
      base.codec = String(metadata.format.codec || '').trim()
      base.container = String(metadata.format.container || '').trim()
      base.lossless = typeof metadata.format.lossless === 'boolean' ? metadata.format.lossless : null
      base.probeOk = Boolean(
        metadata.format.codec
        || metadata.format.container
        || Number(metadata.format.sampleRate) > 0
        || Number(metadata.format.bitrate) > 0,
      )
    }
  } catch {
    // 探测失败时保持 probeOk: false
  }

  if (ext === '.wav') {
    const wavCheck = validateWavStructure({ fd })
    if (!wavCheck.ok || !metadata || (Number(base.sampleRate) <= 0 && Number(base.bitrate) <= 0 && !base.codec)) {
      base.probeOk = false
    }
  }

  return base
}

function buildMetaFromParsed(metadata, filePath, { includeContent = false } = {}) {
  const lyric = includeContent ? extractLyricText(metadata, filePath) : ''
  const { pictureBase64, pictureMime } = includeContent ? extractPicture(metadata) : { pictureBase64: '', pictureMime: '' }
  const pic = metadata.common.picture?.[0]
  const flags = detectEmbeddedFlagsLite(metadata, filePath)
  let hasPicture = flags.hasPicture
  if (!hasPicture && includeContent) hasPicture = Boolean(pic?.data?.length)

  return {
    title: metadata.common.title || '',
    artist: joinArtists(
      (metadata.common.artists?.length ? metadata.common.artists : null)
        || metadata.common.artist
        || '',
    ),
    albumArtist: joinArtists(
      (metadata.common.albumartists?.length ? metadata.common.albumartists : null)
        || metadata.common.albumartist
        || '',
    ),
    album: metadata.common.album || '',
    year: metadata.common.year || '',
    genre: metadata.common.genre?.[0] || '',
    comment: extractCommentText(metadata.common.comment),
    track: metadata.common.track?.no || '',
    duration: metadata.format.duration || 0,
    bitrate: metadata.format.bitrate || 0,
    sampleRate: metadata.format.sampleRate || 0,
    bitsPerSample: metadata.format.bitsPerSample || 0,
    format: formatFromPath(filePath, metadata.format.container),
    codec: String(metadata.format.codec || '').trim(),
    container: String(metadata.format.container || '').trim(),
    lossless: typeof metadata.format.lossless === 'boolean' ? metadata.format.lossless : null,
    probeOk: Boolean(
      metadata.format.codec
      || metadata.format.container
      || Number(metadata.format.sampleRate) > 0
      || Number(metadata.format.bitrate) > 0,
    ),
    hasPicture,
    hasLyrics: includeContent ? Boolean(lyric) : flags.hasLyrics,
    lyric,
    pictureBase64,
    pictureMime,
  }
}

function buildEmptyMeta(filePath) {
  return {
    title: '',
    artist: '',
    albumArtist: '',
    album: '',
    year: '',
    genre: '',
    comment: '',
    track: '',
    duration: 0,
    bitrate: 0,
    sampleRate: 0,
    bitsPerSample: 0,
    format: formatFromPath(filePath, ''),
    codec: '',
    container: '',
    lossless: null,
    probeOk: false,
    hasPicture: false,
    hasLyrics: false,
    lyric: '',
    pictureBase64: '',
    pictureMime: '',
  }
}

async function readMetaCore(filePath, { lite = false } = {}) {
  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  let base = buildEmptyMeta(filePath)
  let metadata = null
  let native = null

  try {
    metadata = await parseFileWithRetry(filePath, {
      skipCovers: lite,
      duration: true,
    })
    base = buildMetaFromParsed(metadata, filePath, { includeContent: !lite })
  } catch {
    // music-metadata 失败时走原生解析回退
  }

  if (ext === '.mp3' || ext === '.flac') {
    native = readNativeTags(filePath)
    base = mergeNativeMeta(base, native, { lite })
  } else if (ext === '.wav') {
    // LS-R1-P2-4：WAV 读取/结构校验失败时稳定返回 probeOk: false（避免仅凭 container='WAVE' 误报可读）
    const wavCheck = validateWavStructure(filePath)
    if (!wavCheck.ok || !metadata || (Number(base.sampleRate) <= 0 && Number(base.bitrate) <= 0 && !base.codec)) {
      base.probeOk = false
    }
  }

  await resolveEmbeddedAssets(base, filePath, metadata, { lite })

  const keepAlbumSameAsTitle = Boolean(native?.album) || Boolean(metadata?.common?.album)
  const result = normalizeMetaFields(base, { keepAlbumSameAsTitle })
  if (lite) {
    result.lyric = ''
    result.pictureBase64 = ''
    result.pictureMime = ''
  }
  return result
}

function detectEmbeddedFlagsLite(metadata, filePath) {
  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  let hasPicture = Boolean(metadata.common.picture?.length)
  let hasLyrics = Boolean(metadata.common.lyrics?.length)

  if (ext === '.mp3') {
    const frames = scanMp3Id3Frames(filePath)
    hasPicture = hasPicture || frames.hasApic
    hasLyrics = hasLyrics || frames.hasUslt
    const native = readMp3NativeTags(filePath)
    if (native) {
      hasPicture = hasPicture || native.hasPicture
      hasLyrics = hasLyrics || native.hasLyrics
    }
  } else if (ext === '.flac') {
    hasPicture = hasPicture || flacHasPictureBlock(filePath)
    const native = readFlacNativeTags(filePath)
    if (native) {
      hasPicture = hasPicture || native.hasPicture
      hasLyrics = hasLyrics || native.hasLyrics
    }
  }

  if (!hasLyrics) hasLyrics = hasExternalLrc(filePath)
  return { hasPicture, hasLyrics }
}

function extractPicture(metadata) {
  const pic = metadata.common.picture?.[0]
  if (!pic?.data?.length) return { pictureBase64: '', pictureMime: '' }
  const picBuffer = Buffer.isBuffer(pic.data) ? pic.data : Buffer.from(pic.data)
  const pictureMime = pic.format || detectImageMime(picBuffer)
  return {
    pictureMime,
    pictureBase64: `data:${pictureMime};base64,${picBuffer.toString('base64')}`,
    buffer: picBuffer,
  }
}

/** 读取内嵌封面（用于 /api/tag/cover） */
export async function readEmbeddedCover(filePath) {
  try {
    const { parseFile } = await import('music-metadata')
    const metadata = await parseFileWithRetry(filePath, { duration: false })
    const extracted = extractPicture(metadata)
    if (extracted.buffer?.length) {
      return {
        buffer: extracted.buffer,
        mime: extracted.pictureMime || 'image/jpeg',
      }
    }
  } catch {}

  const ext = filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
  if (ext === '.mp3') {
    try {
      const tags = NodeID3.read(filePath)
      const buf = tags?.image?.imageBuffer
      if (buf?.length) {
        const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
        return { buffer, mime: detectImageMime(buffer) }
      }
    } catch {}
  }

  if (ext === '.flac') {
    try {
      const stat = fs.statSync(filePath)
      const readLen = Math.min(stat.size, 1024 * 1024)
      const data = Buffer.alloc(readLen)
      const fd = fs.openSync(filePath, 'r')
      try { fs.readSync(fd, data, 0, readLen, 0) } finally { fs.closeSync(fd) }
      const parsed = parseFlacBlocks(data)
      const picBlock = parsed.blocks.find(b => b.type === 6 && b.data.length > 32)
      if (picBlock) {
        const block = picBlock.data
        let off = 4
        const mimeLen = block.readUInt32BE(off); off += 4 + mimeLen
        const descLen = block.readUInt32BE(off); off += 4 + descLen
        off += 16
        if (off + 4 <= block.length) {
          const picLen = block.readUInt32BE(off); off += 4
          if (picLen > 0 && off + picLen <= block.length) {
            const buffer = block.slice(off, off + picLen)
            if (buffer.length) return { buffer, mime: detectImageMime(buffer) }
          }
        }
      }
    } catch {}
  }

  return null
}

/** 列表视图用的轻量读取：跳过封面/歌词内容，但会检测是否含内嵌封面与歌词 */
export async function readMetaLite(filePath) {
  return readMetaCore(filePath, { lite: true })
}

export async function readMeta(filePath) {
  return readMetaCore(filePath, { lite: false })
}

export async function batchWriteMeta(files) {
  const results = []
  for (const f of files) {
    try {
      const ext = f.filePath.match(/\.[^.]+$/)?.[0]?.toLowerCase() || ''
      await writeMeta(f.filePath, ext, f.meta)
      results.push({ filePath: f.filePath, ok: true })
    } catch (e) {
      results.push({ filePath: f.filePath, ok: false, error: e.message })
    }
  }
  return results
}
