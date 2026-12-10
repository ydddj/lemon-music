import fs from 'fs'
import path from 'path'
import { probeAudioFormatFromFd } from '../meta.js'
import { QUALITY_LADDER, qualityLabel, qualityRank } from './downloadQuality.js'
import { resolveDownloadGroupDir } from './downloadPath.js'
import { getDownloadSavePath, getUserAccessibleRoots } from './filePaths.js'
import { findIndexedExistingForDownload, normalizeAudioFileBaseKey } from './libraryCache.js'
import { parseFilename } from './filenameParse.js'
import { isSameSongForLibraryMatch } from './sameSong.js'

export const EXIST_AUDIO_EXTS = ['.mp3', '.flac', '.wav', '.ape', '.ogg', '.m4a', '.aac', '.wma', '.opus', '.dsf', '.dff']

/**
 * 同名文件策略：ask=询问 / skip=自动跳过 / overwrite=下载并并存（不删已有，同扩展名另存）
 * 兼容旧设置 download.skipExistFile
 */
export function resolveExistFileMode(settings = {}) {
  const mode = String(settings['download.existFileMode'] || '').trim()
  if (mode === 'ask' || mode === 'skip' || mode === 'overwrite') return mode
  if (settings['download.skipExistFile'] === 'false') return 'overwrite'
  // 旧默认「跳过」升级为「询问」，避免静默跳过且看不到本地音质
  return 'ask'
}

export function resolveTaskBaseName(task, settings = {}) {
  const template = settings['download.fileName'] || '{name} - {singer}'
  let albumArtist = ''
  try {
    const meta = typeof task?.meta === 'string' ? JSON.parse(task.meta || '{}') : (task?.meta || {})
    albumArtist = String(meta.albumArtist || '').trim()
  } catch { /* ignore */ }
  const singer = String(task?.singer || albumArtist || '').trim()
  return sanitizeFileBase(template
    .replace(/\{name\}/g, task.name || 'Unknown')
    .replace(/\{singer\}/g, singer || 'Unknown')
    .replace(/\{album\}/g, task.album || ''))
}

function sanitizeFileBase(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'untitled'
}

function hasKnownAudioExt(name = '') {
  const ext = path.extname(String(name || '')).toLowerCase()
  return Boolean(ext && EXIST_AUDIO_EXTS.includes(ext))
}

function normalizeAudioBaseInput(name = '') {
  const raw = String(name || '').trim()
  if (!raw) return ''
  // 无已知音频后缀时补虚拟后缀，避免 `01. 歌手 - 歌名` / `Mr. Lonely - Akon` 被 path.extname 误截断
  return normalizeAudioFileBaseKey(hasKnownAudioExt(raw) ? raw : `${raw}.flac`)
}

/**
 * 是否视为同一首歌的主文件名（忽略网盘/系统同名副本后缀）
 * 例：歌名、歌名(1)、歌名 (1)、歌名（1）
 */
export function isSameAudioBaseName(entryBase, canonicalBase) {
  const entry = normalizeAudioBaseInput(entryBase)
  const canonical = normalizeAudioBaseInput(canonicalBase)
  if (!entry || !canonical) return false
  if (entry === canonical) return true
  // 歌名-歌手 vs 歌手-歌名
  const flip = (s) => {
    const parts = s.split(/\s*[-–—_]\s*/)
    if (parts.length < 2) return ''
    return `${parts.slice(1).join(' - ')} - ${parts[0]}`
  }
  if (flip(entry) === canonical || flip(canonical) === entry) return true
  return false
}

export function entryMatchesDownloadTask(nameOnly, task, baseName) {
  const rawName = String(nameOnly || '').trim()
  if (!rawName) return false
  if (baseName && isSameAudioBaseName(rawName, baseName)) return true
  const title = String(task?.name || '').trim()
  const artist = String(task?.singer || task?.albumArtist || '').trim()
  if (!title || !artist) return false
  const parsed = parseFilename(`${rawName}.flac`)
  const probe = { name: title, singer: artist }
  if (parsed?.title && parsed?.artist && isSameSongForLibraryMatch(
    probe,
    { name: parsed.title, singer: parsed.artist },
  )) return true
  if (parsed?.swapped?.title && parsed?.swapped?.artist && isSameSongForLibraryMatch(
    probe,
    { name: parsed.swapped.title, singer: parsed.swapped.artist },
  )) return true
  return false
}

/**
 * 查找本地已有「同一首歌」的音频。
 * 1) 读 library_index（全库+下载，不整盘扫）：多文件名候选 + 歌名/歌手身份
 * 2) 兜底扫本次目标分组目录一层（尚未入库的文件）
 */
export function findExistingSameNameFiles(task, settings = {}) {
  const baseName = resolveTaskBaseName(task, settings)
  if (!baseName && !String(task?.name || '').trim()) return []

  const found = []
  const seen = new Set()
  const pushIfFile = (fullPath) => {
    if (!fullPath || seen.has(fullPath)) return
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        seen.add(fullPath)
        found.push(fullPath)
      }
    } catch {}
  }

  // 1) 索引：覆盖多级专辑目录中的 `06. 歌手 - 歌名` 等命名
  try {
    const userId = task?.user_id || null
    const roots = getUserAccessibleRoots(userId)
    for (const fp of findIndexedExistingForDownload(task, { baseName, userId, roots })) {
      pushIfFile(fp)
    }
  } catch { /* 索引不可用时仍走目录兜底 */ }

  // 2) 分组目录一层兜底
  const savePath = settings.__savePath || getDownloadSavePath(task?.user_id || null)
  const groupDir = resolveDownloadGroupDir(savePath, settings, task)
  if (groupDir && fs.existsSync(groupDir)) {
    for (const ext of EXIST_AUDIO_EXTS) {
      pushIfFile(path.join(groupDir, baseName + ext))
    }
    let entries = []
    try {
      entries = fs.readdirSync(groupDir)
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (entry.endsWith('.part') || entry.toLowerCase().endsWith('.lrc')) continue
      const ext = path.extname(entry).toLowerCase()
      if (!EXIST_AUDIO_EXTS.includes(ext)) continue
      const nameOnly = entry.slice(0, -ext.length)
      if (!entryMatchesDownloadTask(nameOnly, task, baseName)) continue
      pushIfFile(path.join(groupDir, entry))
    }
  }

  return found
}

/**
 * 根据容器/码率/采样率推断本地音质档位与展示文案
 */
export function inferQualityFromAudioMeta(meta = {}, filePath = '') {
  const ext = String(meta.format || path.extname(filePath) || '')
    .toLowerCase()
    .replace(/^\./, '')
  const brRaw = Number(meta.bitrate) || 0
  const kbps = brRaw >= 1000 ? Math.round(brRaw / 1000) : Math.round(brRaw)
  const sr = Number(meta.sampleRate) || 0
  const bits = Number(meta.bitsPerSample) || 0

  if (ext === 'flac' || ext.includes('flac')) {
    if (sr >= 96000 || (bits >= 24 && sr >= 48000)) {
      const detail = [sr ? `${(sr / 1000).toFixed(sr % 1000 ? 1 : 0)}kHz` : '', bits ? `${bits}bit` : ''].filter(Boolean).join('/')
      return { quality: 'hires', label: detail ? `Hi-Res (${detail})` : 'Hi-Res' }
    }
    if (bits >= 24 || sr >= 88200) {
      return { quality: 'flac24bit', label: 'FLAC 24bit' }
    }
    return { quality: 'flac', label: 'FLAC' }
  }

  if (ext === 'wav' || ext === 'aiff' || ext === 'ape' || ext === 'dsf' || ext === 'dff') {
    const detail = [sr ? `${Math.round(sr / 1000)}kHz` : '', bits ? `${bits}bit` : ''].filter(Boolean).join('/')
    return { quality: 'hires', label: detail ? `${ext.toUpperCase()} (${detail})` : ext.toUpperCase() }
  }

  if (ext === 'm4a' || ext === 'aac' || ext === 'mp4') {
    if (kbps >= 700) return { quality: 'atmos', label: `杜比/AAC ~${kbps}kbps` }
    if (kbps >= 280) return { quality: '320k', label: `AAC ~${kbps}kbps` }
    if (kbps > 0) return { quality: '128k', label: `AAC ~${kbps}kbps` }
    return { quality: '', label: 'AAC/M4A' }
  }

  if (ext === 'ogg' || ext === 'opus') {
    if (kbps >= 280) return { quality: '320k', label: `${ext.toUpperCase()} ~${kbps}kbps` }
    if (kbps > 0) return { quality: '128k', label: `${ext.toUpperCase()} ~${kbps}kbps` }
    return { quality: '', label: ext.toUpperCase() }
  }

  // mp3 / 其它有损
  if (kbps >= 280) return { quality: '320k', label: `320K (${kbps}kbps)` }
  if (kbps >= 190) return { quality: '192k', label: `${kbps}kbps` }
  if (kbps >= 140) return { quality: '128k', label: `${kbps}kbps` }
  if (kbps > 0) return { quality: '128k', label: `${kbps}kbps` }
  return { quality: '', label: ext ? ext.toUpperCase() : '未知音质' }
}

export const VALID_QUALITY_FLOORS = new Set([...QUALITY_LADDER, '192k'])
export const LOSSLESS_QUALITY_FLOORS = new Set(['flac', 'flac24bit', 'hires', 'master'])
const VERIFIED_LOSSLESS_CODEC_RE = /^(?:flac|alac|ape|monkey|wavpack|wv|tak|tta|dsd|dst|mlp|truehd)\b|^pcm\b|pcm_/i
const VERIFIED_ATMOS_CODEC_RE = /atmos|\bjoc\b/i
const VERIFIED_LOSSY_CODEC_RE = /mpeg|mp3|mp2|aac|vorbis|opus|wma|ac-?3|e-?ac-?3|ec-?3|amr|spx|speex/i

export function normalizeQualityFloor(raw) {
  const q = String(raw || '').trim().toLowerCase()
  return VALID_QUALITY_FLOORS.has(q) ? q : ''
}

/**
 * 严格实测音频达标证据（与展示用 inferQualityFromAudioMeta 解耦）：
 * - 仅依赖 music-metadata 实测成功的 codec / container / lossless / sampleRate / bitsPerSample / bitrate；
 * - 探测失败（probeOk !== true）或关键实测证据不足一律返回 qualityVerified: false，绝不凭文件扩展名判无损；
 * - 16bit/44.1kHz 普通 WAV 归 flac，不误判 hires；高码率普通 AAC（非 ALAC/非 Atmos JOC）最高归 320k，不误判 atmos/无损。
 */
export function inferVerifiedAudioQuality(meta = {}) {
  if (!meta || meta.probeOk !== true) {
    return {
      verifiedQuality: '',
      qualityVerified: false,
      isLossless: false,
    }
  }

  const codec = String(meta.codec || '').trim().toLowerCase()
  const container = String(meta.container || '').trim().toLowerCase()
  const losslessFlag = typeof meta.lossless === 'boolean' ? meta.lossless : null
  const brRaw = Number(meta.bitrate) || 0
  const kbps = brRaw >= 1000 ? Math.round(brRaw / 1000) : Math.round(brRaw)
  const sr = Number(meta.sampleRate) || 0
  const bits = Number(meta.bitsPerSample) || 0

  // 1) 明确有损或 Atmos 编码优先识别（即使外层文件名伪装成 .flac）
  if (VERIFIED_ATMOS_CODEC_RE.test(codec)) {
    return {
      verifiedQuality: 'atmos',
      qualityVerified: true,
      isLossless: losslessFlag === true,
    }
  }

  const isExplicitLosslessCodec = VERIFIED_LOSSLESS_CODEC_RE.test(codec)
  const isExplicitLossyCodec = !isExplicitLosslessCodec && VERIFIED_LOSSY_CODEC_RE.test(codec)

  if (losslessFlag === false || isExplicitLossyCodec) {
    if (kbps >= 280) {
      return { verifiedQuality: '320k', qualityVerified: true, isLossless: false }
    }
    if (kbps >= 190) {
      return { verifiedQuality: '192k', qualityVerified: true, isLossless: false }
    }
    if (kbps > 0) {
      return { verifiedQuality: '128k', qualityVerified: true, isLossless: false }
    }
    return { verifiedQuality: '', qualityVerified: false, isLossless: false }
  }

  // 2) 实测无损（lossless === true 或实测无损 codec）
  if (losslessFlag === true || isExplicitLosslessCodec) {
    if (sr >= 96000 || (bits >= 24 && sr >= 48000)) {
      return { verifiedQuality: 'hires', qualityVerified: true, isLossless: true }
    }
    if (bits >= 24 || sr >= 88200) {
      return { verifiedQuality: 'flac24bit', qualityVerified: true, isLossless: true }
    }
    if (/^(?:dsd|dst)\b/i.test(codec) && (sr > 0 || kbps > 0)) {
      return { verifiedQuality: 'hires', qualityVerified: true, isLossless: true }
    }
    if (sr > 0 || bits > 0 || (losslessFlag === true && (codec || container) && kbps > 0)) {
      return { verifiedQuality: 'flac', qualityVerified: true, isLossless: true }
    }
    return { verifiedQuality: '', qualityVerified: false, isLossless: false }
  }

  // 3) 编码与 lossless 均缺失：证据不足
  return { verifiedQuality: '', qualityVerified: false, isLossless: false }
}

/**
 * 基于严格实测证据校验本地探测结果是否达到 qualityFloor。
 * - 未传有效 qualityFloor -> meetsQualityFloor: null, qualityMatchStatus: null
 * - 探测失败或证据不足 -> qualityVerified: false, meetsQualityFloor: false, qualityMatchStatus: 'unverified'
 * - 实测达标 -> qualityVerified: true, meetsQualityFloor: true, qualityMatchStatus: 'verified_meet'
 * - 实测低于底线 -> qualityVerified: true, meetsQualityFloor: false, qualityMatchStatus: 'verified_below'
 */
export function evaluateVerifiedQualityFloor(probedFile, floor = '') {
  const normalizedFloor = normalizeQualityFloor(floor)
  const qualityVerified = Boolean(probedFile?.qualityVerified && probedFile?.verifiedQuality)
  const verifiedQuality = qualityVerified ? String(probedFile.verifiedQuality).trim().toLowerCase() : ''
  const isLossless = qualityVerified
    ? Boolean(probedFile?.isVerifiedLossless ?? probedFile?.isLossless)
    : false

  if (!normalizedFloor) {
    return {
      normalizedFloor: '',
      qualityVerified,
      verifiedQuality,
      isLossless,
      meetsQualityFloor: null,
      qualityMatchStatus: null,
    }
  }

  if (!probedFile || !qualityVerified || qualityRank(verifiedQuality) >= 999) {
    return {
      normalizedFloor,
      qualityVerified: false,
      verifiedQuality: '',
      isLossless: false,
      meetsQualityFloor: false,
      qualityMatchStatus: 'unverified',
    }
  }

  // CS-R4-P1-2：无损底线独立要求编码实测无损，拦截有损 Atmos 借档位排序绕过 flac/flac24bit/hires/master
  const requiresLossless = LOSSLESS_QUALITY_FLOORS.has(normalizedFloor)
  const meets = (!requiresLossless || isLossless)
    && qualityRank(verifiedQuality) <= qualityRank(normalizedFloor)
  return {
    normalizedFloor,
    qualityVerified: true,
    verifiedQuality,
    isLossless,
    meetsQualityFloor: meets,
    qualityMatchStatus: meets ? 'verified_meet' : 'verified_below',
  }
}

function buildEmptyProbeResult(filePath = '', size = 0) {
  return {
    filePath,
    fileName: path.basename(filePath || ''),
    quality: '',
    label: '未知音质',
    bitrate: 0,
    sampleRate: 0,
    bitsPerSample: 0,
    duration: 0,
    format: '',
    codec: '',
    container: '',
    lossless: null,
    probeOk: false,
    qualityVerified: false,
    verifiedQuality: '',
    isVerifiedLossless: false,
    size,
  }
}

/**
 * 基于已打开的只读文件句柄 fd 探测音频音质与时长（LH15-R2-P1-2）：
 * - 全程仅消费调用方传入的 fd，绝不按路径重新打开文件，也不关闭外部 fd；
 * - filePath 仅用作扩展名提示与展示文件名。
 */
export async function probeLocalFileQualityFromFd(fd, filePath = '', { size, forceStreamFallback = false } = {}) {
  const safePath = String(filePath || '')
  let effectiveSize = Number(size)
  if (!Number.isFinite(effectiveSize) || effectiveSize < 0) {
    try {
      effectiveSize = Number(fs.fstatSync(fd).size) || 0
    } catch {
      return buildEmptyProbeResult(safePath, 0)
    }
  }
  const empty = buildEmptyProbeResult(safePath, effectiveSize)
  if (typeof fd !== 'number' || fd < 0) return empty

  try {
    const meta = await probeAudioFormatFromFd(fd, safePath, { size: effectiveSize, forceStreamFallback })
    const inferred = inferQualityFromAudioMeta(meta, safePath)
    const verified = inferVerifiedAudioQuality(meta)
    const ext = path.extname(safePath).slice(1).toLowerCase()
    return {
      filePath: safePath,
      fileName: path.basename(safePath),
      quality: meta?.probeOk === true ? inferred.quality : '',
      label: inferred.label || qualityLabel(inferred.quality) || (ext ? ext.toUpperCase() : '未知音质'),
      bitrate: meta.bitrate || 0,
      sampleRate: meta.sampleRate || 0,
      bitsPerSample: meta.bitsPerSample || 0,
      duration: Number(meta.duration) > 0 ? Number(meta.duration) : 0,
      format: meta.format || ext,
      codec: meta.codec || '',
      container: meta.container || '',
      lossless: typeof meta.lossless === 'boolean' ? meta.lossless : null,
      probeOk: meta.probeOk === true,
      qualityVerified: verified.qualityVerified,
      verifiedQuality: verified.verifiedQuality,
      isVerifiedLossless: verified.isLossless,
      size: effectiveSize,
    }
  } catch {
    const ext = path.extname(safePath).slice(1).toLowerCase()
    return {
      ...empty,
      label: ext ? ext.toUpperCase() : '未知音质',
      format: ext,
    }
  }
}

export async function probeLocalFileQuality(filePath, { throwOnChange = false } = {}) {
  const empty = buildEmptyProbeResult(filePath, 0)
  if (!filePath) return empty
  let fd = null
  let preStat = null
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY)
    preStat = fs.fstatSync(fd, { bigint: true })
    empty.size = Number(preStat.size) || 0
  } catch {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    return empty
  }

  try {
    const result = await probeLocalFileQualityFromFd(fd, filePath, { size: empty.size })
    let postStat = null
    let postFstat = null
    try {
      postStat = fs.statSync(filePath, { bigint: true })
      postFstat = fs.fstatSync(fd, { bigint: true })
    } catch {
      postStat = null
      postFstat = null
    }
    const changed = !postStat
      || !postFstat
      || postStat.dev !== preStat.dev
      || postStat.ino !== preStat.ino
      || postStat.size !== preStat.size
      || postStat.mtimeNs !== preStat.mtimeNs
      || postStat.ctimeNs !== preStat.ctimeNs
      || postFstat.size !== preStat.size
      || postFstat.mtimeNs !== preStat.mtimeNs
      || postFstat.ctimeNs !== preStat.ctimeNs
    if (changed) {
      if (throwOnChange) {
        throw Object.assign(new Error('目标文件在探测期间已变更（FILE_CHANGED_TOCTOU）'), {
          code: 'FILE_CHANGED_TOCTOU',
        })
      }
      return empty
    }
    return result
  } catch (err) {
    if (throwOnChange && err?.code === 'FILE_CHANGED_TOCTOU') {
      throw err
    }
    const ext = path.extname(filePath).slice(1).toLowerCase()
    return {
      ...empty,
      label: ext ? ext.toUpperCase() : '未知音质',
      format: ext,
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

/** 多文件同名时选「满足门槛（若指定）且已实测、音质更好 / 体积更大」的作为代表展示 */
export async function pickBestExistingFile(filePaths = [], { qualityFloor = '' } = {}) {
  if (!filePaths.length) return null
  const normalizedFloor = normalizeQualityFloor(qualityFloor)
  const probed = []
  for (const fp of filePaths) {
    probed.push(await probeLocalFileQuality(fp))
  }
  const tierScore = (item) => {
    if (normalizedFloor && evaluateVerifiedQualityFloor(item, normalizedFloor).meetsQualityFloor === true) {
      return 2
    }
    return item.qualityVerified ? 1 : 0
  }
  probed.sort((a, b) => {
    const ta = tierScore(a)
    const tb = tierScore(b)
    if (ta !== tb) return tb - ta
    const ra = qualityRank(a.qualityVerified ? a.verifiedQuality : a.quality)
    const rb = qualityRank(b.qualityVerified ? b.verifiedQuality : b.quality)
    if (ra !== rb) return ra - rb
    return (b.size || 0) - (a.size || 0)
  })
  return { best: probed[0], all: probed }
}

export function buildExistFileOffer({
  task,
  requestedQuality,
  best,
  all = [],
} = {}) {
  const want = String(requestedQuality || task?.quality || '320k')
  const localQ = best?.quality || ''
  const localBetterOrEqual = localQ
    ? qualityRank(localQ) <= qualityRank(want)
    : false
  return {
    filePath: best?.filePath || '',
    fileName: best?.fileName || '',
    localQuality: localQ,
    localLabel: best?.label || '未知音质',
    requestedQuality: want,
    requestedLabel: qualityLabel(want) || want,
    localBetterOrEqual,
    fileCount: all.length || (best ? 1 : 0),
    files: (all.length ? all : best ? [best] : []).map((f) => ({
      filePath: f.filePath,
      fileName: f.fileName,
      label: f.label,
      quality: f.quality,
      size: f.size,
    })),
    at: new Date().toISOString(),
  }
}

function sanitizeQualityFileTag(quality = '') {
  const label = qualityLabel(quality) || String(quality || '').trim()
  const cleaned = String(label)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, 32)
}

/**
 * 并存落盘：目标路径已占用时，用音质后缀另存，绝不覆盖已有文件。
 * 例：歌名 - 歌手.mp3 已存在 → 歌名 - 歌手 [320K].mp3 → 歌名 - 歌手 [320K] (1).mp3 …
 */
export function allocateCoexistFilePath(destPath, quality = '') {
  if (!destPath) return destPath
  const occupied = (p) => {
    if (!p) return false
    try {
      if (fs.existsSync(p)) return true
      if (fs.existsSync(`${p}.part`)) return true
    } catch {}
    return false
  }
  if (!occupied(destPath)) return destPath

  const dir = path.dirname(destPath)
  const ext = path.extname(destPath) || '.mp3'
  const stem = path.basename(destPath, ext) || 'untitled'
  const tag = sanitizeQualityFileTag(quality)
  const names = []
  if (tag) names.push(`${stem} [${tag}]${ext}`)
  for (let n = 1; n < 1000; n += 1) {
    names.push(tag ? `${stem} [${tag}] (${n})${ext}` : `${stem} (${n})${ext}`)
  }
  for (const name of names) {
    const candidate = path.join(dir, name)
    if (!occupied(candidate)) return candidate
  }
  throw new Error('同名并存文件过多，请清理下载目录后再试')
}
