/**
 * 暴露给插件的最小受控宿主服务（activate(api) -> api.services）
 *
 * 权限门控：
 * - library.read     -> checkTrackExistsInLibrary(userId, { name, singer, album })
 * - library.read     -> probeAudioFile(userId, filePath)
 * - library.write    -> writeAudioTags(userId, filePath, meta, opts)
 * - download.enqueue -> enqueueDownload(userId, track, opts)
 * - routes.public    -> authenticateRequest(req)（或 auth.verify）
 */

import fs from 'fs'
import path from 'path'
import { hasCapability } from './capabilityRegistry.js'
import { findUserById, getSession } from '../utils/auth.js'
import { extractToken } from '../middleware/auth.js'
import { authenticateSubsonic } from '../utils/subsonicAuth.js'
import { getMergedSettings } from '../utils/userSettings.js'
import {
  evaluateVerifiedQualityFloor,
  findExistingSameNameFiles,
  normalizeQualityFloor,
  pickBestExistingFile,
  probeLocalFileQualityFromFd,
} from '../utils/downloadExist.js'
import {
  isDownloadAllowedForUser,
  downloadForbiddenPayload,
} from '../utils/downloadPermission.js'
import {
  getDownloadSavePath,
  getUserAccessibleRoots,
  isAllowedMediaPath,
  mapToContainerPath,
  resolveDownloadSavePath,
  resolveReal,
} from '../utils/filePaths.js'
import { sanitizePathSegment } from '../utils/downloadPath.js'
import { hasActiveSource } from '../sourceManager.js'
import { createSourceDisabledError, getStoredActiveSourceIds, isUserSourceDisabled } from '../utils/activeSources.js'
import { isPlatformEnabled } from '../utils/enabledPlatforms.js'
import { assertWriteTargetBinding, captureFileIdentity, writeMeta } from '../meta.js'

function permissionError(permission) {
  return Object.assign(new Error(`缺少权限：${permission}`), {
    code: 'PERMISSION_DENIED',
    permission,
  })
}

function requireValidUser(userId) {
  const uid = String(userId || '').trim()
  if (!uid) {
    throw Object.assign(new Error('缺少有效的 userId'), { code: 'INVALID_USER_ID' })
  }
  const user = findUserById(uid)
  if (!user) {
    throw Object.assign(new Error('目标用户不存在'), { code: 'USER_NOT_FOUND' })
  }
  return user
}

function isPathInsideDir(targetPath, baseDir) {
  const target = resolveReal(mapToContainerPath(targetPath) || targetPath)
  const base = resolveReal(mapToContainerPath(baseDir) || baseDir)
  if (!target || !base) return false
  if (process.platform === 'win32') {
    const tLow = target.toLowerCase()
    const bLow = base.toLowerCase()
    if (tLow === bLow) return true
    const prefix = bLow.endsWith(path.sep) ? bLow : `${bLow}${path.sep}`
    return tLow.startsWith(prefix)
  }
  if (target === base) return true
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`
  return target.startsWith(prefix)
}

function hasUnsafePathTraversal(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  return s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')
}

function assertDownloadPathBoundary(userId, track = {}, opts = {}) {
  const saveInfo = resolveDownloadSavePath(userId)
  const effectiveSavePath = saveInfo?.savePath || getDownloadSavePath(userId)
  if (!effectiveSavePath) {
    throw Object.assign(new Error('当前用户未配置合法的下载保存路径'), {
      code: 'DOWNLOAD_PATH_FORBIDDEN',
    })
  }

  // 禁止插件通过任意路径参数绕过 download.pathPolicy 与用户目录边界
  const forbiddenOverride = String(
    opts?.savePath ?? opts?.targetDir ?? opts?.dir ?? track?.savePath ?? track?.targetDir ?? track?.dir ?? '',
  ).trim()
  if (forbiddenOverride) {
    if (!isPathInsideDir(forbiddenOverride, effectiveSavePath)) {
      throw Object.assign(new Error('禁止覆盖到用户下载目录策略边界之外的路径'), {
        code: 'DOWNLOAD_PATH_FORBIDDEN',
        pathPolicy: saveInfo.pathPolicy,
      })
    }
  }

  const rawListName = String(opts?.listName ?? track?.listName ?? '').trim()
  if (rawListName && hasUnsafePathTraversal(rawListName)) {
    throw Object.assign(new Error('非法的分组目录名（不允许路径穿越字符）'), {
      code: 'DOWNLOAD_PATH_FORBIDDEN',
    })
  }

  const rawReplacePath = String(opts?.replacePath ?? track?.replacePath ?? '').trim()
  if (rawReplacePath) {
    throw Object.assign(new Error('插件下载入队禁止指定 replacePath 覆盖已有本地文件'), {
      code: 'DOWNLOAD_PATH_FORBIDDEN',
      pathPolicy: saveInfo.pathPolicy,
    })
  }

  return {
    saveInfo,
    effectiveSavePath,
    safeListName: rawListName ? sanitizePathSegment(rawListName) : '',
  }
}

const LOSSLESS_EXTS = new Set(['flac', 'wav', 'ape', 'aiff', 'aif', 'alac', 'dsf', 'dff'])
const MAX_PROBED_EXISTING_FILES = 20
const MAX_MATCHED_FILES_RETURNED = 5

function resolveFileFormatExt(file) {
  const fromFormat = String(file?.format || '').trim().toLowerCase().replace(/^\./, '')
  if (fromFormat) return fromFormat
  return path.extname(String(file?.filePath || file?.fileName || '')).slice(1).toLowerCase()
}

function prioritizeFilesForProbe(files = []) {
  if (files.length <= MAX_PROBED_EXISTING_FILES) return files
  const ranked = files.map((fp, idx) => {
    const ext = path.extname(String(fp || '')).slice(1).toLowerCase()
    const priority = LOSSLESS_EXTS.has(ext) ? 0 : 1
    return { fp, idx, priority }
  })
  ranked.sort((a, b) => (a.priority - b.priority) || (a.idx - b.idx))
  return ranked.slice(0, MAX_PROBED_EXISTING_FILES).map((item) => item.fp)
}

function formatBestFilePayload(file) {
  if (!file) return null
  return {
    filePath: file.filePath,
    fileName: file.fileName,
    quality: String(file.verifiedQuality || file.quality || '').trim().toLowerCase(),
    verifiedQuality: String(file.verifiedQuality || '').trim().toLowerCase(),
    qualityVerified: Boolean(file.qualityVerified),
    isLossless: Boolean(file.isVerifiedLossless ?? file.isLossless),
    label: file.label || '未知音质',
    bitrate: Number(file.bitrate) || 0,
    sampleRate: Number(file.sampleRate) || 0,
    bitsPerSample: Number(file.bitsPerSample) || 0,
    codec: String(file.codec || '').trim(),
    format: resolveFileFormatExt(file),
    size: Number(file.size) || 0,
  }
}

function formatMatchedFilePayload(file) {
  return {
    filePath: file.filePath,
    fileName: file.fileName,
    quality: String(file.verifiedQuality || file.quality || '').trim().toLowerCase(),
    verifiedQuality: String(file.verifiedQuality || '').trim().toLowerCase(),
    qualityVerified: Boolean(file.qualityVerified),
    isLossless: Boolean(file.isVerifiedLossless ?? file.isLossless),
    label: file.label || '未知音质',
    format: resolveFileFormatExt(file),
    size: Number(file.size) || 0,
  }
}

async function checkExistsForUser(userId, query = {}) {
  const name = String(query?.name || query?.title || '').trim()
  const singer = String(query?.singer || query?.artist || '').trim()
  const album = String(query?.album || '').trim()
  const normalizedFloor = normalizeQualityFloor(query?.qualityFloor)
  const wantQuality = Boolean(query?.includeQuality) || Boolean(normalizedFloor)

  if (!name) {
    if (!wantQuality) {
      return { exists: false, count: 0, files: [] }
    }
    return {
      exists: false,
      count: 0,
      files: [],
      bestFile: null,
      bestQuality: '',
      isLossless: false,
      qualityVerified: false,
      verifiedQuality: '',
      meetsQualityFloor: normalizedFloor ? false : null,
      qualityMatchStatus: null,
      matchedFiles: [],
    }
  }

  const settings = getMergedSettings(userId)
  const saveInfo = resolveDownloadSavePath(userId)
  const taskProbe = {
    user_id: userId,
    name,
    singer,
    album,
  }
  const rawFiles = findExistingSameNameFiles(taskProbe, {
    ...settings,
    __savePath: saveInfo?.savePath || getDownloadSavePath(userId),
  })
  const files = rawFiles.filter((fp) => isAllowedMediaPath(fp, { userId }))
  const baseResult = {
    exists: files.length > 0,
    count: files.length,
    files,
  }

  if (!wantQuality) {
    return baseResult
  }

  if (!files.length) {
    return {
      ...baseResult,
      bestFile: null,
      bestQuality: '',
      isLossless: false,
      qualityVerified: false,
      verifiedQuality: '',
      meetsQualityFloor: normalizedFloor ? false : null,
      qualityMatchStatus: null,
      matchedFiles: [],
    }
  }

  const picked = await pickBestExistingFile(prioritizeFilesForProbe(files), {
    qualityFloor: normalizedFloor,
  })
  const bestRaw = picked?.best || null
  const floorEval = evaluateVerifiedQualityFloor(bestRaw, normalizedFloor)
  const bestFile = formatBestFilePayload(bestRaw)
  const matchedFiles = (picked?.all || [])
    .slice(0, MAX_MATCHED_FILES_RETURNED)
    .map(formatMatchedFilePayload)

  return {
    ...baseResult,
    bestFile,
    bestQuality: floorEval.verifiedQuality || bestFile?.quality || '',
    isLossless: floorEval.isLossless,
    qualityVerified: floorEval.qualityVerified,
    verifiedQuality: floorEval.verifiedQuality,
    meetsQualityFloor: floorEval.meetsQualityFloor,
    qualityMatchStatus: floorEval.qualityMatchStatus,
    matchedFiles,
  }
}

function pathForbiddenError(message = '无权访问该路径或文件不可用') {
  return Object.assign(new Error(message), { code: 'PATH_FORBIDDEN' })
}

function fileChangedToctouError(message = '目标文件在探测期间已变更（FILE_CHANGED_TOCTOU）') {
  return Object.assign(new Error(message), { code: 'FILE_CHANGED_TOCTOU' })
}

function resolveAuthorizedFileForUser(userId, rawFilePath, { allowedRoots } = {}) {
  const input = typeof rawFilePath === 'string' ? rawFilePath.trim() : ''
  if (!input || input.includes('\0')) {
    throw pathForbiddenError()
  }

  const mapped = mapToContainerPath(input) || input
  const allowedMapped = isAllowedMediaPath(mapped, { userId })
  const allowedRaw = allowedMapped ? false : isAllowedMediaPath(input, { userId })
  if (!allowedMapped && !allowedRaw) {
    throw pathForbiddenError()
  }

  const candidate = allowedMapped ? path.resolve(mapped) : path.resolve(input)
  let realTarget = ''
  try {
    realTarget = fs.realpathSync(candidate)
  } catch {
    throw pathForbiddenError()
  }

  const userRoots = getUserAccessibleRoots(userId)
    .map((r) => {
      try { return fs.realpathSync(mapToContainerPath(r) || r) } catch { return '' }
    })
    .filter(Boolean)
  if (!userRoots.length || !userRoots.some((root) => isPathInsideDir(realTarget, root))) {
    throw pathForbiddenError()
  }

  let effectiveRoots = userRoots
  if (allowedRoots !== undefined && allowedRoots !== null) {
    if (!Array.isArray(allowedRoots) || !allowedRoots.length) {
      throw pathForbiddenError()
    }
    const narrowed = []
    for (const rawRoot of allowedRoots) {
      const s = typeof rawRoot === 'string' ? rawRoot.trim() : ''
      if (!s || s.includes('\0')) throw pathForbiddenError()
      let realRoot = ''
      try {
        realRoot = fs.realpathSync(mapToContainerPath(s) || s)
      } catch {
        throw pathForbiddenError()
      }
      // 插件传入的 allowedRoots 只允许在用户授权根目录之内收窄，严禁越权放宽
      if (!userRoots.some((ur) => isPathInsideDir(realRoot, ur))) {
        throw pathForbiddenError()
      }
      narrowed.push(realRoot)
    }
    if (!narrowed.length || !narrowed.some((root) => isPathInsideDir(realTarget, root))) {
      throw pathForbiddenError()
    }
    effectiveRoots = narrowed
  }

  return {
    targetPath: candidate,
    effectiveRoots,
  }
}

/**
 * 构建绑定了权限集的受控服务对象，挂载于 activate(api) 的 api.services。
 * @param {{ pluginId: string, permissions: Set<string>|string[], enqueueImpl?: Function, probeFileImpl?: Function }} params
 */
export function createPluginServices({ pluginId, permissions, enqueueImpl, probeFileImpl } = {}) {
  const id = String(pluginId || '').trim()
  const permSet = permissions instanceof Set
    ? permissions
    : new Set(Array.isArray(permissions) ? permissions.map(String) : [])
  const runProbeFile = typeof probeFileImpl === 'function'
    ? probeFileImpl
    : ({ fd, filePath: realTarget, size }) => probeLocalFileQualityFromFd(fd, realTarget, { size })

  async function checkTrackExistsInLibrary(userId, query = {}) {
    if (!permSet.has('library.read')) {
      throw permissionError('library.read')
    }
    const user = requireValidUser(userId)
    return checkExistsForUser(user.id, query)
  }

  /**
   * 受控音频实测音质与时长探测（LS-R1-P1-5 / LH15-R1-P1-2）：
   * - 要求 library.read 权限；
   * - 严格复核 isAllowedMediaPath 与用户/管理员授权根目录，绝不泄露越界路径；
   * - 探测全程绑定只读文件句柄防 inode 复用，并在返回前再次复核 allowedRoots、非软链 lstat 与完整文件身份，
   *   文件若在探测期间变更则 fail-closed 抛 FILE_CHANGED_TOCTOU（软链或逃逸抛 PATH_FORBIDDEN）。
   */
  async function probeAudioFile(userId, filePath, opts = {}) {
    if (!permSet.has('library.read')) {
      throw permissionError('library.read')
    }
    const user = requireValidUser(userId)
    const { targetPath, effectiveRoots } = resolveAuthorizedFileForUser(user.id, filePath, {
      allowedRoots: opts?.allowedRoots,
    })

    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    let fd = null
    try {
      try {
        fd = fs.openSync(targetPath, openFlags)
      } catch {
        throw pathForbiddenError()
      }

      const preBinding = assertWriteTargetBinding(targetPath, {
        allowedRoots: effectiveRoots,
        rejectSymlink: true,
      })
      const preLstat = fs.lstatSync(targetPath, { bigint: true })
      const preFstat = fs.fstatSync(fd, { bigint: true })
      if (preLstat.isSymbolicLink() || !preLstat.isFile() || !preFstat.isFile()) {
        throw pathForbiddenError('拒绝探测符号链接或非普通文件')
      }
      if (
        preLstat.dev !== preFstat.dev
        || preLstat.ino !== preFstat.ino
        || preLstat.size !== preFstat.size
        || preLstat.mtimeNs !== preFstat.mtimeNs
        || preLstat.ctimeNs !== preFstat.ctimeNs
      ) {
        throw fileChangedToctouError()
      }

      const identity = {
        dev: Number(preFstat.dev),
        ino: Number(preFstat.ino),
        size: Number(preFstat.size),
        mtimeMs: Number(preBinding.mtimeMs),
      }

      const probed = await runProbeFile({
        fd,
        filePath: preBinding.realTarget,
        targetPath,
        size: identity.size,
      })

      // 探测完成后、返回结果前强复核：根目录 / 非软链 / 真实路径 / 句柄与路径纳秒级身份完全一致
      const postBinding = assertWriteTargetBinding(targetPath, {
        allowedRoots: effectiveRoots,
        expectedIdentity: identity,
        rejectSymlink: true,
      })
      if (
        postBinding.realParent !== preBinding.realParent
        || postBinding.realTarget !== preBinding.realTarget
      ) {
        throw fileChangedToctouError()
      }
      const postLstat = fs.lstatSync(targetPath, { bigint: true })
      const postFstat = fs.fstatSync(fd, { bigint: true })
      if (
        postLstat.isSymbolicLink()
        || !postLstat.isFile()
        || postLstat.dev !== preFstat.dev
        || postLstat.ino !== preFstat.ino
        || postLstat.size !== preFstat.size
        || postLstat.mtimeNs !== preFstat.mtimeNs
        || postLstat.ctimeNs !== preFstat.ctimeNs
        || postFstat.size !== preFstat.size
        || postFstat.mtimeNs !== preFstat.mtimeNs
        || postFstat.ctimeNs !== preFstat.ctimeNs
      ) {
        throw fileChangedToctouError()
      }
      if (Number.isFinite(Number(probed?.size)) && Number(probed.size) > 0 && Number(probed.size) !== identity.size) {
        throw fileChangedToctouError()
      }

      return {
        filePath: targetPath,
        fileName: path.basename(targetPath),
        codec: probed.codec,
        container: probed.container,
        format: probed.format,
        sampleRate: probed.sampleRate,
        bitsPerSample: probed.bitsPerSample,
        bitrate: probed.bitrate,
        duration: probed.duration,
        lossless: probed.lossless,
        isVerifiedLossless: Boolean(probed.isVerifiedLossless),
        isLossless: Boolean(probed.isVerifiedLossless),
        qualityVerified: Boolean(probed.qualityVerified),
        verifiedQuality: probed.verifiedQuality,
        quality: probed.quality,
        label: probed.label,
        probeOk: Boolean(probed.probeOk),
        size: identity.size,
        isSymlink: false,
        identity,
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch {}
      }
    }
  }

  /**
   * 受控音频内嵌标签写入（LS-R1-P1-3 / LS-R1-P2-4）：
   * - 要求 library.write 权限；
   * - 写入前与原子替换提交点双复核：非符号链接、realpath 落于有效允许根目录、文件身份与 expectedIdentity 一致；
   * - WAV 写入默认 requireVerifiedWavRead: true（损坏/残缺 WAV 拒写），且增量保留未知 ID3 帧。
   */
  async function writeAudioTags(userId, filePath, meta, opts = {}) {
    if (!permSet.has('library.write')) {
      throw permissionError('library.write')
    }
    const user = requireValidUser(userId)
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw Object.assign(new Error('缺少有效的标签对象'), { code: 'INVALID_META' })
    }
    const { targetPath, effectiveRoots } = resolveAuthorizedFileForUser(user.id, filePath, {
      allowedRoots: opts?.allowedRoots,
    })

    let lst
    try {
      lst = fs.lstatSync(targetPath)
    } catch {
      throw pathForbiddenError()
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw pathForbiddenError('拒绝写入符号链接或非普通文件')
    }

    const ext = path.extname(targetPath).toLowerCase()
    await writeMeta(targetPath, ext, meta, {
      writeExternalLrc: opts?.writeExternalLrc === true,
      expectedIdentity: opts?.expectedIdentity,
      allowedRoots: effectiveRoots,
      requireVerifiedWavRead: opts?.requireVerifiedWavRead !== false,
      rejectSymlink: true,
    })

    return {
      ok: true,
      filePath: targetPath,
      identity: captureFileIdentity(targetPath),
    }
  }

  async function enqueueDownload(userId, track, opts = {}) {
    if (!permSet.has('download.enqueue')) {
      throw permissionError('download.enqueue')
    }
    if (!hasCapability('onlineDownload')) {
      throw Object.assign(new Error('在线下载能力未启用，请在插件商店启用相应插件'), {
        code: 'PLUGIN_CAPABILITY_DISABLED',
        capabilityId: 'onlineDownload',
      })
    }

    const user = requireValidUser(userId)
    if (!isDownloadAllowedForUser(user)) {
      const payload = downloadForbiddenPayload()
      throw Object.assign(new Error(payload.error), { code: payload.code })
    }

    if (!track || typeof track !== 'object') {
      throw Object.assign(new Error('缺少曲目信息'), { code: 'INVALID_TRACK' })
    }
    const name = String(track.name || track.title || '').trim()
    const source = String(track.source || '').trim()
    if (!name || !source || source === 'local') {
      throw Object.assign(new Error('曲目缺少有效的 name 或在线 source'), { code: 'INVALID_TRACK' })
    }

    if (isUserSourceDisabled(user.id)) {
      throw createSourceDisabledError()
    }

    if (!hasActiveSource(getStoredActiveSourceIds(user.id))) {
      throw Object.assign(new Error('当前没有激活的音源，无法入队下载'), {
        code: 'NO_ACTIVE_SOURCE',
      })
    }

    if (!isPlatformEnabled(user.id, source)) {
      throw Object.assign(new Error(`平台「${source}」已关闭`), {
        code: 'PLATFORM_DISABLED',
        source,
      })
    }

    const { saveInfo, safeListName } = assertDownloadPathBoundary(user.id, track, opts)

    const rawQualityFloor = String(opts?.qualityFloor || track.qualityFloor || '').trim()
    const normalizedFloor = normalizeQualityFloor(rawQualityFloor)
    const upgradeBelowFloor = Boolean(opts?.skipOnlyIfMeetsFloor && normalizedFloor)
    let existingBelowFloorInfo = null

    if (opts?.skipIfExists) {
      const wantFloorCheck = upgradeBelowFloor
      const check = await checkExistsForUser(user.id, {
        name,
        singer: track.singer || track.artist || '',
        album: track.album || '',
        includeQuality: wantFloorCheck,
        qualityFloor: wantFloorCheck ? normalizedFloor : '',
      })
      if (check.exists) {
        const verifiedBestPath = wantFloorCheck && check.meetsQualityFloor === true
          ? String(check.bestFile?.filePath || '').trim()
          : ''
        if (!wantFloorCheck || (check.meetsQualityFloor === true && Boolean(verifiedBestPath))) {
          return {
            ok: true,
            added: [],
            skipped: 1,
            reason: 'already_exists',
            existingFiles: check.files,
            ...(wantFloorCheck ? {
              bestFile: check.bestFile || null,
              existingBestFilePath: verifiedBestPath,
              existingBestQuality: check.verifiedQuality || check.bestQuality || '',
              verifiedQuality: check.verifiedQuality || '',
              qualityVerified: Boolean(check.qualityVerified),
              qualityMatchStatus: check.qualityMatchStatus || null,
              meetsQualityFloor: true,
            } : {}),
            pathPolicy: saveInfo.pathPolicy,
            pathMode: saveInfo.mode,
          }
        }
        existingBelowFloorInfo = {
          existingBelowFloor: true,
          existingBestQuality: check.verifiedQuality || check.bestQuality || '',
          existingQualityVerified: check.qualityVerified,
          existingQualityMatchStatus: check.qualityMatchStatus,
        }
      }
    }

    const quality = String(opts?.quality || track.quality || '320k').trim() || '320k'
    const rawDuration = track.duration
    const resolvedDuration = (
      rawDuration !== undefined
      && rawDuration !== null
      && rawDuration !== ''
      && rawDuration !== 0
      && rawDuration !== '0'
    )
      ? rawDuration
      : ''
    const rawDurationMs = Number(track.durationMs)
    const resolvedDurationMs = Number.isFinite(rawDurationMs) && rawDurationMs > 0
      ? Math.round(rawDurationMs)
      : 0
    const cleanTask = {
      name,
      singer: String(track.singer || track.artist || '').trim(),
      albumArtist: String(track.albumArtist || track.singer || track.artist || '').trim(),
      source,
      album: String(track.album || '').trim(),
      interval: String(track.interval || '').trim(),
      duration: resolvedDuration,
      durationMs: resolvedDurationMs,
      quality,
      preferredQuality: String(opts?.preferredQuality || track.preferredQuality || quality).trim() || quality,
      qualityPolicy: String(opts?.qualityPolicy || track.qualityPolicy || '').trim(),
      qualityFloor: normalizedFloor || rawQualityFloor.toLowerCase(),
      upgradeBelowFloor,
      autoCascade: Boolean(opts?.autoCascade ?? track.autoCascade),
      deferExistAsk: Boolean(opts?.deferExistAsk ?? track.deferExistAsk ?? true),
      songId: track.songId || track.id || '',
      id: track.id || track.songId || '',
      hash: track.hash || '',
      songmid: track.songmid || '',
      copyrightId: track.copyrightId || '',
      albumAudioId: track.albumAudioId || '',
      musicId: track.musicId || '',
      rid: track.rid || '',
      dcTargetId: track.dcTargetId || '',
      albummid: track.albummid || track.albumMid || track.albumId || '',
      albumId: track.albumId || track.albumMid || track.albummid || '',
      albumMid: track.albumMid || track.albummid || track.albumId || '',
      strMediaMid: track.strMediaMid || '',
      img: track.img || track.picUrl || '',
      picUrl: track.picUrl || track.img || '',
      types: Array.isArray(track.types) ? track.types : [],
      qualitys: Array.isArray(track.qualitys) ? track.qualitys : [],
      year: String(track.year || '').trim(),
      genre: String(track.genre || '').trim(),
      listName: safeListName,
      // 严禁透传 replacePath，避免 download.js 重新激活 forceOverwrite 覆盖本地文件
      replacePath: '',
      // 插件不得强制覆写任意本地文件
      forceOverwrite: false,
      keepOriginal: Boolean(opts?.keepOriginal),
      batchId: String(opts?.batchId || `plugin:${id}`).slice(0, 80),
    }

    let enqueueFn = enqueueImpl
    if (typeof enqueueFn !== 'function') {
      const mod = await import('../routes/download.js')
      enqueueFn = mod.enqueueDownloadTasks
    }
    const { added, skipped } = enqueueFn(user.id, [cleanTask], {
      broadcastAdded: opts?.broadcastAdded !== false,
    })

    return {
      ok: true,
      added,
      skipped,
      ...(existingBelowFloorInfo || {}),
      pathPolicy: saveInfo.pathPolicy,
      pathMode: saveInfo.mode,
    }
  }

  /**
   * 校验插件公开路由上收到的宿主用户身份（支持 Web 会话与 Subsonic/OpenSubsonic API Key / Token / Password）。
   * 仅返回脱敏身份摘要，绝不暴露用户密码、哈希或令牌。
   */
  function authenticateRequest(req) {
    if (!permSet.has('routes.public') && !permSet.has('auth.verify')) {
      throw permissionError('routes.public')
    }
    if (!req || typeof req !== 'object') {
      return { ok: false, code: 400, message: '无效请求对象' }
    }

    const sessionToken = extractToken(req)
    if (sessionToken) {
      const session = getSession(sessionToken)
      if (session?.user?.id) {
        return {
          ok: true,
          via: 'session',
          userId: session.user.id,
          username: session.user.username || '',
          role: session.user.role || 'user',
        }
      }
    }

    const bodyAuth = (req.body && typeof req.body === 'object' && req.body.auth && typeof req.body.auth === 'object')
      ? req.body.auth
      : {}
    const body = (req.body && typeof req.body === 'object') ? req.body : {}
    const query = (req.query && typeof req.query === 'object') ? req.query : {}
    const headers = (req.headers && typeof req.headers === 'object') ? req.headers : {}

    const headerApiKey = String(headers['x-api-key'] || headers['x-subsonic-api-key'] || '').trim()
    const authHeader = String(headers.authorization || '').trim()
    const bearerApiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''

    const pick = (key) => {
      for (const src of [bodyAuth, body, query]) {
        if (src[key] != null && String(src[key]).trim() !== '') return String(src[key])
      }
      return ''
    }

    const subsonicParams = {
      apiKey: headerApiKey || pick('apiKey') || bearerApiKey,
      u: pick('u'),
      t: pick('t'),
      s: pick('s'),
      p: pick('p'),
    }
    // 若客户端显式提交了 u + (t/s 或 p)，忽略 Bearer 兜底以免触发 apiKey 与 u/p 冲突校验
    if (subsonicParams.u && (subsonicParams.t || subsonicParams.s || subsonicParams.p) && !headerApiKey && !pick('apiKey')) {
      subsonicParams.apiKey = ''
    }

    const sub = authenticateSubsonic(subsonicParams)
    if (sub?.ok && sub.user?.id) {
      return {
        ok: true,
        via: 'subsonic',
        userId: sub.user.id,
        username: sub.user.username || '',
        role: sub.user.role || 'user',
      }
    }

    return {
      ok: false,
      code: sub?.code || 401,
      message: sub?.message || '未登录或凭据无效',
    }
  }

  return Object.freeze({
    checkTrackExistsInLibrary,
    probeAudioFile,
    writeAudioTags,
    enqueueDownload,
    authenticateRequest,
  })
}
