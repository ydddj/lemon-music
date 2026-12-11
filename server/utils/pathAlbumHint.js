import path from 'path'
import { splitArtists } from './artistTag.js'
import { isPlaceholderName } from './filenameParse.js'

/** 不宜当作专辑名的父目录（音乐库根、格式目录等） */
const SKIP_FOLDER_NAMES = new Set([
  'music', 'musics', 'music library', 'musiclibrary', 'media', 'audio',
  'download', 'downloads', '下载', '音乐', '音乐库', '曲库', '我的音乐',
  'flac', 'mp3', 'wav', 'ape', 'dsd', 'dsf', 'dff', 'alac', 'aac', 'ogg', 'm4a',
  'lossless', 'lossy', 'hi-res', 'hires', 'cd', 'vinyl',
  'artist', 'artists', 'album', 'albums', '歌手', '专辑',
])

/** 单字母拼音首字母目录（LH-08 A-Z / #）与群星/合辑目录不可作为单曲歌手线索 */
const INITIAL_DIR_RE = /^[A-Za-z#]$/
const COMPILATION_FOLDER_RE = /^(?:群星(?:\s*[（(][^）)]*[）)])?|various\s*artists?|v\.?\s*a\.?|合辑|合集|精选集?|群星合辑|群星合集)$/i

function isNonArtistPathSegment(raw) {
  const s = String(raw || '').trim()
  if (!s) return true
  if (SKIP_FOLDER_NAMES.has(s.toLowerCase())) return true
  if (/^\d{1,3}$/.test(s)) return true
  if (INITIAL_DIR_RE.test(s)) return true
  if (COMPILATION_FOLDER_RE.test(s)) return true
  if (isPlaceholderName(s)) return true
  return false
}

const DISC_PREFIX_RE = /^(?:CD|Disc|Disk|DISC|碟)\s*[-_.]?\s*\d+\s*[-–—:：]?\s*/i
const DISC_TOKEN_RE = /\b(?:CD|Disc|Disk|DISC)\s*[-_.]?\s*\d+\b/gi
const DISC_CN_RE = /碟\s*\d+/g

/**
 * 从文件路径推断专辑名候选（父文件夹，去掉 Disc/CD 等盘符前缀）
 * @param {string} filePath
 * @returns {string}
 */
export function albumHintFromFilePath(filePath) {
  const fp = String(filePath || '').trim()
  if (!fp) return ''
  const parent = path.basename(path.dirname(path.resolve(fp)))
  return normalizeFolderAlbumHint(parent)
}

export function normalizeFolderAlbumHint(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  const lower = s.toLowerCase()
  if (SKIP_FOLDER_NAMES.has(lower)) return ''
  if (/^\d{1,3}$/.test(s)) return ''
  if (INITIAL_DIR_RE.test(s)) return ''
  if (COMPILATION_FOLDER_RE.test(s)) return ''
  if (isPlaceholderName(s)) return ''

  const stripped = s
    .replace(DISC_PREFIX_RE, '')
    .replace(DISC_TOKEN_RE, ' ')
    .replace(DISC_CN_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (stripped) s = stripped

  if (
    !s
    || SKIP_FOLDER_NAMES.has(s.toLowerCase())
    || INITIAL_DIR_RE.test(s)
    || COMPILATION_FOLDER_RE.test(s)
    || isPlaceholderName(s)
  ) return ''
  if (s.length > 120) s = s.slice(0, 120)
  return s
}

/**
 * 路径中可用于校验歌手的片段（父、祖父目录名拆分后的词）
 */
export function artistHintTokensFromPath(filePath) {
  const fp = String(filePath || '').trim()
  if (!fp) return []
  const dir = path.dirname(path.resolve(fp))
  const segments = []
  let cur = dir
  for (let i = 0; i < 3; i++) {
    const base = path.basename(cur)
    if (!base || base === path.parse(cur).root) break
    if (!isNonArtistPathSegment(base)) {
      segments.push(base)
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const out = []
  for (const seg of segments) {
    const parts = splitArtists(seg)
    if (parts.length) out.push(...parts)
    else out.push(seg)
  }
  return [...new Set(
    out
      .map((x) => String(x).trim())
      .filter((x) => x && !isNonArtistPathSegment(x)),
  )]
}

function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, '')
}

function isSingleAsciiToken(s) {
  return s.length === 1 && /^[\x00-\x7f]$/.test(s)
}

/**
 * 网络匹配歌手是否与本地标签/路径足够相关
 */
export function isMatchArtistAcceptable(matchSinger, localArtist, filePath) {
  const rawLocalArtists = splitArtists(localArtist)
    .map((x) => String(x || '').trim())
    .filter((x) => x && !isPlaceholderName(x) && !COMPILATION_FOLDER_RE.test(x) && !INITIAL_DIR_RE.test(x))
  const localTokens = [
    ...rawLocalArtists,
    ...artistHintTokensFromPath(filePath),
  ].map(norm).filter(Boolean)
  if (!localTokens.length) return true

  const singerParts = splitArtists(matchSinger).map(norm).filter(Boolean)
  const singerJoined = norm(matchSinger)
  if (!singerJoined) return true

  for (const token of localTokens) {
    if (token.length < 1) continue
    // 禁止单 ASCII 字符 token 通过 includes 宽泛放行（防止首字母目录或单字母击穿护栏）
    if (isSingleAsciiToken(token)) {
      if (singerJoined === token || singerParts.some((p) => p === token)) return true
      continue
    }
    if (singerJoined.includes(token)) return true
    if (singerParts.some((p) => {
      if (isSingleAsciiToken(p)) return p === token
      return p.includes(token) || token.includes(p)
    })) return true
  }
  return false
}

const TEXT_KEYS = ['title', 'artist', 'albumArtist', 'album', 'year', 'genre', 'comment', 'lyric']
const PLACEHOLDER_SENSITIVE_KEYS = new Set(['title', 'artist', 'albumArtist', 'album'])

/**
 * 仅补全本地空字段（并将占位词视作缺失字段），避免刮削覆盖已有正确信息。
 * 若确认本地曲目真歌名即为「未知 / Unknown」，可传 `{ preserveTitle: true }` 豁免标题覆盖。
 */
export function mergeMatchMetaFillMissing(existing = {}, incoming = {}, { preserveTitle = false } = {}) {
  const out = { ...incoming }
  for (const key of TEXT_KEYS) {
    const local = String(existing[key] || '').trim()
    if (!local) continue
    if (
      PLACEHOLDER_SENSITIVE_KEYS.has(key)
      && isPlaceholderName(local)
      && !(key === 'title' && preserveTitle)
    ) continue
    out[key] = existing[key]
  }
  const hasLocalCover = Boolean(
    existing.hasPicture
    || existing.pictureBase64
    || (existing.picUrl && String(existing.picUrl).includes('/api/tag/cover')),
  )
  if (hasLocalCover) {
    delete out.pic
    if (existing.picUrl) out.picUrl = existing.picUrl
    else delete out.picUrl
  }
  if (String(existing.lyric || '').trim()) {
    out.lyric = existing.lyric
  }
  return out
}
