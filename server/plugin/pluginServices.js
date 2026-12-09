/**
 * 暴露给插件的最小受控宿主服务（activate(api) -> api.services）
 *
 * 权限门控：
 * - library.read     -> checkTrackExistsInLibrary(userId, { name, singer, album })
 * - download.enqueue -> enqueueDownload(userId, track, opts)
 */

import path from 'path'
import { hasCapability } from './capabilityRegistry.js'
import { findUserById } from '../utils/auth.js'
import { getMergedSettings } from '../utils/userSettings.js'
import {
  evaluateVerifiedQualityFloor,
  findExistingSameNameFiles,
  normalizeQualityFloor,
  pickBestExistingFile,
} from '../utils/downloadExist.js'
import {
  isDownloadAllowedForUser,
  downloadForbiddenPayload,
} from '../utils/downloadPermission.js'
import {
  getDownloadSavePath,
  isAllowedMediaPath,
  mapToContainerPath,
  resolveDownloadSavePath,
  resolveReal,
} from '../utils/filePaths.js'
import { sanitizePathSegment } from '../utils/downloadPath.js'
import { hasActiveSource } from '../sourceManager.js'
import { getStoredActiveSourceIds } from '../utils/activeSources.js'
import { isPlatformEnabled } from '../utils/enabledPlatforms.js'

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

/**
 * 构建绑定了权限集的受控服务对象，挂载于 activate(api) 的 api.services。
 * @param {{ pluginId: string, permissions: Set<string>|string[], enqueueImpl?: Function }} params
 */
export function createPluginServices({ pluginId, permissions, enqueueImpl } = {}) {
  const id = String(pluginId || '').trim()
  const permSet = permissions instanceof Set
    ? permissions
    : new Set(Array.isArray(permissions) ? permissions.map(String) : [])

  async function checkTrackExistsInLibrary(userId, query = {}) {
    if (!permSet.has('library.read')) {
      throw permissionError('library.read')
    }
    const user = requireValidUser(userId)
    return checkExistsForUser(user.id, query)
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

  return Object.freeze({
    checkTrackExistsInLibrary,
    enqueueDownload,
  })
}
