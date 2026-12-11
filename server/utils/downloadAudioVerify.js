/**
 * 下载期成品身份校验：防止上游聚合音源返回完全无关的错歌音频
 * （如请求 A 曲却吐出自带 `未知 / 容祖儿` 标签且时长显著偏离的 B 曲）。
 */
import { canonicalizeTitle } from '../shared/songIdentity.js'
import { toSimplified } from '../shared/zhT2s.js'
import { isArtistConsistent } from './crossPlatformMatch.js'
import { isPlaceholderName } from './filenameParse.js'

const LIVE_OR_EXTENDED_TITLE_RE = /(?:live|现场|演唱会|concert|dj\b|串烧|medley|extended|remix|mix|完整版|加长版|组曲)/i
const COMPILATION_ARTIST_RE = /^(?:群星(?:\s*[（(][^）)]*[）)])?|various\s*artists?|v\.?\s*a\.?|华语群星|欧美群星|日韩群星)$/i
const CJK_RE = /[\u4e00-\u9fff]/

function normalizeComparableTitle(raw) {
  const s = String(raw || '').trim()
  if (!s) return { canonical: '', stripped: '', rawNorm: '' }
  const canonical = canonicalizeTitle(s, { stripVersions: true })
  const stripped = toSimplified(s)
    .toLowerCase()
    .replace(/[（(][^（）()]*[）)]/g, '')
    .replace(/[\[【][^\]】]*[\]】]/g, '')
    .replace(/[《》「」『』·・._\-–—'"`~!！?？,，。:：;；/／\\\s]+/g, '')
    .trim()
  const rawNorm = toSimplified(s)
    .toLowerCase()
    .replace(/[《》「」『』·・._\-–—'"`~!！?？,，。:：;；/／\\\s]+/g, '')
    .trim()
  return { canonical, stripped, rawNorm }
}

export function titlesCompatibleForDownload(expectedTitle, embeddedTitle) {
  const a = normalizeComparableTitle(expectedTitle)
  const b = normalizeComparableTitle(embeddedTitle)
  const pairs = [
    [a.canonical, b.canonical],
    [a.stripped, b.stripped],
    [a.rawNorm, b.rawNorm],
  ]
  for (const [x, y] of pairs) {
    if (!x || !y) continue
    if (x === y) return true
    if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return true
  }
  return false
}

function makeWrongAudioError(message, details = {}) {
  const err = new Error(message)
  err.code = 'WRONG_AUDIO'
  err.details = details
  return err
}

function cleanArtistField(raw) {
  const s = String(raw || '').trim()
  if (!s || isPlaceholderName(s) || COMPILATION_ARTIST_RE.test(s)) return ''
  return s
}

/**
 * 纯函数校验：对比下载任务目标身份与音频文件原始内嵌标签 + 实测时长。
 * 返回 null 表示放行；返回带 `code: 'WRONG_AUDIO'` 的 Error 表示应拒收换源。
 */
export function evaluateDownloadedAudioIdentity({
  expectedTitle = '',
  expectedArtist = '',
  expectedSec = 0,
  embeddedTitle = '',
  embeddedArtist = '',
  actualSec = 0,
} = {}) {
  const expTitle = String(expectedTitle || '').trim()
  const expArtist = cleanArtistField(expectedArtist)
  const embTitleRaw = String(embeddedTitle || '').trim()
  const embArtistRaw = String(embeddedArtist || '').trim()
  const embArtistReal = cleanArtistField(embArtistRaw)

  const expSec = Number(expectedSec) || 0
  const actSec = Number(actualSec) || 0
  const hasDurationPair = expSec >= 30 && actSec > 0
  const diffSec = hasDurationPair ? Math.abs(actSec - expSec) : 0

  const hasEmbTitle = Boolean(embTitleRaw)
  const embTitleIsPlaceholder = Boolean(hasEmbTitle && isPlaceholderName(embTitleRaw))
  const embTitleReal = (hasEmbTitle && !embTitleIsPlaceholder) ? embTitleRaw : ''

  const titleMatched = (expTitle && hasEmbTitle)
    ? titlesCompatibleForDownload(expTitle, embTitleRaw)
    : false
  const artistMatched = (expArtist && embArtistReal)
    ? isArtistConsistent(expArtist, embArtistReal)
    : false

  // 1) 原生内嵌标签明确冲突拦截（即使原标签歌名为 "未知"，只要原歌手为非占位真实歌手如 "容祖儿" 同样拦截）
  if (expTitle && hasEmbTitle && !titleMatched) {
    if (embArtistReal && expArtist && !artistMatched) {
      return makeWrongAudioError(
        `上游返回音频标签（${embArtistReal} - ${embTitleRaw}）与目标曲目（${expArtist} - ${expTitle}）冲突，疑似错曲`,
        {
          reason: 'EMBEDDED_TAG_CONFLICT',
          expectedTitle: expTitle,
          expectedArtist: expArtist,
          embeddedTitle: embTitleRaw,
          embeddedArtist: embArtistReal,
          expectedSec: expSec,
          actualSec: actSec,
        },
      )
    }

    // 目标缺歌手，但上游自带占位歌名（如 "未知"）+ 真实歌手（如 "容祖儿"），且目标本身并非该占位真歌
    if (!expArtist && embArtistReal && embTitleIsPlaceholder && !isPlaceholderName(expTitle)) {
      return makeWrongAudioError(
        `上游返回音频标签（${embArtistReal} - ${embTitleRaw}）与目标曲目（${expTitle}）冲突，疑似错曲`,
        {
          reason: 'EMBEDDED_PLACEHOLDER_TAG_CONFLICT',
          expectedTitle: expTitle,
          embeddedTitle: embTitleRaw,
          embeddedArtist: embArtistReal,
          expectedSec: expSec,
          actualSec: actSec,
        },
      )
    }

    // 同歌手（或目标无歌手）但上游带非占位真实歌名且与目标完全不同，叠加显著时长偏差或同中文字符集零重合
    if (embTitleReal) {
      const sameCjkScript = CJK_RE.test(expTitle) && CJK_RE.test(embTitleReal)
      if ((hasDurationPair && diffSec > 15) || (sameCjkScript && !expArtist && embArtistReal)) {
        return makeWrongAudioError(
          `上游返回音频歌名（${embTitleReal}）与目标（${expTitle}）不符，疑似错曲`,
          {
            reason: 'EMBEDDED_TITLE_MISMATCH',
            expectedTitle: expTitle,
            expectedArtist: expArtist,
            embeddedTitle: embTitleReal,
            embeddedArtist: embArtistReal,
            expectedSec: expSec,
            actualSec: actSec,
          },
        )
      }
    }
  }

  // 同歌名但歌手不符且伴随明显时长偏差（排除同录音多版本/OST 署名差异，精准拦翻唱串歌）
  if (expArtist && embArtistReal && !artistMatched && hasDurationPair && diffSec > 20) {
    return makeWrongAudioError(
      `上游返回音频歌手（${embArtistReal}）与目标歌手（${expArtist}）不符且时长偏差 ${Math.round(diffSec)}s，疑似错曲`,
      {
        reason: 'EMBEDDED_ARTIST_DURATION_MISMATCH',
        expectedTitle: expTitle,
        expectedArtist: expArtist,
        embeddedTitle: embTitleRaw,
        embeddedArtist: embArtistReal,
        expectedSec: expSec,
        actualSec: actSec,
      },
    )
  }

  // 2) 时长显著偏差拦截（仅当预期时长 >= 30s 且实测时长有效）
  if (hasDurationPair) {
    const tagExplicitlyMatched = Boolean(titleMatched && (!expArtist || !embArtistReal || artistMatched))
    const tagHasAnyMismatch = Boolean(
      (expTitle && hasEmbTitle && !titleMatched)
      || (expArtist && embArtistReal && !artistMatched),
    )

    // 2a) 有内嵌标签不匹配叠加明显偏差（> max(20s, 15%) 或 > max(25s, 20%)）
    const tagAssistedThreshold = Math.max(20, expSec * 0.15)
    if (tagHasAnyMismatch && diffSec > tagAssistedThreshold) {
      return makeWrongAudioError(
        `上游返回音频时长（${Math.round(actSec)}s）与预期（${Math.round(expSec)}s）偏差过大且标签不符，疑似错曲`,
        {
          reason: 'DURATION_AND_TAG_MISMATCH',
          expectedTitle: expTitle,
          expectedArtist: expArtist,
          embeddedTitle: embTitleRaw,
          embeddedArtist: embArtistReal,
          expectedSec: expSec,
          actualSec: actSec,
          diffSec,
        },
      )
    }

    // 2b) 无标签（或标签未明确命中）时的严格偏差上限；对 Live/DJ/Remix 放宽阈值防误杀
    if (!tagExplicitlyMatched) {
      const isFlexibleVersion = LIVE_OR_EXTENDED_TITLE_RE.test(expTitle)
      const strictThreshold = isFlexibleVersion
        ? Math.max(90, expSec * 0.6)
        : Math.max(45, expSec * 0.35)
      if (diffSec > strictThreshold) {
        return makeWrongAudioError(
          `上游返回音频时长（${Math.round(actSec)}s）与预期（${Math.round(expSec)}s）偏差达 ${Math.round(diffSec)}s，疑似错曲`,
          {
            reason: 'DURATION_EXTREME_MISMATCH',
            expectedTitle: expTitle,
            expectedArtist: expArtist,
            embeddedTitle: embTitleRaw,
            embeddedArtist: embArtistReal,
            expectedSec: expSec,
            actualSec: actSec,
            diffSec,
          },
        )
      }
    }
  }

  return null
}

/**
 * 读取暂存音频文件的原生内嵌标签并执行错曲拦截判定。
 */
export async function verifyDownloadedAudioFile(filePath, {
  title = '',
  artist = '',
  expectedSec = 0,
  actualSec = 0,
} = {}) {
  let embeddedTitle = ''
  let embeddedArtist = ''
  try {
    const { parseFile } = await import('music-metadata')
    const mm = await parseFile(filePath, { duration: false, skipCovers: true })
    const c = mm?.common || {}
    embeddedTitle = String(c.title || '').trim()
    embeddedArtist = Array.isArray(c.artists) && c.artists.length
      ? c.artists.map((x) => String(x || '').trim()).filter(Boolean).join(' / ')
      : String(c.artist || '').trim()
  } catch {
    // 无内嵌标签或解析失败时仍继续执行时长偏差校验
  }
  return evaluateDownloadedAudioIdentity({
    expectedTitle: title,
    expectedArtist: artist,
    expectedSec,
    embeddedTitle,
    embeddedArtist,
    actualSec,
  })
}
