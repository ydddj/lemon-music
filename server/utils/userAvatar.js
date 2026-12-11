import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { fileURLToPath } from 'url'
import { getDB } from '../db.js'
import { detectImageMime } from './fetchPic.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

const MAX_AVATAR_BYTES = 2 * 1024 * 1024
const PRESET_PREFIX = 'preset:'
const ALLOWED_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
}

/** 未设置自定义头像时使用的默认预设（透明耳机） */
export const DEFAULT_AVATAR_PRESET_ID = 'lemon'

/** @type {{ id: string, name: string }[]} */
export const AVATAR_PRESETS = [
  { id: 'lemon', name: '耳机' },
  { id: 'melody', name: '旋律' },
  { id: 'wave', name: '声波' },
  { id: 'vinyl', name: '唱片' },
  { id: 'sunrise', name: '晨光' },
  { id: 'forest', name: '森意' },
  { id: 'night', name: '夜曲' },
  { id: 'cassette', name: '磁带' },
]

function getConfigRoot() {
  const fromEnv = String(process.env.CONFIG_PATH || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.resolve(path.join(process.cwd(), 'config'))
}

export function getAvatarsDir() {
  const dir = path.join(getConfigRoot(), 'avatars')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {}
  return dir
}

function getPresetRoots() {
  return [
    path.join(PROJECT_ROOT, 'public', 'avatars', 'presets'),
    path.join(PROJECT_ROOT, 'dist', 'public', 'avatars', 'presets'),
  ]
}

function findUserRowById(id) {
  const db = getDB()
  if (!db || !id) return null
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id)
}

function findUserRowByUsername(username) {
  const db = getDB()
  if (!db || !username) return null
  return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim())
}

function sniffAvatarMime(buffer) {
  if (!buffer?.length || buffer.length < 12) return ''
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  const head = buffer.slice(0, Math.min(256, buffer.length)).toString('utf8').trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head))) {
    return 'image/svg+xml'
  }
  return ''
}

function parsePresetId(value) {
  const raw = String(value || '').trim()
  if (!raw.startsWith(PRESET_PREFIX)) return ''
  const id = raw.slice(PRESET_PREFIX.length).trim().toLowerCase()
  if (!/^[a-z0-9_-]+$/.test(id)) return ''
  if (!AVATAR_PRESETS.some((p) => p.id === id)) return ''
  return id
}

function absoluteAvatarPath(filename) {
  const name = path.basename(String(filename || '').trim())
  if (!name || name !== String(filename || '').trim()) return ''
  if (!/^user_[a-zA-Z0-9]+\.(jpg|jpeg|png|gif|webp|svg)$/i.test(name)) return ''
  return path.join(getAvatarsDir(), name)
}

/**
 * @param {string} presetId
 * @param {{ preferRaster?: boolean }} [opts] preferRaster=true 时优先 PNG（给 Subsonic）
 */
export function resolvePresetAvatarPath(presetId, { preferRaster = false } = {}) {
  const id = String(presetId || '').trim().toLowerCase()
  if (!AVATAR_PRESETS.some((p) => p.id === id)) return null
  // Web 预览优先 SVG（细节完整）；Subsonic 优先 PNG
  const exts = preferRaster ? ['.png', '.svg'] : ['.svg', '.png']
  for (const ext of exts) {
    for (const root of getPresetRoots()) {
      const abs = path.join(root, `${id}${ext}`)
      try {
        if (fs.existsSync(abs)) return abs
      } catch {}
    }
  }
  return null
}

/** 预设图换资源后 bump，避免浏览器仍显示旧 SVG/PNG */
const PRESET_ASSET_VER = 'headphones-clear-2'

function presetPublicUrl(presetId) {
  const id = String(presetId || '').trim().toLowerCase()
  // 同一根目录内优先 SVG；不要跨目录「public 无 svg → dist 有 svg」，
  // 否则 Vite 只挂 public 时会 404 裂图。
  for (const root of getPresetRoots()) {
    const svg = path.join(root, `${id}.svg`)
    const png = path.join(root, `${id}.png`)
    try {
      if (fs.existsSync(svg)) return `/avatars/presets/${id}.svg?v=${PRESET_ASSET_VER}`
      if (fs.existsSync(png)) return `/avatars/presets/${id}.png?v=${PRESET_ASSET_VER}`
    } catch {}
  }
  return ''
}

export function listAvatarPresets() {
  return AVATAR_PRESETS.map((p) => ({
    id: p.id,
    name: p.name,
    url: presetPublicUrl(p.id),
  })).filter((p) => Boolean(p.url))
}

/** 无文件时的 1×1 透明 PNG，避免 getAvatar 彻底失败；正常应命中平台 logo */
const EMBEDDED_FALLBACK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5W2fQAAAAASUVORK5CYII=',
  'base64',
)

/** users.updated_at 可能是秒或毫秒 */
export function avatarUpdatedAtMs(user) {
  const n = Number(user?.updated_at) || 0
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

/**
 * Subsonic getAvatar 用：用户自定义/预设头像，否则平台 logo。
 * @returns {{ buffer: Buffer, mime: string, user?: object, versionMs?: number } | null}
 */
export function resolveAvatarImageForUser(username, { fallbackLogo = true, preferRaster = true } = {}) {
  const name = String(username || '').trim()
  if (!name) return null
  const user = findUserRowByUsername(name)
  if (!user) return null
  const versionMs = avatarUpdatedAtMs(user) || Date.now()
  const own = readAvatarFile(resolveUserAvatarFile(user, { preferRaster }))
  if (own?.buffer?.length) return { ...own, user, versionMs }
  if (!fallbackLogo) return null
  const fallback = readPlatformLogo() || { buffer: EMBEDDED_FALLBACK_PNG, mime: 'image/png' }
  return { ...fallback, user, versionMs }
}

/** 头像内容 ETag（改头像/更新时间后变化，供 If-None-Match） */
export function buildAvatarEtag(buffer, versionMs = 0, avatarKey = '') {
  const hash = createHash('sha1')
    .update(Buffer.isBuffer(buffer) ? buffer : Buffer.from(''))
    .update(`|${Number(versionMs) || 0}`)
    .update(`|${String(avatarKey || '')}`)
    .digest('hex')
  return `"avatar-${hash}"`
}

export function resolveUserAvatarFile(user, { preferRaster = false } = {}) {
  const raw = String(user?.avatar || '').trim()
  if (!raw) {
    return resolvePresetAvatarPath(DEFAULT_AVATAR_PRESET_ID, { preferRaster })
  }
  const presetId = parsePresetId(raw)
  if (presetId) return resolvePresetAvatarPath(presetId, { preferRaster })
  const abs = absoluteAvatarPath(raw)
  if (!abs) return null
  try {
    if (!fs.existsSync(abs)) return null
    return abs
  } catch {
    return null
  }
}

export function readAvatarFile(absPath) {
  if (!absPath) return null
  try {
    const buffer = fs.readFileSync(absPath)
    if (!buffer?.length) return null
    const mime = sniffAvatarMime(buffer) || detectImageMime(buffer) || 'image/jpeg'
    return { buffer, mime }
  } catch {
    return null
  }
}

export function readUserAvatarById(userId) {
  const user = findUserRowById(userId)
  if (!user) return null
  return readAvatarFile(resolveUserAvatarFile(user))
}

export function readUserAvatarByUsername(username) {
  const user = findUserRowByUsername(username)
  if (!user) return null
  return readAvatarFile(resolveUserAvatarFile(user))
}

export function readPlatformLogo() {
  const candidates = [
    path.join(PROJECT_ROOT, 'public', 'icon-512.png'),
    path.join(PROJECT_ROOT, 'dist', 'public', 'icon-512.png'),
    path.join(PROJECT_ROOT, 'public', 'icon.png'),
    path.join(PROJECT_ROOT, 'dist', 'public', 'icon.png'),
    path.join(PROJECT_ROOT, 'public', 'icon-192.png'),
  ]
  for (const file of candidates) {
    const data = readAvatarFile(file)
    if (data?.buffer?.length) return data
  }
  return null
}

function clearAvatarFilesForUser(userId) {
  const id = String(userId || '').trim()
  if (!id) return
  const dir = getAvatarsDir()
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${id}.`)) {
        try { fs.unlinkSync(path.join(dir, name)) } catch {}
      }
    }
  } catch {}
}

export function saveUserAvatar(userId, buffer) {
  const user = findUserRowById(userId)
  if (!user) throw new Error('用户不存在')
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('请选择图片')
  if (buffer.length > MAX_AVATAR_BYTES) throw new Error('头像不能超过 2MB')

  const mime = sniffAvatarMime(buffer)
  const ext = ALLOWED_EXT[mime]
  if (!ext || ext === '.svg') throw new Error('仅支持 JPG / PNG / GIF / WebP')

  const filename = `${user.id}${ext}`
  const abs = path.join(getAvatarsDir(), filename)
  clearAvatarFilesForUser(user.id)
  fs.writeFileSync(abs, buffer)

  const db = getDB()
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?').run(filename, now, user.id)
  return findUserRowById(user.id)
}

export function applyAvatarPreset(userId, presetId) {
  const user = findUserRowById(userId)
  if (!user) throw new Error('用户不存在')
  const id = String(presetId || '').trim().toLowerCase()
  if (!AVATAR_PRESETS.some((p) => p.id === id)) throw new Error('预设不存在')
  if (!resolvePresetAvatarPath(id)) throw new Error('预设文件缺失')

  clearAvatarFilesForUser(user.id)
  const db = getDB()
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE users SET avatar = ?, updated_at = ? WHERE id = ?')
    .run(`${PRESET_PREFIX}${id}`, now, user.id)
  return findUserRowById(user.id)
}

export function deleteUserAvatar(userId) {
  const user = findUserRowById(userId)
  if (!user) throw new Error('用户不存在')
  clearAvatarFilesForUser(user.id)
  const db = getDB()
  const now = Math.floor(Date.now() / 1000)
  db.prepare("UPDATE users SET avatar = '', updated_at = ? WHERE id = ?").run(now, user.id)
  return findUserRowById(user.id)
}

export function removeAvatarFilesForUser(userId) {
  clearAvatarFilesForUser(userId)
}

export function publicAvatarFields(user) {
  const raw = String(user?.avatar || '').trim()
  const presetId = parsePresetId(raw)
  const file = resolveUserAvatarFile(user)
  const hasAvatar = Boolean(file)
  const hasCustomAvatar = Boolean(raw)
  const version = Number(user?.updated_at) || 0
  const ext = file ? path.extname(file).replace('.', '') : ''
  return {
    hasAvatar,
    /** 已上传或显式选过预设；空则表示正在用默认耳机图 */
    hasCustomAvatar,
    avatarPreset: presetId || (hasCustomAvatar ? '' : DEFAULT_AVATAR_PRESET_ID),
    avatarUrl: hasAvatar && user?.id
      ? `/api/auth/avatar/${encodeURIComponent(user.id)}?v=${version}&ext=${ext || 'img'}`
      : '',
  }
}
