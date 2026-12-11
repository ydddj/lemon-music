import fs from 'fs'
import path from 'path'
import { splitArtists } from './artistTag.js'
import { isPlaceholderName } from './filenameParse.js'
import { getPinyinInitial } from '../shared/pinyinInitial.js'

export function sanitizePathSegment(name) {
  const cleaned = String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return ''
  return cleaned
}

const VARIOUS_ARTISTS_DIR = '群星 (Various Artists)'

function parseTaskMeta(task = {}) {
  let meta = task.meta
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta || '{}') } catch { meta = {} }
  }
  return meta && typeof meta === 'object' ? meta : {}
}

/** 真实可用的目录名：去掉空串与「未知专辑」等占位 */
function usablePathSegment(raw) {
  const text = String(raw || '').trim()
  if (!text || isPlaceholderName(text)) return ''
  return sanitizePathSegment(text)
}

export function resolveDownloadGroupMode(settings = {}) {
  const mode = String(settings['download.savePathGroupBy'] || '').trim()
  if (
    mode === 'artist'
    || mode === 'album'
    || mode === 'artist-album'
    || mode === 'initial-artist'
    || mode === 'initial-artist-album'
  ) {
    return mode
  }
  if (settings['download.isSavePathGroupByListName'] === 'true') return 'album'
  return 'none'
}

function resolveGroupMode(settings = {}) {
  return resolveDownloadGroupMode(settings)
}

/** 多歌手归档到群星；单歌手取唯一署名（占位歌手视为无） */
function pickArtistSegment(task = {}) {
  const artists = splitArtists(task.singer || task.albumArtist || '')
  if (artists.length >= 2) return VARIOUS_ARTISTS_DIR
  const one = String(artists[0] || '').trim()
  if (!one || isPlaceholderName(one)) return ''
  return one
}

/** 专辑分组名：任务列优先，其次 meta；未知/空不建文件夹 */
function pickAlbumSegment(task = {}) {
  const meta = parseTaskMeta(task)
  return usablePathSegment(task.album || meta.album || '')
}

function pickGroupSegment(mode, task = {}) {
  if (mode === 'album') return pickAlbumSegment(task)
  if (mode === 'artist') return pickArtistSegment(task)
  return ''
}

function namesEqual(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'accent' }) === 0
}

/**
 * 把分组段接到 savePath 上；若末尾已是这些段（含同名套娃），先剥掉再只拼一层。
 * 例：download/专辑/专辑 + [专辑] → download/专辑
 *     download/周杰伦 + [周杰伦, 七里香] → download/周杰伦/七里香
 *     download/Z/周杰伦 + [Z, 周杰伦, 七里香] → download/Z/周杰伦/七里香
 *
 * @param {string} savePath
 * @param {string[]} [segments]
 * @param {{ minPrefixMatch?: number, stripRepeatFirst?: boolean, exactFirstSegment?: boolean }} [options]
 */
export function joinDownloadGroupSegments(savePath, segments = [], options = {}) {
  const segs = (Array.isArray(segments) ? segments : [])
    .map((s) => sanitizePathSegment(s))
    .filter(Boolean)
  if (!segs.length) return savePath

  const minPrefixMatch = Math.max(1, Math.min(segs.length, Number(options?.minPrefixMatch) || 1))
  const stripRepeatFirst = options?.stripRepeatFirst !== false
  const exactFirstSegment = options?.exactFirstSegment === true

  const segmentMatches = (actual, expected, segIdx) => {
    if (segIdx === 0 && exactFirstSegment) return String(actual || '') === String(expected || '')
    return namesEqual(actual, expected)
  }

  let root = path.resolve(savePath || '.')

  const collectTail = (dirPath) => {
    const out = []
    let cur = dirPath
    for (let i = 0; i < 64; i++) {
      const parent = path.dirname(cur)
      const base = path.basename(cur)
      if (!base || parent === cur) break
      out.unshift(base)
      cur = parent
    }
    return out
  }

  const tail = collectTail(root)

  // 末尾已匹配「分组路径前缀」的最长长度（满足 minPrefixMatch，避免单字首字母误剥普通父目录）
  let matchedPrefix = 0
  const max = Math.min(tail.length, segs.length)
  for (let n = max; n >= minPrefixMatch; n--) {
    let ok = true
    for (let i = 0; i < n; i++) {
      if (!segmentMatches(tail[tail.length - n + i], segs[i], i)) {
        ok = false
        break
      }
    }
    if (ok) {
      matchedPrefix = n
      break
    }
  }

  for (let i = 0; i < matchedPrefix; i++) {
    const parent = path.dirname(root)
    if (parent === root) break
    root = parent
  }

  // 若末尾连续套娃了完整的分组段（如 /Z/周杰伦/Z/周杰伦），继续剥离完整重复前缀
  if (matchedPrefix >= minPrefixMatch) {
    for (let guard = 0; guard < 16; guard++) {
      const curTail = collectTail(root)
      if (curTail.length < matchedPrefix) break
      let repeated = true
      for (let i = 0; i < matchedPrefix; i++) {
        if (!segmentMatches(curTail[curTail.length - matchedPrefix + i], segs[i], i)) {
          repeated = false
          break
        }
      }
      if (!repeated) break
      for (let i = 0; i < matchedPrefix; i++) {
        const parent = path.dirname(root)
        if (parent === root) break
        root = parent
      }
    }
  }

  // 单段或首段同名套娃：仅在允许剥首段时继续剥到不再是 segs[0]
  if (stripRepeatFirst) {
    while (segmentMatches(path.basename(root), segs[0], 0)) {
      const parent = path.dirname(root)
      if (parent === root) break
      root = parent
    }
  }

  const baseRoot = path.resolve(root)
  const joined = path.resolve(baseRoot, ...segs)
  const rootPrefix = baseRoot.endsWith(path.sep) ? baseRoot : `${baseRoot}${path.sep}`
  if (joined !== baseRoot && !joined.startsWith(rootPrefix)) {
    return path.resolve(savePath || '.')
  }
  return joined
}

/** 从任务或 meta 取出歌单文件夹名（循序/批量下载可选） */
function pickListName(task = {}) {
  if (task.listName) return task.listName
  const meta = parseTaskMeta(task)
  if (meta.listName) return meta.listName
  return ''
}

/** 根据设置解析下载保存目录（可在根目录下按首字母/歌手/专辑分子文件夹；可选歌单文件夹前缀） */
export function resolveDownloadGroupDir(savePath, settings, task) {
  const listName = usablePathSegment(pickListName(task))
  let base = savePath
  if (listName) {
    base = joinDownloadGroupSegments(savePath, [listName])
  }

  const mode = resolveGroupMode(settings)

  if (mode === 'initial-artist') {
    const artist = usablePathSegment(pickArtistSegment(task))
    if (!artist) return base
    const initial = getPinyinInitial(artist)
    return joinDownloadGroupSegments(base, [initial, artist], {
      minPrefixMatch: 2,
      stripRepeatFirst: false,
      exactFirstSegment: true,
    })
  }

  if (mode === 'initial-artist-album') {
    const artist = usablePathSegment(pickArtistSegment(task))
    const album = pickAlbumSegment(task)
    if (artist) {
      const initial = getPinyinInitial(artist)
      const segs = album ? [initial, artist, album] : [initial, artist]
      return joinDownloadGroupSegments(base, segs, {
        minPrefixMatch: 2,
        stripRepeatFirst: false,
        exactFirstSegment: true,
      })
    }
    if (album) return joinDownloadGroupSegments(base, [album])
    return base
  }

  if (mode === 'artist-album') {
    const artist = usablePathSegment(pickArtistSegment(task))
    const album = pickAlbumSegment(task)
    // 有专辑无歌手：仍按专辑落一层，避免再落到「未知专辑」
    if (artist && album) return joinDownloadGroupSegments(base, [artist, album])
    if (artist) return joinDownloadGroupSegments(base, [artist])
    if (album) return joinDownloadGroupSegments(base, [album])
    return base
  }

  const segment = usablePathSegment(pickGroupSegment(mode, task))
  if (!segment) return base
  return joinDownloadGroupSegments(base, [segment])
}

/** 目录段是否为占位名称（Unknown Artist / Unknown / 未知歌手 / Unknown Album / 未知专辑 等） */
export function isPlaceholderDirSegment(segment) {
  const s = String(segment || '').trim()
  if (!s) return false
  return isPlaceholderName(s)
}

function findContainingMediaRoot(targetPath, roots = []) {
  const resolvedTarget = path.resolve(String(targetPath || ''))
  if (!resolvedTarget) return ''
  const normalizedRoots = [...new Set(
    (Array.isArray(roots) ? roots : [])
      .map((r) => String(r || '').trim())
      .filter(Boolean)
      .map((r) => path.resolve(r)),
  )].sort((a, b) => b.length - a.length)

  for (const root of normalizedRoots) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
    if (resolvedTarget.startsWith(prefix)) return root
  }
  return ''
}

function isDirAncestorWithinRootSafe(targetDir, rootDir) {
  try {
    const realRoot = fs.realpathSync(rootDir)
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`
    const resolvedTarget = path.resolve(targetDir)
    const resolvedRoot = path.resolve(rootDir)
    const logicalPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(logicalPrefix)) {
      return false
    }
    // 沿根向目标逐段检查已存在路径，拦截悬空或外指符号链接
    const rel = path.relative(resolvedRoot, resolvedTarget)
    const parts = rel ? rel.split(path.sep).filter(Boolean) : []
    let cur = resolvedRoot
    for (const part of parts) {
      cur = path.join(cur, part)
      let st
      try {
        st = fs.lstatSync(cur)
      } catch {
        break
      }
      if (st.isSymbolicLink()) {
        try {
          const resolvedLink = fs.realpathSync(cur)
          if (resolvedLink !== realRoot && !resolvedLink.startsWith(rootPrefix)) return false
        } catch {
          return false
        }
      }
    }
    return true
  } catch {
    return false
  }
}

/**
 * 判断文件路径是否位于占位子目录下（仅检查允许媒体根目录之下的相对目录段；
 * 未提供根目录或未命中根目录时，保守检查文件上层最多 3 级目录名）。
 */
export function isPathInPlaceholderDir(filePath, roots = []) {
  const raw = String(filePath || '').trim()
  if (!raw) return { inPlaceholder: false, mediaRoot: '', matchedSegments: [] }
  const resolvedFile = path.resolve(raw)
  const dirPath = path.dirname(resolvedFile)
  const mediaRoot = findContainingMediaRoot(resolvedFile, roots)

  let segments = []
  if (mediaRoot) {
    const rel = path.relative(mediaRoot, dirPath)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      segments = rel.split(path.sep).filter(Boolean)
    }
  } else {
    let cur = dirPath
    for (let i = 0; i < 3; i++) {
      const parent = path.dirname(cur)
      const base = path.basename(cur)
      if (!base || parent === cur) break
      segments.unshift(base)
      cur = parent
    }
  }

  const matchedSegments = segments.filter((seg) => isPlaceholderDirSegment(seg))
  return {
    inPlaceholder: matchedSegments.length > 0,
    mediaRoot,
    matchedSegments,
  }
}

/**
 * 音质升级落盘路径解析：
 * - 普通目录保持原位替换（保留原目录与主文件名，仅更新扩展名）；
 * - 若原 replacePath 位于 Unknown Artist / Unknown / 未知歌手 / Unknown Album / 未知专辑 等占位目录，
 *   且开启了 download.savePathGroupBy 分组并具备真实非占位歌手/专辑信息，则按 resolveDownloadGroupDir()
 *   归位到规范目标目录（剥离「音质升级」listName，严防越界与符号链接逃逸）。
 */
export function resolveUpgradeReplaceTarget({
  replacePath = '',
  task = {},
  meta = {},
  settings = {},
  ext = '',
  savePath = '',
  musicPaths = [],
  buildFallbackFileName = null,
} = {}) {
  const rawReplace = String(replacePath || '').trim()
  if (!rawReplace) return { filePath: '', relocated: false, mediaRoot: '' }

  const oldDir = path.dirname(rawReplace)
  const rawBase = path.basename(rawReplace, path.extname(rawReplace))
  const safeExt = String(ext || path.extname(rawReplace) || '.mp3').replace(/^\.?/, '.')
  const defaultPath = path.join(oldDir, `${rawBase || 'track'}${safeExt}`)

  const roots = [...(Array.isArray(musicPaths) ? musicPaths : []), savePath].filter(Boolean)
  const placeholderInfo = isPathInPlaceholderDir(rawReplace, roots)
  if (!placeholderInfo.inPlaceholder) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }

  const mode = resolveDownloadGroupMode(settings || {})
  if (mode === 'none') {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }

  const parsedMeta = meta && typeof meta === 'object' ? meta : parseTaskMeta(task)
  const artistSeg = usablePathSegment(pickArtistSegment({
    ...task,
    singer: task?.singer || parsedMeta?.singer || '',
    albumArtist: task?.albumArtist || parsedMeta?.albumArtist || '',
  }))
  const albumSeg = usablePathSegment(task?.album || parsedMeta?.album || '')

  if ((mode === 'artist' || mode === 'initial-artist') && !artistSeg) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }
  if (mode === 'album' && !albumSeg) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }
  if ((mode === 'artist-album' || mode === 'initial-artist-album') && !artistSeg && !albumSeg) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }

  const relocateRoot = placeholderInfo.mediaRoot || (savePath ? path.resolve(savePath) : '')
  if (!relocateRoot) {
    return { filePath: defaultPath, relocated: false, mediaRoot: '' }
  }

  // 剥离「音质升级」等虚拟歌单名，确保归位落在真实曲库目录分组下
  const cleanTask = {
    ...task,
    singer: artistSeg ? (task?.singer || parsedMeta?.singer || artistSeg) : '',
    albumArtist: artistSeg ? (task?.albumArtist || parsedMeta?.albumArtist || artistSeg) : '',
    album: albumSeg || '',
    listName: '',
    meta: {
      ...parsedMeta,
      album: albumSeg || '',
      listName: '',
    },
  }

  const targetDir = resolveDownloadGroupDir(relocateRoot, settings || {}, cleanTask)
  const resolvedRoot = path.resolve(relocateRoot)
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  const resolvedTargetDir = path.resolve(targetDir)
  if (!resolvedTargetDir.startsWith(rootPrefix)) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }
  if (resolvedTargetDir === path.resolve(oldDir)) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }
  // 归位目标本身绝不能再次包含占位目录
  if (isPathInPlaceholderDir(path.join(resolvedTargetDir, 'probe.flac'), [resolvedRoot]).inPlaceholder) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }
  if (fs.existsSync(resolvedRoot) && !isDirAncestorWithinRootSafe(resolvedTargetDir, resolvedRoot)) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }

  let fileName = ''
  if (rawBase && !isPlaceholderName(rawBase) && sanitizePathSegment(rawBase)) {
    fileName = `${sanitizePathSegment(rawBase)}${safeExt}`
  } else if (typeof buildFallbackFileName === 'function') {
    fileName = String(buildFallbackFileName(safeExt) || '').trim()
  }
  if (!fileName) {
    fileName = `${rawBase || 'track'}${safeExt}`
  }

  const candidatePath = path.resolve(resolvedTargetDir, fileName)
  if (!candidatePath.startsWith(rootPrefix)) {
    return { filePath: defaultPath, relocated: false, mediaRoot: placeholderInfo.mediaRoot }
  }

  return {
    filePath: candidatePath,
    relocated: true,
    mediaRoot: resolvedRoot,
  }
}

/**
 * 占位目录归位成功后，自底向上安全清理已清空的占位祖先目录（绝不删除 stopRoot 本身、非空目录或符号链接）。
 */
export function cleanupEmptyPlaceholderDirs(startDir, stopRoot) {
  const removed = []
  if (!startDir || !stopRoot) return removed
  let realStopRoot = ''
  try {
    realStopRoot = fs.realpathSync(stopRoot)
  } catch {
    return removed
  }
  const stopPrefix = realStopRoot.endsWith(path.sep) ? realStopRoot : `${realStopRoot}${path.sep}`
  const logicalStop = path.resolve(stopRoot)
  let cur = path.resolve(startDir)

  for (let depth = 0; depth < 16; depth++) {
    if (!cur || cur === logicalStop) break
    let st
    try {
      st = fs.lstatSync(cur)
    } catch {
      break
    }
    if (st.isSymbolicLink() || !st.isDirectory()) break
    let realCur = ''
    try {
      realCur = fs.realpathSync(cur)
    } catch {
      break
    }
    if (realCur === realStopRoot || !realCur.startsWith(stopPrefix)) break

    let entries
    try {
      entries = fs.readdirSync(cur)
    } catch {
      break
    }
    if (entries.length > 0) break

    try {
      fs.rmdirSync(cur)
      removed.push(cur)
    } catch {
      break
    }
    const parent = path.dirname(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return removed
}
