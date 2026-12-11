/**
 * 跨平台同曲匹配：当前平台拿不到目标音质时，先搜其它平台同名曲再试同档，最后才降档。
 */
import { searchMusic, AVAILABLE_SOURCES } from '../plugin/onlineMediaRegistry.js'
import { getDisplaySources } from './displaySources.js'
import { buildMusicInfo } from './musicInfo.js'
import { splitArtists } from './artistTag.js'
import { isPlaceholderName } from './filenameParse.js'
import { toSimplified } from '../shared/zhT2s.js'
import {
  isSourcePlatformEnabled,
  platformsDeclaredBySource,
  PLATFORM_ORDER,
} from './enabledPlatforms.js'

const MIN_MATCH_SCORE = 60

function normalizeMatchText(s) {
  return toSimplified(String(s || ''))
    .toLowerCase()
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\[【].*?[\]】]/g, '')
    .replace(/[\s·・._\-–—'"`~!！?？,，。:：;；/／\\]+/g, '')
    .trim()
}

/** 提取可比对的歌手 token 列表（含拆分多歌手与括号别名、繁转简、去标点空白） */
export function extractComparableArtistTokens(raw) {
  const text = String(raw || '').trim()
  if (!text || isPlaceholderName(text)) return []
  const tokens = new Set()
  const addToken = (piece) => {
    const clean = toSimplified(String(piece || ''))
      .toLowerCase()
      .replace(/[\s·・._\-–—'"`~!！?？,，。:：;；/／\\（）()【】[\]]+/g, '')
      .trim()
    if (clean && !isPlaceholderName(clean)) tokens.add(clean)
  }

  for (const part of splitArtists(text)) {
    const trimmed = String(part || '').trim()
    if (!trimmed || isPlaceholderName(trimmed)) continue
    // 提取括号内外别名，如 "周杰伦 (Jay Chou)" -> "周杰伦" + "jaychou"
    const parenRe = /[（(]([^（）()]+)[）)]/g
    let m
    while ((m = parenRe.exec(trimmed))) {
      addToken(m[1])
    }
    const outer = trimmed.replace(/[（(][^（）()]*[）)]/g, ' ').trim()
    addToken(outer)
    addToken(trimmed)
  }
  return [...tokens]
}

/** 判断两个歌手串是否一致（存在同名或高占比包含的歌手 token） */
export function isArtistConsistent(localArtist, candidateArtist) {
  const localTokens = extractComparableArtistTokens(localArtist)
  if (!localTokens.length) return true
  const candTokens = extractComparableArtistTokens(candidateArtist)
  if (!candTokens.length) return false

  for (const lt of localTokens) {
    for (const ct of candTokens) {
      if (lt === ct) return true
      if (lt.length >= 2 && ct.length >= 2 && (lt.includes(ct) || ct.includes(lt))) {
        const ratio = Math.min(lt.length, ct.length) / Math.max(lt.length, ct.length)
        if (ratio >= 0.5) return true
      }
    }
  }
  return false
}

export function trackNameArtistScore(candidate, name, artist, { requireArtistMatch = false } = {}) {
  const cn = normalizeMatchText(candidate?.name || candidate?.songname || '')
  const caRaw = candidate?.singer || candidate?.artist || ''
  const ca = normalizeMatchText(caRaw)
  const n = normalizeMatchText(name)
  const aRaw = String(artist || '').trim()
  const a = normalizeMatchText(aRaw)
  if (!cn || !n) return 0
  let score = 0
  if (cn === n) score += 100
  else if (cn.includes(n) || n.includes(cn)) score += 60
  else return 0

  const hasKnownLocalArtist = Boolean(a && !isPlaceholderName(aRaw))
  if (hasKnownLocalArtist) {
    const artistConsistent = isArtistConsistent(aRaw, caRaw)
    if (requireArtistMatch && !artistConsistent) return 0
    const artistMatched = artistConsistent || Boolean(ca && (ca === a || ca.includes(a) || a.includes(ca)))
    if (artistMatched) score += 40
    else if (ca) score += 5
  }
  return score
}

export function listOnlinePlatforms(userId = null, exclude = []) {
  const skip = new Set((exclude || []).map(String).filter(Boolean))
  skip.add('local')
  const map = getDisplaySources(userId) || AVAILABLE_SOURCES
  const keys = Object.keys(map).filter((k) => k && !skip.has(k) && AVAILABLE_SOURCES[k])
  // 稳定顺序，与设置页平台顺序一致
  const ordered = PLATFORM_ORDER.filter((k) => keys.includes(k))
  const rest = keys.filter((k) => !ordered.includes(k))
  return [...ordered, ...rest]
}

/** 某激活音源可用的平台（脚本声明 ∩ 用户开关），用于「锁源后穷尽平台」 */
export function listPlatformsForSource(userId = null, sourceId = null, exclude = []) {
  const sid = String(sourceId || '').trim()
  if (!sid) return listOnlinePlatforms(userId, exclude)
  const skip = new Set((exclude || []).map(String).filter(Boolean))
  skip.add('local')
  const declared = platformsDeclaredBySource(sid)
  return declared.filter((k) => {
    if (!k || skip.has(k) || !AVAILABLE_SOURCES[k]) return false
    if (userId && !isSourcePlatformEnabled(userId, sid, k)) return false
    return true
  })
}

function searchKeywords(name, artist) {
  const n = String(name || '').trim()
  const a = String(artist || '').trim()
  const list = []
  if (n && a) list.push(`${n} ${a}`)
  if (n) list.push(n)
  return [...new Set(list.filter(Boolean))]
}

/**
 * 在指定平台搜最匹配的一首；分数不足则返回 null。
 * allowedSourceIds：限定只用这些插件音源（用于「先当前源、再其它源」）。
 */
export async function findCrossPlatformMatch({
  name,
  singer,
  artist,
  platform,
  limit = 12,
  allowedSourceIds = null,
  requireArtistMatch = false,
  diagnostics = null,
} = {}) {
  const plat = String(platform || '').trim()
  if (!plat || plat === 'local') return null
  const title = String(name || '').trim()
  const rawArt = String(singer || artist || '').trim()
  const art = isPlaceholderName(rawArt) ? '' : rawArt
  if (!title) return null

  const searchOpts = Array.isArray(allowedSourceIds) && allowedSourceIds.length
    ? { allowedSourceIds: allowedSourceIds.map(String).filter(Boolean) }
    : {}

  const enforceArtist = Boolean(requireArtistMatch && art)
  const earlyBreakScore = art ? 140 : 100

  let best = null
  let bestScore = 0
  for (const keyword of searchKeywords(title, art)) {
    try {
      const result = await searchMusic(keyword, plat, 1, Math.max(8, limit), searchOpts)
      for (const row of result?.list || []) {
        const score = trackNameArtistScore(row, title, art, { requireArtistMatch: enforceArtist })
        if (score === 0 && enforceArtist && diagnostics && typeof diagnostics === 'object') {
          const titleOnly = trackNameArtistScore(row, title, '')
          if (titleOnly >= MIN_MATCH_SCORE) {
            diagnostics.artistMismatchCount = (diagnostics.artistMismatchCount || 0) + 1
          }
        }
        if (score > bestScore) {
          bestScore = score
          best = row
        }
      }
      if (bestScore >= earlyBreakScore) break
    } catch {
      // try next keyword
    }
  }
  if (!best || bestScore < MIN_MATCH_SCORE) return null
  const source = best.source || plat
  return buildMusicInfo({ ...best, source })
}

/**
 * 按平台顺序找下一首可用同曲；excludePlatforms 为已试过的平台。
 * 传入 sourceId 时只在该音源支持的平台里找（锁源穷尽平台）。
 */
export async function findNextCrossPlatformMatch({
  name,
  singer,
  artist,
  userId = null,
  excludePlatforms = [],
  sourceId = null,
  allowedSourceIds = null,
  requireArtistMatch = false,
  diagnostics = null,
} = {}) {
  const platforms = sourceId
    ? listPlatformsForSource(userId, sourceId, excludePlatforms)
    : listOnlinePlatforms(userId, excludePlatforms)
  const effectiveAllowedSourceIds = Array.isArray(allowedSourceIds) && allowedSourceIds.length
    ? allowedSourceIds
    : (sourceId ? [sourceId] : null)
  for (const platform of platforms) {
    const hit = await findCrossPlatformMatch({
      name,
      singer,
      artist,
      platform,
      allowedSourceIds: effectiveAllowedSourceIds,
      requireArtistMatch,
      diagnostics,
    })
    if (hit) return hit
  }
  return null
}

/** 是否允许跨平台补源（默认开） */
export function isCrossPlatformSupplementEnabled(settings = {}) {
  return settings?.['download.isUseOtherSource'] !== 'false'
}
