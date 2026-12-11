/**
 * 音乐库音质升级：扫描低于目标档的本地文件 → 在线匹配 → 循序下载覆盖。
 * 支持有损升无损，也支持 FLAC → Hi-Res / 母带 等更高无损档。
 */
import path from 'path'
import { getAllCachedTracks } from './libraryCache.js'
import { getMusicPathsForUser } from './filePaths.js'
import { inferQualityFromAudioMeta } from './downloadExist.js'
import { qualityLabel, qualityRank, QUALITY_LADDER } from './downloadQuality.js'
import { isLosslessQuality } from './audioFormat.js'
import {
  findCrossPlatformMatch,
  isArtistConsistent,
  listOnlinePlatforms,
  listPlatformsForSource,
} from './crossPlatformMatch.js'
import {
  cleanFilenameNoise,
  isPlaceholderName,
  isTruePlaceholderTitledTrack,
  parseFilename,
} from './filenameParse.js'
import { canonicalizeTitle } from '../shared/songIdentity.js'
import { toSimplified } from '../shared/zhT2s.js'
import { getActiveSource, getMergedSources } from '../sourceManager.js'
import { getStoredActiveSourceIds } from './activeSources.js'

export const QUALITY_UPGRADE_PLAYLIST_ID = 'quality-upgrade'

/** 本地格式筛选组（含有损与无损） */
export const FORMAT_GROUPS = {
  all: {
    id: 'all',
    label: '全部可升级',
    exts: ['mp3', 'm4a', 'aac', 'mp4', 'ogg', 'opus', 'wma', 'flac', 'wav', 'aiff', 'ape', 'wv', 'dsf', 'dff'],
  },
  lossy: {
    id: 'lossy',
    label: '全部有损',
    exts: ['mp3', 'm4a', 'aac', 'mp4', 'ogg', 'opus', 'wma'],
  },
  mp3: {
    id: 'mp3',
    label: '仅 MP3',
    exts: ['mp3'],
  },
  aac: {
    id: 'aac',
    label: '仅 AAC / M4A',
    exts: ['m4a', 'aac', 'mp4'],
  },
  ogg: {
    id: 'ogg',
    label: '仅 OGG / Opus',
    exts: ['ogg', 'opus'],
  },
  wma: {
    id: 'wma',
    label: '仅 WMA',
    exts: ['wma'],
  },
  flac: {
    id: 'flac',
    label: '仅 FLAC',
    exts: ['flac'],
  },
  wav: {
    id: 'wav',
    label: '仅 WAV',
    exts: ['wav', 'aiff'],
  },
  ape: {
    id: 'ape',
    label: '仅 APE',
    exts: ['ape', 'wv'],
  },
}

/** @deprecated 兼容旧引用 */
export const LOSSY_FORMAT_GROUPS = FORMAT_GROUPS

/** 升级目标可选档 */
export const UPGRADE_TARGET_QUALITIES = [
  'flac',
  'flac24bit',
  'hires',
  'master',
]

const LOSSY_EXTS = new Set(FORMAT_GROUPS.lossy.exts)
const LOSSLESS_EXTS = new Set(['flac', 'wav', 'aiff', 'ape', 'dsf', 'dff', 'wv'])

function trackExt(track) {
  const fromFormat = String(track?.format || '')
    .toLowerCase()
    .replace(/^\./, '')
  if (fromFormat) return fromFormat
  return path.extname(String(track?.filePath || track?.fileName || ''))
    .toLowerCase()
    .replace(/^\./, '')
}

function resolveTitleArtist(track) {
  const title = String(
    track?.title || track?.parsedTitle || track?.name || '',
  ).trim()
  const artist = String(
    track?.artist || track?.parsedArtist || track?.singer || track?.albumArtist || '',
  ).trim()
  return { title, artist }
}

const TRACK_INDEX_TOKEN_RE = /^(?:cd|disc|track|第)?\s*\d{1,3}(?:\s*[首轨])?$/i
const OPAQUE_FILENAME_RE = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

function normalizeComparableTitle(raw) {
  const canonical = canonicalizeTitle(raw, { stripVersions: true })
  const stripped = toSimplified(String(raw || ''))
    .toLowerCase()
    .replace(/[（(][^（）()]*[）)]/g, '')
    .replace(/[\[【][^\]】]*[\]】]/g, '')
    .replace(/[《》「」『』·・._\-–—'"`~!！?？,，。:：;；/／\\\s]+/g, '')
    .trim()
  return { canonical, stripped }
}

function titlesLooselyMatch(a, b) {
  const na = normalizeComparableTitle(a)
  const nb = normalizeComparableTitle(b)
  const pairs = [
    [na.canonical, nb.canonical],
    [na.stripped, nb.stripped],
  ]
  for (const [x, y] of pairs) {
    if (!x || !y) continue
    if (x === y) return true
    if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return true
  }
  return false
}

/**
 * 从清洗后的文件名提取明确的「左 - 右」两段（优先匹配带空白的 " - "，避免歌手间用 " _ " 被误切）。
 */
function splitExplicitDashPair(cleanBase) {
  const s = String(cleanBase || '').trim()
  if (!s || OPAQUE_FILENAME_RE.test(s)) return null
  let m = s.match(/^(.+?)\s+[-–—]\s+(.+)$/)
  if (!m) m = s.match(/^(.+?)\s*[-–—]\s*(.+)$/)
  if (!m) return null
  const left = m[1].trim()
  const right = m[2].trim()
  if (!left || !right) return null
  if (isPlaceholderName(left) || isPlaceholderName(right)) return null
  if (TRACK_INDEX_TOKEN_RE.test(left) || TRACK_INDEX_TOKEN_RE.test(right)) return null
  return { left, right }
}

/**
 * 音质升级匹配前置护栏：校验内部标签与文件名是否冲突或含占位标题，防止错标盲配串歌覆盖。
 * - 若标签 title 为占位词（未知 / Unknown / Unknown Title / Track XX 等）→ 拒绝自动升级，
 *   但保护真歌名即为《未知》/《Unknown》且文件名与真实歌手一致的曲目（如 `容祖儿 - 未知.flac`、`姜没 - Unknown.flac`）；
 * - 若文件名明确符合「歌手 - 歌名」（排除倒序「歌名 - 歌手」、简繁/标点/常见括号后缀差异），
 *   则覆盖三类冲突：双冲突、缺/占位歌手但歌名冲突、同歌手但歌名严重不符；
 * - 若文件名无横杠分隔但包含可读曲名（排除纯数字/哈希/UUID），歌名与文件名主干完全不符时亦拦截；
 * - 若标题一致但内部歌手为占位词，则剥离占位歌手并优先采用文件名中的真实歌手。
 */
export function inspectUpgradeTagFilenameConflict({
  filePath = '',
  fileName = '',
  title = '',
  artist = '',
} = {}) {
  const rawTitle = String(title || '').trim()
  const rawArtist = String(artist || '').trim()
  const baseName = String(fileName || (filePath ? path.basename(filePath) : '')).trim()
  const stemNoExt = baseName.replace(/\.[^.\\/]+$/, '').trim()
  const cleanBase = cleanFilenameNoise(stemNoExt)
  const filenameHint = cleanBase || baseName
  const dashPair = splitExplicitDashPair(cleanBase)
  const parsed = parseFilename(baseName)

  const filenameHasRealTitle = Boolean(
    dashPair
    || (parsed.title && !isPlaceholderName(parsed.title))
    || (cleanBase && !isPlaceholderName(cleanBase)),
  )

  if (isPlaceholderName(rawTitle)) {
    // 保护真歌名本身即为《未知》/《Unknown》的曲目（需歌手非占位且与文件名一致）
    if (isTruePlaceholderTitledTrack({ filePath, fileName: baseName, title: rawTitle, artist: rawArtist })) {
      return {
        blocked: false,
        code: '',
        reason: '',
        effectiveTitle: rawTitle,
        effectiveArtist: rawArtist,
        filenameHint,
      }
    }
    const label = rawTitle || '空'
    return {
      blocked: true,
      code: 'TAG_FILENAME_CONFLICT',
      reason: filenameHasRealTitle
        ? `标签歌名为占位词「${label}」，但文件名包含真实曲名，疑似错标，已拦截自动升级`
        : `标签歌名为占位词「${label}」，无法安全识别曲目，已拦截自动升级`,
      effectiveTitle: '',
      effectiveArtist: '',
      filenameHint,
    }
  }

  const hasRealArtist = !isPlaceholderName(rawArtist)

  if (dashPair) {
    const titleMatchesRight =
      titlesLooselyMatch(rawTitle, dashPair.right)
      || titlesLooselyMatch(rawTitle, cleanFilenameNoise(dashPair.right))
    const titleMatchesLeft =
      titlesLooselyMatch(rawTitle, dashPair.left)
      || titlesLooselyMatch(rawTitle, cleanFilenameNoise(dashPair.left))
    const titleMatchesEither = titleMatchesRight || titleMatchesLeft
    const artistMatchesEither = hasRealArtist && (
      isArtistConsistent(rawArtist, dashPair.left)
      || isArtistConsistent(rawArtist, dashPair.right)
    )

    if (hasRealArtist && !titleMatchesEither && !artistMatchesEither) {
      return {
        blocked: true,
        code: 'TAG_FILENAME_CONFLICT',
        reason: `标签（${rawArtist} - ${rawTitle}）与文件名（${cleanBase}）冲突，疑似错标，已拦截自动升级`,
        effectiveTitle: rawTitle,
        effectiveArtist: rawArtist,
        filenameHint,
      }
    }
    if (!hasRealArtist && !titleMatchesEither) {
      return {
        blocked: true,
        code: 'TAG_FILENAME_CONFLICT',
        reason: `标签歌名（${rawTitle}）与文件名（${cleanBase}）不符且缺少有效歌手，疑似错标，已拦截自动升级`,
        effectiveTitle: rawTitle,
        effectiveArtist: '',
        filenameHint,
      }
    }
    if (hasRealArtist && artistMatchesEither && !titleMatchesEither) {
      return {
        blocked: true,
        code: 'TAG_FILENAME_CONFLICT',
        reason: `标签歌名（${rawTitle}）与文件名（${cleanBase}）严重不符，疑似错标，已拦截自动升级`,
        effectiveTitle: rawTitle,
        effectiveArtist: rawArtist,
        filenameHint,
      }
    }
  } else if (
    cleanBase
    && !isPlaceholderName(cleanBase)
    && !TRACK_INDEX_TOKEN_RE.test(cleanBase)
    && !OPAQUE_FILENAME_RE.test(cleanBase)
  ) {
    const parsedTitleCandidate = parsed.title && !isPlaceholderName(parsed.title) ? parsed.title : ''
    const titleMatchesNoDash =
      titlesLooselyMatch(rawTitle, cleanBase)
      || (parsedTitleCandidate && titlesLooselyMatch(rawTitle, parsedTitleCandidate))
      || (hasRealArtist && isArtistConsistent(rawArtist, cleanBase) && cleanBase.toLowerCase().includes(rawTitle.toLowerCase()))
    if (!titleMatchesNoDash) {
      return {
        blocked: true,
        code: 'TAG_FILENAME_CONFLICT',
        reason: `标签歌名（${rawTitle}）与文件名（${cleanBase}）不符，疑似错标，已拦截自动升级`,
        effectiveTitle: rawTitle,
        effectiveArtist: hasRealArtist ? rawArtist : '',
        filenameHint,
      }
    }
  }

  let effectiveArtist = hasRealArtist ? rawArtist : ''
  if (!effectiveArtist && dashPair) {
    if (
      (titlesLooselyMatch(rawTitle, dashPair.right) || titlesLooselyMatch(rawTitle, cleanFilenameNoise(dashPair.right)))
      && !isPlaceholderName(dashPair.left)
    ) {
      effectiveArtist = dashPair.left
    } else if (
      (titlesLooselyMatch(rawTitle, dashPair.left) || titlesLooselyMatch(rawTitle, cleanFilenameNoise(dashPair.left)))
      && !isPlaceholderName(dashPair.right)
    ) {
      effectiveArtist = dashPair.right
    }
  }

  return {
    blocked: false,
    code: '',
    reason: '',
    effectiveTitle: rawTitle,
    effectiveArtist,
    filenameHint,
  }
}

/** 音质升级在线候选歌手一致性校验（本地已有明确非占位歌手时，拦截同名翻唱/无关歌手） */
export function isArtistConsistentForUpgrade(localArtist, candidateArtist) {
  return isArtistConsistent(localArtist, candidateArtist)
}

function quickLocalQuality(track) {
  const format = trackExt(track)
  const br = Number(track?.bitrate) || 0
  return inferQualityFromAudioMeta(
    {
      format,
      bitrate: br,
      sampleRate: track?.sampleRate,
      bitsPerSample: track?.bitsPerSample,
    },
    track?.filePath || '',
  )
}

/**
 * 本地音质档位：优先探测结果；无损扩展名但探测为空时，按扩展名给保守基线，
 * 以便 FLAC → Hi-Res / 母带 仍可被识别为可升级。
 */
function resolveLocalQuality(track) {
  const inferred = quickLocalQuality(track)
  if (inferred.quality) {
    return {
      quality: inferred.quality,
      label: inferred.label || qualityLabel(inferred.quality) || '',
      format: trackExt(track) || inferred.format || '',
    }
  }
  const ext = trackExt(track)
  if (ext === 'flac') return { quality: 'flac', label: 'FLAC', format: ext }
  if (ext === 'wav' || ext === 'aiff') return { quality: 'hires', label: ext.toUpperCase(), format: ext }
  if (ext === 'ape' || ext === 'wv') return { quality: 'flac', label: ext.toUpperCase(), format: ext }
  if (ext === 'dsf' || ext === 'dff') return { quality: 'hires', label: 'DSD', format: ext }
  if (LOSSY_EXTS.has(ext)) {
    return { quality: '320k', label: ext.toUpperCase(), format: ext }
  }
  return { quality: '', label: ext ? ext.toUpperCase() : '未知', format: ext }
}

function normalizeFormatFilter(raw) {
  const id = String(raw || 'all').trim().toLowerCase() || 'all'
  if (FORMAT_GROUPS[id]) return id
  // 动态扩展名芯片：mp3 / flac / ...
  if (/^[a-z0-9]{1,8}$/.test(id)) return id
  return 'all'
}

function formatMatchesFilter(ext, formatFilter) {
  const id = normalizeFormatFilter(formatFilter)
  const group = FORMAT_GROUPS[id]
  if (group) {
    if (id === 'all') return true
    return group.exts.includes(ext)
  }
  return String(ext || '').toLowerCase() === id
}

/** 本地是否已达目标音质（或不需要升级） */
export function isAlreadyAtOrAbove(localQuality, preferred = 'flac') {
  const want = String(preferred || 'flac').trim() || 'flac'
  const local = String(localQuality || '').trim()
  if (!local) return false
  return qualityRank(local) <= qualityRank(want)
}

/** 是否低于目标档，可作为升级候选（含有损与较低无损） */
export function canUpgradeToPreferred(track, preferred = 'flac') {
  const want = String(preferred || 'flac').trim() || 'flac'
  const ext = trackExt(track)
  if (!ext && !track?.filePath) return false
  const local = resolveLocalQuality(track)
  if (!local.quality) {
    if (LOSSY_EXTS.has(ext)) return true
    if (LOSSLESS_EXTS.has(ext)) return qualityRank(want) < qualityRank('flac')
    return false
  }
  return qualityRank(want) < qualityRank(local.quality)
}

/** @deprecated 使用 canUpgradeToPreferred */
export function isLossyCandidate(track, preferred = 'flac') {
  return canUpgradeToPreferred(track, preferred)
}

function pickOnlineQualities(item) {
  const fromTypes = Array.isArray(item?.types)
    ? item.types.map((t) => (typeof t === 'string' ? t : t?.type)).filter(Boolean)
    : []
  const fromList = Array.isArray(item?.qualitys) ? item.qualitys.filter(Boolean) : []
  const raw = fromTypes.length ? fromTypes : fromList
  const set = new Set(raw.map(String))
  return QUALITY_LADDER.filter((q) => set.has(q))
}

function pickTargetQuality(item, preferred, { exact = true } = {}) {
  const want = String(preferred || 'flac').trim() || 'flac'
  const available = pickOnlineQualities(item)
  if (available.includes(want)) return want
  if (!available.length) return want
  if (exact) return ''
  const betterOrEqual = available.filter((q) => qualityRank(q) <= qualityRank(want))
  if (betterOrEqual.length) return betterOrEqual[0]
  if (isLosslessQuality(want)) return want
  return available[0] || want
}

/** 当前激活音源对各目标音质的声明支持情况（仅作提示，非硬限制） */
export function getUpgradeTargetSourceSupport(userId) {
  const allowed = getStoredActiveSourceIds(userId)
  const merged = getMergedSources(allowed)
  const byQuality = {}
  for (const q of UPGRADE_TARGET_QUALITIES) {
    byQuality[q] = {
      quality: q,
      label: qualityLabel(q) || q,
      available: false,
      platforms: [],
      sourceCount: 0,
      hint: '',
    }
  }

  const platformHits = new Map()
  for (const [plat, info] of Object.entries(merged || {})) {
    const qs = Array.isArray(info?.qualitys) ? info.qualitys : []
    const name = info?.name || plat
    for (const q of qs) {
      if (!byQuality[q]) continue
      if (!platformHits.has(q)) platformHits.set(q, new Set())
      platformHits.get(q).add(name)
    }
  }

  for (const q of UPGRADE_TARGET_QUALITIES) {
    const plats = [...(platformHits.get(q) || [])]
    byQuality[q].available = plats.length > 0
    byQuality[q].platforms = plats
    byQuality[q].sourceCount = plats.length
    byQuality[q].hint = plats.length
      ? `已激活音源声明支持：${plats.join('、')}`
      : '当前激活音源未声明此音质（仍可尝试，以实际匹配为准）'
  }

  return {
    targets: UPGRADE_TARGET_QUALITIES.map((q) => byQuality[q]),
    formatGroups: Object.values(FORMAT_GROUPS).map((g) => ({
      id: g.id,
      label: g.label,
      exts: g.exts,
    })),
  }
}

/**
 * 扫描音乐库：格式芯片按「库内实际存在的格式」展示；
 * 候选列表再按目标音质过滤「还能往上升」的曲目。
 */
export function scanLossyLibraryTracks(userId, {
  preferredQuality = 'flac',
  formatFilter = 'all',
  limit = 2000,
} = {}) {
  const dirs = getMusicPathsForUser(userId)
  const tracks = getAllCachedTracks(dirs) || []
  const preferred = String(preferredQuality || 'flac').trim() || 'flac'
  const filterId = normalizeFormatFilter(formatFilter)
  const max = Math.min(Math.max(1, Number(limit) || 2000), 5000)

  /** 库内全部格式统计（不论目标） */
  const libraryFormatCounts = {}
  const allByFormat = []
  const upgradable = []
  let alreadyOkCount = 0
  let skippedNoTitle = 0

  for (const t of tracks) {
    const ext = trackExt(t) || 'other'
    const local = resolveLocalQuality(t)
    const { title, artist } = resolveTitleArtist(t)
    libraryFormatCounts[ext] = (libraryFormatCounts[ext] || 0) + 1

    if (!title) {
      skippedNoTitle += 1
      continue
    }

    const fileName = t.fileName || path.basename(t.filePath || '')
    const guard = inspectUpgradeTagFilenameConflict({
      filePath: t.filePath,
      fileName,
      title,
      artist,
    })

    const entry = {
      filePath: t.filePath,
      fileName,
      title,
      artist,
      album: String(t.album || '').trim(),
      format: ext,
      localQuality: local.quality || '',
      localLabel: local.label || (ext ? ext.toUpperCase() : '未知'),
      size: Number(t.size) || 0,
      isLossless: LOSSLESS_EXTS.has(ext),
      tagConflict: guard.blocked === true,
      tagConflictCode: guard.blocked ? (guard.code || 'TAG_FILENAME_CONFLICT') : '',
      tagConflictReason: guard.blocked ? (guard.reason || '') : '',
      filenameHint: guard.filenameHint || fileName,
    }
    allByFormat.push(entry)

    if (!canUpgradeToPreferred(t, preferred)) {
      if (local.quality && isAlreadyAtOrAbove(local.quality, preferred)) {
        alreadyOkCount += 1
      }
      continue
    }
    upgradable.push(entry)
  }

  // 疑似错标前置展示，方便用户在弹窗顶部直观核查
  const filtered = upgradable
    .filter((c) => formatMatchesFilter(c.format, filterId))
    .sort((a, b) => (a.tagConflict === b.tagConflict ? 0 : (a.tagConflict ? -1 : 1)))
  const candidates = filtered.slice(0, max)
  const tagConflictCount = candidates.filter((c) => c.tagConflict).length

  // 芯片数量 = 库内该格式总数（每种扩展名只计一次，避免翻倍）
  const libraryGroupCounts = {
    all: tracks.length,
    lossy: 0,
  }
  for (const [ext, count] of Object.entries(libraryFormatCounts)) {
    const n = Number(count) || 0
    libraryGroupCounts[ext] = n
    if (LOSSY_EXTS.has(ext)) libraryGroupCounts.lossy += n
  }
  // 多扩展名旧分组（如 aac=m4a+aac）按并集汇总，不覆盖单扩展名字段
  for (const [id, group] of Object.entries(FORMAT_GROUPS)) {
    if (id === 'all' || id === 'lossy') continue
    if (group.exts.length === 1 && group.exts[0] === id) continue
    libraryGroupCounts[id] = group.exts.reduce((sum, e) => sum + (libraryFormatCounts[e] || 0), 0)
  }

  // 相对当前目标，各格式还可升级多少（提示用）
  const upgradeGroupCounts = { all: upgradable.length, lossy: 0 }
  for (const c of upgradable) {
    upgradeGroupCounts[c.format] = (upgradeGroupCounts[c.format] || 0) + 1
    if (LOSSY_EXTS.has(c.format)) upgradeGroupCounts.lossy += 1
  }
  for (const [id, group] of Object.entries(FORMAT_GROUPS)) {
    if (id === 'all' || id === 'lossy') continue
    if (group.exts.length === 1 && group.exts[0] === id) continue
    upgradeGroupCounts[id] = group.exts.reduce((sum, e) => sum + (upgradeGroupCounts[e] || 0), 0)
  }

  // 动态格式列表：全部 + 全部有损（若有）+ 库里出现的每种扩展名
  const formatGroups = [
    { id: 'all', label: '全部格式', exts: Object.keys(libraryFormatCounts) },
  ]
  if (libraryGroupCounts.lossy > 0) {
    formatGroups.push({
      id: 'lossy',
      label: '全部有损',
      exts: [...LOSSY_EXTS],
    })
  }
  const sortedExts = Object.keys(libraryFormatCounts).sort((a, b) => {
    const ca = libraryFormatCounts[b] - libraryFormatCounts[a]
    if (ca !== 0) return ca
    return a.localeCompare(b)
  })
  for (const ext of sortedExts) {
    if (!ext || ext === 'other') continue
    formatGroups.push({
      id: ext,
      label: ext.toUpperCase(),
      exts: [ext],
    })
  }
  if (libraryFormatCounts.other) {
    formatGroups.push({ id: 'other', label: '其它', exts: ['other'] })
  }

  const support = getUpgradeTargetSourceSupport(userId)
  const filteredLibrary = allByFormat.filter((c) => formatMatchesFilter(c.format, filterId))

  return {
    preferredQuality: preferred,
    formatFilter: filterId,
    totalTracked: tracks.length,
    losslessCount: alreadyOkCount,
    alreadyOkCount,
    skippedNoTitle,
    truncated: filtered.length > max,
    candidateCount: candidates.length,
    tagConflictCount,
    filteredLibraryCount: filteredLibrary.length,
    allLossyCount: libraryGroupCounts.lossy || 0,
    allUpgradableCount: upgradable.length,
    formatCounts: libraryFormatCounts,
    libraryFormatCounts,
    /** 芯片显示用：库内格式数量 */
    groupCounts: libraryGroupCounts,
    libraryGroupCounts,
    /** 相对当前目标可升级数量 */
    upgradeGroupCounts,
    candidates,
    targetSupport: support.targets,
    formatGroups,
  }
}

async function mapPool(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length)
  let cursor = 0
  const workers = Math.max(1, Math.min(concurrency, list.length || 1))
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= list.length) break
      results[idx] = await fn(list[idx], idx)
    }
  }))
  return results
}

/**
 * 在单个音源下按平台搜；命中可升级目标音质则返回，否则注明「找到歌但无目标音质」。
 */
async function matchTrackOnSource({
  title,
  artist,
  localQuality,
  preferred,
  exactQuality,
  userId,
  sourceId = null,
}) {
  const allow = sourceId ? [String(sourceId)] : null
  const platforms = sourceId
    ? listPlatformsForSource(userId, sourceId)
    : listOnlinePlatforms(userId)
  let sawMatchButNoQuality = false
  let sawArtistMismatch = false
  const requireArtistMatch = Boolean(artist && !isPlaceholderName(artist))

  for (const plat of platforms) {
    try {
      const diagnostics = { artistMismatchCount: 0 }
      const item = await findCrossPlatformMatch({
        name: title,
        singer: artist,
        artist,
        platform: plat,
        allowedSourceIds: allow,
        requireArtistMatch,
        diagnostics,
      })
      if (diagnostics.artistMismatchCount > 0) sawArtistMismatch = true
      if (!item) continue
      if (requireArtistMatch && !isArtistConsistentForUpgrade(artist, item.singer || item.artist)) {
        sawArtistMismatch = true
        continue
      }
      const target = pickTargetQuality(item, preferred, { exact: exactQuality })
      if (!target) {
        sawMatchButNoQuality = true
        continue
      }
      const better = localQuality
        ? qualityRank(target) < qualityRank(localQuality)
        : isLosslessQuality(target)
      if (!better) {
        sawMatchButNoQuality = true
        continue
      }
      return { item, target, sourceApiId: sourceId || '', sawMatchButNoQuality: false, sawArtistMismatch: false }
    } catch {
      // try next platform
    }
  }
  return { item: null, target: '', sourceApiId: '', sawMatchButNoQuality, sawArtistMismatch }
}

/**
 * 将本地曲目匹配到在线可下载的目标（或更高）音质。
 * 顺序：用户激活列表里的「当前源」先搜各平台；匹配不到目标音质再试其它激活源
 * （有的源没有母带，有的有）。
 */
export async function matchQualityUpgradeTracks({
  tracks = [],
  preferredQuality = 'flac',
  userId = null,
  concurrency = 2,
  exactQuality = true,
} = {}) {
  const preferred = String(preferredQuality || 'flac').trim() || 'flac'
  const activeIds = [...new Set(getStoredActiveSourceIds(userId).map(String).filter(Boolean))]
  // 「当前源」：运行时正在用的音源优先；否则用激活列表末项（后激活的）
  const currentId = String(getActiveSource()?.id || '').trim()
  let sourcePasses = activeIds.length ? activeIds : [null]
  if (activeIds.length) {
    const prefer = currentId && activeIds.includes(currentId)
      ? currentId
      : activeIds[activeIds.length - 1]
    sourcePasses = [prefer, ...activeIds.filter((id) => id !== prefer)]
  }
  const anyPlatforms = sourcePasses.some((id) => (
    id ? listPlatformsForSource(userId, id).length : listOnlinePlatforms(userId).length
  ))
  if (!anyPlatforms) {
    const err = new Error('当前没有可用音源平台，请先在设置中激活音源')
    err.code = 'NO_ACTIVE_SOURCE'
    throw err
  }

  const matched = []
  const unmatched = []
  const wantLabel = qualityLabel(preferred) || preferred

  await mapPool(tracks, concurrency, async (raw) => {
    const filePath = String(raw?.filePath || '').trim()
    const title = String(raw?.title || raw?.name || '').trim()
    const artist = String(raw?.artist || raw?.singer || '').trim()
    const localQuality = String(raw?.localQuality || '').trim()
    const localLabel = String(raw?.localLabel || '').trim()

    if (!filePath || !title) {
      unmatched.push({
        filePath,
        title,
        artist,
        reason: '缺少歌名或路径',
      })
      return
    }

    const guard = inspectUpgradeTagFilenameConflict({
      filePath,
      fileName: raw?.fileName,
      title,
      artist,
    })
    if (guard.blocked) {
      unmatched.push({
        filePath,
        title,
        artist,
        localQuality,
        localLabel,
        code: guard.code,
        reason: guard.reason,
      })
      return
    }

    const matchTitle = guard.effectiveTitle || title
    const matchArtist = guard.effectiveArtist

    let bestItem = null
    let bestTarget = ''
    let bestSourceApiId = ''
    let sawMatchButNoQuality = false
    let sawArtistMismatch = false

    // 允许降档时：先全源找「目标档」，都没有再全源降档，避免第一个源的普通 flac 挡住其它源的母带
    const phases = exactQuality ? [true] : [true, false]

    outer:
    for (const exact of phases) {
      for (const sourceId of sourcePasses) {
        const hit = await matchTrackOnSource({
          title: matchTitle,
          artist: matchArtist,
          localQuality,
          preferred,
          exactQuality: exact,
          userId,
          sourceId,
        })
        if (hit.sawMatchButNoQuality) sawMatchButNoQuality = true
        if (hit.sawArtistMismatch) sawArtistMismatch = true
        if (hit.item && hit.target) {
          bestItem = hit.item
          bestTarget = hit.target
          bestSourceApiId = hit.sourceApiId || ''
          break outer
        }
      }
    }

    if (!bestItem || !bestTarget) {
      const reason = sawMatchButNoQuality
        ? `已在多个音源找到同名曲，但均未提供优于本地的目标音质 ${wantLabel}`
        : (sawArtistMismatch && matchArtist
          ? `找到同名曲，但在线候选歌手与本地歌手「${matchArtist}」不一致，已拦截防串歌`
          : `未匹配到可升级为 ${wantLabel} 的在线资源`)
      unmatched.push({
        filePath,
        title,
        artist,
        localQuality,
        localLabel,
        ...(sawArtistMismatch && !sawMatchButNoQuality ? { code: 'ARTIST_MISMATCH' } : {}),
        reason,
      })
      return
    }

    const declared = pickOnlineQualities(bestItem)
    matched.push({
      filePath,
      title,
      artist: matchArtist || artist,
      localQuality,
      localLabel,
      targetQuality: bestTarget,
      targetLabel: qualityLabel(bestTarget) || bestTarget,
      source: bestItem.source || '',
      sourceApiId: bestSourceApiId,
      onlineQualities: declared,
      qualityDeclared: declared.includes(bestTarget),
      onlineItem: bestItem,
    })
  })

  return { preferredQuality: preferred, matched, unmatched }
}

/** 生成可交给 download enqueue / playlist job 的任务对象 */
export function buildUpgradeDownloadTasks(matchedRows, {
  preferredQuality = 'flac',
  strategy = 'none',
  floorQuality = '',
  keepOriginal = false,
} = {}) {
  const preferred = String(preferredQuality || 'flac').trim() || 'flac'
  const policy = strategy === 'cascade' || strategy === 'floor' ? 'cascade' : 'none'
  const tasks = []

  for (const row of matchedRows || []) {
    const item = row.onlineItem || {}
    const target = String(row.targetQuality || preferred).trim() || preferred
    const source = item.source || row.source || ''
    const songId = item.songId ?? item.songmid ?? item.hash ?? item.copyrightId ?? item.id
    const cleanRowArtist = isPlaceholderName(row.artist) ? '' : String(row.artist || '').trim()
    const cleanItemSinger = isPlaceholderName(item.singer) ? '' : String(item.singer || '').trim()
    const cleanItemAlbum = isPlaceholderName(item.album || item.albumName)
      ? ''
      : String(item.album || item.albumName || '').trim()
    const cleanItemAlbumArtist = isPlaceholderName(item.albumArtist)
      ? ''
      : String(item.albumArtist || '').trim()
    const effectiveSinger = cleanItemSinger || cleanRowArtist
    tasks.push({
      name: item.name || row.title,
      singer: effectiveSinger,
      source,
      album: cleanItemAlbum,
      albumArtist: cleanItemAlbumArtist || effectiveSinger,
      interval: item.interval || '',
      quality: target,
      songId,
      hash: item.hash || '',
      songmid: item.songmid || '',
      strMediaMid: item.strMediaMid || '',
      copyrightId: item.copyrightId || '',
      albumAudioId: item.albumAudioId || '',
      duration: item.duration || '',
      musicId: item.musicId || '',
      rid: item.rid || '',
      dcTargetId: item.dcTargetId || '',
      albumId: item.albumId || item.albumMid || item.albummid || '',
      albumMid: item.albumMid || item.albummid || item.albumId || '',
      albummid: item.albummid || item.albumMid || item.albumId || '',
      id: item.id,
      img: item.img || item.picUrl || '',
      picUrl: item.picUrl || item.img || '',
      types: item.types || [],
      qualitys: item.qualitys || item.types?.map((t) => t.type) || [],
      preferredQuality: preferred,
      qualityPolicy: policy,
      qualityFloor: strategy === 'floor' ? (floorQuality || '') : '',
      autoCascade: policy === 'cascade',
      // 匹配阶段命中的音源优先取链；失败时下载队列仍可换其它激活源
      sourceApiId: row.sourceApiId || '',
      replacePath: row.filePath,
      forceOverwrite: true,
      keepOriginal: keepOriginal === true,
      listName: '音质升级',
    })
  }
  return tasks
}
