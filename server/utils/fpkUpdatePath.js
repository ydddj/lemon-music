/**
 * FPK 安装包落盘路径：
 * - 应用内静默升级：系统临时目录（无需用户到「下载目录」手动导入）
 * - 仅当自动安装不可用时：下载目录下的「柠檬音乐更新」，供应用中心手动选取
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getSharedDownloadSavePath } from './filePaths.js'

/** 下载目录内的更新文件夹名（飞牛文件选择器可见；手动安装回退用） */
export const FPK_UPDATE_SUBDIR = '柠檬音乐更新'

export function getConfigRoot() {
  return process.env.CONFIG_PATH || path.join(process.cwd(), 'config')
}

/** 旧版曾落在 CONFIG_PATH/fpk-updates，仅作兼容提示，不再写入 */
export function peekLegacyFpkUpdateDir() {
  return path.join(getConfigRoot(), 'fpk-updates')
}

function resolveDownloadRoot() {
  try {
    const shared = String(getSharedDownloadSavePath() || '').trim()
    if (shared) return shared
  } catch {}
  const fromEnv = String(
    process.env.DOWNLOADS_HOST_PATH
    || process.env.DOWNLOAD_PATH
    || '',
  ).trim()
  return fromEnv
}

/** 仅解析路径，不创建目录 */
export function peekFpkUpdateDir() {
  const root = resolveDownloadRoot()
  if (!root) return ''
  return path.join(root, FPK_UPDATE_SUBDIR)
}

/** 确保目录存在后返回（真正下载/落盘时再调用） */
export function getFpkUpdateDir() {
  const dir = peekFpkUpdateDir()
  if (!dir) {
    throw new Error('未配置下载目录，请先在设置 → 访问权限中指定下载路径')
  }
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 应用内静默升级暂存目录（不占用用户下载目录，也无需手动导入） */
export function getInAppInstallStagingDir() {
  const dir = path.join(os.tmpdir(), 'lemon-music-inapp-update')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
