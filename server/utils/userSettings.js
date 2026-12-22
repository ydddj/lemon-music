import { getDB } from '../db.js'

/** 全局设置（管理员管理，所有用户共享） */
export const GLOBAL_SETTING_KEYS = new Set([
  'download.savePath',
  'download.fileName',
  'download.maxDownloadNum',
  'download.skipExistFile',
  'download.existFileMode',
  'download.isEmbedPic',
  'download.isEmbedLyric',
  'download.isEmbedLyricT',
  'download.isEmbedLyricR',
  'download.isDownloadLrc',
  'download.isDownloadTLrc',
  'download.isDownloadRLrc',
  'download.lyricStyle',
  'download.lrcFormat',
  'download.isSavePathGroupByListName',
  'download.savePathGroupBy',
  'source.fault',
  'source.fallbackMode',
  'file.paths',
  'music.paths',
  'tag.dirs',
  'tag.matchSource',
  'auth.migrated',
  'mail.enabled',
  'mail.smtp.host',
  'mail.smtp.port',
  'mail.smtp.secure',
  'mail.smtp.user',
  'mail.smtp.pass',
  'mail.from',
  'mail.appUrl',
  'ffmpeg.enabled',
  /** 自动备份：停止相关操作后等待的分钟数 */
  'backup.autoQuietMinutes',
  /** 情绪地图 · 在线 AI 情绪分析（分析任务读全局设置） */
  'mood.llm.enabled',
  'mood.llm.provider',
  'mood.llm.model',
  'mood.llm.baseUrl',
  'mood.llm.key.deepseek',
  'mood.llm.key.openai',
  'mood.llm.key.qwen',
])

/** 服务端内部保留键（严禁通过对外设置接口读取或修改） */
export const INTERNAL_SETTING_KEYS = new Set([
  'stream_ticket_secret',
  'library.userDataRevisionMigrationPending',
])

/** 仅限管理员或受控专用接口修改的用户级策略/路径管控键（禁止普通用户通过 PUT /api/settings 篡改） */
export const ADMIN_ONLY_USER_SETTING_KEYS = new Set([
  'paths.accessPolicy',
  'download.pathPolicy',
  'paths.mode',
  'download.usePersonalSavePath',
  'music.pathsPersonal',
  'download.savePathPersonal',
  'download.allowed',
  'subsonic.roles',
  'source.policy',
])

/** 用户个人设置（library.userDataRevision 仅由 /api/library/user-data 专用接口维护，禁止经通用设置写入） */
export const USER_SETTING_KEYS = new Set([
  'library.customPlaylists',
  'library.favorites',
  'library.favoriteAlbums',
  'library.favoriteArtists',
  'library.recentPlays',
  'library.playStats',
  'library.ratings',
  'ui.theme',
  'ui.librarySongColumns',
  'ui.lyricColorPreset',
  'ui.lyricTextColor',
  'ui.lyricHighlightColor',
  'player.coverStyle',
  'player.visualizer',
  'player.visualizerStyle',
  'player.playQuality',
  'player.playQualityWifi',
  'player.playQualityMobile',
  'player.smoothStream',
  'player.audioCacheEnabled',
  'player.audioCacheMaxMB',
  'playlist.remoteSyncDays',
  'download.isUseOtherSource',
  'download.playlistBatchSize',
  'download.playlistIntervalHours',
  'source.active',
  'source.enabledPlatforms',
  'source.autoClosedPlatforms',
  'source.previewAutoCloseSkip',
  'tag.matchConcurrency',
  'tag.matchPreferFolderAlbum',
  'tag.matchFillMissingOnly',
  'tag.matchRejectForeignArtist',
  'library.organizeArtistMode',
  'player.autoMatchOnPlay',
  'mood.analyzer',
  'subsonic.appPassword',
  'subsonic.apiKey',
  'subsonic.credentials',
  'subsonic.playQueue',
])

export function isInternalSettingKey(key) {
  return INTERNAL_SETTING_KEYS.has(key)
}

export function isAdminOnlyUserSettingKey(key) {
  return ADMIN_ONLY_USER_SETTING_KEYS.has(key)
}

export function isGlobalSettingKey(key) {
  return GLOBAL_SETTING_KEYS.has(key)
}

/** 第三方客户端自定义命名空间（按用户隔离），如 app.theme、app.lmplayer.* */
const APP_SETTING_KEY_RE = /^app\.[A-Za-z0-9._-]{1,120}$/

export function isAppSettingKey(key) {
  return APP_SETTING_KEY_RE.test(String(key || ''))
}

export function isUserSettingKey(key) {
  return USER_SETTING_KEYS.has(key) || isAppSettingKey(key)
}

export function getGlobalSettings() {
  const db = getDB()
  const rows = db.prepare('SELECT key, value FROM settings').all()
  const settings = {}
  for (const row of rows) {
    if (INTERNAL_SETTING_KEYS.has(row.key)) continue
    settings[row.key] = row.value
  }
  return settings
}

export function getUserSettings(userId) {
  const db = getDB()
  if (!userId) return {}
  const rows = db.prepare('SELECT key, value FROM user_settings WHERE user_id = ?').all(userId)
  const settings = {}
  for (const row of rows) {
    if (INTERNAL_SETTING_KEYS.has(row.key)) continue
    settings[row.key] = row.value
  }
  return settings
}

export function getMergedSettings(userId) {
  return { ...getGlobalSettings(), ...getUserSettings(userId) }
}

export function setGlobalSettings(entries) {
  const db = getDB()
  const upsert = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `)
  const tx = db.transaction((items) => {
    for (const [key, value] of items) upsert.run(key, String(value))
  })
  tx(Object.entries(entries))
}

export function setUserSettings(userId, entries) {
  const db = getDB()
  if (!userId) return
  const upsert = db.prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
  `)
  const tx = db.transaction((items) => {
    for (const [key, value] of items) upsert.run(userId, key, String(value))
  })
  tx(Object.entries(entries))
}
