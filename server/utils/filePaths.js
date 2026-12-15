import fs from 'fs'
import path from 'path'
import { getDB } from '../db.js'
import { probeDir } from './audioScan.js'
import { getUserSettings, setUserSettings } from './userSettings.js'

const FILE_PATHS_KEY = 'file.paths'
const MUSIC_PATHS_KEY = 'music.paths'
const DOWNLOAD_PATH_KEY = 'download.savePath'
const DOWNLOAD_PERSONAL_PATH_KEY = 'download.savePathPersonal'
const DOWNLOAD_USE_PERSONAL_KEY = 'download.usePersonalSavePath'
/** @deprecated 兼容旧键；新逻辑用 paths.accessPolicy */
const DOWNLOAD_PATH_POLICY_KEY = 'download.pathPolicy'
/** 管理员为用户设定：shared=管理员路径 / personal=专属路径 / choose=用户自选 */
const PATHS_ACCESS_POLICY_KEY = 'paths.accessPolicy'
/** 用户自选时的模式：shared | personal（与 download.usePersonalSavePath 同步） */
const PATHS_MODE_KEY = 'paths.mode'
/** 用户专属音乐库路径 JSON 数组 */
const MUSIC_PATHS_PERSONAL_KEY = 'music.pathsPersonal'

export const PATHS_ACCESS_POLICIES = ['shared', 'personal', 'choose']
export const DOWNLOAD_PATH_POLICIES = PATHS_ACCESS_POLICIES

export function normalizeDownloadPathPolicy(value) {
  const v = String(value || '').trim()
  if (v === 'shared' || v === 'personal' || v === 'choose') return v
  return 'choose'
}

export const normalizePathsAccessPolicy = normalizeDownloadPathPolicy
const TAG_DIRS_KEY = 'tag.dirs'
const DEFAULT_DOWNLOAD_DIR = '/downloads'
const DEFAULT_MUSIC_DIR = '/music'

function getConfigRoot() {
  return process.env.CONFIG_PATH || '/config'
}

function getMountsFile() {
  return path.join(getConfigRoot(), 'mounts.json')
}

/**
 * 飞牛/Trim 有时把路径弄成对象（{ path } / { host }）或字面量 "[object Object]"。
 * 统一抽成可用的绝对路径字符串。
 */
export function normalizeFsPath(value, depth = 0) {
  if (depth > 5 || value == null) return ''
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s || s === '[object Object]') return ''
    if (
      (s.startsWith('{') && s.endsWith('}'))
      || (s.startsWith('[') && s.endsWith(']'))
    ) {
      try {
        return normalizeFsPath(JSON.parse(s), depth + 1)
      } catch {
        return s
      }
    }
    return s
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const got = normalizeFsPath(item, depth + 1)
      if (got) return got
    }
    return ''
  }
  if (typeof value === 'object') {
    for (const key of ['path', 'filePath', 'dirPath', 'realpath', 'realPath', 'uri', 'value']) {
      if (value[key] != null) {
        const got = normalizeFsPath(value[key], depth + 1)
        if (got) return got
      }
    }
    if (value.host != null) {
      const got = normalizeFsPath(value.host, depth + 1)
      if (got) return got
    }
    if (value.container != null) {
      const got = normalizeFsPath(value.container, depth + 1)
      if (got) return got
    }
  }
  return ''
}

function normalizeMountEntry(entry) {
  if (!entry) return null
  if (typeof entry === 'string') {
    const p = normalizeFsPath(entry)
    return p ? { host: p, container: p } : null
  }
  const host = normalizeFsPath(entry.host) || normalizeFsPath(entry)
  const container = normalizeFsPath(entry.container) || host
  if (!host && !container) return null
  return { host: host || container, container: container || host }
}

/** 原生 FPK：DOWNLOAD_PATH 指向本机目录，不再使用容器内 /music 挂载 */
export function isNativeHostMode() {
  if (process.env.LEMON_NATIVE === '1') return true
  if (fs.existsSync('/.dockerenv')) return false

  const dl = (process.env.DOWNLOAD_PATH || '').trim()
  if (!dl) return false
  // 明确是本机卷路径
  if (dl.startsWith('/vol') || dl.startsWith('/share') || dl.includes('@appdata')) return true
  // Docker 风格默认值
  if (dl === DEFAULT_MUSIC_DIR || dl === DEFAULT_DOWNLOAD_DIR) return false
  // 本机路径存在，且 /music 并非真实挂载目录
  try {
    if (fs.existsSync(dl) && fs.statSync(dl).isDirectory()) {
      if (!fs.existsSync(DEFAULT_MUSIC_DIR)) return true
      // /music 存在但是 DOWNLOAD_PATH 指向别处 → 原生
      if (path.resolve(dl) !== path.resolve(DEFAULT_MUSIC_DIR)) return true
    }
  } catch {}
  return false
}

function isContainerRuntime() {
  if (isNativeHostMode()) return false
  if (fs.existsSync('/.dockerenv')) return true
  return Boolean(process.env.CONFIG_PATH)
}

/**
 * 部署形态：飞牛 FPK / Docker / 其他（本地开发等）
 * 可用 LEMON_EDITION=fpk|docker|other 强制指定。
 * @returns {'fpk'|'docker'|'other'}
 */
export function getDeployEdition() {
  const forced = String(process.env.LEMON_EDITION || '').trim().toLowerCase()
  if (forced === 'fpk' || forced === 'native') return 'fpk'
  if (forced === 'docker') return 'docker'
  if (forced === 'other' || forced === 'dev' || forced === 'local') return 'other'

  if (process.env.LEMON_NATIVE === '1' || isNativeHostMode()) return 'fpk'
  if (fs.existsSync('/.dockerenv')) return 'docker'

  const dl = (process.env.DOWNLOAD_PATH || '').trim()
  const cfg = (process.env.CONFIG_PATH || '').trim()
  if (dl === DEFAULT_DOWNLOAD_DIR || dl === DEFAULT_MUSIC_DIR || cfg === '/config') return 'docker'

  return 'other'
}

export function markUserPathsConfigured() {
  try {
    const root = getConfigRoot()
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true })
    const flag = path.join(root, '.user-paths-configured')
    if (!fs.existsSync(flag)) fs.writeFileSync(flag, '1\n')
  } catch {}
}

function inferMountsFromProc() {
  const result = {}
  try {
    for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const sep = line.indexOf(' - ')
      if (sep === -1) continue
      const mountPoint = line.slice(0, sep).trim().split(/\s+/).pop()
      if (mountPoint !== DEFAULT_MUSIC_DIR && mountPoint !== DEFAULT_DOWNLOAD_DIR) continue
      const after = line.slice(sep + 3).trim().split(/\s+/)
      const source = after[1]
      if (!source) continue
      const key = mountPoint === DEFAULT_MUSIC_DIR ? 'music' : 'downloads'
      result[key] = { host: source, container: mountPoint }
    }
  } catch {}
  return Object.keys(result).length ? result : null
}

function loadMountMap() {
  let mounts = null
  try {
    mounts = JSON.parse(fs.readFileSync(getMountsFile(), 'utf8'))
  } catch {}

  // 纠正 mounts.json 里被写成对象 / "[object Object]" 的 host
  if (mounts && typeof mounts === 'object') {
    mounts.music = normalizeMountEntry(mounts.music)
    mounts.downloads = normalizeMountEntry(mounts.downloads)
  }

  const musicHost = normalizeFsPath(process.env.MUSIC_HOST_PATH)
  const downloadsHost = normalizeFsPath(process.env.DOWNLOADS_HOST_PATH)
  const downloadPath = normalizeFsPath(process.env.DOWNLOAD_PATH)

  if (isNativeHostMode()) {
    // 原生：展示用「本机路径」，不再伪造 /music 容器映射
    mounts = mounts || {}
    const music = musicHost || (downloadPath && downloadPath !== DEFAULT_DOWNLOAD_DIR ? downloadPath : '')
      || normalizeFsPath(mounts.music?.host)
    const downloads = downloadsHost || normalizeFsPath(mounts.downloads?.host)
    if (music) mounts.music = { host: music, container: music }
    if (downloads) mounts.downloads = { host: downloads, container: downloads }
    return mounts.music || mounts.downloads ? mounts : null
  }

  if (musicHost || downloadsHost) {
    mounts = mounts || {}
    if (musicHost && !mounts.music) mounts.music = { host: musicHost, container: DEFAULT_MUSIC_DIR }
    if (downloadsHost && !mounts.downloads) mounts.downloads = { host: downloadsHost, container: DEFAULT_DOWNLOAD_DIR }
  }

  const inferred = inferMountsFromProc()
  if (inferred) {
    mounts = mounts || {}
    if (!mounts.music && inferred.music) mounts.music = normalizeMountEntry(inferred.music)
    if (!mounts.downloads && inferred.downloads) mounts.downloads = normalizeMountEntry(inferred.downloads)
  }

  if (!isNativeHostMode()) {
    mounts = mounts || {}
    if (!mounts.music && fs.existsSync(DEFAULT_MUSIC_DIR)) {
      mounts.music = {
        host: musicHost || DEFAULT_MUSIC_DIR,
        container: DEFAULT_MUSIC_DIR,
      }
    }
    if (!mounts.downloads && fs.existsSync(DEFAULT_DOWNLOAD_DIR)) {
      mounts.downloads = {
        host: downloadsHost || DEFAULT_DOWNLOAD_DIR,
        container: DEFAULT_DOWNLOAD_DIR,
      }
    }
  }

  if (mounts) {
    mounts.music = normalizeMountEntry(mounts.music)
    mounts.downloads = normalizeMountEntry(mounts.downloads)
  }

  return mounts && (mounts.music || mounts.downloads) ? mounts : null
}

export function resolveReal(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    try {
      return path.resolve(p)
    } catch {
      return p
    }
  }
}

/** 规范化应用内路径：Docker 下转到 /music；原生下转到本机路径并去重别名 */
export function mapToContainerPath(inputPath) {
  const p = normalizeFsPath(inputPath)
  if (!p) return ''
  const mounts = loadMountMap()

  if (isNativeHostMode()) {
    // /music、/downloads → 本机真实目录
    if (mounts?.music?.host) {
      if (p === DEFAULT_MUSIC_DIR || p === mounts.music.container) return mounts.music.host
      if (p.startsWith(`${DEFAULT_MUSIC_DIR}/`)) {
        return mounts.music.host.replace(/\/+$/, '') + p.slice(DEFAULT_MUSIC_DIR.length)
      }
    }
    if (mounts?.downloads?.host) {
      if (p === DEFAULT_DOWNLOAD_DIR || p === mounts.downloads.container) return mounts.downloads.host
      if (p.startsWith(`${DEFAULT_DOWNLOAD_DIR}/`)) {
        return mounts.downloads.host.replace(/\/+$/, '') + p.slice(DEFAULT_DOWNLOAD_DIR.length)
      }
    }
    const dl = (process.env.DOWNLOAD_PATH || '').trim()
    if (dl && (p === DEFAULT_MUSIC_DIR || p.startsWith(`${DEFAULT_MUSIC_DIR}/`))) {
      return p === DEFAULT_MUSIC_DIR ? dl : dl.replace(/\/+$/, '') + p.slice(DEFAULT_MUSIC_DIR.length)
    }
    return p
  }

  if (!mounts) return p
  for (const key of ['music', 'downloads']) {
    const entry = mounts[key]
    if (!entry?.host || !entry?.container) continue
    const host = entry.host.replace(/\/+$/, '') || entry.host
    if (p === entry.host || p === host) return entry.container
    const prefix = p.startsWith(entry.host + '/') ? entry.host : (p.startsWith(host + '/') ? host : null)
    if (prefix) return entry.container + p.slice(prefix.length)
  }
  return p
}

export function getMountInfo() {
  const mounts = loadMountMap()
  if (!mounts) return null
  return {
    music: normalizeMountEntry(mounts.music),
    downloads: normalizeMountEntry(mounts.downloads),
    native: isNativeHostMode(),
  }
}

function getDefaultMusicPath() {
  return process.env.DOWNLOAD_PATH || (isNativeHostMode() ? '' : DEFAULT_MUSIC_DIR) || DEFAULT_MUSIC_DIR
}

function getSetting(key) {
  const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row?.value
}

function setSetting(key, value) {
  getDB().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

function readLegacyFilePaths() {
  try {
    const paths = JSON.parse(getSetting(FILE_PATHS_KEY) || '[]')
    return Array.isArray(paths) ? paths.filter(Boolean) : []
  } catch {
    return []
  }
}

/** 管理员配置的共用音乐库目录 */
export function getSharedMusicPaths() {
  try {
    const paths = JSON.parse(getSetting(MUSIC_PATHS_KEY) || '[]')
    if (Array.isArray(paths) && paths.length) return paths.filter(Boolean)
  } catch {}
  return readLegacyFilePaths()
}

/** 音乐库扫描目录（可多个）；无 userId 时返回共用目录（兼容旧调用） */
export function getMusicPaths(userId = null) {
  if (userId) return getMusicPathsForUser(userId)
  return getSharedMusicPaths()
}

export function getPersonalMusicPaths(userId) {
  if (!userId) return []
  try {
    const raw = getUserSettings(userId)[MUSIC_PATHS_PERSONAL_KEY]
    const paths = JSON.parse(raw || '[]')
    if (Array.isArray(paths)) return paths.filter(Boolean)
  } catch {}
  return []
}

function setPersonalMusicPaths(userId, paths) {
  const unique = dedupePaths((paths || []).map((p) => String(p || '').trim()).filter(Boolean))
  setUserSettings(userId, { [MUSIC_PATHS_PERSONAL_KEY]: JSON.stringify(unique) })
  return unique
}

/** 当前用户生效的音乐库目录（受路径权限策略约束） */
export function getMusicPathsForUser(userId) {
  if (!userId) return getSharedMusicPaths()
  const mode = getEffectivePathsMode(userId)
  if (mode === 'personal') {
    const personal = getPersonalMusicPaths(userId)
    if (personal.length) return personal
    return getSharedMusicPaths()
  }
  return getSharedMusicPaths()
}

/** 后台扫描用：共用 + 所有用户专属音乐库/下载目录 */
export function getAllMusicScanRoots() {
  const roots = [...getSharedMusicPaths()]
  try {
    const rows = getDB().prepare(`
      SELECT user_id, key, value FROM user_settings
      WHERE key IN (?, ?)
    `).all(MUSIC_PATHS_PERSONAL_KEY, DOWNLOAD_PERSONAL_PATH_KEY)
    for (const row of rows) {
      if (row.key === DOWNLOAD_PERSONAL_PATH_KEY) {
        if (row.value) roots.push(row.value)
        continue
      }
      try {
        const list = JSON.parse(row.value || '[]')
        if (Array.isArray(list)) roots.push(...list.filter(Boolean))
      } catch {}
    }
  } catch {}
  const sharedDl = getSharedDownloadSavePath()
  if (sharedDl) roots.push(sharedDl)
  return dedupePaths(roots.map((p) => mapToContainerPath(p) || p).filter(Boolean))
}

/** @deprecated 请使用 getMusicPaths；保留兼容旧调用 */
export function getFilePaths() {
  return getMusicPaths()
}

function syncLegacyFilePathsUnion() {
  const music = getSharedMusicPaths()
  const dl = getSetting(DOWNLOAD_PATH_KEY)
  const union = dedupePaths(dl ? [...music, dl] : [...music])
  setSetting(FILE_PATHS_KEY, JSON.stringify(union))
}

function syncTagDirs(paths) {
  setSetting(TAG_DIRS_KEY, JSON.stringify(paths))
}

function setMusicPaths(paths) {
  const unique = dedupePaths(paths.map(p => p.trim()).filter(Boolean))
  setSetting(MUSIC_PATHS_KEY, JSON.stringify(unique))
  syncTagDirs(unique)
  syncLegacyFilePathsUnion()
  if (unique.length) markUserPathsConfigured()
  return unique
}

export function setFilePaths(paths) {
  return setMusicPaths(paths)
}

function dedupePaths(paths) {
  const out = []
  const seen = new Set()
  for (const raw of paths) {
    const p = (raw || '').trim()
    if (!p) continue
    const key = resolveReal(p)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

function validateDirectoryPath(dirPath, { fromPicker = false } = {}) {
  const raw = normalizeFsPath(dirPath)
  if (!raw) throw new Error('请提供路径')
  const p = mapToContainerPath(raw) || raw
  if (!p) throw new Error('请提供路径')
  if (!fromPicker && !fs.existsSync(p)) {
    const musicRoot = getDefaultMusicPath()
    throw new Error(`目录不存在：${p}。请填写 NAS 绝对路径，例如 ${musicRoot || '/vol1/1000/Music'}。`)
  }
  if (fromPicker && !fs.existsSync(p) && !isAuthorizedPath(p) && !isAuthorizedPath(raw)) {
    throw new Error(`目录不可用：${p}。请确认飞牛已授权该路径。`)
  }
  return p
}

export function getDownloadSavePath(userId = null) {
  return resolveDownloadSavePath(userId).savePath
}

/** 全局共用下载目录（管理员配置） */
export function getSharedDownloadSavePath() {
  const saved = getSetting(DOWNLOAD_PATH_KEY)
  if (saved) return mapToContainerPath(saved) || saved
  const nativeDownloads = process.env.DOWNLOADS_HOST_PATH || ''
  if (nativeDownloads) {
    const mapped = mapToContainerPath(nativeDownloads)
    setSetting(DOWNLOAD_PATH_KEY, mapped)
    return mapped
  }
  if (!isNativeHostMode() && fs.existsSync(DEFAULT_DOWNLOAD_DIR)) {
    setSetting(DOWNLOAD_PATH_KEY, DEFAULT_DOWNLOAD_DIR)
    return DEFAULT_DOWNLOAD_DIR
  }
  const fallback = process.env.DOWNLOAD_PATH || DEFAULT_DOWNLOAD_DIR
  if (fallback) setSetting(DOWNLOAD_PATH_KEY, mapToContainerPath(fallback) || fallback)
  return mapToContainerPath(fallback) || fallback
}

function sanitizeUsernameForPath(username) {
  return String(username || 'user')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .slice(0, 64) || 'user'
}

function getUsernameById(userId) {
  if (!userId) return ''
  try {
    return getDB().prepare('SELECT username FROM users WHERE id = ?').get(userId)?.username || ''
  } catch {
    return ''
  }
}

function readPathsAccessPolicyFromSettings(userSettings = {}) {
  const modern = userSettings[PATHS_ACCESS_POLICY_KEY]
  if (modern) return normalizePathsAccessPolicy(modern)
  return normalizePathsAccessPolicy(userSettings[DOWNLOAD_PATH_POLICY_KEY])
}

/** 管理员策略：shared / personal / choose */
export function getPathsAccessPolicy(userId) {
  if (!userId) return 'choose'
  try {
    return readPathsAccessPolicyFromSettings(getUserSettings(userId))
  } catch {
    return 'choose'
  }
}

/** @deprecated 使用 getPathsAccessPolicy */
export function getDownloadPathPolicy(userId) {
  return getPathsAccessPolicy(userId)
}

/** 用户当前生效模式（已应用管理员策略） */
export function getEffectivePathsMode(userId) {
  const policy = getPathsAccessPolicy(userId)
  if (policy === 'shared') return 'shared'
  if (policy === 'personal') return 'personal'
  if (!userId) return 'shared'
  const userSettings = getUserSettings(userId)
  if (userSettings[PATHS_MODE_KEY] === 'personal' || userSettings[PATHS_MODE_KEY] === 'shared') {
    return userSettings[PATHS_MODE_KEY]
  }
  return userSettings[DOWNLOAD_USE_PERSONAL_KEY] === 'true' ? 'personal' : 'shared'
}

function ensureDefaultPersonalDownloadPath(userId, userSettings = {}) {
  if (userSettings[DOWNLOAD_PERSONAL_PATH_KEY]) return userSettings[DOWNLOAD_PERSONAL_PATH_KEY]
  const shared = getSharedDownloadSavePath()
  const username = getUsernameById(userId)
  return path.join(shared, sanitizeUsernameForPath(username))
}

/** 管理员为用户设定路径权限（音乐库+下载） */
export function setPathsAccessPolicy(userId, policy) {
  if (!userId) throw new Error('未登录')
  const pathPolicy = normalizePathsAccessPolicy(policy)
  const userSettings = getUserSettings(userId)
  const entries = {
    [PATHS_ACCESS_POLICY_KEY]: pathPolicy,
    [DOWNLOAD_PATH_POLICY_KEY]: pathPolicy,
  }

  if (pathPolicy === 'shared') {
    entries[DOWNLOAD_USE_PERSONAL_KEY] = 'false'
    entries[PATHS_MODE_KEY] = 'shared'
  } else if (pathPolicy === 'personal') {
    entries[DOWNLOAD_USE_PERSONAL_KEY] = 'true'
    entries[PATHS_MODE_KEY] = 'personal'
    entries[DOWNLOAD_PERSONAL_PATH_KEY] = ensureDefaultPersonalDownloadPath(userId, userSettings)
  }

  setUserSettings(userId, entries)
  if (pathPolicy === 'personal' && !getPersonalMusicPaths(userId).length) {
    const shared = getSharedMusicPaths()
    if (shared.length) setPersonalMusicPaths(userId, shared)
  }
  return getPathsAccessInfo(userId)
}

/** @deprecated 使用 setPathsAccessPolicy */
export function setDownloadPathPolicy(userId, policy) {
  return setPathsAccessPolicy(userId, policy)
}

/** 解析当前用户生效的下载目录（共用 / 个人；受管理员策略约束） */
export function resolveDownloadSavePath(userId = null) {
  const shared = getSharedDownloadSavePath()
  if (!userId) {
    return {
      savePath: shared,
      sharedPath: shared,
      personalPath: '',
      usePersonal: false,
      mode: 'shared',
      pathPolicy: 'choose',
      canChoose: true,
    }
  }

  const userSettings = getUserSettings(userId)
  const pathPolicy = readPathsAccessPolicyFromSettings(userSettings)
  const mode = getEffectivePathsMode(userId)
  const username = getUsernameById(userId)
  const suggestedPersonal = path.join(shared, sanitizeUsernameForPath(username))
  const storedPersonal = (userSettings[DOWNLOAD_PERSONAL_PATH_KEY] || '').trim()
  const personalRaw = storedPersonal || suggestedPersonal
  const personalPath = mapToContainerPath(personalRaw) || personalRaw
  const usePersonal = mode === 'personal'

  if (usePersonal && personalPath) {
    try {
      if (!fs.existsSync(personalPath)) fs.mkdirSync(personalPath, { recursive: true })
    } catch {}
    return {
      savePath: personalPath,
      sharedPath: shared,
      personalPath,
      usePersonal: true,
      mode: 'personal',
      pathPolicy,
      canChoose: pathPolicy === 'choose',
      username,
    }
  }

  return {
    savePath: shared,
    sharedPath: shared,
    personalPath: storedPersonal ? personalPath : suggestedPersonal,
    usePersonal: false,
    mode: 'shared',
    pathPolicy,
    canChoose: pathPolicy === 'choose',
    username,
  }
}

export function getDownloadPathInfo(userId = null) {
  return resolveDownloadSavePath(userId)
}

/** 给前端的完整路径权限/目录信息 */
export function getPathsAccessInfo(userId = null) {
  const download = resolveDownloadSavePath(userId)
  const sharedMusic = getSharedMusicPaths()
  const personalMusic = userId ? getPersonalMusicPaths(userId) : []
  const mode = download.mode
  const musicPaths = mode === 'personal' ? personalMusic : sharedMusic
  const policy = download.pathPolicy || 'choose'
  const canChoose = policy === 'choose'
  const canEditMusicPaths = Boolean(
    userId && (mode === 'personal' || /* admin edits shared separately */ false),
  )
  return {
    ...download,
    accessPolicy: policy,
    pathPolicy: policy,
    canChoose,
    canChooseDownloadPath: canChoose,
    canEditPersonalMusicPaths: Boolean(userId) && (policy === 'personal' || (canChoose && mode === 'personal')),
    sharedMusicPaths: sharedMusic,
    personalMusicPaths: personalMusic,
    musicPaths,
    downloadPath: download.savePath,
    sharedDownloadPath: download.sharedPath,
    personalDownloadPath: download.personalPath,
    downloadPathMode: download.mode,
    usePersonalDownloadPath: download.usePersonal,
    downloadPathPolicy: policy,
  }
}

export function setPersonalDownloadSavePath(userId, dirPath, { fromPicker = false, enable = true } = {}) {
  if (!userId) throw new Error('未登录')
  const policy = getPathsAccessPolicy(userId)
  if (policy === 'shared') {
    throw new Error('管理员已指定你使用管理员路径，无法设置专属目录')
  }
  if (policy === 'choose' && enable === false) {
    return setPathsMode(userId, 'shared')
  }
  const p = validateDirectoryPath(dirPath, { fromPicker })
  const entries = {
    [DOWNLOAD_PERSONAL_PATH_KEY]: p,
  }
  if (enable || policy === 'personal') {
    entries[DOWNLOAD_USE_PERSONAL_KEY] = 'true'
    entries[PATHS_MODE_KEY] = 'personal'
  }
  setUserSettings(userId, entries)
  try {
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true })
  } catch {}
  return getPathsAccessInfo(userId)
}

/** 用户切换「管理员路径 / 专属路径」（仅 choose 策略可用） */
export function setPathsMode(userId, mode = 'shared') {
  if (!userId) throw new Error('未登录')
  const policy = getPathsAccessPolicy(userId)
  if (policy !== 'choose') {
    throw new Error(
      policy === 'personal'
        ? '管理员已指定你使用专属路径，无法自行切换'
        : '管理员已指定你使用管理员路径，无法自行切换',
    )
  }
  const usePersonal = mode === 'personal'
  const entries = {
    [DOWNLOAD_USE_PERSONAL_KEY]: usePersonal ? 'true' : 'false',
    [PATHS_MODE_KEY]: usePersonal ? 'personal' : 'shared',
  }
  if (usePersonal) {
    const userSettings = getUserSettings(userId)
    if (!userSettings[DOWNLOAD_PERSONAL_PATH_KEY]) {
      entries[DOWNLOAD_PERSONAL_PATH_KEY] = ensureDefaultPersonalDownloadPath(userId, userSettings)
    }
  }
  setUserSettings(userId, entries)
  if (usePersonal && !getPersonalMusicPaths(userId).length) {
    const shared = getSharedMusicPaths()
    if (shared.length) setPersonalMusicPaths(userId, shared)
  }
  return getPathsAccessInfo(userId)
}

export function setDownloadPathMode(userId, mode = 'shared') {
  return setPathsMode(userId, mode)
}

export function addPersonalMusicPath(userId, dirPath, { fromPicker = false } = {}) {
  if (!userId) throw new Error('未登录')
  const policy = getPathsAccessPolicy(userId)
  const mode = getEffectivePathsMode(userId)
  if (policy === 'shared' || mode !== 'personal') {
    throw new Error('当前策略不允许编辑专属音乐库路径')
  }
  const p = validateDirectoryPath(dirPath, { fromPicker })
  const paths = getPersonalMusicPaths(userId)
  const real = resolveReal(p)
  if (paths.some((x) => resolveReal(x) === real)) {
    throw new Error('路径已存在（与已添加目录指向同一位置）')
  }
  paths.push(p)
  return setPersonalMusicPaths(userId, paths)
}

export function updatePersonalMusicPath(userId, oldPath, newPath, { fromPicker = false } = {}) {
  if (!userId) throw new Error('未登录')
  const mode = getEffectivePathsMode(userId)
  if (mode !== 'personal') throw new Error('当前策略不允许编辑专属音乐库路径')
  const from = mapToContainerPath(String(oldPath || '').trim())
  const to = validateDirectoryPath(newPath, { fromPicker })
  const paths = getPersonalMusicPaths(userId)
  const idx = paths.findIndex((x) => x === from || x === String(oldPath || '').trim())
  if (idx === -1) throw new Error('原路径不存在')
  const realTo = resolveReal(to)
  if (paths.some((x, i) => i !== idx && resolveReal(x) === realTo)) {
    throw new Error('新路径已存在（与已添加目录指向同一位置）')
  }
  paths[idx] = to
  return setPersonalMusicPaths(userId, paths)
}

export function removePersonalMusicPath(userId, dirPath) {
  if (!userId) throw new Error('未登录')
  const mode = getEffectivePathsMode(userId)
  if (mode !== 'personal') throw new Error('当前策略不允许编辑专属音乐库路径')
  const p = mapToContainerPath(String(dirPath || '').trim())
  const paths = getPersonalMusicPaths(userId)
  const next = paths.filter((x) => x !== p && x !== String(dirPath || '').trim())
  if (next.length === paths.length) throw new Error('路径不存在')
  return setPersonalMusicPaths(userId, next)
}

/** 判断路径是否位于已配置的音乐库/下载目录内（防任意文件读取） */
function pathIsUnderRoot(resolved, root) {
  const filePath = path.resolve(resolved)
  const base = path.resolve(root)
  if (process.platform === 'win32') {
    const fileLower = filePath.toLowerCase()
    const baseLower = base.toLowerCase()
    if (fileLower === baseLower) return true
    const prefix = (baseLower.endsWith(path.sep) ? baseLower : `${baseLower}${path.sep}`)
    return fileLower.startsWith(prefix)
  }
  if (filePath === base) return true
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`
  return filePath.startsWith(prefix)
}

function tryRealpath(p) {
  try {
    if (p && fs.existsSync(p)) return fs.realpathSync(p)
  } catch {}
  try {
    return path.resolve(p)
  } catch {
    return ''
  }
}

export function isAllowedMediaPath(filePath, { allowMissing = false, userId = null } = {}) {
  if (!filePath || typeof filePath !== 'string') return false
  const mapped = mapToContainerPath(filePath) || filePath
  let resolved
  try {
    resolved = path.resolve(mapped)
  } catch {
    return false
  }

  let fileExists = false
  try {
    fileExists = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
  } catch {
    fileExists = false
  }
  if (!fileExists) {
    try {
      const alt = path.resolve(filePath)
      if (fs.existsSync(alt) && fs.statSync(alt).isFile()) {
        resolved = alt
        fileExists = true
      }
    } catch {}
  }
  if (!fileExists && !allowMissing) return false

  // 已存在文件：必须以 realpath 落在根目录内，避免库内符号链接逃逸到库外
  const fileKey = fileExists ? tryRealpath(resolved) : resolved
  if (!fileKey) return false

  // 无 userId 时仅共享/环境根，禁止把「所有用户个人目录」并入（防跨用户读）
  const rootList = userId
    ? getUserAccessibleRoots(userId)
    : [
      ...getSharedMusicPaths(),
      getSharedDownloadSavePath(),
      ...getAuthorizedPathsFromEnv(),
      process.env.DOWNLOAD_PATH,
      process.env.MUSIC_HOST_PATH,
      process.env.DOWNLOADS_HOST_PATH,
      process.env.MUSIC_PATH,
      ...(isNativeHostMode() ? [] : [DEFAULT_MUSIC_DIR, DEFAULT_DOWNLOAD_DIR]),
    ].filter(Boolean)

  const roots = new Set(rootList.map((p) => {
    try { return path.resolve(mapToContainerPath(p) || p) } catch { return null }
  }).filter(Boolean))

  for (const root of roots) {
    const rk = tryRealpath(root) || root
    if (pathIsUnderRoot(fileKey, rk)) return true
    // 缺失路径（缓存幽灵清理）：允许相对未 realpath 的根做前缀判断
    if (!fileExists && allowMissing && pathIsUnderRoot(fileKey, root)) return true
  }
  return false
}

const PROTECTED_DELETE_DIR_NAMES = new Set([
  'lemon-backups',
  '音源导出',
  '.git',
  'node_modules',
])

function pathHasProtectedSegment(p) {
  const segs = String(p || '').split(/[\\/]+/).filter(Boolean)
  return segs.some((seg) => PROTECTED_DELETE_DIR_NAMES.has(seg.toLowerCase()))
}

/** 判断路径是否命中禁止物理删除的受保护目录（备份目录、配置目录等） */
export function isProtectedDeletePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return true
  const resolved = path.resolve(mapToContainerPath(filePath) || filePath)
  const real = tryRealpath(resolved) || resolved
  if (pathHasProtectedSegment(resolved) || pathHasProtectedSegment(real)) return true

  const cfgRaw = getConfigRoot()
  if (cfgRaw) {
    const cfgResolved = path.resolve(cfgRaw)
    const cfgReal = tryRealpath(cfgResolved) || cfgResolved
    if (pathIsUnderRoot(resolved, cfgResolved) || pathIsUnderRoot(real, cfgReal)) {
      return true
    }
  }
  return false
}

function normalizeRootEntries(rawList) {
  const out = []
  const seen = new Set()
  for (const item of rawList || []) {
    if (!item || typeof item !== 'string') continue
    let resolved
    try {
      resolved = path.resolve(mapToContainerPath(item) || item)
    } catch {
      continue
    }
    const real = tryRealpath(resolved) || resolved
    const key = process.platform === 'win32' ? real.toLowerCase() : real
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ resolved, real })
  }
  return out
}

function isSamePath(a, b) {
  const pa = path.resolve(a)
  const pb = path.resolve(b)
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb
}

function entryMatchesOrContainsRoot(candidate, rootEntry) {
  return isSamePath(candidate.resolved, rootEntry.resolved)
    || isSamePath(candidate.real, rootEntry.real)
    || pathIsUnderRoot(rootEntry.resolved, candidate.resolved)
    || pathIsUnderRoot(rootEntry.real, candidate.real)
}

function entryIsUnderRoot(candidate, rootEntry) {
  return pathIsUnderRoot(candidate.resolved, rootEntry.resolved)
    || pathIsUnderRoot(candidate.real, rootEntry.real)
}

/**
 * 解析当前用户允许执行物理删除的媒体根目录集合：
 * - admin：可操作共享音乐库、共享下载目录、授权目录及自身生效目录
 * - 普通用户：严禁删除共享音乐库或共享下载目录；仅允许删除其个人专属目录（music.pathsPersonal / download.savePathPersonal）
 */
export function getDeletableMediaRoots({ userId = null, role = null } = {}) {
  const sharedMusicRaw = [
    ...getSharedMusicPaths(),
    process.env.MUSIC_HOST_PATH,
    process.env.MUSIC_PATH,
    ...(isNativeHostMode() ? [] : [DEFAULT_MUSIC_DIR]),
  ].filter(Boolean)
  const sharedDownloadRaw = [
    getSharedDownloadSavePath(),
    process.env.DOWNLOAD_PATH,
    process.env.DOWNLOADS_HOST_PATH,
    ...(isNativeHostMode() ? [] : [DEFAULT_DOWNLOAD_DIR]),
  ].filter(Boolean)

  const sharedMusicEntries = normalizeRootEntries(sharedMusicRaw)
  const sharedDownloadEntries = normalizeRootEntries(sharedDownloadRaw)
  const allSharedEntries = normalizeRootEntries([...sharedMusicRaw, ...sharedDownloadRaw])

  const isAdmin = role === 'admin'
  if (isAdmin) {
    const adminRaw = [
      ...(userId ? getUserAccessibleRoots(userId) : []),
      ...sharedMusicRaw,
      ...sharedDownloadRaw,
      ...getAuthorizedPathsFromEnv(),
    ].filter(Boolean)
    return {
      isAdmin: true,
      roots: normalizeRootEntries(adminRaw),
      sharedRoots: allSharedEntries,
    }
  }

  if (!userId) {
    return { isAdmin: false, roots: [], sharedRoots: allSharedEntries }
  }

  const policy = getPathsAccessPolicy(userId)
  if (policy === 'shared') {
    return { isAdmin: false, roots: [], sharedRoots: allSharedEntries }
  }

  const userSettings = getUserSettings(userId)
  const storedPersonalDl = String(userSettings[DOWNLOAD_PERSONAL_PATH_KEY] || '').trim()
  const mode = getEffectivePathsMode(userId)
  let personalDlRaw = storedPersonalDl
  if (!personalDlRaw && mode === 'personal') {
    try {
      personalDlRaw = String(resolveDownloadSavePath(userId)?.personalPath || '').trim()
    } catch {}
  }

  const validPersonalDlEntries = []
  if (personalDlRaw) {
    const candidates = normalizeRootEntries([personalDlRaw])
    for (const cand of candidates) {
      if (isProtectedDeletePath(cand.resolved)) continue
      // 不能等于或包含任何共享根目录
      if (allSharedEntries.some((sr) => entryMatchesOrContainsRoot(cand, sr))) continue
      // 若落在共享音乐库目录内，仅当它严格作为共享下载目录的专属子目录时允许（如共享下载与共享音乐库同根时的 /downloads/<user>）
      const underSharedMusic = sharedMusicEntries.some((sr) => entryIsUnderRoot(cand, sr))
      const underSharedDownload = sharedDownloadEntries.some((sr) => entryIsUnderRoot(cand, sr))
      if (underSharedMusic && !underSharedDownload) continue
      validPersonalDlEntries.push(cand)
    }
  }

  const personalMusicRaw = getPersonalMusicPaths(userId)
  const validPersonalMusicEntries = []
  for (const cand of normalizeRootEntries(personalMusicRaw)) {
    if (isProtectedDeletePath(cand.resolved)) continue
    // 排除与全局共享目录相同、或包含全局共享目录、或位于全局共享音乐库子树下的目录（防默认拷贝或手工指向共享库子目录绕过）
    if (allSharedEntries.some((sr) => entryMatchesOrContainsRoot(cand, sr))) continue
    if (sharedMusicEntries.some((sr) => entryIsUnderRoot(cand, sr))) continue
    // 若落在共享下载目录子树内，必须归属当前用户自身的个人下载目录子树，禁止跨用户指向他人子目录
    const underSharedDownload = sharedDownloadEntries.some((sr) => entryIsUnderRoot(cand, sr))
    if (underSharedDownload && !validPersonalDlEntries.some((dl) => entryIsUnderRoot(cand, dl))) {
      continue
    }
    validPersonalMusicEntries.push(cand)
  }

  return {
    isAdmin: false,
    roots: normalizeRootEntries([
      ...validPersonalDlEntries.map((e) => e.resolved),
      ...validPersonalMusicEntries.map((e) => e.resolved),
    ]),
    sharedRoots: allSharedEntries,
  }
}

/** 校验绝对路径是否落在给定根列表（含 realpath 匹配）中 */
export function isPathUnderRootEntries(targetPath, rootEntries, { useReal = true } = {}) {
  if (!targetPath || !Array.isArray(rootEntries) || !rootEntries.length) return false
  const resolved = path.resolve(targetPath)
  for (const entry of rootEntries) {
    if (useReal && entry?.real && pathIsUnderRoot(resolved, entry.real)) return true
    if (!useReal && entry?.resolved && pathIsUnderRoot(resolved, entry.resolved)) return true
  }
  return false
}

export function setDownloadSavePath(dirPath, { fromPicker = false } = {}) {
  const p = validateDirectoryPath(dirPath, { fromPicker })
  setSetting(DOWNLOAD_PATH_KEY, p)
  syncLegacyFilePathsUnion()
  markUserPathsConfigured()
  return p
}

function migrateLegacyContainerPath(defaultMusicPath) {
  const legacy = '/data'
  if (legacy === defaultMusicPath) return

  const mapPath = (p) => {
    if (p === legacy) return defaultMusicPath
    if (p.startsWith(`${legacy}/`)) return defaultMusicPath + p.slice(legacy.length)
    return p
  }

  let paths = getFilePaths()
  const migrated = dedupePaths(paths.map(mapPath).filter(Boolean))
  if (JSON.stringify(migrated) !== JSON.stringify(paths)) {
    setFilePaths(migrated)
  }

  const saved = getSetting(DOWNLOAD_PATH_KEY)
  if (saved) {
    const mapped = mapPath(saved)
    if (mapped !== saved) setSetting(DOWNLOAD_PATH_KEY, mapped)
  }
}

function migratePathsForRuntime() {
  let paths = getFilePaths()
  const mapped = dedupePaths(paths.map(mapToContainerPath).filter(Boolean))
  if (JSON.stringify(mapped) !== JSON.stringify(paths)) {
    setFilePaths(mapped)
    paths = mapped
  }
  const saved = getSetting(DOWNLOAD_PATH_KEY)
  if (saved) {
    const next = mapToContainerPath(saved)
    if (next !== saved) setSetting(DOWNLOAD_PATH_KEY, next)
  }
}

export function migrateFilePaths(defaultMusicPath = DEFAULT_MUSIC_DIR) {
  const musicRoot = getDefaultMusicPath() || defaultMusicPath
  migrateLegacyContainerPath(musicRoot)
  migratePathsForRuntime()

  // 从旧版 file.paths 迁移到 music.paths
  let musicStored = []
  try {
    musicStored = JSON.parse(getSetting(MUSIC_PATHS_KEY) || '[]')
  } catch {}
  if (!Array.isArray(musicStored) || !musicStored.length) {
    const legacy = readLegacyFilePaths()
    let tagDirs = []
    try {
      tagDirs = JSON.parse(getSetting(TAG_DIRS_KEY) || '[]')
    } catch {}
    const seed = legacy.length
      ? legacy
      : dedupePaths([getSetting(DOWNLOAD_PATH_KEY), ...tagDirs, musicRoot].filter(Boolean))
    musicStored = dedupePaths(seed.map(mapToContainerPath).filter(Boolean))
    if (musicStored.length) setMusicPaths(musicStored)
  }

  let musicPaths = dedupePaths(getMusicPaths().map(mapToContainerPath).filter(Boolean))
  if (musicPaths.length) setMusicPaths(musicPaths)
  else musicPaths = getMusicPaths()

  const musicDefaults = isNativeHostMode()
    ? [musicRoot].filter(Boolean)
    : [DEFAULT_MUSIC_DIR]
  const musicAppend = musicDefaults.filter((p) => {
    if (!p || !fs.existsSync(p)) return false
    const real = resolveReal(p)
    return !musicPaths.some(existing => resolveReal(existing) === real)
  })
  if (musicAppend.length) {
    musicPaths = setMusicPaths([...musicPaths, ...musicAppend])
  }

  let downloadPath = getSetting(DOWNLOAD_PATH_KEY)
  if (downloadPath) downloadPath = mapToContainerPath(downloadPath)
  const downloadDefaults = isNativeHostMode()
    ? [process.env.DOWNLOADS_HOST_PATH].filter(Boolean)
    : [DEFAULT_DOWNLOAD_DIR]
  if (!downloadPath) {
    const candidate = downloadDefaults.find(p => p && fs.existsSync(p))
      || musicPaths.find(p => p === process.env.DOWNLOADS_HOST_PATH)
      || musicPaths.find(p => p === DEFAULT_DOWNLOAD_DIR)
    if (candidate) downloadPath = mapToContainerPath(candidate)
  }
  if (downloadPath) {
    setSetting(DOWNLOAD_PATH_KEY, downloadPath)
  } else {
    getDownloadSavePath()
  }
  syncLegacyFilePathsUnion()
  if (getMusicPaths().length || (!isNativeHostMode() && fs.existsSync(DEFAULT_MUSIC_DIR))) {
    markUserPathsConfigured()
  }
}

export function addMusicPath(dirPath, { fromPicker = false } = {}) {
  const p = validateDirectoryPath(dirPath, { fromPicker })
  const paths = getMusicPaths()
  const real = resolveReal(p)
  if (paths.some(x => resolveReal(x) === real)) {
    throw new Error('路径已存在（与已添加目录指向同一位置）')
  }
  paths.push(p)
  return setMusicPaths(paths)
}

/** @deprecated 使用 addMusicPath */
export function addFilePath(dirPath, options = {}) {
  return addMusicPath(dirPath, options)
}

export function updateMusicPath(oldPath, newPath, { fromPicker = false } = {}) {
  const from = mapToContainerPath(oldPath.trim())
  const to = validateDirectoryPath(newPath, { fromPicker })
  if (!from || !to) throw new Error('请提供原路径和新路径')

  const paths = getMusicPaths()
  const idx = paths.indexOf(from)
  if (idx === -1) throw new Error('原路径不存在')
  const realTo = resolveReal(to)
  if (from !== to && paths.some((x, i) => i !== idx && resolveReal(x) === realTo)) {
    throw new Error('新路径已存在（与已添加目录指向同一位置）')
  }

  paths[idx] = to
  return setMusicPaths(paths)
}

/** @deprecated 使用 updateMusicPath */
export function updateFilePath(oldPath, newPath, options = {}) {
  return updateMusicPath(oldPath, newPath, options)
}

export function removeMusicPath(dirPath) {
  const p = mapToContainerPath(dirPath.trim())
  const paths = getMusicPaths()
  if (!paths.includes(p) && !paths.includes(dirPath.trim())) throw new Error('路径不存在')

  const target = paths.includes(p) ? p : dirPath.trim()
  return setMusicPaths(paths.filter(x => x !== target))
}

/** @deprecated 使用 removeMusicPath */
export function removeFilePath(dirPath) {
  return removeMusicPath(dirPath)
}

/** 当前用户可访问的目录根：生效音乐库 + 生效下载目录 + 飞牛授权目录 */
export function getUserAccessibleRoots(userId) {
  if (!userId) return getAllMusicScanRoots()
  const roots = [...getMusicPathsForUser(userId)]
  try {
    const dl = getDownloadSavePath(userId)
    if (dl) roots.push(dl)
  } catch {}
  try {
    roots.push(...getAuthorizedPathsFromEnv())
  } catch {}
  return dedupePaths(roots.map((p) => mapToContainerPath(p) || p).filter(Boolean))
}

export function isConfiguredMusicDir(dirPath, userId = null) {
  const p = mapToContainerPath((dirPath || '').trim())
  if (!p) return false
  const real = resolveReal(p)
  const roots = userId ? getMusicPathsForUser(userId) : getMusicPaths()
  return roots.some(x => resolveReal(x) === real || x === p)
}

/** 判断目录是否位于已配置的音乐库路径下（含子目录）；传入 userId 时仅校验该用户生效路径 */
export function isUnderConfiguredMusicDir(dirPath, userId = null) {
  const p = mapToContainerPath((dirPath || '').trim())
  if (!p) return false
  let resolved
  try {
    resolved = path.resolve(p)
  } catch {
    return false
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return false
  const source = userId ? getMusicPathsForUser(userId) : getAllMusicScanRoots()
  const roots = source.map((root) => {
    try {
      return path.resolve(mapToContainerPath(root) || root)
    } catch {
      return null
    }
  }).filter(Boolean)
  return roots.some((root) => pathIsUnderRoot(resolved, root))
}

export function isPathUnderMusicDirs(filePath, dirs) {
  if (!filePath) return false
  let resolved
  try {
    resolved = path.resolve(filePath)
  } catch {
    return false
  }
  const roots = (dirs || []).map((root) => {
    try {
      return path.resolve(mapToContainerPath(root) || root)
    } catch {
      return null
    }
  }).filter(Boolean)
  return roots.some((root) => pathIsUnderRoot(resolved, root))
}

function getAuthorizedPathsFromEnv() {
  const raw = process.env.TRIM_DATA_ACCESSIBLE_PATHS || ''
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.map((item) => normalizeFsPath(item)).filter(Boolean)
    }
    const one = normalizeFsPath(parsed)
    if (one) return [one]
  } catch {}
  return raw.split(':').map((s) => normalizeFsPath(s)).filter(Boolean)
}

function isAuthorizedPath(dirPath) {
  if (fs.existsSync(dirPath)) return true
  const authorized = getAuthorizedPathsFromEnv()
  return authorized.some(root => dirPath === root || dirPath.startsWith(`${root}/`))
}

/** 首次使用：尚未配置可用的音乐库目录 */
export function getSetupStatus() {
  const configRoot = getConfigRoot()
  const flagConfigured = fs.existsSync(path.join(configRoot, '.user-paths-configured'))
  const paths = getMusicPaths()
  const readablePaths = paths.filter((p) => fs.existsSync(p))
  const native = isNativeHostMode()
  const isContainer = isContainerRuntime()
  const mountInfo = getMountInfo()
  const musicPath = native
    ? (normalizeFsPath(process.env.MUSIC_HOST_PATH)
      || normalizeFsPath(process.env.DOWNLOAD_PATH)
      || normalizeFsPath(mountInfo?.music?.host)
      || '')
    : DEFAULT_MUSIC_DIR
  const downloadsPath = native
    ? (normalizeFsPath(process.env.DOWNLOADS_HOST_PATH)
      || normalizeFsPath(mountInfo?.downloads?.host)
      || '')
    : DEFAULT_DOWNLOAD_DIR
  const musicProbe = musicPath && fs.existsSync(musicPath) ? probeDir(musicPath) : null
  const downloadsProbe = downloadsPath && fs.existsSync(downloadsPath) ? probeDir(downloadsPath) : null
  const musicMounted = Boolean(musicProbe?.exists)
  const dockerReady = isContainer && (musicMounted || readablePaths.length > 0)
  const userConfigured = flagConfigured || dockerReady || readablePaths.length > 0
  return {
    needsPathConfig: !userConfigured,
    userPathsConfigured: userConfigured,
    musicMounted,
    downloadsMounted: Boolean(downloadsProbe?.exists),
    filePathsConfigured: readablePaths.length > 0,
    readablePaths,
    mountInfo,
    isContainer,
    native,
    musicProbe,
    downloadsProbe,
    mountLooksEmpty: Boolean(
      musicProbe?.readable && musicProbe.entryCount === 0 && mountInfo?.music?.host
    ),
  }
}
