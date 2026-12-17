import fs from 'fs'
import path from 'path'
import { isUnderAppCachePath } from './appPaths.js'

export const AUDIO_EXTS = ['.mp3', '.flac', '.wav', '.ape', '.ogg', '.m4a', '.aac', '.wma', '.dsf', '.dff']

/** 目录名命中则跳过（应用半成品 / NAS 垃圾目录；真实路径另用 isUnderAppCachePath） */
const SKIP_DIR_NAMES = new Set([
  'cover-cache',
  'discover-feed-cache',
  'download-staging',
  '柠檬音乐更新',
  'fpk-updates',
  'lemon-smooth-play-cache',
  'lemon-ape-play-cache',
  'lemon-dlna-mp3-cache',
  'lemon-originals',
  '.git',
  'node_modules',
  '@eaDir',
  '#recycle',
  '$RECYCLE.BIN',
  'System Volume Information',
])

export function isAudioName(name) {
  return AUDIO_EXTS.includes(path.extname(name).toLowerCase())
}

function isTransientOrCacheName(name) {
  const n = String(name || '')
  if (!n) return true
  // 下载/转码半成品；隐藏文件一般不是曲库音频
  if (n.endsWith('.part') || n.endsWith('.partial')) return true
  if (n.startsWith('.')) return true
  return false
}

function shouldSkipDirectory(name, fullPath) {
  if (SKIP_DIR_NAMES.has(name)) return true
  try {
    if (isUnderAppCachePath(fullPath)) return true
  } catch {}
  return false
}

function entryLooksLikeFile(entry, fullPath) {
  if (entry.isFile()) return true
  // 符号链接 / 部分 NAS 挂载点上 isFile() 可能为 false，改用 stat 判定
  if (entry.isSymbolicLink() || entry.isDirectory() === false) {
    try {
      return fs.statSync(fullPath).isFile()
    } catch {
      return false
    }
  }
  return false
}

function normalizeRealKey(p) {
  return process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || '')
}

function makeInodeKey(st) {
  if (!st || !Number.isFinite(st.dev) || !Number.isFinite(st.ino) || st.ino === 0) return ''
  return `${st.dev}:${st.ino}`
}

function isRealPathWithinRoots(realTarget, realRoots) {
  if (!realTarget || !Array.isArray(realRoots) || !realRoots.length) return false
  const normTarget = normalizeRealKey(realTarget)
  for (const rawRoot of realRoots) {
    if (!rawRoot) continue
    const normRoot = normalizeRealKey(rawRoot)
    if (normTarget === normRoot) return true
    const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
    if (normTarget.startsWith(prefix)) return true
  }
  return false
}

function resolveAllowedRealRootsSync(rootRealDir, allowedRealRoots) {
  if (!Array.isArray(allowedRealRoots)) {
    return rootRealDir ? [rootRealDir] : []
  }
  const out = []
  const seen = new Set()
  for (const r of allowedRealRoots) {
    if (!r || typeof r !== 'string' || !r.trim()) continue
    let real = ''
    try {
      real = fs.realpathSync(path.resolve(r.trim()))
    } catch {
      continue
    }
    const key = normalizeRealKey(real)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(real)
  }
  return out
}

async function resolveAllowedRealRootsAsync(rootRealDir, allowedRealRoots) {
  if (!Array.isArray(allowedRealRoots)) {
    return rootRealDir ? [rootRealDir] : []
  }
  const out = []
  const seen = new Set()
  for (const r of allowedRealRoots) {
    if (!r || typeof r !== 'string' || !r.trim()) continue
    let real = ''
    try {
      real = await fs.promises.realpath(path.resolve(r.trim()))
    } catch {
      continue
    }
    const key = normalizeRealKey(real)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(real)
  }
  return out
}

/**
 * 快速递归列出音频文件（迭代扫描，避免深层目录栈溢出）
 * maxFiles 默认 30 万：旧默认 5 万会截断大曲库入库（实测可超 14 万）
 * 内置 realpath 越界防护与 visitedRealDirs/inode 防环形符号链接死循环。
 */
export function listAudioFiles(rootDir, { maxDepth = Infinity, maxFiles = 300000, allowedRealRoots = null } = {}) {
  const files = []
  const errors = []
  if (!rootDir) {
    listAudioFiles.lastErrors = errors
    return files
  }

  let rootRealDir = ''
  let rootStat = null
  try {
    rootRealDir = fs.realpathSync(rootDir)
    rootStat = fs.statSync(rootRealDir)
  } catch (e) {
    errors.push({ dir: rootDir, error: e.message })
    listAudioFiles.lastErrors = errors
    return files
  }
  if (!rootStat.isDirectory()) {
    listAudioFiles.lastErrors = errors
    return files
  }

  try {
    if (isUnderAppCachePath(rootDir) || isUnderAppCachePath(rootRealDir)) {
      listAudioFiles.lastErrors = errors
      return files
    }
  } catch {}

  const effectiveRoots = resolveAllowedRealRootsSync(rootRealDir, allowedRealRoots)
  if (!isRealPathWithinRoots(rootRealDir, effectiveRoots)) {
    errors.push({ dir: rootDir, error: 'real path outside allowed roots' })
    listAudioFiles.lastErrors = errors
    return files
  }

  const visitedRealDirs = new Set([normalizeRealKey(rootRealDir)])
  const visitedInodes = new Set()
  const rootIno = makeInodeKey(rootStat)
  if (rootIno) visitedInodes.add(rootIno)

  const stack = [{ dir: rootDir, realDir: rootRealDir, depth: 0 }]

  while (stack.length && files.length < maxFiles) {
    const { dir, realDir, depth } = stack.pop()
    if (depth > maxDepth) continue

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      errors.push({ dir, error: e.message })
      continue
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!shouldSkipDirectory(entry.name, fullPath)) {
          const childReal = path.join(realDir, entry.name)
          const childKey = normalizeRealKey(childReal)
          if (!visitedRealDirs.has(childKey)) {
            visitedRealDirs.add(childKey)
            stack.push({ dir: fullPath, realDir: childReal, depth: depth + 1 })
          }
        }
        continue
      }
      if (entry.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(fullPath)
          if (!isRealPathWithinRoots(targetReal, effectiveRoots)) continue
          try {
            if (isUnderAppCachePath(targetReal)) continue
          } catch {}
          const st = fs.statSync(targetReal)
          if (st.isDirectory()) {
            if (
              !shouldSkipDirectory(entry.name, fullPath)
              && !shouldSkipDirectory(path.basename(targetReal), targetReal)
            ) {
              const targetKey = normalizeRealKey(targetReal)
              const inodeKey = makeInodeKey(st)
              if (!visitedRealDirs.has(targetKey) && (!inodeKey || !visitedInodes.has(inodeKey))) {
                visitedRealDirs.add(targetKey)
                if (inodeKey) visitedInodes.add(inodeKey)
                stack.push({ dir: fullPath, realDir: targetReal, depth: depth + 1 })
              }
            }
            continue
          }
          if (st.isFile() && isAudioName(entry.name) && !isTransientOrCacheName(entry.name)) {
            files.push(fullPath)
            if (files.length >= maxFiles) break
          }
        } catch (e) {
          errors.push({ dir: fullPath, error: e.message })
        }
        continue
      }
      if (
        entryLooksLikeFile(entry, fullPath) &&
        isAudioName(entry.name) &&
        !isTransientOrCacheName(entry.name)
      ) {
        files.push(fullPath)
        if (files.length >= maxFiles) break
      }
    }
  }

  files.sort((a, b) => a.localeCompare(b, 'zh-CN'))
  listAudioFiles.lastErrors = errors
  return files
}

listAudioFiles.lastErrors = []

async function entryLooksLikeFileAsync(entry, fullPath) {
  if (entry.isFile()) return true
  if (entry.isSymbolicLink() || entry.isDirectory() === false) {
    try {
      const st = await fs.promises.stat(fullPath)
      return st.isFile()
    } catch {
      return false
    }
  }
  return false
}

/**
 * 异步版枚举：规则与 listAudioFiles 一致；全部目录与符号链接 I/O 走 fs.promises，
 * 内置 realpath 越界防护与 visitedRealDirs/inode 防环形符号链接死循环，
 * 每处理约 32 个目录让出一次事件循环，彻底避免大库堵死 HTTP（#60/#47）。
 */
export async function listAudioFilesAsync(rootDir, { maxDepth = Infinity, maxFiles = 300000, allowedRealRoots = null } = {}) {
  const files = []
  const errors = []
  const yieldNow = () => new Promise((resolve) => setImmediate(resolve))
  if (!rootDir) {
    listAudioFilesAsync.lastErrors = errors
    return files
  }

  let rootRealDir = ''
  let rootStat = null
  try {
    rootRealDir = await fs.promises.realpath(rootDir)
    rootStat = await fs.promises.stat(rootRealDir)
  } catch (e) {
    errors.push({ dir: rootDir, error: e.message })
    listAudioFilesAsync.lastErrors = errors
    return files
  }
  if (!rootStat.isDirectory()) {
    listAudioFilesAsync.lastErrors = errors
    return files
  }

  try {
    if (isUnderAppCachePath(rootDir) || isUnderAppCachePath(rootRealDir)) {
      listAudioFilesAsync.lastErrors = errors
      return files
    }
  } catch {}

  const effectiveRoots = await resolveAllowedRealRootsAsync(rootRealDir, allowedRealRoots)
  if (!isRealPathWithinRoots(rootRealDir, effectiveRoots)) {
    errors.push({ dir: rootDir, error: 'real path outside allowed roots' })
    listAudioFilesAsync.lastErrors = errors
    return files
  }

  const visitedRealDirs = new Set([normalizeRealKey(rootRealDir)])
  const visitedInodes = new Set()
  const rootIno = makeInodeKey(rootStat)
  if (rootIno) visitedInodes.add(rootIno)

  const stack = [{ dir: rootDir, realDir: rootRealDir, depth: 0 }]
  let dirsSinceYield = 0

  while (stack.length && files.length < maxFiles) {
    const { dir, realDir, depth } = stack.pop()
    if (depth > maxDepth) continue

    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      errors.push({ dir, error: e.message })
      continue
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!shouldSkipDirectory(entry.name, fullPath)) {
          const childReal = path.join(realDir, entry.name)
          const childKey = normalizeRealKey(childReal)
          if (!visitedRealDirs.has(childKey)) {
            visitedRealDirs.add(childKey)
            stack.push({ dir: fullPath, realDir: childReal, depth: depth + 1 })
          }
        }
        continue
      }
      if (entry.isSymbolicLink()) {
        try {
          const targetReal = await fs.promises.realpath(fullPath)
          if (!isRealPathWithinRoots(targetReal, effectiveRoots)) continue
          try {
            if (isUnderAppCachePath(targetReal)) continue
          } catch {}
          const st = await fs.promises.stat(targetReal)
          if (st.isDirectory()) {
            if (
              !shouldSkipDirectory(entry.name, fullPath)
              && !shouldSkipDirectory(path.basename(targetReal), targetReal)
            ) {
              const targetKey = normalizeRealKey(targetReal)
              const inodeKey = makeInodeKey(st)
              if (!visitedRealDirs.has(targetKey) && (!inodeKey || !visitedInodes.has(inodeKey))) {
                visitedRealDirs.add(targetKey)
                if (inodeKey) visitedInodes.add(inodeKey)
                stack.push({ dir: fullPath, realDir: targetReal, depth: depth + 1 })
              }
            }
            continue
          }
          if (st.isFile() && isAudioName(entry.name) && !isTransientOrCacheName(entry.name)) {
            files.push(fullPath)
            if (files.length >= maxFiles) break
          }
        } catch (e) {
          errors.push({ dir: fullPath, error: e.message })
        }
        continue
      }
      if (
        (await entryLooksLikeFileAsync(entry, fullPath)) &&
        isAudioName(entry.name) &&
        !isTransientOrCacheName(entry.name)
      ) {
        files.push(fullPath)
        if (files.length >= maxFiles) break
      }
    }

    dirsSinceYield += 1
    if (dirsSinceYield >= 32) {
      dirsSinceYield = 0
      await yieldNow()
    }
  }

  files.sort((x, y) => x.localeCompare(y, 'zh-CN'))
  listAudioFilesAsync.lastErrors = errors
  return files
}

listAudioFilesAsync.lastErrors = []

/**
 * 异步列出目录下一层内容（不递归），用于标签编辑目录树与异步扫描。
 * 对符号链接做 realpath 越界防护，禁止暴露允许根目录之外的目标。
 */
export async function listDirEntriesAsync(dirPath, { dirsOnly = false, allowedRealRoots = null } = {}) {
  const dirs = []
  const audioFiles = []
  let error = ''

  if (!dirPath) {
    return { dirs, audioFiles, error: '路径为空' }
  }

  let dirReal = ''
  try {
    dirReal = await fs.promises.realpath(dirPath)
  } catch (e) {
    return { dirs, audioFiles, error: e.message }
  }

  const effectiveRoots = await resolveAllowedRealRootsAsync(dirReal, allowedRealRoots)
  if (!isRealPathWithinRoots(dirReal, effectiveRoots)) {
    return { dirs, audioFiles, error: '目录真实路径超出允许范围' }
  }

  let entries
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
  } catch (e) {
    return { dirs, audioFiles, error: e.message }
  }

  let processed = 0
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (!shouldSkipDirectory(entry.name, fullPath)) {
        dirs.push({ name: entry.name, path: fullPath })
      }
    } else if (entry.isSymbolicLink()) {
      try {
        const targetReal = await fs.promises.realpath(fullPath)
        if (!isRealPathWithinRoots(targetReal, effectiveRoots)) continue
        try {
          if (isUnderAppCachePath(targetReal)) continue
        } catch {}
        const st = await fs.promises.stat(targetReal)
        if (st.isDirectory()) {
          if (
            !shouldSkipDirectory(entry.name, fullPath)
            && !shouldSkipDirectory(path.basename(targetReal), targetReal)
          ) {
            dirs.push({ name: entry.name, path: fullPath })
          }
        } else if (!dirsOnly && st.isFile() && isAudioName(entry.name) && !isTransientOrCacheName(entry.name)) {
          audioFiles.push(fullPath)
        }
      } catch (e) {
        error = error || e.message
      }
    } else if (
      !dirsOnly
      && isAudioName(entry.name)
      && !isTransientOrCacheName(entry.name)
      && (await entryLooksLikeFileAsync(entry, fullPath))
    ) {
      audioFiles.push(fullPath)
    }
    processed += 1
    if (processed >= 500) {
      processed = 0
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  if (!dirsOnly) audioFiles.sort((a, b) => a.localeCompare(b, 'zh-CN'))
  return { dirs, audioFiles, error }
}

/** 异步探测目录是否可读（单次 readdir，不重复扫目录） */
export async function probeDirAsync(dirPath) {
  const result = {
    path: dirPath,
    exists: false,
    readable: false,
    isDirectory: false,
    entryCount: 0,
    audioCount: 0,
    sampleNames: [],
    error: '',
  }

  if (!dirPath) {
    result.error = '路径为空'
    return result
  }

  try {
    const st = await fs.promises.stat(dirPath)
    result.exists = true
    result.isDirectory = st.isDirectory()
    if (!st.isDirectory()) {
      result.error = '不是目录'
      return result
    }
  } catch (e) {
    result.error = e.message
    return result
  }

  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    result.readable = true
    result.entryCount = entries.length
    result.sampleNames = entries.slice(0, 8).map((e) => e.name + (e.isDirectory() ? '/' : ''))
    let audioCount = 0
    for (const entry of entries) {
      if (entry.isFile() && isAudioName(entry.name) && !isTransientOrCacheName(entry.name)) {
        audioCount += 1
      }
    }
    result.audioCount = audioCount
  } catch (e) {
    result.error = e.message
  }

  return result
}

/**
 * 列出目录下一层内容（不递归），用于标签编辑目录树；对符号链接执行 realpath 越界防护
 */
export function listDirEntries(dirPath, { allowedRealRoots = null } = {}) {
  const dirs = []
  const audioFiles = []
  let error = ''

  if (!dirPath) {
    return { dirs, audioFiles, error: '路径为空' }
  }

  let dirReal = ''
  try {
    dirReal = fs.realpathSync(dirPath)
  } catch (e) {
    return { dirs, audioFiles, error: e.message }
  }

  const effectiveRoots = resolveAllowedRealRootsSync(dirReal, allowedRealRoots)
  if (!isRealPathWithinRoots(dirReal, effectiveRoots)) {
    return { dirs, audioFiles, error: '目录真实路径超出允许范围' }
  }

  let entries
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch (e) {
    return { dirs, audioFiles, error: e.message }
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (!shouldSkipDirectory(entry.name, fullPath)) {
        dirs.push({ name: entry.name, path: fullPath })
      }
      continue
    }
    if (entry.isSymbolicLink()) {
      try {
        const targetReal = fs.realpathSync(fullPath)
        if (!isRealPathWithinRoots(targetReal, effectiveRoots)) continue
        try {
          if (isUnderAppCachePath(targetReal)) continue
        } catch {}
        const st = fs.statSync(targetReal)
        if (st.isDirectory()) {
          if (
            !shouldSkipDirectory(entry.name, fullPath)
            && !shouldSkipDirectory(path.basename(targetReal), targetReal)
          ) {
            dirs.push({ name: entry.name, path: fullPath })
          }
          continue
        }
        if (st.isFile() && isAudioName(entry.name) && !isTransientOrCacheName(entry.name)) {
          audioFiles.push(fullPath)
        }
      } catch (e) {
        error = error || e.message
      }
      continue
    }
    if (
      entryLooksLikeFile(entry, fullPath) &&
      isAudioName(entry.name) &&
      !isTransientOrCacheName(entry.name)
    ) {
      audioFiles.push(fullPath)
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  audioFiles.sort((a, b) => a.localeCompare(b, 'zh-CN'))
  return { dirs, audioFiles, error }
}

/** 探测目录是否真的可读、是否有内容（用于区分「挂载失败」和「没有音频」） */
export function probeDir(dirPath) {
  const result = {
    path: dirPath,
    exists: false,
    readable: false,
    isDirectory: false,
    entryCount: 0,
    audioCount: 0,
    sampleNames: [],
    error: '',
  }

  if (!dirPath) {
    result.error = '路径为空'
    return result
  }

  try {
    const st = fs.statSync(dirPath)
    result.exists = true
    result.isDirectory = st.isDirectory()
    if (!st.isDirectory()) {
      result.error = '不是目录'
      return result
    }
  } catch (e) {
    result.error = e.message
    return result
  }

  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    result.readable = true
    result.entryCount = entries.length
    result.sampleNames = entries.slice(0, 8).map((e) => e.name + (e.isDirectory() ? '/' : ''))
    const listed = listDirEntries(dirPath)
    result.audioCount = listed.audioFiles.length
  } catch (e) {
    result.error = e.message
  }

  return result
}
