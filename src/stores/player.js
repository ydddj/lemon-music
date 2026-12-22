import { ref, computed, watch } from 'vue'
import { api } from '../api.js'
import { onWS } from '../ws.js'
import { cleanTrackItem } from '../utils/text.js'
import { buildPlayPayload } from '../utils/musicPayload.js'
import {
  getCachedPlayUrl,
  setCachedPlayUrl,
  rememberLoadedPlayUrl,
  clearCachedPlayUrl,
  playUrlCacheKey,
  setPlayUrlCompanion,
  getPlayUrlCompanion,
} from '../utils/playUrlCache.js'
import {
  getCachedAudioObjectUrl,
  cancelScheduledPlayAudioStores,
  scheduleStorePlayAudio,
  setPlayAudioCachePrefs,
  getPlayAudioCacheStats,
  clearPlayAudioCache,
  formatCacheBytes,
} from '../utils/playAudioCache.js'
import { formatUserError } from '../utils/userError.js'
import {
  askSourceFallback,
  cancelSourceFallback,
  getSourceFallbackOffer,
  isSourceFallbackError,
  notifySourceSwitch,
} from './sourceFallback.js'
import {
  recordRecentPlay,
  recordPlayStat,
  recordPlayedSeconds,
  localCoverUrl,
  bumpLibraryCoverVersion,
  removeRoamTrack,
  appendRoamTracks,
  randomPickLibraryTracks,
  ROAM_PLAYLIST_ID,
  ROAM_PICK_SIZE,
  ROAM_REFILL_THRESHOLD,
} from './library.js'
import { parseLyricRich, lyricHasWords, lyricHasTiming, synthesizeWordTimings, resolveActiveWordIndex, getLyricLineEndTime, findActiveLyricIndex } from '../utils/lrc.js'
import { formatArtists } from '../utils/text.js'
import { getTrackFilePath, isLocalTrack, isSameTrackPath } from '../utils/trackPath.js'
import { currentUser } from '../utils/auth.js'
import {
  canPlayOnlineTracks,
  ensurePluginFlagsForPlay,
  onlinePlayDisabledMessage,
  podcastDisabledMessage,
  pluginFlags,
  radioDisabledMessage,
} from './plugins.js'
import { withStreamAuth, stripStreamAuth, isHlsPlayUrl } from '../utils/streamAuth.js'
import Hls from 'hls.js'
import { toPlayableCoverUrl } from '../utils/coverDisplay.js'
import { startPlaybackAheadPrefetch, targetBufferedEndSec } from '../utils/playbackAhead.js'
import {
  parseDurationSeconds as parseClipDuration,
  detectPreviewClip,
  formatPreviewClipMessage,
} from '../utils/audioDuration.js'
import {
  platformLabel,
  platformShortLabel,
  PLATFORM_LABELS,
  platformLabelEpoch,
  isMusicFreePlatformKey,
} from '../utils/platforms.js'
import { searchState } from './search.js'
import { discoverState, discoverSourcesLoaded } from './discover.js'
import { QUALITY_LABELS, QUALITY_ORDER, PLAY_QUALITY_ORIGINAL, getQualityLabel } from '../utils/quality.js'
import { isPwaStandalone } from '../utils/pwa.js'
import { logRuntime, snapshotAudioError } from '../utils/runtimeLog.js'
import {
  isConstrainedNetwork,
  isTouchMobileDevice,
  isLocalNetworkAccess,
} from '../utils/device.js'
import { appConfirm } from './appDialog.js'

function logPlayerIssue(level, message, extra = {}) {
  const { item: extraItem, ...rest } = extra
  const item = extraItem || currentPlaying.value
  const snapshot = snapshotAudioError(audio, {
    title: item?.name || item?.songname || '',
    artist: item?.singer || item?.artist || '',
    filePath: item ? getTrackFilePath(item) : '',
    source: rest.source || item?.source || '',
    smooth: smoothStreamEnabled.value,
    local: item ? isLocalTrack(item, rest.source || item?.source || 'local') : undefined,
    ...rest,
  })
  logRuntime(level, 'player', message, snapshot)
  const event = String(rest.event || '')
  if (event && PLAYER_DIAGNOSTIC_EVENTS.has(event)) {
    const diagnostic = { event, trackKey: item ? getTrackKey(item, rest.source || item?.source || '') : '' }
    const textKeys = ['title', 'artist', 'source', 'quality', 'mediaName', 'stage', 'recoveryTrackKey', 'currentTrackKey']
    const numberKeys = [
      'sourceDurationSec', 'browserDurationSec', 'currentTimeSec', 'displayDurationSec',
      'trackDurationSec', 'mediaExtentSec', 'seekTargetSec', 'actualSec', 'expectedSec',
      'verifiedDurationSec', 'resumeAt', 'resumeSec', 'durationSec', 'elapsedMs',
      'readyState', 'networkState', 'bufferedEndSec', 'attempt',
    ]
    for (const key of textKeys) if (snapshot[key]) diagnostic[key] = String(snapshot[key]).slice(0, 160)
    for (const key of numberKeys) {
      const n = Number(snapshot[key])
      if (Number.isFinite(n)) diagnostic[key] = n
    }
    for (const key of ['paused', 'hidden', 'autoAdvance', 'local', 'smooth']) {
      if (typeof snapshot[key] === 'boolean') diagnostic[key] = snapshot[key]
    }
    api.about.reportPlayerDiagnostic(diagnostic).catch(() => {})
  }
}

const PLAYER_DIAGNOSTIC_EVENTS = new Set([
  'duration.source-browser-mismatch',
  'duration.underreported',
  'track.ended.after-seek',
  'track.ended.seek-missed-target',
  'seek.position-mismatch',
  'seek.collapsed-to-eof',
  'seek.recovery.end-backoff',
  'seek.recovery.at-end',
  'audio.midstall.recover',
  'audio.midstall.at-end',
  'audio.midstall.at-end-underreported',
  'seek.recovery.at-end-underreported',
  'track.recovery.cancelled',
  'track.fallback.auto-smooth',
  'waitForAudioReady',
  'audio.error',
])

export const currentPlaying = ref(null)
export const loadingPlay = ref(null)
export const isPaused = ref(false)
/**
 * 本机「跟投」控制态：有值时本机静音、进度跟电视、点播放会推到设备。
 * 仅本标签页发起投屏（或刷新后仍持有 controller 标记）时设置。
 */
export const dlnaCastingUdn = ref('')
/** 当前投屏设备显示名（本机跟投时） */
export const dlnaCastingDeviceName = ref('')
/**
 * 服务端投屏观察态：任意设备可见「正在投屏」，可停止，但不劫持本机试听。
 * 支持多设备并行：udns / sessions 为全部正在投屏的设备及其当前曲。
 * @type {import('vue').Ref<{ active: boolean, udn: string, udns: string[], sessions: any[], deviceName: string, item: any, paused: boolean, queue: any[], index: number, playMode: string }>}
 */
export const dlnaServerCast = ref({
  active: false,
  udn: '',
  udns: [],
  sessions: [],
  deviceName: '',
  item: null,
  paused: false,
  queue: [],
  index: 0,
  playMode: '',
})
/** 任意端：服务端有投屏或本机正在跟投 */
export const hasDlnaCastActivity = computed(() => (
  Boolean(dlnaCastingUdn.value)
  || Boolean(dlnaServerCast.value?.active)
  || (Array.isArray(dlnaServerCast.value?.udns) && dlnaServerCast.value.udns.length > 0)
))

/** 某台 DLNA 是否正在被服务器投屏 */
export function isDlnaCastingUdn(udn) {
  const id = String(udn || '').trim()
  if (!id) return false
  if (dlnaCastingUdn.value && dlnaCastingUdn.value === id) return true
  const cast = dlnaServerCast.value || {}
  if (Array.isArray(cast.udns) && cast.udns.includes(id)) return true
  return Boolean(cast.active && cast.udn === id)
}
const DLNA_DEVICE_NAME_KEY = 'lemon.dlnaCastDeviceName'
/** sessionStorage：本标签页是否为投屏控制端（刷新可恢复跟投；其它设备永不自动跟投） */
const DLNA_CONTROLLER_KEY = 'lemon.dlnaCastController'
/** 点击播放后、真正开始出声前的缓冲阶段 */
export const isBuffering = ref(false)
export const currentTime = ref(0)
/** 当前曲目已缓冲到的最远时间（秒，覆盖 currentTime 的那一段） */
export const bufferedEnd = ref(0)
/** 当前试听实际取链平台（kw/tx/.../local） */
export const currentPlayPlatform = ref('')
/** 当前试听实际音质档（128k/320k/flac/...）；本地可为格式名如 FLAC/MP3 */
export const currentPlayQuality = ref('')
export const currentPlayPlatformLabel = computed(() => {
  const key = String(currentPlayPlatform.value || '').trim()
  if (!key) return ''
  if (key === 'local') return '本地'
  if (key === 'podcast') return '播客'
  if (key === 'radio') return '网络电台'
  // 依赖 epoch / sources；播放栏用短名（星海音乐源-汽水 → 汽水）
  void platformLabelEpoch.value
  const info = searchState.sources?.[key] || discoverState.sources?.[key] || {}
  return platformShortLabel(key, info)
})
export const currentPlayQualityLabel = computed(() => {
  const q = String(currentPlayQuality.value || '').trim()
  if (!q) return ''
  if (q === 'smooth' || q.endsWith(':smooth')) return '流畅 · AAC'
  if (QUALITY_ORDER.includes(q) || QUALITY_LABELS[q]) return getQualityLabel(q)
  const upper = String(q).toUpperCase()
  if (upper === 'FLAC24BIT') return 'FLAC Hi-Res'
  return upper
})
/** 试听区徽章：短平台名 · 音质（如「汽水 · FLAC」） */
export const currentPlaySourceMetaLabel = computed(() => {
  if (isLiveRadioPlaying() || currentPlayPlatform.value === 'radio') return '网络电台 · 直播'
  const plat = currentPlayPlatformLabel.value
  const qual = currentPlayQualityLabel.value
  if (plat && qual) return `${plat} · ${qual}`
  return plat || qual || ''
})
export const duration = ref(0)
export const volume = ref(0.8)
export const isMuted = ref(false)
export const coverUrl = ref('')

function setCoverUrl(url) {
  coverUrl.value = toPlayableCoverUrl(url || '')
}

export const lyricLines = ref([])
export const activeLyricIdx = ref(-1)
/** 当前行内逐字高亮下标（仅有 words 时有效） */
export const activeWordIdx = ref(-1)
/** 是否存在官方逐字时间轴（YRC / 增强 LRC） */
export const hasWordLyrics = computed(() => lyricHasWords(lyricLines.value))
/** 可否进入逐字展示：官方轴或可推算的行级时间轴 */
export const canShowWordLyrics = computed(() => hasWordLyrics.value || lyricHasTiming(lyricLines.value))

const LYRIC_DISPLAY_MODE_KEY = 'lemon.lyricDisplayMode'
function loadLyricDisplayMode() {
  try {
    const v = String(localStorage.getItem(LYRIC_DISPLAY_MODE_KEY) || '').trim()
    return v === 'line' ? 'line' : 'word'
  } catch {
    return 'word'
  }
}
/** 全屏歌词：word=逐字（有数据时） / line=逐行 */
export const lyricDisplayMode = ref(loadLyricDisplayMode())

export function setLyricDisplayMode(mode) {
  const next = mode === 'line' ? 'line' : 'word'
  lyricDisplayMode.value = next
  try { localStorage.setItem(LYRIC_DISPLAY_MODE_KEY, next) } catch {}
}

export function toggleLyricDisplayMode() {
  setLyricDisplayMode(lyricDisplayMode.value === 'word' ? 'line' : 'word')
}

/** 实际用于渲染：逐字偏好 + 有轴（官方或推算） */
export const effectiveLyricDisplayMode = computed(() => {
  if (lyricDisplayMode.value === 'word' && canShowWordLyrics.value) return 'word'
  return 'line'
})

/** 渲染用歌词行：逐字模式下补齐/校正逐字时间轴 */
export const displayLyricLines = computed(() => {
  const lines = lyricLines.value
  if (effectiveLyricDisplayMode.value !== 'word') return lines
  return synthesizeWordTimings(lines)
})
export const coverStyle = ref('disc')
/** 已去掉音频可视化：固定关闭，播放走原生输出（利于直连 CDN / 后台续播） */
export const visualizerEnabled = ref(false)
/** 频谱风格保留字段兼容旧设置，界面不再展示 */
export const visualizerStyle = ref('classic')
/** 可视化已移除：始终原生播放，便于后台续播 */
export const backgroundPlayEnabled = computed(() => true)
const VISUALIZER_STYLE_KEY = 'player.visualizerStyle'

export function normalizeVisualizerStyle(raw) {
  return raw === 'ambient' ? 'ambient' : 'classic'
}

export async function setVisualizerStyle(_style) {
  visualizerEnabled.value = false
  visualizerStyle.value = 'classic'
}
/**
 * 弱网自动转码：开启后弱网（含公网远程访问）下本地 FLAC 等优先转 AAC。
 * 关闭时默认直出原格式；卡住可弹窗询问，不改本开关。
 */
export const smoothStreamEnabled = ref(false)
export const PLAYER_SMOOTH_STREAM_KEY = 'player.smoothStream'
/** 客户端试听音频预缓存（浏览器本地） */
export const PLAYER_AUDIO_CACHE_ENABLED_KEY = 'player.audioCacheEnabled'
export const PLAYER_AUDIO_CACHE_MAX_MB_KEY = 'player.audioCacheMaxMB'
export const AUDIO_CACHE_MAX_MB_OPTIONS = [
  { value: '128', label: '128 MB' },
  { value: '256', label: '256 MB' },
  { value: '512', label: '512 MB' },
  { value: '1024', label: '1 GB' },
  { value: '2048', label: '2 GB' },
]
export const audioCacheEnabled = ref(true)
export const audioCacheMaxMB = ref(512)
/** >0 表示正处于自动连播跳曲，避免失败时再嵌套 playNextAuto */
let playNextAutoDepth = 0
/** 当前曲目已失败的 音源|平台|音质 组合，换平台/换源重试时跳过 */
const failedPlayCombos = new Set()
let trackFallbackRetryDepth = 0
/** 用户点「暂不开启」后一段时间内不再弹转码提示 */
let weakNetSmoothPromptMutedUntil = 0
const WEAK_NET_SMOOTH_PROMPT_COOLDOWN_MS = 45 * 60 * 1000
/** 公网本地曲：本会话内已做过「单次流畅转码」静默重试的曲目，避免每首都弹窗 */
const localWanSilentSmoothKeys = new Set()
let localStallSmoothRetryTrackKey = ''

function shouldOfferWeakNetSmoothPrompt() {
  if (smoothStreamEnabled.value) return false
  // 本机/局域网直出够用；卡顿多半是解码/设备，勿误导开转码
  if (isLocalNetworkAccess()) return false
  if (Date.now() < weakNetSmoothPromptMutedUntil) return false
  return true
}

async function enableSmoothStreamForWeakNet() {
  smoothStreamEnabled.value = true
  const patch = { [PLAYER_SMOOTH_STREAM_KEY]: 'true' }
  try {
    await api.settings.update(patch)
  } catch {}
  try {
    await applyBackgroundPlayMode()
  } catch {}
}

/**
 * 是否可对当前本地曲做公网「单次流畅转码」静默重试（不改设置、不弹窗）。
 * 仅用于硬失败（解码/源不支持），卡住（stall）不走静默，避免正常 FLAC 被误切 AAC。
 */
function canSilentSmoothRetryLocal(item, source, reason = 'error') {
  if (reason !== 'error') return false
  if (!item || smoothStreamEnabled.value || isLocalNetworkAccess()) return false
  const key = getTrackKey(item, source || item.source || 'local')
  if (!key || localWanSilentSmoothKeys.has(key)) return false
  const ext = fileExtOf(getTrackFilePath(item))
  if (localTrackNeedsForcedSmooth(item, ext)) return false
  return LOCAL_REPAIR_EXTS.has(ext) || LOCAL_SMOOTH_EXTS.has(ext)
}

/**
 * 弱网本地直出硬失败：静默 forceSmoothLocalOnce 一次。
 * 开播卡住（stall）不调用——改为弹窗询问是否开启「弱网自动转码」。
 * @returns {Promise<boolean>} 是否已发起静默重试
 */
async function trySilentSmoothRetryLocal(idx, item, source, reason = 'error') {
  if (!canSilentSmoothRetryLocal(item, source, reason)) return false
  const key = getTrackKey(item, source || item.source || 'local')
  localWanSilentSmoothKeys.add(key)
  showPlayerNotice('原格式无法直出，正在改用弱网转码重试…', 5000)
  logPlayerIssue('warn', 'public local silent smooth retry', {
    event: 'track.fallback.silent-smooth',
    reason,
    key,
  })
  await playTrackAt(idx, {
    fromHistory: true,
    resumeTime: 0,
    forceSmoothLocalOnce: true,
  })
  return true
}

/**
 * 弹窗询问是否长期开启「弱网自动转码」（仅本地曲、非局域网）。
 * 在线音源卡顿来自 NAS→平台 CDN，开转码帮不上忙。
 * 卡住时询问；解码硬失败才静默单次转码。
 * @returns {'enabled'|'declined'|'skip'}
 */
async function maybeOfferSmoothStreamOnWeakNet(isLocalTrackNow) {
  if (!isLocalTrackNow) return 'skip'
  if (!shouldOfferWeakNetSmoothPrompt()) return 'skip'
  const constrained = isConstrainedNetwork()
  const ok = await appConfirm({
    title: constrained ? '弱网播放' : '远程播放较慢',
    message: constrained
      ? '当前网络受限，本地高码率直出易卡顿。是否开启「弱网自动转码」？'
      : '远程访问服务器本地高码率直出较慢。是否开启「弱网自动转码」，让后续本地曲更稳？',
    hint: '开启后弱网下本地 FLAC 等会优先转约 128k AAC。仅影响本地文件，在线试听仍按「试听音质」。',
    confirmText: '开启',
    cancelText: '暂不',
  })
  if (ok) {
    await enableSmoothStreamForWeakNet()
    showPlayerNotice('已开启弱网自动转码，正在重试播放…', 5500)
    return 'enabled'
  }
  weakNetSmoothPromptMutedUntil = Date.now() + WEAK_NET_SMOOTH_PROMPT_COOLDOWN_MS
  showPlayerNotice('将继续尝试重试播放', 4000)
  return 'declined'
}

function playComboKey(sourceApiId, platform, quality) {
  const sid = String(sourceApiId || '')
  const plat = String(platform || '').trim()
  const q = String(quality || '').replace(/:smooth$/, '')
  return `${sid}|${plat}|${q}`
}

function markCurrentPlayComboFailed() {
  const item = currentPlaying.value
  if (!item || isLocalTrack(item, item?.source || 'local')) return
  const plat = currentPlayPlatform.value || item.source || ''
  failedPlayCombos.add(playComboKey(currentPlaySourceApiId, plat, currentPlayQuality.value || getPlayQuality()))
}

/**
 * 开启弱网自动转码后，对真正卡顿的本地曲静默回退到 AAC，一首只尝试一次。
 * 本机/局域网不走此回退：卡顿多半是解码或 NAS 首包慢，切 AAC 与「原格式」预期冲突。
 */
async function tryAutoSmoothRetryLocal(idx, item, source, resumeTime = 0) {
  if (!smoothStreamEnabled.value || !item) return false
  // 与 shouldTranscodeLocalExt / 弹窗护栏对齐：局域网禁止因 stall 强制转码
  if (isLocalNetworkAccess()) return false
  const ext = fileExtOf(getTrackFilePath(item))
  if (!LOCAL_REPAIR_EXTS.has(ext) || localTrackNeedsForcedSmooth(item, ext)) return false
  if (String(currentPlayQuality.value || '').toLowerCase() === 'smooth') return false

  const key = getTrackKey(item, source || item.source || 'local')
  if (!key || localStallSmoothRetryTrackKey === key) return false
  localStallSmoothRetryTrackKey = key
  logPlayerIssue('warn', 'local playback stalled; retrying with smooth transcode', {
    event: 'track.fallback.auto-smooth',
    key,
    ext,
    resumeTime,
  })
  await playTrackAt(idx, {
    fromHistory: true,
    resumeTime: Math.max(0, Number(resumeTime) || 0),
    forceSmoothLocalOnce: true,
  })
  return true
}

/** 播放卡住/解码错误时恢复当前曲；在线曲再按平台/音源回退。 */
async function retryCurrentTrackBeforeSkip(reason = 'stall') {
  if (trackFallbackRetryDepth > 0 || playNextAutoDepth > 0) return false
  const idx = currentQueueIndex.value
  if (idx < 0 || idx >= playQueue.value.length) return false
  const { item, source } = playQueue.value[idx] || {}
  if (!item) return false
  const isLocal = isLocalTrack(item, source)
  const isRadio = isRadioItem(item, source)
  const isPodcast = isPodcastItem(item, source)

  trackFallbackRetryDepth += 1
  clearPlaybackKickWatch()
  playerError.value = ''
  try { audio?.pause() } catch {}

  try {
    // 电台 / 播客：禁止走「换平台/音源」，否则会按台名搜出歌曲却仍显示直播中
    if (isRadio || isPodcast) {
      showPlayerNotice(
        isRadio
          ? (reason === 'error' ? '电台中断，正在重新连接…' : '电台缓冲过慢，正在重新连接…')
          : (reason === 'error' ? '播客中断，正在重试…' : '播客加载过慢，正在重试…'),
        4500,
      )
      logPlayerIssue('warn', isRadio ? 'radio reconnect' : 'podcast retry', {
        event: 'track.fallback.retry',
        reason,
      })
      await playTrackAt(idx, { fromHistory: true, resumeTime: 0 })
      return true
    }

    if (isLocal) {
      // 转码未处理（功能关闭、已尝试或格式不支持）时，保留原有错误恢复流程。
      if (reason === 'stall' && await tryAutoSmoothRetryLocal(idx, item, source, 0)) {
        return true
      }
      if (reason === 'error' && await trySilentSmoothRetryLocal(idx, item, source, reason)) {
        return true
      }
      if (reason === 'stall') {
        const smoothChoice = await maybeOfferSmoothStreamOnWeakNet(true)
        if (smoothChoice === 'enabled') {
          failedPlayCombos.clear()
          await playTrackAt(idx, { fromHistory: true, resumeTime: 0 })
          return true
        }
      }
      showPlayerNotice(
        reason === 'error' ? '播放中断，正在重试…' : '加载过慢，正在重试原格式…',
        4500,
      )
      await playTrackAt(idx, { fromHistory: true, resumeTime: 0 })
      return true
    }

    // 在线曲：绝不弹「弱网自动转码」窗
    markCurrentPlayComboFailed()
    const tip = reason === 'error'
      ? '在线音源中断，正在换平台/音源重试…'
      : '音源链路较慢（经服务器拉平台），正在换平台/音源重试…'
    showPlayerNotice(tip, 6500)
    logPlayerIssue('warn', tip, { event: 'track.fallback.retry', reason })
    await playTrackAt(idx, { fromHistory: true, resumeTime: 0, skipFailedCombos: true })
    return true
  } catch (e) {
    if (e?.aborted) return true
    return false
  } finally {
    trackFallbackRetryDepth = Math.max(0, trackFallbackRetryDepth - 1)
  }
}

/** 听歌排行：实际听满该秒数才计 1 次（暂停不计时） */
const PLAY_STAT_MIN_SEC = 20
let playStatAccumSec = 0
/** 本次播放已上报到多少秒（用于切歌时补记剩余时长） */
let playStatCommittedSec = 0
let playStatLastMediaTime = -1
let playStatCountedKey = ''
let playStatPendingTrack = null

function playStatTrackKey(track) {
  if (!track) return ''
  return getTrackKey(track, track.source)
    || track.key
    || (track.localPath ? `local:${track.localPath}` : '')
}

function commitPlayStatIfDue() {
  if (!playStatPendingTrack || playStatAccumSec < PLAY_STAT_MIN_SEC) return
  const key = playStatTrackKey(playStatPendingTrack)
  if (!key || playStatCountedKey === key) return
  playStatCountedKey = key
  try {
    recordPlayStat(playStatPendingTrack, { playedSec: playStatAccumSec })
    playStatCommittedSec = playStatAccumSec
  } catch {}
}

/** 切歌 / 播完时把当前曲已听时长写入排行（心情连播尤其容易在 ended 后丢累计） */
function flushPlayStatSession({ fromAudio = false } = {}) {
  if (!playStatPendingTrack) return
  if (fromAudio && audio) {
    const t = Number(audio.currentTime) || 0
    const dur = Number(audio.duration) || 0
    if (t > playStatAccumSec) playStatAccumSec = t
    if (dur > 0 && dur < PLAY_STAT_MIN_SEC && t >= Math.min(dur * 0.5, dur - 0.05)) {
      playStatAccumSec = Math.max(playStatAccumSec, PLAY_STAT_MIN_SEC)
    }
  }
  commitPlayStatIfDue()
  // 已计过播放次数时，补记本次多听的部分（试听时长是推荐主信号）
  const key = playStatTrackKey(playStatPendingTrack)
  const delta = playStatAccumSec - playStatCommittedSec
  if (key && playStatCountedKey === key && delta >= 5) {
    try {
      recordPlayedSeconds(playStatPendingTrack, delta)
      playStatCommittedSec = playStatAccumSec
    } catch {}
  }
}

function beginPlayStatSession(track) {
  flushPlayStatSession({ fromAudio: true })
  playStatPendingTrack = track || null
  playStatAccumSec = 0
  playStatCommittedSec = 0
  playStatLastMediaTime = -1
  playStatCountedKey = ''
}

function clearPlayStatTick() {
  playStatLastMediaTime = -1
}

function tickPlayStatSession() {
  if (!playStatPendingTrack || !audio || audio.paused) {
    clearPlayStatTick()
    return
  }
  const t = Number(audio.currentTime) || 0
  if (playStatLastMediaTime >= 0) {
    const dt = t - playStatLastMediaTime
    // 用媒体时钟累计，避免 timeupdate 被主线程拖慢后墙钟间隔过大被丢掉
    if (dt > 0 && dt < 8) playStatAccumSec += dt
  }
  playStatLastMediaTime = t
  commitPlayStatIfDue()
}

const LOCAL_SMOOTH_EXTS = new Set([
  'flac', 'wav', 'aiff', 'aif', 'ape', 'dsf', 'dff', 'wv', 'tak',
])
/** 浏览器无法直出，始终走服务端转码（与「弱网自动转码」开关无关） */
const LOCAL_FORCE_TRANSCODE_EXTS = new Set(['ape', 'dsf', 'dff', 'alac'])
/**
 * 直出失败后即使关了「弱网自动转码」也允许转 AAC 修复。
 * M4A 常装 ALAC/杜比，浏览器解不了；WMA 同理。
 */
const LOCAL_ALWAYS_REPAIR_EXTS = new Set(['m4a', 'aac', 'alac', 'mp4', 'wma'])
/** 直出失败后可走服务端转码修复（含浏览器 FFmpegDemuxer 不认的 MP3） */
const LOCAL_REPAIR_EXTS = new Set([
  ...LOCAL_SMOOTH_EXTS,
  'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wma', 'mp4', 'alac',
])
export const showFullscreenPlayer = ref(false)
export const playerError = ref('')
/** 非致命提示（如试听片段时长警告） */
export const playerNotice = ref('')
let playerNoticeTimer = null
let previewWarnedTrackKey = ''

export function clearPlayerNotice() {
  if (playerNoticeTimer) {
    clearTimeout(playerNoticeTimer)
    playerNoticeTimer = null
  }
  playerNotice.value = ''
}

export function showPlayerNotice(text, ms = 10000) {
  const msg = String(text || '').trim()
  if (!msg) return
  playerNotice.value = msg
  if (playerNoticeTimer) clearTimeout(playerNoticeTimer)
  playerNoticeTimer = setTimeout(() => {
    if (playerNotice.value === msg) playerNotice.value = ''
    playerNoticeTimer = null
  }, ms)
}

/** 试听列表 @type {import('vue').Ref<Array<{ key: string, item: object, source: string }>>} */
export const playQueue = ref([])
export const currentQueueIndex = ref(-1)
/** 当前列表来源：main=普通试听，mood=心情地图，podcast=播客，radio=网络电台（互不混用） */
export const queueSource = ref('main')
/**
 * 动态歌单模式：当前播放列表是否绑定「漫游歌单」
 * 从漫游播放入口启动时设为 roam；普通/心情模式为 null（驱动自动续填/清已播）
 * @type {import('vue').Ref<string|null>}
 */
export const activeDynamicList = ref(null)
/** @type {import('vue').Ref<'list'|'loop'|'single'|'random'>} */
export const playMode = ref('list')
export const showQueuePanel = ref(false)

export const queuePanelTitle = computed(() => {
  if (queueSource.value === 'mood') return '心情试听'
  if (queueSource.value === 'podcast') return '播客试听'
  if (queueSource.value === 'radio') return '网络电台'
  return '试听列表'
})

const PARKED_MAIN_QUEUE_KEY = 'lx-music-nas:play-queue-main-parked'
const PARKED_PODCAST_QUEUE_KEY = 'lx-music-nas:play-queue-podcast-parked'
/** @type {null | { queue: any[], index: number, history: number[] }} */
let parkedMainQueue = null
/** @type {null | { queue: any[], index: number, history: number[] }} */
let parkedPodcastQueue = null

function cloneQueueEntries(list) {
  return (list || []).map((e) => ({
    key: e.key,
    source: e.source,
    item: e.item ? { ...e.item } : e.item,
  }))
}

function isPodcastItem(item, source = '') {
  const src = String(source || item?.source || '')
  return src === 'podcast' || Boolean(item?.podcastEpisodeId)
}

function isRadioItem(item, source = '') {
  const src = String(source || item?.source || '')
  return src === 'radio' || Boolean(item?.radioStationId) || Boolean(item?.isLive)
}

export function isLiveRadioPlaying() {
  return queueSource.value === 'radio'
    || isRadioItem(currentPlaying.value, currentPlaying.value?.source)
}

function persistParkedMainQueue() {
  try {
    if (!parkedMainQueue) {
      sessionStorage.removeItem(PARKED_MAIN_QUEUE_KEY)
      return
    }
    sessionStorage.setItem(PARKED_MAIN_QUEUE_KEY, JSON.stringify({
      queue: parkedMainQueue.queue.map((e) => ({
        key: e.key,
        source: e.source,
        item: pickItemFields(e.item, e.key),
      })),
      index: parkedMainQueue.index,
      history: parkedMainQueue.history || [],
    }))
  } catch {}
}

function loadParkedMainQueue() {
  if (parkedMainQueue) return parkedMainQueue
  try {
    const raw = sessionStorage.getItem(PARKED_MAIN_QUEUE_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (!Array.isArray(data?.queue)) return null
    parkedMainQueue = {
      queue: data.queue.filter((e) => e?.key && e?.item?.name).map((e) => ({
        key: e.key,
        source: e.source || e.item?.source || '',
        item: e.item,
      })),
      index: typeof data.index === 'number' ? data.index : -1,
      history: Array.isArray(data.history) ? data.history : [],
    }
    return parkedMainQueue
  } catch {
    return null
  }
}

function persistParkedPodcastQueue() {
  try {
    if (!parkedPodcastQueue) {
      localStorage.removeItem(PARKED_PODCAST_QUEUE_KEY)
      return
    }
    localStorage.setItem(PARKED_PODCAST_QUEUE_KEY, JSON.stringify({
      queue: parkedPodcastQueue.queue.map((e) => ({
        key: e.key,
        source: e.source,
        item: pickItemFields(e.item, e.key),
      })),
      index: parkedPodcastQueue.index,
      history: parkedPodcastQueue.history || [],
    }))
  } catch {}
}

function loadParkedPodcastQueue() {
  if (parkedPodcastQueue) return parkedPodcastQueue
  try {
    const raw = localStorage.getItem(PARKED_PODCAST_QUEUE_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (!Array.isArray(data?.queue)) return null
    parkedPodcastQueue = {
      queue: data.queue.filter((e) => e?.key && e?.item?.name).map((e) => ({
        key: e.key,
        source: e.source || e.item?.source || 'podcast',
        item: e.item,
      })),
      index: typeof data.index === 'number' ? data.index : -1,
      history: Array.isArray(data.history) ? data.history : [],
    }
    return parkedPodcastQueue
  } catch {
    return null
  }
}

function parkCurrentAsMain() {
  parkedMainQueue = {
    queue: cloneQueueEntries(playQueue.value),
    index: currentQueueIndex.value,
    history: [...playHistory],
  }
  persistParkedMainQueue()
}

function parkCurrentAsPodcast() {
  parkedPodcastQueue = {
    queue: cloneQueueEntries(playQueue.value),
    index: currentQueueIndex.value,
    history: [...playHistory],
  }
  persistParkedPodcastQueue()
}

function applyQueueSnapshot(snap) {
  playQueue.value = cloneQueueEntries(snap?.queue || [])
  playHistory = Array.isArray(snap?.history) ? [...snap.history] : []
  currentQueueIndex.value = Math.min(
    typeof snap?.index === 'number' ? snap.index : -1,
    Math.max(-1, playQueue.value.length - 1),
  )
}

function clearActiveQueueMeta() {
  playQueue.value = []
  playHistory = []
  currentQueueIndex.value = -1
  activeDynamicList.value = null
}

function stopMoodRadioQuiet() {
  import('./moodRadio.js').then((m) => { try { m.stopMoodRadio() } catch {} }).catch(() => {})
}

/** 进入心情试听：暂存普通列表，改用独立心情列表 */
export function enterMoodQueueMode() {
  if (queueSource.value === 'mood') return
  if (queueSource.value === 'podcast') {
    exitPodcastQueueMode({ restore: true })
  } else if (queueSource.value === 'radio') {
    exitRadioQueueMode({ restore: true })
  }
  parkCurrentAsMain()
  clearActiveQueueMeta()
  queueSource.value = 'mood'
  saveQueueState({ immediate: true })
}

/** 退出心情试听：恢复普通试听列表 */
export function exitMoodQueueMode({ restore = true } = {}) {
  const wasMood = queueSource.value === 'mood'
  const snap = parkedMainQueue || loadParkedMainQueue()
  parkedMainQueue = null
  persistParkedMainQueue()
  queueSource.value = 'main'
  if (!wasMood && !snap) return
  if (restore && snap) {
    applyQueueSnapshot(snap)
  } else if (wasMood) {
    clearActiveQueueMeta()
  }
  saveQueueState({ immediate: true })
}

export function isMoodQueueMode() {
  return queueSource.value === 'mood'
}

/** 进入播客试听：暂存歌曲列表，改用独立播客列表 */
export function enterPodcastQueueMode() {
  if (queueSource.value === 'podcast') return
  if (queueSource.value === 'mood') {
    stopMoodRadioQuiet()
    exitMoodQueueMode({ restore: true })
  } else if (queueSource.value === 'radio') {
    exitRadioQueueMode({ restore: true })
  }
  parkCurrentAsMain()
  const snap = parkedPodcastQueue || loadParkedPodcastQueue()
  parkedPodcastQueue = null
  persistParkedPodcastQueue()
  activeDynamicList.value = null
  if (snap?.queue?.length) {
    applyQueueSnapshot(snap)
  } else {
    clearActiveQueueMeta()
  }
  queueSource.value = 'podcast'
  saveQueueState({ immediate: true })
}

/** 退出播客试听：暂存播客列表，恢复歌曲试听列表 */
export function exitPodcastQueueMode({ restore = true } = {}) {
  const wasPodcast = queueSource.value === 'podcast'
  if (wasPodcast) {
    parkCurrentAsPodcast()
  }
  const snap = parkedMainQueue || loadParkedMainQueue()
  parkedMainQueue = null
  persistParkedMainQueue()
  queueSource.value = 'main'
  if (!wasPodcast && !snap) return
  if (restore && snap) {
    applyQueueSnapshot(snap)
  } else if (wasPodcast) {
    clearActiveQueueMeta()
  }
  saveQueueState({ immediate: true })
}

export function isPodcastQueueMode() {
  return queueSource.value === 'podcast'
}

/** 进入网络电台：暂存歌曲列表，改用电台列表（直播流） */
export function enterRadioQueueMode() {
  if (queueSource.value === 'radio') return
  if (queueSource.value === 'mood') {
    stopMoodRadioQuiet()
    exitMoodQueueMode({ restore: true })
  } else if (queueSource.value === 'podcast') {
    exitPodcastQueueMode({ restore: true })
  }
  parkCurrentAsMain()
  clearActiveQueueMeta()
  activeDynamicList.value = null
  queueSource.value = 'radio'
  saveQueueState({ immediate: true })
}

/** 退出网络电台：恢复歌曲试听列表 */
export function exitRadioQueueMode({ restore = true } = {}) {
  const wasRadio = queueSource.value === 'radio'
  const snap = parkedMainQueue || loadParkedMainQueue()
  parkedMainQueue = null
  persistParkedMainQueue()
  queueSource.value = 'main'
  if (!wasRadio && !snap) return
  if (restore && snap) {
    applyQueueSnapshot(snap)
  } else if (wasRadio) {
    clearActiveQueueMeta()
  }
  saveQueueState({ immediate: true })
}

export function isRadioQueueMode() {
  return queueSource.value === 'radio'
}

/** 按曲目类型切入对应试听列表（歌曲 / 播客 / 电台 / 心情互斥） */
function ensureQueueModeForItem(item, source, { mood = false } = {}) {
  if (mood) {
    enterMoodQueueMode()
    return
  }
  if (isRadioItem(item, source)) {
    enterRadioQueueMode()
    return
  }
  if (isPodcastItem(item, source)) {
    enterPodcastQueueMode()
    return
  }
  if (queueSource.value === 'podcast') {
    exitPodcastQueueMode({ restore: true })
  } else if (queueSource.value === 'radio') {
    exitRadioQueueMode({ restore: true })
  } else if (queueSource.value === 'mood') {
    stopMoodRadioQuiet()
    exitMoodQueueMode({ restore: true })
  }
}


export const playModeLabel = computed(() => {
  const labels = { list: '列表播放', loop: '列表循环', single: '单曲循环', random: '随机播放' }
  return labels[playMode.value] || '列表播放'
})

/** 睡眠定时：到点停止播放（分钟） */
export const sleepTimerMinutes = ref(0)
export const sleepTimerEndsAt = ref(0)
let sleepTimerId = null
let sleepTickId = null
export const sleepTimerLeftLabel = ref('')

function refreshSleepLeftLabel() {
  if (!sleepTimerEndsAt.value) {
    sleepTimerLeftLabel.value = ''
    return
  }
  const left = Math.max(0, sleepTimerEndsAt.value - Date.now())
  if (left <= 0) {
    sleepTimerLeftLabel.value = ''
    return
  }
  const m = Math.floor(left / 60000)
  const s = Math.floor((left % 60000) / 1000)
  sleepTimerLeftLabel.value = `${m}:${String(s).padStart(2, '0')}`
}

export function clearSleepTimer({ silent = true } = {}) {
  if (sleepTimerId) {
    clearTimeout(sleepTimerId)
    sleepTimerId = null
  }
  if (sleepTickId) {
    clearInterval(sleepTickId)
    sleepTickId = null
  }
  sleepTimerMinutes.value = 0
  sleepTimerEndsAt.value = 0
  sleepTimerLeftLabel.value = ''
  if (!silent) showPlayerNotice('已取消睡眠定时', 3000)
}

/** @param {number} minutes 0 = 取消；15/30/45/60/90 */
export function setSleepTimer(minutes) {
  const mins = Math.max(0, Math.floor(Number(minutes) || 0))
  clearSleepTimer({ silent: true })
  if (!mins) {
    showPlayerNotice('已取消睡眠定时', 3000)
    return
  }
  sleepTimerMinutes.value = mins
  sleepTimerEndsAt.value = Date.now() + mins * 60 * 1000
  refreshSleepLeftLabel()
  sleepTickId = setInterval(refreshSleepLeftLabel, 1000)
  sleepTimerId = setTimeout(() => {
    stopPlay()
    clearSleepTimer({ silent: true })
    showPlayerNotice('睡眠定时已到，已停止播放', 8000)
  }, mins * 60 * 1000)
  showPlayerNotice(`将在 ${mins} 分钟后停止播放`, 4000)
}

let audio = null

/** 播客播放进度：节流上报服务端，跨端续听 */
let lastPodcastProgressSaveAt = 0
let podcastProgressRestoreToken = 0

function getPodcastEpisodeId(track) {
  if (!track) return ''
  if (track.podcastEpisodeId) return String(track.podcastEpisodeId)
  if (track.source === 'podcast' && track.id) return String(track.id)
  const key = String(track.key || '')
  if (key.startsWith('podcast:')) return key.slice('podcast:'.length)
  return ''
}

function flushPodcastProgress({ completed = false, force = false, reset = false } = {}) {
  const track = currentPlaying.value
  const episodeId = getPodcastEpisodeId(track)
  if (!episodeId) return
  // 投屏时本机 audio 已暂停，进度以 currentTime（跟随电视）为准
  const live = Number(audio?.currentTime)
  const positionSec = dlnaCastingUdn.value
    ? (Number(currentTime.value) || 0)
    : (Number.isFinite(live) ? live : (Number(currentTime.value) || 0))
  const durationSec = Number(duration.value)
    || Number(displayDuration.value)
    || Number(audio?.duration)
    || Number(track?.duration)
    || 0
  // 开播即记一条历史；之后有实际进度再更新
  if (!force && !completed && !reset && positionSec < 1 && lastPodcastProgressSaveAt) return
  lastPodcastProgressSaveAt = Date.now()
  api.podcasts.saveProgress({
    episodeId,
    positionSec,
    durationSec,
    completed: Boolean(completed),
    reset: Boolean(reset),
  }).catch(() => {})
}

/**
 * 开播时写入/刷新播放历史。
 * - resumeSec>0：按续播点上报，避免 audio 尚未 seek 时用 0 覆盖旧进度
 * - reset：重新播放，允许进度回退到 0
 */
function touchPodcastHistory(track, { resumeSec = 0, reset = false } = {}) {
  const episodeId = getPodcastEpisodeId(track)
  if (!episodeId) return
  const live = Number(audio?.currentTime)
  const fromAudio = Number.isFinite(live) ? live : 0
  const positionSec = reset
    ? 0
    : Math.max(Number(resumeSec) || 0, fromAudio, Number(currentTime.value) || 0)
  lastPodcastProgressSaveAt = Date.now()
  api.podcasts.saveProgress({
    episodeId,
    positionSec,
    durationSec: Number(audio?.duration) || Number(track?.duration) || 0,
    completed: false,
    reset: Boolean(reset),
  }).catch(() => {})
}

async function restorePodcastProgress(track) {
  const episodeId = getPodcastEpisodeId(track)
  if (!episodeId) return
  const token = ++podcastProgressRestoreToken
  try {
    const res = await api.podcasts.getProgress(episodeId)
    if (token !== podcastProgressRestoreToken) return
    const data = res?.data
    if (!data || data.completed) return
    const pos = Number(data.positionSec) || 0
    if (pos < 5) return
    const dur = Number(audio?.duration) || Number(data.durationSec) || Number(track?.duration) || 0
    if (dur > 0 && pos >= dur * 0.92) return
    if (!audio || getPodcastEpisodeId(currentPlaying.value) !== episodeId) return
    seekTo(pos)
  } catch {}
}

/** 音频元素实时进度（逐字扫光用，比 timeupdate 更密） */
export function peekPlaybackTime() {
  if (dlnaCastingUdn.value) {
    const cast = Number(currentTime.value)
    return Number.isFinite(cast) ? cast : 0
  }
  const live = audio?.currentTime
  if (Number.isFinite(live)) return live
  const fallback = Number(currentTime.value)
  return Number.isFinite(fallback) ? fallback : 0
}
let inited = false
let playerSettingsReadyPromise = null
/** 是否已加载可播放的媒体地址（避免 audio.src='' 被解析成页面 URL 误判） */
let hasMediaSrc = false
/** 进度跳转进行中：error 时勿立刻弹「链接失效」，交给 commitSeek 恢复 */
let seekInProgress = false
let lastUserSeekAt = 0
let lastUserSeekTarget = 0
/** 中途 audio.error 自动跳歌，防抖避免连触发 */
let mediaErrorAutoSkipInFlight = false
let mediaErrorAutoSkipTimer = null
/** 用户正在拖进度条：timeupdate 勿覆盖预览进度/歌词 */
let uiScrubbing = false
let seekRecoverToken = 0
let lastSeekSaveAt = 0
/** @type {AudioContext | null} */
let audioCtx = null
/** @type {AnalyserNode | null} */
let analyser = null
/** @type {MediaElementAudioSourceNode | null} */
let mainMediaSource = null
/** @type {GainNode | null} */
let mainOutputGain = null
/** @type {HTMLAudioElement | null} */
let mainAudioTapElement = null
/**
 * 已对某个 <audio> 调用过 createMediaElementSource 的元素集合。
 * 浏览器规定同一元素不能再次 create；若引用丢失必须换新元素，否则频谱永远挂不上。
 */
const mediaSourceBoundElements = typeof WeakSet !== 'undefined' ? new WeakSet() : null
let audioGraphReady = false
let playbackGraphToken = 0
let playIntentToken = 0
/** @type {number[]} */
let playHistory = []
let lastSessionSave = 0
let mediaSessionInited = false
/**
 * 刷新后仅恢复播放栏 UI、尚未真正开播：暂不挂 Media Session，
 * 避免系统在用户切页手势里误发 play → 拉链开播。
 */
let suppressMediaSessionUntilPlay = false
/** 切后台时临时改走原生输出（频谱开启时 Web Audio 在 PWA/手机上无法续播） */
let backgroundNativeOverride = false
/**
 * 内部重建/Seek 引起的 pause 不计为「被其它 App 抢焦点」。
 * >0 时 pause 事件不要把 isPaused 设为 true，也不要强行 play。
 */
let suppressAudioFocusPause = 0
/**
 * 来电 / 微信语音等抢焦点：先彻底让出，结束后在后台自动续播（不必回到页面）。
 * 用户主动点暂停会清掉此标记。
 */
let pendingFocusResume = false
let focusResumeToken = 0
/** @type {ReturnType<typeof setTimeout> | null} */
let focusResumeTimer = null
let focusResumeNoticeAt = 0
/** 续播轮询间隔（争用中指数退避，避免微信录音/播语音中途抢麦） */
let focusResumeBackoffMs = 4500
let lastFocusResumeAttemptAt = 0
const FOCUS_RESUME_MIN_MS = 4500
const FOCUS_RESUME_MAX_MS = 14000
/** 续播成功后需稳住多久才算真正拿回焦点 */
const FOCUS_RESUME_STICK_MS = 900
/** 上次写入 MediaSession 的曲目 key，避免重复刷 metadata/artwork */
let lastMediaSessionTrackKey = ''
/** 歌词行刷新节流（CarPlay/流畅模式加大间隔，减轻主线程） */
let lastLyricTickAt = 0
/** @type {ReturnType<typeof setTimeout> | null} */
let playbackKickTimer = null
let playbackKickToken = 0
/** 播放中途卡死（进度不走 / 假暂停）：点进度条能续，说明 seek 能解；此处自动恢复 */
/** @type {ReturnType<typeof setTimeout> | null} */
let midStallTimer = null
let midStallToken = 0
let midStallLastMediaTime = -1
let midStallLastAdvanceAt = 0
let midStallSoftSeekTried = false
let midStallRecoverInFlight = false
/** 最近一次可信播放进度；流被掐断时 audio.currentTime 常塌成 0，恢复要用它 */
let lastGoodPlaybackSec = 0
/** @type {ReturnType<typeof setTimeout> | null} */
let bufferPauseResumeTimer = null

/** 网络曲后台超前预取（目标始终远超播放头，避免贴着缓冲尾才拉下一段） */
let playbackAhead = null
let playbackAheadUrl = ''
let playbackAheadEstimatedSec = 0
let playbackAheadPromoting = false

/** 下一曲取链预取（缩短 ended 后空窗，利于黑屏/锁屏连播） */
let nextUrlPrefetchKey = ''
let nextUrlPrefetchInFlight = false
/** 自动连播进行中（供黑屏 / 就绪等待降门槛） */
let autoAdvanceInFlight = false
/** 黑屏连播被拦后，回前台自动续播 */
let pendingBackgroundAutoplayResume = false
/** 漫游：下一曲已切上但自动播放被拦时，推迟到真正开播后再移除已播曲 */
let pendingRoamFinishedKey = ''
/** 假 ended（时长低估）续播次数，防止死循环 */
let falseEndedRecoverCount = 0
let verifiedAudioDuration = { trackKey: '', seconds: 0, sourceSeconds: 0 }
const remoteDurationByTrack = new Map()
/** 自动连播：新曲接管前暂存上一曲 key，避免掐尾时又丢元素缓存 */
let pendingStashTrackKey = ''

/**
 * 把刚听过的曲立刻写入本机缓存（内存热缓存优先；有 Cache API 再落盘）。
 * 切歌/曲终调用：不再要求「仍在播放」，否则连播时永远存不上。
 */
function flushPlayAudioCacheForTrack(item, source = '') {
  if (!audioCacheEnabled.value || !item) return
  if (isRadioItem(item, source) || isLiveRadioPlaying()) return
  try {
    const srcUrl = String(audio?.src || '').trim()
    if (!srcUrl || /^(blob:|data:)/i.test(srcUrl)) return
    const local = isLocalTrack(item, source)
    const smooth = local && /\/api\/play\/local-smooth(?:\?|$)/.test(srcUrl)
    const q = String(currentPlayQuality.value || getPlayQuality() || '').replace(/:smooth$/, '')
    const storeQuality = smooth ? `${q}:smooth` : (local ? q : (currentPlayQuality.value || getPlayQuality()))
    scheduleStorePlayAudio(item, source || item.source || 'local', storeQuality, srcUrl, {
      delayMs: 0,
      persistEvenIfNotPlaying: true,
    })
  } catch {}
}

/**
 * 远端 probe 只读文件头若干 KB，VBR/流式常把时长估短；若直接锁进进度条，
 * 会出现「时间先走完、歌还在响，随后 at-end 提前切歌」。
 * sourceSeconds 保留 probe 原值（试听片段检测用）；展示/seek 用 seconds。
 */
function bindVerifiedAudioDuration(trackKey, probeSec, item = null) {
  const key = String(trackKey || '').trim()
  const probe = Number(probeSec) || 0
  if (!key || !(probe > 0 && probe < 86400)) return null
  const meta = resolveTrackDurationSec(item)
  const looksPreview = Boolean(meta > 0 && detectPreviewClip(probe, meta))
  // 占位总时长：非试听取 probe/meta 较大值；浏览器给出真实 duration 后由 syncDurationFromAudio 校正
  const seconds = looksPreview ? probe : Math.max(probe, meta > 0 && meta < 86400 ? meta : 0)
  verifiedAudioDuration = {
    trackKey: key,
    seconds,
    sourceSeconds: probe,
    durationMismatchLogged: false,
    underreportedLogged: false,
  }
  duration.value = seconds
  return verifiedAudioDuration
}

/** 曲终判定用：还可能有多长（元数据 / 已抬高的 verified）；试听片段不用完整 meta 拉长 EOF */
function resolveAuthoritativeDurationSec(el = audio, item = currentPlaying.value) {
  const trackKey = getTrackKey(item, currentPlayPlatform.value || item?.source || '')
  const meta = resolveTrackDurationSec(item)
  const verified = (
    verifiedAudioDuration.trackKey === trackKey
    && verifiedAudioDuration.seconds > 0
  ) ? verifiedAudioDuration.seconds : 0
  const probe = (
    verifiedAudioDuration.trackKey === trackKey
    && verifiedAudioDuration.sourceSeconds > 0
  ) ? verifiedAudioDuration.sourceSeconds : 0
  const browserRaw = Number(el?.duration)
  const browser = (Number.isFinite(browserRaw) && browserRaw > 0 && browserRaw < 86400) ? browserRaw : 0
  const extent = el ? resolveMediaExtentSec(el) : 0
  const preview = meta >= 45 && detectPreviewClip(Math.max(probe, browser, extent, 1), meta)
  if (preview) return Math.max(probe, browser, extent)
  return Math.max(verified, probe, meta, browser, extent)
}

function isDocumentHidden() {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  } catch {
    return false
  }
}

function commitRoamFinishedRemoval(finishedKey) {
  const key = String(finishedKey || '').trim()
  if (!key) return false
  const fi = playQueue.value.findIndex((e) => e?.key === key)
  if (fi < 0) {
    if (pendingRoamFinishedKey === key) pendingRoamFinishedKey = ''
    return false
  }
  const entry = playQueue.value[fi]
  playQueue.value.splice(fi, 1)
  if (entry?.item) {
    try { removeRoamTrack(entry.item) } catch {}
  }
  if (currentQueueIndex.value > fi) currentQueueIndex.value -= 1
  else if (currentQueueIndex.value >= playQueue.value.length) {
    currentQueueIndex.value = Math.max(0, playQueue.value.length - 1)
  }
  if (pendingRoamFinishedKey === key) pendingRoamFinishedKey = ''
  saveQueueState()
  return true
}

/**
 * 黑屏连播 play：先正常 play；失败则静音试播再取消静音（部分 WebView 可借此续权）。
 */
async function playAudioWithBackgroundRetry(el = audio) {
  if (!el) throw new Error('无音频元素')
  try {
    await el.play()
    return
  } catch (firstErr) {
    if (!isAutoplayBlockedError(firstErr) || !(isDocumentHidden() || autoAdvanceInFlight)) {
      throw firstErr
    }
    const wasMuted = Boolean(el.muted)
    try {
      el.muted = true
      await el.play()
      el.muted = wasMuted
      return
    } catch (mutedErr) {
      try { el.muted = wasMuted } catch {}
      // 再短等一拍（黑屏定时器会被节流，控制在较小次数）
      for (let i = 0; i < 2; i++) {
        await new Promise((r) => setTimeout(r, 180))
        try {
          await el.play()
          return
        } catch {}
      }
      throw mutedErr
    }
  }
}

function stopPlaybackAhead() {
  const keep = (() => {
    try {
      const src = String(audio?.src || '')
      return src.startsWith('blob:') ? src : ''
    } catch {
      return ''
    }
  })()
  try { playbackAhead?.stop?.(keep) } catch {}
  playbackAhead = null
  playbackAheadUrl = ''
  playbackAheadEstimatedSec = 0
  playbackAheadPromoting = false
}

function clearPlaybackKickWatch() {
  playbackKickToken++
  if (playbackKickTimer) {
    clearTimeout(playbackKickTimer)
    playbackKickTimer = null
  }
}

function clearMidStallWatch() {
  midStallToken++
  if (midStallTimer) {
    clearTimeout(midStallTimer)
    midStallTimer = null
  }
  midStallSoftSeekTried = false
  midStallRecoverInFlight = false
  midStallLastAdvanceAt = 0
  midStallLastMediaTime = -1
  // 不在此清 lastGoodPlaybackSec：pause / 同曲重建仍需断点
  if (bufferPauseResumeTimer) {
    clearTimeout(bufferPauseResumeTimer)
    bufferPauseResumeTimer = null
  }
}

function noteMidStallProgress(mediaTime) {
  const t = Number(mediaTime) || 0
  if (t > midStallLastMediaTime + 0.04) {
    midStallLastMediaTime = t
    midStallLastAdvanceAt = Date.now()
    midStallSoftSeekTried = false
  }
  // 只抬不降：元素被服务端重启掐流后 currentTime 归零时，保留断点前进度
  if (t > lastGoodPlaybackSec + 0.04) lastGoodPlaybackSec = t
}

/** 卡顿恢复用的断点：优先可信历史进度，避免 resumeAt 被塌成 0 */
function resolveStallResumeSec(audioEl = audio) {
  const livePos = Math.max(0, Number(audioEl?.currentTime) || 0)
  const uiPos = Math.max(0, Number(currentTime.value) || 0)
  const stallPos = midStallLastMediaTime > 0 ? midStallLastMediaTime : 0
  const goodPos = lastGoodPlaybackSec > 0 ? lastGoodPlaybackSec : 0
  return Math.max(livePos, uiPos, stallPos, goodPos)
}

/**
 * 听歌中途卡顿自愈：时间不前进或 audio 已 pause 但 UI 仍在播时，
 * 歌曲：先 play() / 轻量 seek，再 recoverSeekPlayback。
 * 直播电台：禁止 seek（会弄坏 Icecast/Shoutcast），超时后整链重连。
 * 已在跑时只保活，不重置卡住计时（避免 waiting 连发拖死恢复）。
 */
function armMidStallWatch({ resetClock = false } = {}) {
  if (resetClock || midStallLastAdvanceAt <= 0) {
    const t = Number(audio?.currentTime) || 0
    // 重建后元素常停在 0：沿用 lastGood，避免下一轮恢复又从 0 起
    midStallLastMediaTime = t > 0.25 ? t : (lastGoodPlaybackSec > 0.25 ? lastGoodPlaybackSec : t)
    midStallLastAdvanceAt = Date.now()
    midStallSoftSeekTried = false
  }
  if (midStallTimer) return

  const token = midStallToken
  const tick = async () => {
    if (token !== midStallToken) {
      midStallTimer = null
      return
    }
    midStallTimer = null

    if (
      !audio
      || !hasMediaSrc
      || dlnaCastingUdn.value
      || seekInProgress
      || uiScrubbing
      || loadingPlay.value
      || endedHandling
      || midStallRecoverInFlight
      || pendingFocusResume
    ) {
      midStallTimer = setTimeout(tick, 900)
      return
    }

    const live = isLiveRadioPlaying() || isRadioItem(currentPlaying.value)

    // 弱网假暂停常把 isPaused 打成 true；缓冲中或仍像断流时继续自愈
    if (isPaused.value) {
      if (isBuffering.value || (audio.paused && isLikelyBufferUnderrunPause(audio))) {
        isPaused.value = false
        beginPlaybackBuffer()
      } else {
        midStallTimer = setTimeout(tick, 900)
        return
      }
    }

    const now = Date.now()
    const t = Number(audio.currentTime) || 0
    noteMidStallProgress(t)
    const stuckMs = now - midStallLastAdvanceAt

    // 正常推进；直播首包未到时 currentTime 常停在 0，多给缓冲时间
    if (stuckMs < 2800) {
      if (isBuffering.value && !audio.paused && (t > 0.05 || (live && audio.readyState >= 3))) {
        endPlaybackBuffer()
      }
      midStallTimer = setTimeout(tick, 900)
      return
    }
    if (
      live
      && stuckMs < 12000
      && (isBuffering.value || audio.readyState < 3 || audio.networkState === 2)
    ) {
      beginPlaybackBuffer()
      midStallTimer = setTimeout(tick, 900)
      return
    }

    beginPlaybackBuffer()

    // iOS may reach media end without `ended`. EOF 以 audio.duration 为准；
    // seekable/meta 常比 Safari 可播范围略长，不能再用 Math.max 把终点拉远。
    const browserDurRaw = Number(audio.duration)
    const browserDur = (Number.isFinite(browserDurRaw) && browserDurRaw > 0 && browserDurRaw < 86400)
      ? browserDurRaw
      : 0
    const verifiedDur = getPlaybackDurationSec(audio)
    const extentAtStall = resolveMediaExtentSec(audio)
    const metaDur = resolveTrackDurationSec(currentPlaying.value)
    const bufEndAtStall = readBufferedEndSec(audio)
    const endRef = browserDur > 8
      ? browserDur
      : Math.max(extentAtStall, verifiedDur > 0 ? verifiedDur : 0)
    const atReportedEnd = endRef > 8
      && t >= endRef - 0.45
      && audio.readyState >= 3
    if (atReportedEnd) {
      const looksPreview = Boolean(metaDur > 0 && detectPreviewClip(endRef, metaDur))
      const bufferSaysMore = bufEndAtStall > endRef + 1.25
      const metaSaysMore = !looksPreview && metaDur > endRef + 2.5
      const recentSeekMs = lastUserSeekAt ? Date.now() - lastUserSeekAt : 1e12
      const seekTarget = Number(lastUserSeekTarget) || 0
      // 拖动后 Range 塌到 EOF：iOS 常不发 ended，只卡在末尾；应回到拖动目标而不是切歌
      const seekCollapsedToEof = recentSeekMs < 30000
        && endRef > 8
        && seekTarget > 1.5
        && seekTarget < endRef - 2.5
        && t >= endRef - 1.25
        && Math.abs(t - seekTarget) > 2
      if (seekCollapsedToEof && falseEndedRecoverCount < 2) {
        falseEndedRecoverCount += 1
        logPlayerIssue('warn', 'mid-stall EOF after seek missed target; recovering', {
          event: 'track.ended.seek-missed-target',
          seekTargetSec: seekTarget,
          currentTimeSec: t,
          durationSec: endRef,
          stuckMs,
        })
        endPlaybackBuffer()
        await recoverSeekPlayback(seekTarget, ++seekRecoverToken)
        midStallSoftSeekTried = false
        midStallLastAdvanceAt = Date.now()
        midStallTimer = setTimeout(tick, 1500)
        return
      }
      // 只有缓冲证明还有尾巴才续播；单靠 meta 偏长（差几秒）会拖动错位并假续播
      if (metaSaysMore && bufferSaysMore && recentSeekMs >= 30000 && falseEndedRecoverCount < 2) {
        falseEndedRecoverCount += 1
        const raised = Math.max(metaDur, bufEndAtStall, endRef + 3)
        const trackKey = getTrackKey(currentPlaying.value, currentPlayPlatform.value || '')
        if (verifiedAudioDuration.trackKey === trackKey) {
          verifiedAudioDuration.seconds = Math.max(verifiedAudioDuration.seconds, raised)
        } else {
          verifiedAudioDuration = {
            trackKey,
            seconds: raised,
            sourceSeconds: verifiedAudioDuration.sourceSeconds || endRef,
          }
        }
        duration.value = Math.max(Number(duration.value) || 0, raised)
        logPlayerIssue('warn', 'reported end looks underreported; extending duration', {
          event: 'audio.midstall.at-end-underreported',
          currentTimeSec: t,
          durationSec: endRef,
          trackDurationSec: metaDur,
          raisedDurationSec: raised,
          stuckMs,
        })
        try {
          seekInProgress = true
          const nudge = Math.max(0, t - 0.2)
          audio.currentTime = nudge
          await waitForSeekSettle(audio, nudge, 900)
          if (audio.paused && !isPaused.value) {
            suppressAudioFocusPause += 1
            try { await audio.play() } finally {
              suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
            }
          }
        } catch {
          // 下一步走完整恢复
        } finally {
          seekInProgress = false
        }
        midStallSoftSeekTried = false
        midStallLastAdvanceAt = Date.now()
        midStallTimer = setTimeout(tick, 1200)
        return
      }
      if (browserDur > 8 && verifiedAudioDuration.trackKey === getTrackKey(currentPlaying.value, currentPlayPlatform.value || '')) {
        verifiedAudioDuration.seconds = Math.min(verifiedAudioDuration.seconds, browserDur)
        duration.value = Math.min(Number(duration.value) || browserDur, browserDur)
      }
      logPlayerIssue('warn', 'media reached reported end without ended event', {
        event: 'audio.midstall.at-end',
        currentTimeSec: t,
        durationSec: endRef,
        browserDurationSec: browserDur,
        verifiedDurationSec: verifiedDur,
        trackDurationSec: metaDur,
        mediaExtentSec: extentAtStall,
        stuckMs,
      })
      try { audio.pause() } catch {}
      endPlaybackBuffer()
      await onTrackEnded()
      midStallTimer = setTimeout(tick, 1500)
      return
    }

    // UI 认为在播，但元素已被 pause（弱网 waiting 后的假暂停）
    if (audio.paused) {
      try {
        suppressAudioFocusPause += 1
        try {
          if (!shouldAvoidWebAudio()) unlockAudioFromGesture()
          await audio.play()
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
        isPaused.value = false
        midStallLastAdvanceAt = Date.now()
      } catch {
        scheduleBufferPauseAutoResume({ attempts: 3, delayMs: 500 })
      }
      midStallTimer = setTimeout(tick, 1000)
      return
    }

    // 未 pause 但进度冻住：轻量 seek 解卡（直播禁止 seek，会断流）
    if (!live && !midStallSoftSeekTried) {
      midStallSoftSeekTried = true
      try {
        seekInProgress = true
        // currentTime 已塌成 0 时，轻 seek 到断点前进度，而不是在 0 上空转
        const nudge = resolveStallResumeSec(audio)
        audio.currentTime = nudge
        await waitForSeekSettle(audio, nudge, 900)
        if (audio.paused && !isPaused.value) {
          suppressAudioFocusPause += 1
          try { await audio.play() } finally {
            suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
          }
        }
      } catch {
        // 下一步走完整恢复
      } finally {
        seekInProgress = false
      }
      midStallLastAdvanceAt = Date.now()
      midStallTimer = setTimeout(tick, 1200)
      return
    }

    // 仍卡死：歌曲续播断点；直播整链重连（resumeTime=0）
    const recoverAfterMs = live ? 10000 : 7000
    if (stuckMs >= recoverAfterMs) {
      midStallRecoverInFlight = true
      const resumeAt = live ? 0 : resolveStallResumeSec(audio)
      showPlayerNotice(live ? '电台卡顿，正在重新连接…' : '播放卡顿，正在自动恢复…', 3200)
      logPlayerIssue('warn', live ? 'radio mid-stall reconnect' : 'mid-playback stall recover', {
        event: live ? 'audio.midstall.radio' : 'audio.midstall.recover',
        resumeAt,
        stuckMs,
        lastGoodSec: lastGoodPlaybackSec,
      })
      try {
        if (live) {
          const idx = resolveQueueIndexForCurrent()
          const playing = currentPlaying.value
          if (idx >= 0 && playing) {
            const source = playing.source || 'radio'
            recoverPlaybackPipeline(getTrackKey(playing, source), playing, source, 'live')
            await playTrackAt(idx, { resumeTime: 0, fromHistory: true })
          }
        } else {
          await recoverSeekPlayback(resumeAt, ++seekRecoverToken)
        }
      } catch {} finally {
        midStallRecoverInFlight = false
        midStallSoftSeekTried = false
        // 恢复失败时元素可能仍停在 0：不要用 0 覆盖断点记忆
        const after = Number(audio?.currentTime) || 0
        if (after > 0.25) midStallLastMediaTime = after
        else if (resumeAt > 0) midStallLastMediaTime = resumeAt
        if (resumeAt > lastGoodPlaybackSec) lastGoodPlaybackSec = resumeAt
        midStallLastAdvanceAt = Date.now()
      }
      midStallTimer = setTimeout(tick, 1500)
      return
    }

    midStallTimer = setTimeout(tick, 900)
  }

  midStallTimer = setTimeout(tick, 1000)
}

/** 弱网断流时浏览器常直接 pause，且未必先发 waiting；用 readyState/networkState 识别 */
function isLikelyBufferUnderrunPause(el = audio) {
  if (!el || el.ended) return false
  const t = Number(el.currentTime) || 0
  const live = isLiveRadioPlaying() || isRadioItem(currentPlaying.value)
  // 直播开播初期 currentTime≈0 也常是缓冲假暂停；普通歌曲仍要求已走过一点进度
  if (t <= 0.05 && !live && !isBuffering.value) return false
  // HAVE_FUTURE_DATA(3) / HAVE_ENOUGH_DATA(4) 且不在加载 → 更像焦点打断
  if (el.readyState >= 3 && el.networkState !== 2) return false
  return el.readyState < 3 || el.networkState === 2 || (live && isBuffering.value)
}

/** 缓冲中被浏览器 pause：多次尝试自动 play，避免一次失败就停死 */
function scheduleBufferPauseAutoResume({ attempts = 4, delayMs = 420 } = {}) {
  // 微信/来电抢焦点期间禁止缓冲续播，否则会抢麦打断对方
  if (pendingFocusResume) return
  if (bufferPauseResumeTimer) clearTimeout(bufferPauseResumeTimer)
  let left = Math.max(1, Number(attempts) || 1)
  const tryResume = () => {
    bufferPauseResumeTimer = null
    if (!audio || !hasMediaSrc || dlnaCastingUdn.value || pendingFocusResume) return
    // 仅在「仍应播放」时续播：用户已点暂停则 isPaused=true 且不在缓冲
    if (isPaused.value && !isBuffering.value) return
    if (!audio.paused) {
      if (isBuffering.value && (Number(audio.currentTime) || 0) > 0.05) endPlaybackBuffer()
      return
    }
    beginPlaybackBuffer()
    suppressAudioFocusPause += 1
    audio.play()
      .then(() => {
        isPaused.value = false
        clearPendingFocusResume()
        noteMidStallProgress(audio.currentTime || 0)
        armMidStallWatch()
      })
      .catch(() => {
        left -= 1
        if (left > 0 && !isPaused.value && !pendingFocusResume) {
          bufferPauseResumeTimer = setTimeout(tryResume, delayMs + (4 - left) * 280)
        }
      })
      .finally(() => {
        suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
      })
  }
  bufferPauseResumeTimer = setTimeout(tryResume, delayMs)
}

function clearPendingFocusResume() {
  pendingFocusResume = false
  focusResumeToken += 1
  focusResumeBackoffMs = FOCUS_RESUME_MIN_MS
  if (focusResumeTimer) {
    clearTimeout(focusResumeTimer)
    focusResumeTimer = null
  }
}

function ensurePlaybackAudioSession() {
  try {
    // Safari / 部分 WebKit：声明为长时 playback，系统才可在微信/来电时正确抢占并归还
    if (navigator.audioSession && typeof navigator.audioSession === 'object') {
      navigator.audioSession.type = 'playback'
    }
  } catch {}
}

/** 彻底让出音频焦点，便于微信录音/播语音、来电 */
function yieldAudioFocusToInterrupter() {
  if (bufferPauseResumeTimer) {
    clearTimeout(bufferPauseResumeTimer)
    bufferPauseResumeTimer = null
  }
  clearMidStallWatch()
  endPlaybackBuffer()
  try { audio?.pause() } catch {}
  try {
    if (audioCtx && audioCtx.state !== 'closed') audioCtx.suspend()
  } catch {}
  try {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'
  } catch {}
}

function scheduleFocusResumePoll(delayMs) {
  if (focusResumeTimer) {
    clearTimeout(focusResumeTimer)
    focusResumeTimer = null
  }
  if (!pendingFocusResume) return
  const token = focusResumeToken
  const wait = Math.max(FOCUS_RESUME_MIN_MS, Math.min(FOCUS_RESUME_MAX_MS, Number(delayMs) || FOCUS_RESUME_MIN_MS))
  focusResumeTimer = setTimeout(() => {
    focusResumeTimer = null
    if (token !== focusResumeToken || !pendingFocusResume) return
    void tryResumeAfterFocusInterrupt({ reason: 'poll' }).finally(() => {
      if (token !== focusResumeToken || !pendingFocusResume) return
      scheduleFocusResumePoll(focusResumeBackoffMs)
    })
  }, wait)
}

/**
 * 系统打断（来电 / 微信语音等）：立刻让出焦点，稍后再在后台轮询续播。
 * 不要求用户回到页面；争用中会拉长间隔，避免录音未完就抢麦。
 */
function markFocusInterrupted() {
  const now = Date.now()
  // 刚尝试续播又立刻被 pause → 对方还在用音频，加大间隔
  if (lastFocusResumeAttemptAt && now - lastFocusResumeAttemptAt < 2200) {
    focusResumeBackoffMs = Math.min(
      FOCUS_RESUME_MAX_MS,
      Math.max(FOCUS_RESUME_MIN_MS * 1.5, focusResumeBackoffMs * 1.55),
    )
  }
  pendingFocusResume = true
  focusResumeToken += 1
  yieldAudioFocusToInterrupter()
  isPaused.value = true
  syncMediaSessionPlaybackState()
  syncMediaSessionPosition()
  scheduleFocusResumePoll(focusResumeBackoffMs)
  logPlayerIssue('info', 'audio focus yielded to interrupter', {
    event: 'audio.focus.yield',
    backoffMs: focusResumeBackoffMs,
    hidden: isDocumentHidden(),
  })
}

/**
 * 打断结束后续播：可在后台进行（hidden 也试），不必打开页面。
 * 续播后短确认「稳住」才算成功，否则视为仍被微信/电话占用。
 */
async function tryResumeAfterFocusInterrupt({ reason = '' } = {}) {
  if (!pendingFocusResume) return false
  if (!audio || !hasMediaSrc || !currentPlaying.value || dlnaCastingUdn.value) return false
  if (!audio.paused && !isPaused.value) {
    clearPendingFocusResume()
    return true
  }

  lastFocusResumeAttemptAt = Date.now()
  const token = focusResumeToken
  beginPlaybackBuffer()
  suppressAudioFocusPause += 1
  try {
    ensurePlaybackAudioSession()
    try { unlockAudioFromGesture() } catch {}
    if (!shouldAvoidWebAudio() && !isDocumentHidden()) {
      try { await ensureAudioContextRunning() } catch {}
    }
    applyAudioOutput()
    await playAudioWithBackgroundRetry(audio)
    if (token !== focusResumeToken || !pendingFocusResume) return false

    // 等一瞬：若微信/电话仍占焦点，系统会马上再 pause
    await new Promise((r) => setTimeout(r, FOCUS_RESUME_STICK_MS))
    if (token !== focusResumeToken || !pendingFocusResume) return false
    if (!audio || audio.paused || audio.error) {
      focusResumeBackoffMs = Math.min(FOCUS_RESUME_MAX_MS, focusResumeBackoffMs * 1.35)
      endPlaybackBuffer()
      return false
    }

    clearPendingFocusResume()
    isPaused.value = false
    endPlaybackBuffer()
    clearPlaybackError()
    playerError.value = ''
    allowMediaSessionAfterUserPlay()
    noteMidStallProgress(audio.currentTime || 0)
    armMidStallWatch({ resetClock: true })
    if (!shouldAvoidWebAudio() && !isDocumentHidden()) {
      try {
        await ensurePlaybackGraph()
        scheduleAudioAnalyserRefresh()
      } catch {}
    }
    updateMediaSession()
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
    saveQueueState()
    logPlayerIssue('info', 'resumed after audio focus interrupt', {
      event: 'audio.focus.resume',
      reason: String(reason || ''),
      hidden: isDocumentHidden(),
    })
    return true
  } catch (e) {
    endPlaybackBuffer()
    focusResumeBackoffMs = Math.min(FOCUS_RESUME_MAX_MS, focusResumeBackoffMs * 1.25)
    syncMediaSessionPlaybackState()
    // 仅页面可见且策略拦截时提示；后台轮询失败保持静默
    if (
      !isDocumentHidden()
      && isAutoplayBlockedError(e)
      && Date.now() - focusResumeNoticeAt > 25000
    ) {
      focusResumeNoticeAt = Date.now()
      showPlayerNotice('系统打断已结束，请点播放继续', 4500)
    }
    return false
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

function isStandalonePwa() {
  try {
    return isPwaStandalone()
  } catch {
    return false
  }
}

function isMobileLike() {
  try {
    return window.matchMedia('(max-width: 900px), (pointer: coarse)').matches
      || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
  } catch {
    return false
  }
}

function hasDesktopPointerCapability() {
  try {
    // 触控笔记本/一体机常带 coarse，但不能据此当成手机；有精细指针或可悬停就按桌面处理
    if (window.matchMedia('(any-pointer: fine)').matches) return true
    if (window.matchMedia('(any-hover: hover)').matches) return true
  } catch {}
  return false
}

/** 手机/平板客户端（按 UA / 触摸，不看窗口宽度，避免桌面缩窗误判） */
function isMobileAudioClient() {
  try {
    if (navigator.userAgentData?.mobile === true) return true
    if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')) return true
    // iPadOS 桌面 UA
    if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true
    // 仅当「主指针像触控手机」且没有任何桌面指针能力时，才判移动端
    // （避免 Windows 触控屏 / 某些浏览器把 PC 误判成 hover:none + pointer:coarse）
    if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) {
      return !hasDesktopPointerCapability()
    }
  } catch {}
  return false
}

function markMediaElementBound(el) {
  if (el && mediaSourceBoundElements) mediaSourceBoundElements.add(el)
}

function isMediaElementBound(el) {
  return Boolean(el && mediaSourceBoundElements?.has(el))
}

function isBackgroundPlayActive() {
  return !visualizerEnabled.value || backgroundNativeOverride
}

const QUEUE_STORAGE_KEY_BASE = 'lx-music-nas:play-queue'
const SESSION_STORAGE_KEY_BASE = 'lx-music-nas:play-session'
const MANUAL_LYRICS_STORAGE_KEY = 'lx-music-nas:manual-lyrics'
const VOLUME_KEY = 'lx-music-nas:volume'
const MUTE_KEY = 'lx-music-nas:muted'

function storageUserSuffix() {
  return String(currentUser.value?.id || 'anon')
}

function queueStorageKey() {
  return `${QUEUE_STORAGE_KEY_BASE}:${storageUserSuffix()}`
}

function sessionStorageKey() {
  return `${SESSION_STORAGE_KEY_BASE}:${storageUserSuffix()}`
}
let volumeBeforeMute = 0.8
let lyricFetchToken = 0
let coverFetchToken = 0
let localMetaFetchToken = 0
const coverNetworkTried = new Set()
/** 当前 lyricLines 对应的曲目 key，用于避免切歌/重试后残留上一首歌词 */
let lyricTrackKey = ''
/** 正在请求歌词的曲目 key，避免并行重复请求互相取消 */
let lyricFetchingKey = ''
let analyserBoundSrc = ''
const PLAYBACK_GRAPH_RETRY_DELAYS = [0, 120, 300]
const MEDIA_AUDIO_CACHE_MAX = 5
/** @type {Map<string, { element: HTMLAudioElement, url: string, savedTime: number, mediaSource?: MediaElementAudioSourceNode | null }>} */
const mediaAudioCache = new Map()

function shouldUseCrossOrigin(url) {
  if (!url) return false
  const u = stripStreamAuth(url)
  // 同源代理可开 CORS；外链 CDN 直连不要强加 crossOrigin（无 ACAO 时反而播不了，对齐 lxserver）
  return u.includes('/api/play/proxy') || u.startsWith('/api/play/')
}

function isPlayProxyUrl(url) {
  return stripStreamAuth(url || '').includes('/api/play/proxy')
}

function isDirectCdnUrl(url) {
  const u = stripStreamAuth(url || '')
  return /^https?:\/\//i.test(u) && !u.includes('/api/play/')
}

/** 浏览器侧拼同源代理兜底（对齐 lxserver：直连失败再代理） */
function buildClientPlayProxyUrl(directUrl, source = '') {
  const raw = stripStreamAuth(directUrl || '')
  if (!isDirectCdnUrl(raw)) return ''
  const base = `/api/play/proxy?url=${encodeURIComponent(raw)}&source=${encodeURIComponent(source || '')}`
  return base
}

function applyAudioCrossOrigin(el, url) {
  if (!el) return
  if (shouldUseCrossOrigin(url)) {
    el.crossOrigin = 'anonymous'
  } else {
    el.removeAttribute('crossorigin')
  }
}

function resetAudioBeforeLoad(el) {
  if (!el) return
  try {
    el.pause()
    el.removeAttribute('src')
    el.load()
  } catch {}
}

function urlsMatch(a, b) {
  if (!a || !b) return false
  const left = stripStreamAuth(a)
  const right = stripStreamAuth(b)
  try {
    return new URL(left, window.location.href).href === new URL(right, window.location.href).href
  } catch {
    return left === right
  }
}

function detachPlaybackGraphKeepElement() {
  playbackGraphToken++
  analyserBoundSrc = ''
  audioGraphReady = false
  if (analyser) {
    try { analyser.disconnect() } catch {}
    analyser = null
  }
  if (mainMediaSource) {
    try { mainMediaSource.disconnect() } catch {}
  }
  // Gain 仍挂在 destination 也会占调度；切缓存元素时一并摘掉
  if (mainOutputGain) {
    try { mainOutputGain.disconnect() } catch {}
  }
}

function destroyMediaAudioCacheEntry(key) {
  const entry = mediaAudioCache.get(key)
  if (!entry) return
  try {
    entry.element.pause()
    if (entry.mediaSource) {
      try { entry.mediaSource.disconnect() } catch {}
    }
    entry.element.removeAttribute('src')
    entry.element.load()
  } catch {}
  mediaAudioCache.delete(key)
}

function clearMediaAudioCache() {
  for (const key of [...mediaAudioCache.keys()]) {
    destroyMediaAudioCacheEntry(key)
  }
}

/** 缓存元素上若挂过 MediaElementSource，切 CarPlay/后台时摘掉，避免残留节点 */
function detachCachedMediaSources() {
  for (const [key, entry] of mediaAudioCache.entries()) {
    if (!entry?.mediaSource) continue
    try { entry.mediaSource.disconnect() } catch {}
    entry.mediaSource = null
    // 引用已丢的已绑定元素无法再挂图，直接销毁，避免下次复用时无声/无频谱
    if (entry.element && isMediaElementBound(entry.element)) {
      destroyMediaAudioCacheEntry(key)
    }
  }
}

function trimMediaAudioCache() {
  while (mediaAudioCache.size > MEDIA_AUDIO_CACHE_MAX) {
    const oldestKey = mediaAudioCache.keys().next().value
    if (!oldestKey) break
    destroyMediaAudioCacheEntry(oldestKey)
  }
}

/** @type {import('hls.js').default | null} */
let radioHls = null
/** 当前绑定的媒体地址（HLS 时 audio.src 可能是 blob，重建元素需用此值） */
let activeMediaBindUrl = ''

function destroyRadioHls() {
  if (!radioHls) return
  try { radioHls.destroy() } catch {}
  radioHls = null
}

/**
 * 绑定电台/直播媒体源：HLS（m3u8）走 hls.js 或 Safari 原生；其它仍用 audio.src。
 * @returns {Promise<void>}
 */
function bindAudioMediaSource(el, rawUrl, { preferHls = false } = {}) {
  destroyRadioHls()
  const authedUrl = withStreamAuth(rawUrl)
  activeMediaBindUrl = authedUrl
  const useHls = preferHls || isHlsPlayUrl(authedUrl)
  if (!useHls) {
    el.src = authedUrl
    try { el.load() } catch {}
    return Promise.resolve()
  }

  // 优先 hls.js：Chrome/Edge 的 canPlayType(mpegurl) 常误报「可播」但 <audio> 实际播不了
  if (Hls.isSupported()) {
    return new Promise((resolve, reject) => {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        xhrSetup: (xhr) => {
          try { xhr.withCredentials = true } catch {}
        },
      })
      radioHls = hls
      let settled = false
      let networkRetries = 0
      const ok = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const fail = (err) => {
        if (settled) return
        settled = true
        destroyRadioHls()
        reject(err instanceof Error ? err : new Error(String(err || 'HLS 加载失败')))
      }
      hls.on(Hls.Events.MANIFEST_PARSED, ok)
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data?.fatal) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 2) {
          networkRetries += 1
          try { hls.startLoad() } catch { fail(new Error('电台 HLS 网络错误')) }
          return
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          try { hls.recoverMediaError() } catch { fail(new Error('电台 HLS 解码错误')) }
          return
        }
        fail(new Error('电台 HLS 播放失败'))
      })
      try {
        hls.loadSource(authedUrl)
        hls.attachMedia(el)
      } catch (e) {
        fail(e)
      }
    })
  }

  // Safari / iOS（无 MSE）：原生 HLS
  if (el.canPlayType('application/vnd.apple.mpegurl')) {
    el.src = authedUrl
    try { el.load() } catch {}
    return Promise.resolve()
  }

  return Promise.reject(new Error('当前浏览器不支持 HLS 电台流'))
}

function hardStopAudioElement(el, { clearSrc = true } = {}) {
  if (!el) return
  destroyRadioHls()
  if (clearSrc) activeMediaBindUrl = ''
  try { el.pause() } catch {}
  try { el.muted = true } catch {}
  if (clearSrc) {
    try {
      el.removeAttribute('src')
      el.load()
    } catch {}
  }
}

function silenceCachedAudioElements({ exceptKey = '', hardStop = false } = {}) {
  for (const [key, entry] of mediaAudioCache.entries()) {
    if (exceptKey && key === exceptKey) continue
    try {
      if (hardStop) hardStopAudioElement(entry.element, { clearSrc: true })
      else {
        entry.element.pause()
        entry.element.muted = true
      }
    } catch {}
  }
}

/** 停掉 DOM 里所有非当前主播放器的 <audio>（HMR / 切歌竞态会留下幽灵实例） */
function silenceOrphanHostAudioElements({ exceptEl = null } = {}) {
  try {
    const host = document.getElementById('lemon-audio-host')
    if (!host) return
    const keep = exceptEl || audio
    for (const el of [...host.querySelectorAll('audio')]) {
      if (keep && el === keep) continue
      // 缓存里暂存的下一首复用元素：只 pause+mute，不清 src
      let cached = false
      for (const entry of mediaAudioCache.values()) {
        if (entry?.element === el) {
          cached = true
          break
        }
      }
      hardStopAudioElement(el, { clearSrc: !cached })
      if (!cached) {
        try { el.remove() } catch {}
      }
    }
  } catch {}
}

function stashMediaAudio(trackKey) {
  // 无论能否入缓存，先停住当前元素，避免「未就绪不 stash」时旧歌继续响
  if (!audio) return
  const current = audio
  if (!hasMediaSrc || !trackKey || current.error || current.readyState < 2) {
    hardStopAudioElement(current, { clearSrc: true })
    if (audio === current) {
      audio = null
      hasMediaSrc = false
    }
    try { current.remove() } catch {}
    silenceCachedAudioElements({ hardStop: false })
    silenceOrphanHostAudioElements({ exceptEl: audio })
    return
  }
  const url = stripStreamAuth(current.src)
  if (!url) {
    hardStopAudioElement(current, { clearSrc: true })
    if (audio === current) {
      audio = null
      hasMediaSrc = false
    }
    try { current.remove() } catch {}
    return
  }

  suppressAudioFocusPause += 1
  try {
    try { current.pause() } catch {}
    try { current.muted = true } catch {}

    const hadMediaSource = mainAudioTapElement === current && Boolean(mainMediaSource)
    // 已播完 / 接近结尾的进度不要写入缓存，否则下次点播会从末尾起播约 1 秒就 ended
    const rawSaved = Number(current.currentTime) || 0
    const dur = Number(current.duration) || 0
    const nearEnd = Boolean(current.ended)
      || (dur > 1 && rawSaved >= Math.max(0, dur - 1.5))
      || (dur > 1 && rawSaved / dur >= 0.97)
    const entry = {
      element: current,
      url,
      savedTime: nearEnd ? 0 : rawSaved,
      // Edge：关掉 Context 后旧 MES 节点不可复用，避免半死管线导致下一首卡在 00:00
      mediaSource: null,
    }

    if (mainAudioTapElement === current) {
      detachPlaybackGraphKeepElement()
      mainMediaSource = null
      mainAudioTapElement = null
    }

    mediaAudioCache.set(trackKey, entry)
    trimMediaAudioCache()
    // 缓存里其它元素一律静音暂停，避免切歌后残留双声
    silenceCachedAudioElements({ exceptKey: trackKey })
    silenceOrphanHostAudioElements({ exceptEl: current })

    audio = null
    hasMediaSrc = false
    invalidatePlaybackGraph()
    if (hadMediaSource || audioCtx) {
      shutdownAudioContext()
    }
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

function takeMediaAudioCache(trackKey, url) {
  const entry = mediaAudioCache.get(trackKey)
  if (!entry) return null
  if (!urlsMatch(entry.url, url)) {
    destroyMediaAudioCacheEntry(trackKey)
    return null
  }
  if (entry.element?.error) {
    destroyMediaAudioCacheEntry(trackKey)
    return null
  }
  mediaAudioCache.delete(trackKey)
  return entry
}

/** 解析缓存音频起播位置：仅显式 resumeTime>0 才续播；已 ended / 近结尾则归零 */
function resolveCachedResumeTime(entry, resumeTime = 0) {
  const el = entry?.element
  const dur = Number(el?.duration) || 0
  // playTrackAt 默认 resumeTime=0 表示从头播，勿用 stash 末尾进度（否则约 1 秒就 ended）
  let time = resumeTime > 0 ? Number(resumeTime) || 0 : 0
  if (el?.ended) time = 0
  if (dur > 1 && time >= Math.max(0, dur - 1.5)) time = 0
  if (dur > 1 && time / dur >= 0.97) time = 0
  return Number.isFinite(time) && time > 0 ? time : 0
}

async function activateCachedAudio(entry, { resumeTime = 0 } = {}) {
  if (!audio) initPlayer()

  const time = resolveCachedResumeTime(entry, resumeTime)
  // 关频谱、或 MediaElementSource 引用已丢（元素仍被浏览器标记已绑定）→ 不能复用，改走新元素直出
  const mediaSourceUnusable = Boolean(
    entry.mediaSource && (!audioCtx || audioCtx.state === 'closed'),
  )
  const burnedWithoutSource = Boolean(
    entry.element && isMediaElementBound(entry.element) && !entry.mediaSource,
  )
  if ((entry.mediaSource && !visualizerEnabled.value) || mediaSourceUnusable || burnedWithoutSource) {
    const url = entry.url
    try {
      entry.element.pause()
      if (entry.mediaSource) {
        try { entry.mediaSource.disconnect() } catch {}
        entry.mediaSource = null
      }
      entry.element.removeAttribute('src')
      entry.element.load()
    } catch {}
    await startPlaybackFromUrl(url, { resumeTime: time })
    return
  }

  audio = entry.element
  hasMediaSrc = true
  analyserBoundSrc = ''
  audioGraphReady = false
  silenceCachedAudioElements()
  silenceOrphanHostAudioElements({ exceptEl: audio })
  try { audio.muted = false } catch {}

  if (entry.mediaSource) {
    mainMediaSource = entry.mediaSource
    mainAudioTapElement = audio
    markMediaElementBound(audio)
    entry.mediaSource = null
  }

  syncDurationFromAudio()
  applyAudioOutput()

  // 必须显式 seek：ended 元素不归零就 play()，会立刻再触发 ended（听感约 1 秒结束）
  try {
    audio.currentTime = time
  } catch {}
  currentTime.value = time

  unlockAudioFromGesture()
  if (audio.readyState < 2) {
    await waitForAudioReady(withStreamAuth(entry.url), { isLocal: entry.url.includes('/api/play/local') })
  }

  try {
    // 再次确认未停在结尾（部分浏览器 load 后仍保留旧时间）
    if (audio.ended || (time <= 0 && (audio.currentTime || 0) > 0.25)) {
      try { audio.currentTime = 0 } catch {}
      currentTime.value = 0
    }
    await audio.play()
  } catch (playErr) {
    if (playErr?.name === 'NotAllowedError') {
      throw new Error('浏览器拦截了自动播放，请再点一次播放')
    }
    if (isBenignPlayInterrupt(playErr)) return
    throw playErr
  }

  clearPlaybackError()
  endPlaybackBuffer()
  applyAudioOutput()
  updateActiveLyric(audio?.currentTime || currentTime.value || 0)
  if (visualizerEnabled.value) {
    await ensurePlaybackGraph()
    scheduleAudioAnalyserRefresh()
  }
}

function normalizeLocalCover(pictureBase64, pictureMime) {
  if (!pictureBase64) return ''
  const raw = String(pictureBase64)
  if (raw.startsWith('data:') || raw.startsWith('http') || raw.startsWith('/')) return raw
  return `data:${pictureMime || 'image/jpeg'};base64,${raw}`
}

function patchQueueItem(trackKey, updates) {
  const idx = playQueue.value.findIndex(q => q.key === trackKey)
  if (idx < 0) return
  playQueue.value[idx] = {
    ...playQueue.value[idx],
    item: { ...playQueue.value[idx].item, ...updates },
  }
}

function patchQueueItemsByPath(filePath, updates) {
  if (!filePath || !updates || !Object.keys(updates).length) return false
  let changed = false
  playQueue.value = playQueue.value.map((entry) => {
    const fp = getTrackFilePath(entry.item)
    if (!fp || !isSameTrackPath(fp, filePath)) return entry
    changed = true
    return {
      ...entry,
      item: cleanTrackItem({ ...entry.item, ...updates }),
    }
  })
  return changed
}

function buildPlayerUpdatesFromTagMeta(data, filePath) {
  const updates = {}
  if (data.title !== undefined) updates.name = data.title
  if (data.artist !== undefined) updates.singer = data.artist
  if (data.album !== undefined) updates.album = data.album

  let pic = ''
  const coverTouched = Boolean(
    data.pictureBase64 || data.pic || data.picUrl || data.hasPicture !== undefined,
  )
  if (coverTouched) bumpLibraryCoverVersion(filePath)
  if (data.pictureBase64 || data.pic) {
    pic = normalizeLocalCover(data.pictureBase64 || data.pic, data.pictureMime)
  } else if (data.picUrl) {
    pic = data.picUrl
  } else if (coverTouched && data.hasPicture !== false) {
    pic = localCoverUrl(filePath)
  }
  if (pic) {
    updates.picUrl = pic
    updates.img = pic
  } else if (data.hasPicture === false) {
    updates.picUrl = ''
    updates.img = ''
  }

  if (data.lyric !== undefined) updates.lyric = data.lyric || ''
  return updates
}

function resetLyricState() {
  lyricFetchToken++
  coverFetchToken++
  lyricLines.value = []
  activeLyricIdx.value = -1
  activeWordIdx.value = -1
  lyricTrackKey = ''
  lyricFetchingKey = ''
  coverNetworkTried.clear()
}

function bindLyricsToTrack(trackKey, lyric, ylyric = '') {
  lyricTrackKey = trackKey || ''
  lyricLines.value = (lyric || ylyric) ? parseLyricRich(lyric, ylyric) : []
  activeLyricIdx.value = -1
  activeWordIdx.value = -1
  const t = peekPlaybackTime()
  if (Number.isFinite(t) && lyricLines.value.length) updateActiveLyric(t)
}

function applyLyricStateFromTagMeta(data, { announce = false } = {}) {
  if (!currentPlaying.value) return
  const key = getTrackKey(currentPlaying.value, currentPlaying.value.source)
  if (data.lyric !== undefined) {
    const hasEmbedded = Boolean(String(data.lyric || '').trim() || String(data.ylyric || '').trim())
    if (hasEmbedded) {
      // 手动改过的歌词：仅当文件歌词不短于当前缓存时才覆盖，避免读盘截断/旧标签冲掉选用结果
      if (currentPlaying.value.lyricManual) {
        const curLen = String(currentPlaying.value.lyric || '').length
        const fileLen = String(data.lyric || data.ylyric || '').length
        if (fileLen + 40 < curLen) return false
      }
      bindLyricsToTrack(key, data.lyric, data.ylyric || '')
      if (audio && !audio.paused && lyricLines.value.some((line) => line.time > 0)) {
        updateActiveLyric(audio.currentTime)
      }
      if (announce) showPlayerNotice('歌词已同步到播放器', 2500)
      return true
    }
    // 文件无内嵌歌词时不要清空已显示的网络歌词
    return false
  }
  // hasLyrics === false：保留当前行，交由 fillLocalGapsFromNetwork / ensureLyricsForTrack 补网
  return false
}

function applyLocalMetaToPlaying(data, filePath, { announceLyric = false } = {}) {
  if (!data || !filePath) return
  const updates = buildPlayerUpdatesFromTagMeta(data, filePath)

  // 手动歌词：禁止用更短的文件标签覆盖队列/当前曲的完整歌词
  const playing = currentPlaying.value
  const playingPath = getTrackFilePath(playing)
  const samePlaying = playingPath && isSameTrackPath(playingPath, filePath)
  if (updates.lyric !== undefined) {
    const manual = Boolean(
      (samePlaying && playing?.lyricManual)
      || playQueue.value.some((e) => {
        const fp = getTrackFilePath(e.item)
        return fp && isSameTrackPath(fp, filePath) && e.item?.lyricManual
      }),
    )
    if (manual) {
      const cached = samePlaying
        ? String(playing?.lyric || '')
        : String(playQueue.value.find((e) => {
          const fp = getTrackFilePath(e.item)
          return fp && isSameTrackPath(fp, filePath)
        })?.item?.lyric || '')
      const fileLyric = String(updates.lyric || '')
      if (cached && fileLyric.length + 40 < cached.length) {
        delete updates.lyric
      } else {
        updates.lyricManual = true
      }
    }
  }

  const queueChanged = patchQueueItemsByPath(filePath, updates)

  if (!samePlaying) {
    if (queueChanged) saveQueueState()
    return
  }

  if (updates.picUrl !== undefined || updates.img !== undefined) {
    setCoverUrl(updates.picUrl || updates.img || '')
  }
  applyLyricStateFromTagMeta(data, { announce: announceLyric })

  if (Object.keys(updates).length) {
    const next = { ...currentPlaying.value, ...updates }
    if (currentPlaying.value?.lyricManual) next.lyricManual = true
    currentPlaying.value = cleanTrackItem(next)
  }
  saveQueueState()
}

/** 标签保存后刷新正在试听的本地文件信息 */
export async function refreshPlayingLocalMeta(filePath, meta) {
  if (!filePath) return
  localMetaFetchToken++
  if (meta) {
    applyLocalMetaToPlaying(meta, filePath, { announceLyric: true })
    return
  }
  const playingPath = getTrackFilePath(currentPlaying.value)
  if (!playingPath || !isSameTrackPath(playingPath, filePath)) return
  const token = localMetaFetchToken
  try {
    const res = await api.tag.read(filePath)
    if (token !== localMetaFetchToken) return
    if (res?.error) return
    applyLocalMetaToPlaying(res?.data || res, filePath, { announceLyric: true })
  } catch {}
}

async function fetchLocalMeta(item) {
  const filePath = getTrackFilePath(item)
  if (!filePath) return
  const token = ++localMetaFetchToken
  coverNetworkTried.delete(getTrackKey(item, item.source || 'local'))
  try {
    const res = await api.tag.read(filePath)
    if (token !== localMetaFetchToken) return
    const playingPath = getTrackFilePath(currentPlaying.value)
    if (!playingPath || !isSameTrackPath(playingPath, filePath)) return
    const meta = res?.data || res
    applyLocalMetaToPlaying(meta, filePath)
    await fillLocalGapsFromNetwork(filePath)
    autoMatchMissingOnPlay(meta, filePath)
  } catch {}
}

/* ===== 播放自动匹配：文件标签缺失时，播放时自动联网匹配并保存 ===== */

/** 记录已自动匹配过的本地文件，避免同一首歌反复触发 */
const autoMatchedOnPlay = new Set()

const AUTO_MATCH_ON_PLAY_KEY = 'player.autoMatchOnPlay'
/** 播放自动匹配设置项 key（Settings 页 / App 启动同步用） */
export const PLAYER_AUTO_MATCH_ON_PLAY_KEY = AUTO_MATCH_ON_PLAY_KEY
let autoMatchOnPlayEnabled = false

/** 设置开启/关闭播放自动匹配（Settings 页切换时调用） */
export function setAutoMatchOnPlay(enabled) {
  autoMatchOnPlayEnabled = Boolean(enabled)
  if (!enabled) autoMatchedOnPlay.clear()
}

/** 播放本地文件后调用：若开关打开且标签缺失，自动联网匹配并保存 */
async function autoMatchMissingOnPlay(meta, filePath) {
  if (!autoMatchOnPlayEnabled || !filePath) return
  if (autoMatchedOnPlay.has(filePath)) return
  if (!isMissingLocalTag(meta)) return

  autoMatchedOnPlay.add(filePath)
  const fileName = getTrackFilePath(currentPlaying.value)
    ? ((currentPlaying.value && currentPlaying.value.name) || filePath.split(/[\\/]/).pop())
    : filePath.split(/[\\/]/).pop()

  try {
    const res = await api.tag.matchBatch([{ filePath, fileName }])
    const item = (res.data || [])[0]
    if (!item?.ok || !item.meta) {
      showPlayerNotice('自动匹配未找到该曲信息', 4000)
      return
    }
    const meta2 = { ...item.meta }
    if (meta2.pic) meta2.pictureBase64 = meta2.pic
    const saved = await saveAutoMatchedMeta(filePath, meta2)
    if (saved && isSameTrackPath(getTrackFilePath(currentPlaying.value), filePath)) {
      refreshPlayingLocalMeta(filePath, {
        ...meta2,
        pictureBase64: meta2.pic || meta2.pictureBase64,
        hasPicture: Boolean(meta2.pic || meta2.pictureBase64 || meta2.picUrl),
        hasLyrics: Boolean(meta2.lyric),
      })
    }
    if (saved) {
      showPlayerNotice('已自动匹配并保存该曲标签', 5000)
    }
  } catch {
    // 自动匹配失败静默，不打扰播放
  }
}

/** 标签缺失判断：与标签编辑一致 —— 专辑 / 封面 / 歌词任一缺失 */
function isMissingLocalTag(meta) {
  if (!meta) return false
  const noAlbum = !String(meta.album || '').trim()
  const noCover = !meta.hasPicture
  const noLyric = !meta.hasLyrics
  return noAlbum || noCover || noLyric
}

/** 将匹配结果写入文件（写盘 + 刷新音乐库索引缓存） */
async function saveAutoMatchedMeta(filePath, meta) {
  try {
    const res = await api.tag.writeBatch([{ filePath, meta: buildAutoMatchWriteMeta(meta) }])
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase()
    const want = norm(filePath)
    const row = (res.data || []).find(r => norm(r.filePath) === want)
    return Boolean(row?.ok)
  } catch {
    return false
  }
}

function buildAutoMatchWriteMeta(meta) {
  return {
    title: meta.title,
    artist: meta.artist,
    albumArtist: meta.albumArtist,
    album: meta.album,
    year: meta.year,
    genre: meta.genre,
    comment: meta.comment,
    lyric: meta.lyric,
    pic: meta.pic || meta.pictureBase64 || undefined,
    picUrl: meta.picUrl || undefined,
  }
}

function hasFileCover(item) {
  const pic = String(item?.picUrl || item?.img || coverUrl.value || '')
  return pic.startsWith('data:') || pic.includes('/api/tag/cover')
}

function hasPlayableLyric(item) {
  return Boolean(String(item?.lyric || '').trim()) || lyricLines.value.length > 0
}

async function fillLocalGapsFromNetwork(filePath) {
  // 核心补全：与「在线音源」插件启停无关，即使无网络试听能力也要拉封面/歌词
  const playing = currentPlaying.value
  if (!playing || !filePath) return
  if (!isSameTrackPath(getTrackFilePath(playing), filePath)) return

  if (!hasFileCover(playing)) {
    await fetchCover(playing, playing.source)
  }
  const after = currentPlaying.value
  if (!after || !isSameTrackPath(getTrackFilePath(after), filePath)) return
  if (!hasPlayableLyric(after)) {
    await fetchLyric(after, after.source)
  }
}

/** 内嵌封面加载失败时，按网络试听逻辑补封面 */
export function tryFillCoverFromNetwork() {
  const item = currentPlaying.value
  if (!item) return false
  const key = getTrackKey(item, item.source)
  if (coverNetworkTried.has(key)) return false
  const src = String(coverUrl.value || '')
  const fileCoverFailed = src.includes('/api/tag/cover') || src.startsWith('data:')
  if (!isLocalTrack(item, item.source) && !fileCoverFailed) return false
  if (!fileCoverFailed && src) return false
  coverNetworkTried.add(key)
  fetchCover(item, item.source, { force: true })
  return true
}

function beginPlaybackBuffer() {
  const was = isBuffering.value
  isBuffering.value = true
  isPaused.value = false
  if (!was) {
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
  }
  // 原生缓冲告急时，若后台预取已超前，立刻切到已下载数据
  try { playbackAhead?.forcePromote?.() } catch {}
}

function endPlaybackBuffer() {
  const was = isBuffering.value
  isBuffering.value = false
  if (was) {
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
  }
}

function clearPlaybackError() {
  if (playerError.value) playerError.value = ''
}

function cancelPlaybackIntent() {
  playIntentToken++
  clearPlaybackKickWatch()
  clearMidStallWatch()
  stopPlaybackAhead()
  endPlaybackBuffer()
  bufferedEnd.value = 0
  isPaused.value = true
  loadingPlay.value = null
  if (audio) {
    try { audio.pause() } catch {}
    try { audio.muted = true } catch {}
  }
  silenceCachedAudioElements({ hardStop: false })
  // 取消意图时清掉宿主里所有非当前实例，避免刷新/HMR/切歌竞态残留双声
  silenceOrphanHostAudioElements({ exceptEl: audio })
}

/** 切歌瞬间先掐断当前出声，再做 stash / 新链，降低双声窗口 */
function muteCurrentAudioForSwitch() {
  if (!audio) return
  // 已 ended：不必再 pause，减少黑屏下多余 pause 事件与会话打断
  if (audio.ended) {
    try { audio.muted = true } catch {}
    return
  }
  try { audio.pause() } catch {}
  try { audio.muted = true } catch {}
}

function invalidatePlaybackGraph() {
  analyserBoundSrc = ''
  audioGraphReady = false
}

function isMainAudioTapped() {
  return Boolean(mainMediaSource && mainAudioTapElement === audio)
}

function applyMainOutputGain() {
  if (!mainOutputGain) return
  const level = Math.min(1, Math.max(0, volume.value))
  const effective = isMuted.value || level <= 0.001 ? 0 : level
  mainOutputGain.gain.value = effective
}

/**
 * 拆掉 MediaElementSource / Analyser / Gain。
 * @param {{ closeContext?: boolean }} [opts] closeContext=true 时彻底 close AudioContext
 * （无线 CarPlay：残留 AudioContext 会干扰系统音频调度导致断续）
 */
function teardownPlaybackGraph({ closeContext = false } = {}) {
  playbackGraphToken++
  analyserBoundSrc = ''
  audioGraphReady = false
  if (analyser) {
    try { analyser.disconnect() } catch {}
    analyser = null
  }
  if (mainMediaSource) {
    try { mainMediaSource.disconnect() } catch {}
    mainMediaSource = null
    mainAudioTapElement = null
  }
  if (mainOutputGain) {
    try { mainOutputGain.disconnect() } catch {}
    mainOutputGain = null
  }
  if (closeContext) {
    shutdownAudioContext()
  }
}

/** 彻底关闭 Web Audio，消除 CarPlay「幽灵」音频节点 */
function shutdownAudioContext() {
  const ctx = audioCtx
  audioCtx = null
  mainOutputGain = null
  analyser = null
  mainMediaSource = null
  mainAudioTapElement = null
  audioGraphReady = false
  analyserBoundSrc = ''
  if (!ctx) return
  try {
    if (typeof ctx.suspend === 'function' && ctx.state === 'running') {
      ctx.suspend().catch(() => {})
    }
  } catch {}
  try {
    if (typeof ctx.close === 'function' && ctx.state !== 'closed') {
      ctx.close().catch(() => {})
    }
  } catch {}
}

function shouldAvoidWebAudio() {
  // 频谱关闭 / 后台临时改原生：不创建 AudioContext
  if (backgroundNativeOverride || !visualizerEnabled.value) return true
  // 手机端整机禁用 Web Audio 直通（含频谱），避免无线 CarPlay 幽灵节点
  // 桌面端即使用「弱网自动转码」也继续挂频谱
  if (isMobileAudioClient()) return true
  return false
}

function recreateMainAudioElement() {
  // 重建元素时先拆图；AudioContext 由 restoreNativeAudioOutput 统一 close
  destroyRadioHls()
  teardownPlaybackGraph({ closeContext: false })
  const old = audio
  audio = createAudioElement()
  // 新 <audio> 需重新走手势解锁；旧元素上的自动播放权限不能继承
  htmlMediaUnlocked = false
  if (old) {
    hardStopAudioElement(old, { clearSrc: true })
    try { old.remove() } catch {}
  }
  silenceOrphanHostAudioElements({ exceptEl: audio })
}

const DEFAULT_PLAY_QUALITY = PLAY_QUALITY_ORIGINAL
export const PLAYER_PLAY_QUALITY_KEY = 'player.playQuality'
/** @deprecated 已合并为单一试听音质，保留键名仅兼容旧设置读取 */
export const PLAYER_PLAY_QUALITY_WIFI_KEY = 'player.playQualityWifi'
/** @deprecated 已合并为单一试听音质 */
export const PLAYER_PLAY_QUALITY_MOBILE_KEY = 'player.playQualityMobile'
export { PLAY_QUALITY_ORIGINAL }

/** 试听可选：原格式 / FLAC / MP3 320K / MP3 128K（不再提供母带、杜比等档） */
export const LISTEN_QUALITY_VALUES = [PLAY_QUALITY_ORIGINAL, 'flac', '320k', '128k']
export const PLAY_QUALITY_OPTIONS = [
  { value: PLAY_QUALITY_ORIGINAL, label: '原格式' },
  { value: 'flac', label: 'FLAC' },
  { value: '320k', label: 'MP3 320K' },
  { value: '128k', label: 'MP3 128K' },
]

/** @deprecated 兼容旧引用，等同 PLAY_QUALITY_OPTIONS */
export const LISTEN_QUALITY_OPTIONS = PLAY_QUALITY_OPTIONS

/** 全局试听音质（不再按 WiFi / 流量分档） */
export const playQuality = ref(DEFAULT_PLAY_QUALITY)
/** 跨平台同音质补源（默认开） */
export const crossPlatformSupplement = ref(true)
/** >0 时静默换平台/音源（推荐歌单取歌等），前台只显示「取歌中」类提示 */
let quietPlayDepth = 0

function noticeUnlessQuiet(text, ms = 10000) {
  if (quietPlayDepth > 0) return
  showPlayerNotice(text, ms)
}

export function normalizePlayQuality(raw) {
  const q = String(raw || '').trim()
  if (q === PLAY_QUALITY_ORIGINAL || q === '原音质' || q === '原格式' || q === 'source') {
    return PLAY_QUALITY_ORIGINAL
  }
  return QUALITY_ORDER.includes(q) ? q : DEFAULT_PLAY_QUALITY
}

/** 试听下拉仅四档；旧的母带/Hi-Res/杜比等映射为原格式 */
export function normalizeListenQuality(raw) {
  const q = normalizePlayQuality(raw)
  if (LISTEN_QUALITY_VALUES.includes(q)) return q
  if (['flac24bit', 'hires', 'master', 'atmos', 'atmos_plus'].includes(q)) {
    return PLAY_QUALITY_ORIGINAL
  }
  return DEFAULT_PLAY_QUALITY
}

/** 从设置映射解析单一试听音质（兼容旧 WiFi/流量分键） */
function resolvePlayQualityFromSettingsMap(s = {}) {
  const primary = s[PLAYER_PLAY_QUALITY_KEY]
  if (primary != null && String(primary).trim() !== '') {
    return normalizeListenQuality(primary)
  }
  const wifi = s[PLAYER_PLAY_QUALITY_WIFI_KEY]
  if (wifi != null && String(wifi).trim() !== '') {
    return normalizeListenQuality(wifi)
  }
  const mobile = s[PLAYER_PLAY_QUALITY_MOBILE_KEY]
  if (mobile != null && String(mobile).trim() !== '') {
    return normalizeListenQuality(mobile)
  }
  return DEFAULT_PLAY_QUALITY
}

export function getPlayQuality() {
  return normalizeListenQuality(playQuality.value)
}

export async function setPlayQuality(q) {
  playQuality.value = normalizeListenQuality(q)
  try {
    await api.settings.update({ [PLAYER_PLAY_QUALITY_KEY]: playQuality.value })
  } catch {}
  return playQuality.value
}

function listTrackQualities(item) {
  const raw = item?.types || item?.qualitys
  if (!Array.isArray(raw) || !raw.length) return []
  return [...new Set(raw.map((t) => (typeof t === 'string' ? t : t?.type)).filter(Boolean).map(String))]
}

/** 原音质：取曲目声明的最高可用档；无声明时从最高档起试 */
export function resolveOriginalTrackQuality(item) {
  const available = listTrackQualities(item)
  if (!available.length) return QUALITY_ORDER[0]
  for (const q of QUALITY_ORDER) {
    if (available.includes(q)) return q
  }
  return available[0]
}

/** 按偏好在曲目可用音质中选一档：优先精确，其次更低，再次更高 */
export function resolveTrackPlayQuality(item, preferred = getPlayQuality()) {
  const pref = normalizeListenQuality(preferred)
  if (pref === PLAY_QUALITY_ORIGINAL) return resolveOriginalTrackQuality(item)
  const available = listTrackQualities(item)
  if (!available.length) return pref
  if (available.includes(pref)) return pref
  const prefIdx = QUALITY_ORDER.indexOf(pref)
  if (prefIdx >= 0) {
    for (let i = prefIdx + 1; i < QUALITY_ORDER.length; i++) {
      if (available.includes(QUALITY_ORDER[i])) return QUALITY_ORDER[i]
    }
    for (let i = prefIdx - 1; i >= 0; i--) {
      if (available.includes(QUALITY_ORDER[i])) return QUALITY_ORDER[i]
    }
  }
  for (const q of QUALITY_ORDER) {
    if (available.includes(q)) return q
  }
  return available[0]
}

export function playQualityLabel(q = getPlayQuality(), types) {
  if (normalizeListenQuality(q) === PLAY_QUALITY_ORIGINAL) return '原格式'
  if (q === 'flac') return 'FLAC'
  if (q === '320k') return 'MP3 320K'
  if (q === '128k') return 'MP3 128K'
  return getQualityLabel(q, types)
}

function stopPlaybackGraph() {
  teardownPlaybackGraph({ closeContext: true })
  recreateMainAudioElement()
}

function bindAudioElementEvents(el) {
  el.addEventListener('playing', () => {
    if (audio !== el) return
    // 手势解锁静音片：绝不能改 isPaused / MediaSession，否则刷新后切页会误开播
    if (isSilentUnlockPlayback(el)) return
    if (dlnaCastingUdn.value) {
      try { el.pause() } catch {}
      try { el.muted = true } catch {}
      return
    }
    if ((el.currentTime || 0) > 0.02) {
      clearPlaybackKickWatch()
      endPlaybackBuffer()
      if (visualizerEnabled.value && !backgroundNativeOverride) scheduleAudioAnalyserRefresh()
    } else {
      // 假 playing（仍停在 0）：继续缓冲，等 timeupdate 再挂频谱
      beginPlaybackBuffer()
    }
    clearPlaybackError()
    isPaused.value = false
    allowMediaSessionAfterUserPlay()
    // 续播时接上媒体时钟（累计秒数保留）
    playStatLastMediaTime = Number(el.currentTime) || 0
    noteMidStallProgress(el.currentTime)
    armMidStallWatch({ resetClock: true })
    updateMediaSession()
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
  })
  el.addEventListener('progress', () => {
    if (audio !== el) return
    if (isSilentUnlockPlayback(el)) return
    syncBufferedFromAudio()
  })
  el.addEventListener('timeupdate', () => {
    if (audio !== el) return
    if (isSilentUnlockPlayback(el)) return
    tickPlayStatSession()
    // 拖动 / 跳转未落地前勿用旧 currentTime 盖掉预览进度（iOS FLAC 可卡数秒）
    if (uiScrubbing || seekInProgress) return
    if (dlnaCastingUdn.value) return
    if (!audio.paused && isPaused.value) isPaused.value = false
    currentTime.value = audio.currentTime
    noteMidStallProgress(audio.currentTime)
    syncBufferedFromAudio()
    // CarPlay / 弱网：勿在 timeupdate 里高频推 Media Session（IPC 过载会卡音）
    // 进度由 setPositionState 的 playbackRate 让系统自行推算，仅在 play/pause/seek/切歌时同步
    if (smoothStreamEnabled.value) {
      const now = Date.now()
      if (now - lastLyricTickAt >= 220) {
        lastLyricTickAt = now
        updateActiveLyric(audio.currentTime)
      }
    } else {
      updateActiveLyric(audio.currentTime)
    }
    syncDurationFromAudio()
    if ((audio.currentTime || 0) > 0.05 && !audio.paused) {
      clearPlaybackKickWatch()
      endPlaybackBuffer()
      if (visualizerEnabled.value && !backgroundNativeOverride && !audioGraphReady) {
        scheduleAudioAnalyserRefresh()
      }
    }
    const now = Date.now()
    if (now - lastSessionSave > 5000) {
      lastSessionSave = now
      saveQueueState()
    }
    if (getPodcastEpisodeId(currentPlaying.value) && now - lastPodcastProgressSaveAt > 5000) {
      flushPodcastProgress()
    }
    maybePrefetchNextPlayUrl()
    maybeAdvanceNearEnd()
  })
  el.addEventListener('loadedmetadata', () => {
    if (audio !== el) return
    syncDurationFromAudio()
    syncBufferedFromAudio()
    maybeWarnPreviewClip(currentPlaying.value, currentPlaying.value?.source)
  })
  el.addEventListener('durationchange', () => {
    if (audio !== el) return
    syncDurationFromAudio()
    syncBufferedFromAudio()
    maybeWarnPreviewClip(currentPlaying.value, currentPlaying.value?.source)
  })
  el.addEventListener('canplay', () => {
    if (audio !== el) return
    syncDurationFromAudio()
    syncBufferedFromAudio()
    maybeWarnPreviewClip(currentPlaying.value, currentPlaying.value?.source)
  })
  el.addEventListener('canplaythrough', () => {
    if (audio !== el) return
    syncBufferedFromAudio()
  })
  el.addEventListener('waiting', () => {
    if (audio !== el || isPaused.value || dlnaCastingUdn.value) return
    beginPlaybackBuffer()
    armMidStallWatch()
  })
  el.addEventListener('stalled', () => {
    if (audio !== el || isPaused.value || dlnaCastingUdn.value) return
    beginPlaybackBuffer()
    armMidStallWatch()
  })
  el.addEventListener('pause', () => {
    if (audio !== el) return
    if (isSilentUnlockPlayback(el)) return
    clearPlayStatTick()
    if (getPodcastEpisodeId(currentPlaying.value)) flushPodcastProgress()
    // 投屏中本机 pause 是预期行为，勿把「电视在播」的 UI 打成暂停，也勿干扰投屏进度钟
    if (dlnaCastingUdn.value) {
      endPlaybackBuffer()
      return
    }
    if (isPaused.value) {
      endPlaybackBuffer()
      clearMidStallWatch()
      syncMediaSessionPlaybackState()
      return
    }
    // 切歌 / Seek / 重建原生输出 / 开播缓冲中的 pause：忽略
    // Edge 常在 loadingPlay 已清空后仍补发延迟 pause，若此时当作用户暂停会卡在 00:00
    if (
      suppressAudioFocusPause > 0
      || seekInProgress
      || loadingPlay.value
      || endedHandling
      || isBuffering.value
      || isLikelyBufferUnderrunPause(el)
    ) {
      // 缓冲/弱网断流假暂停：勿标成用户暂停，稍后自动续播
      if (!seekInProgress && suppressAudioFocusPause <= 0) {
        beginPlaybackBuffer()
        scheduleBufferPauseAutoResume()
        armMidStallWatch()
      }
      return
    }
    // 微信语音 / 来电 / 其它 App 抢焦点：彻底让出，结束后后台自动续播（不必回到页面）
    if (isMobileAudioClient() || isTouchMobileDevice() || isBackgroundPlayActive()) {
      markFocusInterrupted()
    } else {
      isPaused.value = true
      endPlaybackBuffer()
      clearMidStallWatch()
      syncMediaSessionPlaybackState()
      syncMediaSessionPosition()
    }
  })
  el.addEventListener('ended', () => {
    if (audio !== el || dlnaCastingUdn.value) return
    // 静音解锁片结束绝不能切歌 / 重播
    if (isSilentUnlockPlayback(el)) return
    // 假 ended / 拖动后 Range 落点失败处理
    try {
      const endedTrackKey = getTrackKey(currentPlaying.value, currentPlayPlatform.value || 'local')
      const t = Number(el.currentTime) || 0
      const extent = resolveMediaExtentSec(el)
      const meta = resolveTrackDurationSec(currentPlaying.value)
      const matchingDuration = verifiedAudioDuration.trackKey === endedTrackKey
        ? verifiedAudioDuration
        : null
      const verifiedDuration = Math.max(
        Number(matchingDuration?.seconds) || 0,
        Number(matchingDuration?.sourceSeconds) || 0,
      )
      const browserDur = Number(el.duration)
      const browserOk = Number.isFinite(browserDur) && browserDur > 0 && browserDur < 86400
      const bufEnd = readBufferedEndSec(el)
      // 只信 buffered 是否真有更长尾巴；seekable 常比 duration 虚高几秒，不能拿来假续播
      const atBrowserEof = browserOk && t >= browserDur - 0.5
      const bufferSaysMore = bufEnd > (browserOk ? browserDur : t) + 1.25
      const looksPreview = Boolean(meta > 0 && detectPreviewClip(Math.max(t, browserOk ? browserDur : 0), meta))
      const recentSeekMs = lastUserSeekAt ? Date.now() - lastUserSeekAt : 1e12
      const seekTarget = Number(lastUserSeekTarget) || 0

      if (recentSeekMs < 120000) {
        logPlayerIssue('warn', 'track ended shortly after seeking', {
          event: 'track.ended.after-seek',
          seekTargetSec: seekTarget,
          currentTimeSec: t,
          browserDurationSec: browserOk ? browserDur : 0,
          verifiedDurationSec: verifiedDuration,
          trackDurationSec: meta,
          mediaExtentSec: extent,
          source: currentPlayPlatform.value,
        })
      }

      // 手机拖动到中后段，Range 失败时 Safari 会直接跳到 EOF 并 ended；
      // 若此时按「假 ended」在贴尾再 seek，会出现「时间仍在末尾、却突然播出中间一段」。
      const seekCollapsedToEof = recentSeekMs < 30000
        && browserOk
        && seekTarget > 1.5
        && seekTarget < browserDur - 2.5
        && t >= browserDur - 1.25
        && Math.abs(t - seekTarget) > 2
      if (
        seekCollapsedToEof
        && !endedHandling
        && !loadingPlay.value
        && falseEndedRecoverCount < 2
      ) {
        falseEndedRecoverCount += 1
        logPlayerIssue('warn', 'seek collapsed to EOF; recovering to target', {
          event: 'track.ended.seek-missed-target',
          seekTargetSec: seekTarget,
          currentTimeSec: t,
          browserDurationSec: browserDur,
          mediaExtentSec: extent,
          source: currentPlayPlatform.value,
        })
        void recoverSeekPlayback(seekTarget, ++seekRecoverToken)
        return
      }

      if (atBrowserEof && matchingDuration && matchingDuration.seconds > browserDur + 0.35) {
        matchingDuration.seconds = browserDur
        duration.value = browserDur
      }

      // 最近刚拖过进度：禁止贴尾假续播（避免时间不跳却播出错段）
      if (recentSeekMs < 30000) {
        // fall through → onTrackEnded（若上面已判定 seek 塌缩会先 recover）
      } else if (
        !looksPreview
        && !atBrowserEof
        && Math.max(verifiedDuration, bufEnd, meta) > t + 1.25
        && !endedHandling
        && !loadingPlay.value
        && falseEndedRecoverCount < 2
      ) {
        falseEndedRecoverCount += 1
        const resumeAt = Math.max(0, t - 0.05)
        duration.value = Math.max(Number(duration.value) || 0, verifiedDuration, bufEnd, meta, t + 2)
        suppressAudioFocusPause += 1
        try {
          el.currentTime = resumeAt
          const p = el.play()
          if (p && typeof p.then === 'function') {
            p.then(() => {
              isPaused.value = false
              endPlaybackBuffer()
            }).catch(() => {})
          } else {
            isPaused.value = false
          }
          return
        } catch {
          // 续播失败再走正常切歌
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
      } else if (
        !looksPreview
        && atBrowserEof
        && bufferSaysMore
        && recentSeekMs >= 30000
        && !endedHandling
        && !loadingPlay.value
        && falseEndedRecoverCount < 2
      ) {
        falseEndedRecoverCount += 1
        const resumeAt = Math.max(0, t - 0.05)
        const raised = Math.max(bufEnd, t + 2)
        if (matchingDuration) matchingDuration.seconds = Math.max(matchingDuration.seconds, raised)
        duration.value = Math.max(Number(duration.value) || 0, raised)
        suppressAudioFocusPause += 1
        try {
          el.currentTime = resumeAt
          const p = el.play()
          if (p && typeof p.then === 'function') {
            p.then(() => {
              isPaused.value = false
              endPlaybackBuffer()
            }).catch(() => {})
          } else {
            isPaused.value = false
          }
          return
        } catch {
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
      }
    } catch {}
    if (getPodcastEpisodeId(currentPlaying.value)) flushPodcastProgress({ completed: true })
    onTrackEnded()
  })
  el.addEventListener('error', () => {
    if (audio !== el) return
    if (isSilentUnlockPlayback(el)) return
    endPlaybackBuffer()
    // 跳进度中的失败交给 seek 恢复逻辑，避免立刻弹「链接失效」并卡死
    if (seekInProgress) return
    const raw = getAudioElementError(el) || '音频加载失败，请尝试其他歌曲'
    playerError.value = formatPlayClientError(new Error(raw)) || raw
    loadingPlay.value = null
    logPlayerIssue('error', raw, { event: 'audio.error' })
    if (dlnaCastingUdn.value) return
    // 电台：单台也要走重连；多台才可能切下一台（勿直接当歌曲跳曲）
    if ((isLiveRadioPlaying() || queueSource.value === 'radio') && !mediaErrorAutoSkipInFlight) {
      scheduleMediaErrorAutoSkip(raw)
      return
    }
    // 弱网/流量中途断流：自动跳下一首，避免整列表卡在暂停
    if (playQueue.value.length > 1 && !mediaErrorAutoSkipInFlight) {
      scheduleMediaErrorAutoSkip(raw)
      return
    }
    isPaused.value = true
  })
}

function createAudioElement() {
  const el = document.createElement('audio')
  el.setAttribute('playsinline', '')
  el.setAttribute('webkit-playsinline', '')
  el.setAttribute('x-webkit-airplay', 'allow')
  el.playsInline = true
  el.preload = 'auto'
  // 挂到 DOM：部分 Android PWA 对纯 JS Audio() 后台会被系统杀掉
  try {
    let host = document.getElementById('lemon-audio-host')
    if (!host) {
      host = document.createElement('div')
      host.id = 'lemon-audio-host'
      host.setAttribute('aria-hidden', 'true')
      host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;z-index:-1'
      ;(document.body || document.documentElement).appendChild(host)
    }
    host.appendChild(el)
  } catch {}
  bindAudioElementEvents(el)
  return el
}

function createAnalyserNode() {
  if (!audioCtx) return null
  const node = audioCtx.createAnalyser()
  node.fftSize = 512
  node.smoothingTimeConstant = 0.72
  node.minDecibels = -90
  node.maxDecibels = -8
  return node
}

async function ensureAudioContextRunning() {
  if (shouldAvoidWebAudio()) return false
  try {
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return false
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AC()
      mainOutputGain = null
    }
    if (audioCtx.state === 'suspended') await audioCtx.resume()
    return audioCtx.state === 'running'
  } catch {
    return false
  }
}

async function restoreNativeAudioOutput({ releaseContext = true } = {}) {
  const wasTapped = isMainAudioTapped()
  if (!audio || (!wasTapped && !audioCtx)) {
    if (releaseContext) shutdownAudioContext()
    return
  }
  const src = audio?.src || ''
  const time = audio?.currentTime || 0
  const wasPlaying = Boolean(audio && !audio.paused && !isPaused.value)
  const keepSrc = Boolean(src && hasMediaSrc)
  suppressAudioFocusPause += 1
  try {
    if (wasTapped) {
      recreateMainAudioElement()
    } else {
      teardownPlaybackGraph({ closeContext: false })
    }
    if (releaseContext) shutdownAudioContext()
    if (!keepSrc || !audio) {
      applyAudioOutput()
      return
    }
    const bindUrl = (isHlsPlayUrl(src) || isHlsPlayUrl(activeMediaBindUrl))
      ? (activeMediaBindUrl || src)
      : src
    applyAudioCrossOrigin(audio, bindUrl)
    await bindAudioMediaSource(audio, bindUrl, { preferHls: isHlsPlayUrl(bindUrl) })
    try {
      await waitForAudioReady(bindUrl, { isLocal: bindUrl.includes('/api/play/local') })
      if (time > 0 && !isHlsPlayUrl(bindUrl)) {
        audio.currentTime = time
        currentTime.value = time
      }
    } catch {}
    applyAudioOutput()
    if (wasPlaying && !dlnaCastingUdn.value) {
      try { await audio.play() } catch {}
    }
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

/**
 * 当前 <audio> 曾绑定 MediaElementSource，但节点引用已丢：必须换新元素才能再挂频谱。
 * 返回是否成功换到可绑定的新元素。
 */
async function replaceBurnedAudioElementIfNeeded() {
  if (!audio || !isMediaElementBound(audio)) return true
  if (mainMediaSource && mainAudioTapElement === audio) return true

  const src = audio.src || ''
  const time = audio.currentTime || 0
  const wasPlaying = Boolean(!audio.paused && !isPaused.value)
  const keepSrc = Boolean((src || activeMediaBindUrl) && hasMediaSrc)
  suppressAudioFocusPause += 1
  try {
    recreateMainAudioElement()
    shutdownAudioContext()
    if (!keepSrc || !audio) return false
    const bindUrl = (isHlsPlayUrl(src) || isHlsPlayUrl(activeMediaBindUrl))
      ? (activeMediaBindUrl || src)
      : src
    applyAudioCrossOrigin(audio, bindUrl)
    await bindAudioMediaSource(audio, bindUrl, { preferHls: isHlsPlayUrl(bindUrl) })
    hasMediaSrc = true
    try {
      await waitForAudioReady(bindUrl, { isLocal: bindUrl.includes('/api/play/local') })
      if (time > 0.05 && !isHlsPlayUrl(bindUrl)) {
        audio.currentTime = time
        currentTime.value = time
      }
    } catch {}
    applyAudioOutput()
    if (wasPlaying && !dlnaCastingUdn.value) {
      try { await audio.play() } catch {}
    }
    return true
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

/** 主音频 Web Audio 直通：播放与频谱共用同一时钟，同步最佳 */
async function ensurePlaybackGraph() {
  // 关闭频谱 / 流畅模式 / 后台原生：禁止再挂 MediaElementSource，并释放 Context
  if (shouldAvoidWebAudio()) {
    if (isMainAudioTapped() || audioCtx) {
      await restoreNativeAudioOutput({ releaseContext: true })
    }
    return null
  }
  if (!audio || !hasPlayableAudioSrc() || audio.paused || isPaused.value) return null
  if (audio.readyState < 2) return null
  // 进度未动时挂图容易把本地流卡成「暂停键 + 00:00」假播放
  if ((audio.currentTime || 0) < 0.02 && isBuffering.value) return null
  // 外链 CDN 直连无 CORS：挂 MediaElementSource 会把声音路由进 WebAudio 后静音（听感约 1 秒就停）
  if (isDirectCdnUrl(audio.src || '')) return null
  // 开播头几秒先走原生输出，避免中途 attach 造成顿挫
  if ((audio.currentTime || 0) < 1.2 && !isLiveRadioPlaying()) return null

  const token = playbackGraphToken
  const src = audio.src || ''

  try {
    if (!(await ensureAudioContextRunning()) || !audioCtx) return null
    if (token !== playbackGraphToken) return null

    // 已就绪：仍要确保 Context 在跑，且频谱开启时 analyser 已接入（避免早先无 analyser 的直通图卡住）
    if (audioGraphReady && isMainAudioTapped() && analyserBoundSrc === src) {
      applyMainOutputGain()
      if (visualizerEnabled.value && analyser) return analyser
      if (!visualizerEnabled.value) return null
      // visualizer 开着但 analyser 丢失 → 下落重建连接
    }

    if (isMainAudioTapped() && mainAudioTapElement !== audio) {
      teardownPlaybackGraph({ closeContext: false })
    }

    if (!mainMediaSource || mainAudioTapElement !== audio) {
      if (isMediaElementBound(audio) && !(mainMediaSource && mainAudioTapElement === audio)) {
        const ok = await replaceBurnedAudioElementIfNeeded()
        if (!ok || token !== playbackGraphToken) return null
        if (!(await ensureAudioContextRunning()) || !audioCtx) return null
      }
      try {
        mainMediaSource = audioCtx.createMediaElementSource(audio)
        mainAudioTapElement = audio
        markMediaElementBound(audio)
      } catch {
        if (mainMediaSource && mainAudioTapElement === audio) {
          markMediaElementBound(audio)
        } else {
          // 元素已被绑定但引用丢失：换新元素重试一次
          const ok = await replaceBurnedAudioElementIfNeeded()
          if (!ok || token !== playbackGraphToken) return null
          if (!(await ensureAudioContextRunning()) || !audioCtx) return null
          try {
            mainMediaSource = audioCtx.createMediaElementSource(audio)
            mainAudioTapElement = audio
            markMediaElementBound(audio)
          } catch {
            return null
          }
        }
      }
    }

    if (!mainOutputGain) {
      mainOutputGain = audioCtx.createGain()
      mainOutputGain.connect(audioCtx.destination)
    }
    applyMainOutputGain()

    try { mainMediaSource.disconnect() } catch {}

    if (visualizerEnabled.value) {
      if (!analyser) analyser = createAnalyserNode()
      if (!analyser) return null
      mainMediaSource.connect(analyser)
      analyser.connect(mainOutputGain)
    } else {
      if (analyser) {
        try { analyser.disconnect() } catch {}
        analyser = null
      }
      mainMediaSource.connect(mainOutputGain)
    }

    if (token !== playbackGraphToken) return null
    audioGraphReady = true
    analyserBoundSrc = src
    applyAudioOutput()
    return visualizerEnabled.value ? analyser : null
  } catch {
    // close Context 会使当前元素上的 MediaElementSource 失效，必须换新 <audio>
    try {
      await replaceBurnedAudioElementIfNeeded()
    } catch {
      teardownPlaybackGraph({ closeContext: true })
    }
    return null
  }
}

async function resumeAudioPlayback() {
  if (dlnaCastingUdn.value) {
    pauseLocalPlayback()
    return
  }
  if (!shouldAvoidWebAudio()) {
    try {
      if (audioCtx?.state === 'suspended') await audioCtx.resume()
    } catch {}
  }
  // 来电/抢焦点打断后：isPaused 已被标 true，仍要尝试续播
  if (pendingFocusResume && audio && hasMediaSrc) {
    await tryResumeAfterFocusInterrupt({ reason: 'window-focus' })
    if (!pendingFocusResume) return
  }
  if (!audio || isPaused.value || !hasMediaSrc) return
  if (isBackgroundPlayActive() && !audio.paused) {
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
    return
  }
  if (audio.paused) {
    try { await audio.play() } catch {}
  }
  if (!shouldAvoidWebAudio()) await ensurePlaybackGraph()
  syncMediaSessionPlaybackState()
  if (isBackgroundPlayActive()) syncMediaSessionPosition()
}

/** 在用户手势同步调用栈内解锁 AudioContext（仅频谱直通模式需要） */
/** 手机端 HTMLAudio 是否已在用户手势里解锁（WebAudio 在手机上被禁用） */
let htmlMediaUnlocked = false
let htmlMediaUnlockBound = false
/** 极短静音 WAV，用于在 pointerdown 内解锁同一 <audio> 元素 */
const SILENT_WAV_DATA_URI = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'

function markHtmlMediaUnlocked() {
  htmlMediaUnlocked = true
}

function isSilentUnlockSrc(src) {
  const s = String(src || '')
  return !s || /^data:audio\/wav/i.test(s)
}

/** 手势解锁用的静音 WAV，不能当成真实曲目（否则 playing/ended 会误开播） */
function isSilentUnlockPlayback(el = audio) {
  if (!el) return false
  return isSilentUnlockSrc(el.currentSrc || el.src || '')
}

function unlockHtmlMediaFromGesture() {
  if (!audio) initPlayer()
  if (!audio) return
  // 应在播却 paused（缓冲卡住 / 假暂停）：用手势内 play 巩固权限，勿打断用户主动暂停
  if (htmlMediaUnlocked) {
    if (
      hasMediaSrc
      && audio.paused
      && !isPaused.value
      && !dlnaCastingUdn.value
    ) {
      try {
        const p = audio.play()
        if (p && typeof p.then === 'function') p.catch(() => {})
      } catch {}
    }
    return
  }
  try {
    const unlockEl = audio
    const intentAtUnlock = playIntentToken
    const prevSrc = stripStreamAuth(unlockEl.src || '')
    const hadRealSrc = Boolean(hasMediaSrc && prevSrc && !isSilentUnlockSrc(prevSrc))
    if (hadRealSrc) {
      // 暂停态 / 投屏：只记解锁，勿把旧曲又 play 出来（刷新后点新歌会先进手势解锁）
      if (isPaused.value || dlnaCastingUdn.value) {
        markHtmlMediaUnlocked()
        return
      }
      // 已有曲目且应在播：用手势内 play 解锁该元素
      const p = unlockEl.play()
      if (p && typeof p.then === 'function') {
        p.then(() => { markHtmlMediaUnlocked() }).catch(() => {})
      } else {
        markHtmlMediaUnlocked()
      }
      return
    }
    // 已在切歌/取链：不要再灌静音 WAV，否则异步 finish 会清掉真实 src → 局域网手机一直缓冲
    if (hasMediaSrc || loadingPlay.value) {
      markHtmlMediaUnlocked()
      return
    }
    // 刷新后会话恢复为暂停、尚无媒体：切页点击只需记解锁，勿播静音 WAV
    // （否则 playing 会把 isPaused 打成 false，ended 再触发 onTrackEnded 把旧曲自动开播）
    if (isPaused.value || dlnaCastingUdn.value) {
      markHtmlMediaUnlocked()
      return
    }
    unlockEl.src = SILENT_WAV_DATA_URI
    try { unlockEl.load() } catch {}
    const p = unlockEl.play()
    const finishUnlock = () => {
      markHtmlMediaUnlocked()
      // 切歌 / 换元素 / 已挂真实媒体后，禁止 removeAttribute('src')
      if (audio !== unlockEl) return
      if (playIntentToken !== intentAtUnlock) return
      if (hasMediaSrc || loadingPlay.value) return
      const cur = String(unlockEl.src || '')
      if (!isSilentUnlockSrc(cur) && cur !== SILENT_WAV_DATA_URI) return
      try {
        unlockEl.pause()
        unlockEl.removeAttribute('src')
        unlockEl.load()
      } catch {}
      hasMediaSrc = false
    }
    if (p && typeof p.then === 'function') {
      p.then(finishUnlock).catch(finishUnlock)
    } else {
      finishUnlock()
    }
  } catch {}
}

function bindHtmlMediaUnlockGestures() {
  if (htmlMediaUnlockBound || typeof document === 'undefined') return
  htmlMediaUnlockBound = true
  const onGesture = () => {
    unlockAudioFromGesture()
  }
  // 捕获阶段：早于列表 click 里的 await，避免取链后丢失自动播放权限
  document.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
  document.addEventListener('touchstart', onGesture, { capture: true, passive: true })
  document.addEventListener('click', onGesture, { capture: true, passive: true })
}

export function unlockAudioFromGesture() {
  if (!audio) initPlayer()
  // 手机端不走 Web Audio，必须解锁 HTMLMediaElement，否则「缓冲满了却不出声」
  if (shouldAvoidWebAudio() || isMobileAudioClient() || isTouchMobileDevice()) {
    unlockHtmlMediaFromGesture()
    return
  }
  try {
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AC()
      mainOutputGain = null
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {})
    }
  } catch {}
}

export async function unlockAudioFromGestureAsync() {
  unlockAudioFromGesture()
  if (shouldAvoidWebAudio() || isMobileAudioClient()) return true
  return ensureAudioContextRunning()
}

function isAutoplayBlockedError(error) {
  if (!error) return false
  if (error.name === 'NotAllowedError') return true
  const text = String(error.message || error || '')
  return /NotAllowedError|自动播放|再点一次播放/i.test(text)
}

function hasPlayableAudioSrc() {
  return Boolean(audio && hasMediaSrc)
}

function normalizePlayStreamRel(rawUrl) {
  const raw = stripStreamAuth(String(rawUrl || ''))
  if (!raw || /^(blob:|data:)/i.test(raw)) return ''
  try {
    const u = new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://local')
    if (!/\/api\/(?:v1\/)?play\//i.test(u.pathname)) return ''
    u.searchParams.delete('token')
    u.searchParams.delete('ticket')
    const path = u.pathname.replace(/^\/api\/v1\//i, '/api/')
    const qs = []
    u.searchParams.forEach((value, key) => {
      qs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    })
    return `${path}${qs.length ? `?${qs.join('&')}` : ''}`
  } catch {
    return ''
  }
}

/** 当前本机可投屏的流路径（/api/play/…）；blob 预缓存时回退到取链缓存 */
export function getCurrentPlayStreamRel() {
  if (audio && hasMediaSrc) {
    const fromAudio = normalizePlayStreamRel(audio.src)
    if (fromAudio) return fromAudio
  }
  const item = currentPlaying.value
  if (!item) return ''
  const source = currentPlayPlatform.value || item.source || ''
  const quality = currentPlayQuality.value || getPlayQuality() || '128k'
  return normalizePlayStreamRel(getCachedPlayUrl(item, source, quality, currentPlaySourceApiId))
}

function resolveQueueIndexForCurrent() {
  if (currentQueueIndex.value >= 0 && currentQueueIndex.value < playQueue.value.length) {
    return currentQueueIndex.value
  }
  if (!currentPlaying.value) return -1
  const key = getTrackKey(currentPlaying.value, currentPlaying.value.source)
  return playQueue.value.findIndex(q => q.key === key)
}

function applyAudioOutput() {
  if (!audio) return
  if (isMainAudioTapped() && mainOutputGain) {
    applyMainOutputGain()
    audio.volume = 1
    audio.muted = false
    return
  }
  const level = Math.min(1, Math.max(0, volume.value))
  audio.volume = level > 0 ? level : 1
  audio.muted = isMuted.value || level <= 0.001
}

function initMediaSession() {
  if (mediaSessionInited || !('mediaSession' in navigator)) return
  mediaSessionInited = true
  try {
    navigator.mediaSession.setActionHandler('play', () => {
      // 系统归还音频焦点时（微信语音结束/挂断）常走这里，后台即可续播
      if (pendingFocusResume) {
        void tryResumeAfterFocusInterrupt({ reason: 'mediasession-play' })
        return
      }
      togglePause().catch(() => {})
    })
    navigator.mediaSession.setActionHandler('pause', () => {
      // 系统/锁屏暂停：视为用户意图，取消打断后续播
      clearPendingFocusResume()
      if (!audio) return
      try { audio.pause() } catch {}
      isPaused.value = true
      endPlaybackBuffer()
      clearMidStallWatch()
      syncMediaSessionPlaybackState()
      syncMediaSessionPosition()
      saveQueueState()
    })
    navigator.mediaSession.setActionHandler('previoustrack', () => { playPrev().catch(() => {}) })
    navigator.mediaSession.setActionHandler('nexttrack', () => { playNext().catch(() => {}) })
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime != null && Number.isFinite(details.seekTime)) {
        seekTo(details.seekTime)
      }
    })
    try {
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const off = Number(details?.seekOffset) || 10
        if (audio) seekTo(Math.max(0, (audio.currentTime || 0) - off))
      })
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const off = Number(details?.seekOffset) || 10
        if (audio) seekTo((audio.currentTime || 0) + off)
      })
    } catch {}
  } catch {}
}

function buildMediaSessionArtwork() {
  if (!coverUrl.value) return []
  const url = coverUrl.value
  // CarPlay / 锁屏：只给一张小图，勿宣称多尺寸却指向同一大图（解码大图易卡主线程）
  return [{ src: url, sizes: '96x96', type: 'image/jpeg' }]
}

function updateMediaSession() {
  if (suppressMediaSessionUntilPlay) return
  if (!isBackgroundPlayActive() || !currentPlaying.value) return
  if (!('mediaSession' in navigator)) return
  initMediaSession()
  const item = currentPlaying.value
  const trackKey = getTrackKey(item, item.source)
  // 同一首歌勿反复 new MediaMetadata + 下发 artwork（CarPlay IPC / 解码压力）
  if (trackKey && trackKey === lastMediaSessionTrackKey) {
    syncMediaSessionPlaybackState()
    return
  }
  lastMediaSessionTrackKey = trackKey || ''
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.name || '未知歌曲',
      artist: formatArtists(item.singer) || '未知艺术家',
      album: item.album || item.albumName || '',
      artwork: buildMediaSessionArtwork(),
    })
    syncMediaSessionPlaybackState()
  } catch {}
}

function allowMediaSessionAfterUserPlay() {
  if (!suppressMediaSessionUntilPlay) return
  suppressMediaSessionUntilPlay = false
}

function syncMediaSessionPlaybackState() {
  if (!isBackgroundPlayActive() || !('mediaSession' in navigator)) return
  try {
    const playing = Boolean(audio && !audio.paused && !isPaused.value && !isBuffering.value)
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
  } catch {}
}

/**
 * 同步 Now Playing 进度：仅在播放状态变化 / 跳转 / 切歌时调用。
 * 写入 playbackRate 后系统会自行推算流逝时间，切勿在 timeupdate 里高频刷新。
 */
function syncMediaSessionPosition() {
  if (!isBackgroundPlayActive() || !('mediaSession' in navigator) || !audio) return
  try {
    const dur = Number(duration.value) || Number(audio.duration) || 0
    const pos = Number(audio.currentTime) || 0
    if (!(dur > 0) || !Number.isFinite(pos)) return
    const rate = (isPaused.value || isBuffering.value || audio.paused)
      ? 0
      : (audio.playbackRate || 1)
    navigator.mediaSession.setPositionState({
      duration: dur,
      playbackRate: rate,
      position: Math.max(0, Math.min(pos, dur)),
    })
  } catch {}
}

function clearMediaSession() {
  if (!('mediaSession' in navigator)) return
  lastMediaSessionTrackKey = ''
  try {
    navigator.mediaSession.metadata = null
    navigator.mediaSession.playbackState = 'none'
  } catch {}
}

async function applyBackgroundPlayMode() {
  if (!isBackgroundPlayActive()) {
    clearMediaSession()
    return
  }
  if (isMainAudioTapped() || audioCtx) {
    await restoreNativeAudioOutput({ releaseContext: true })
  } else {
    shutdownAudioContext()
  }
  updateMediaSession()
  syncMediaSessionPosition()
}

async function prepareNativeOutputForBackground() {
  if (!audio || isPaused.value || !hasMediaSrc || pendingFocusResume) return
  suppressAudioFocusPause += 1
  try {
    // 切后台 / CarPlay：必须改走原生 <audio>，并 close AudioContext，
    // 否则无线 CarPlay 会因残留 Web Audio 节点持续卡顿断音
    backgroundNativeOverride = true
    if (isMainAudioTapped() || audioCtx) {
      await restoreNativeAudioOutput({ releaseContext: true })
    } else {
      shutdownAudioContext()
    }
    detachCachedMediaSources()
    ensurePlaybackAudioSession()
    updateMediaSession()
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
    // 仅「切后台保活续播」时主动 play；被其它 App 打断后 isPaused 已为 true，不会走到这里
    if (audio.paused && !isPaused.value && !pendingFocusResume) {
      try { await audio.play() } catch {}
    }
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

async function restoreVisualizerAfterBackground() {
  if (!backgroundNativeOverride) return
  backgroundNativeOverride = false
  // 已关频谱，或手机端流畅模式：保持原生输出
  if (!visualizerEnabled.value || (smoothStreamEnabled.value && isMobileAudioClient())) {
    shutdownAudioContext()
    updateMediaSession()
    return
  }
  // 手机端：回前台也不重建 Web Audio（与 shouldAvoidWebAudio 一致）
  if (isMobileAudioClient()) {
    shutdownAudioContext()
    updateMediaSession()
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
    return
  }
  if (visualizerEnabled.value && audio && !audio.paused && !isPaused.value) {
    await ensurePlaybackGraph()
    scheduleAudioAnalyserRefresh()
  } else if (!visualizerEnabled.value) {
    updateMediaSession()
  } else {
    clearMediaSession()
  }
}

function pickItemFields(item, queueKey = '') {
  if (!item) return null
  const cleaned = cleanTrackItem(item)
  const localPath = cleaned.localPath || getTrackFilePath(cleaned) || ''
  const key = queueKey || cleaned.key || (localPath ? `local:${localPath}` : '')
  return {
    id: cleaned.id,
    name: cleaned.name,
    singer: cleaned.singer,
    source: cleaned.source,
    key,
    songmid: cleaned.songmid,
    hash: cleaned.hash,
    songId: cleaned.songId,
    copyrightId: cleaned.copyrightId,
    strMediaMid: cleaned.strMediaMid,
    albumAudioId: cleaned.albumAudioId,
    albumId: cleaned.albumId,
    albumMid: cleaned.albumMid,
    albummid: cleaned.albummid,
    img: cleaned.img,
    musicId: cleaned.musicId,
    rid: cleaned.rid,
    dcTargetId: cleaned.dcTargetId,
    duration: cleaned.duration,
    types: cleaned.types,
    qualitys: cleaned.qualitys,
    picUrl: cleaned.picUrl,
    interval: cleaned.interval,
    album: cleaned.album,
    albumName: cleaned.albumName,
    localPath,
    lyric: cleaned.lyric || '',
    ylyric: cleaned.ylyric || '',
    /** 全屏「改歌词」手动选定，禁止自动拉取覆盖 */
    lyricManual: Boolean(cleaned.lyricManual),
    podcastEpisodeId: cleaned.podcastEpisodeId || '',
    podcastFeedId: cleaned.podcastFeedId || '',
    radioStationId: cleaned.radioStationId || '',
    isLive: Boolean(cleaned.isLive || cleaned.source === 'radio' || cleaned.radioStationId),
    streamUrl: cleaned.streamUrl || '',
    homepage: cleaned.homepage || '',
    radioOrigin: cleaned.radioOrigin || '',
  }
}

let saveQueueTimer = null
/** 未从 localStorage 恢复前禁止写回，避免 HMR/首屏竞态用空队列覆盖 */
let queueStateHydrated = false

function persistQueueState() {
  if (!queueStateHydrated) return
  try {
    localStorage.setItem(queueStorageKey(), JSON.stringify({
      queue: playQueue.value.map(e => ({
        key: e.key,
        source: e.source,
        item: pickItemFields(e.item, e.key),
      })),
      currentIndex: currentQueueIndex.value,
      playMode: playMode.value,
      queueSource: queueSource.value,
      activeDynamicList: activeDynamicList.value,
    }))
    localStorage.setItem(sessionStorageKey(), JSON.stringify({
      currentPlaying: currentPlaying.value ? pickItemFields(currentPlaying.value) : null,
      isPaused: isPaused.value,
      currentTime: currentTime.value,
    }))
  } catch {}
}

function saveQueueState({ immediate = false } = {}) {
  if (immediate) {
    if (saveQueueTimer) {
      clearTimeout(saveQueueTimer)
      saveQueueTimer = null
    }
    persistQueueState()
    return
  }
  if (saveQueueTimer) clearTimeout(saveQueueTimer)
  saveQueueTimer = setTimeout(() => {
    saveQueueTimer = null
    persistQueueState()
    scheduleDlnaSessionSync()
  }, 800)
}

function syncCurrentPlayingFromQueue(forcePaused = false) {
  if (currentQueueIndex.value < 0 || !playQueue.value[currentQueueIndex.value]) return
  const { item, source } = playQueue.value[currentQueueIndex.value]
  const cleaned = cleanTrackItem({ ...item, source: item.source || source })
  currentPlaying.value = cleaned
  setCoverUrl(cleaned.picUrl || cleaned.img || '')
  bindLyricsToTrack(getTrackKey(cleaned, source), cleaned.lyric || '', cleaned.ylyric || '')
  applyDurationFallback(cleaned)
  if (forcePaused) isPaused.value = true
}

function restoreSessionState() {
  try {
    const raw = localStorage.getItem(sessionStorageKey())
    if (raw) {
      const data = JSON.parse(raw)
      if (data.currentPlaying?.name) {
        currentPlaying.value = cleanTrackItem(data.currentPlaying)
        setCoverUrl(data.currentPlaying.picUrl || data.currentPlaying.img || '')
        bindLyricsToTrack(
          getTrackKey(currentPlaying.value, currentPlaying.value.source),
          data.currentPlaying.lyric || '',
          data.currentPlaying.ylyric || '',
        )
        currentTime.value = Number(data.currentTime) || 0
        applyDurationFallback(currentPlaying.value)
        if (currentPlaying.value.localPath) {
          fetchLocalMeta(currentPlaying.value)
        } else if (!lyricLines.value.length) {
          fetchLyric(currentPlaying.value, currentPlaying.value.source)
        }
        if (!currentPlaying.value.localPath) {
          fetchCover(currentPlaying.value, currentPlaying.value.source)
        }
        // 刷新后默认暂停，用户可点播放继续
        isPaused.value = true
        suppressMediaSessionUntilPlay = true
        clearMediaSession()
        // 同步队列下标，避免 currentPlaying 有值但 index=-1 导致按钮无效
        const key = getTrackKey(currentPlaying.value, currentPlaying.value.source)
        const idx = playQueue.value.findIndex(q => q.key === key)
        if (idx >= 0) currentQueueIndex.value = idx
        else if (currentQueueIndex.value < 0 && playQueue.value.length) {
          currentQueueIndex.value = 0
        }
        return
      }
    }
  } catch {}

  if (currentQueueIndex.value >= 0) {
    syncCurrentPlayingFromQueue(true)
    suppressMediaSessionUntilPlay = true
    clearMediaSession()
  } else if (playQueue.value.length && !currentPlaying.value) {
    // 历史 stop 曾把 index 写成 -1：仍有队列时恢复第一首信息，避免栏/列表空白
    currentQueueIndex.value = 0
    syncCurrentPlayingFromQueue(true)
    suppressMediaSessionUntilPlay = true
    clearMediaSession()
  }
}

function loadQueueState() {
  try {
    const raw = localStorage.getItem(queueStorageKey())
    if (!raw) return
    const data = JSON.parse(raw)
    if (Array.isArray(data.queue)) {
      playQueue.value = data.queue.filter(e => e?.key && e?.item?.name).map(e => ({
        ...e,
        item: pickItemFields(e.item) || e.item,
      }))
    }
    if (typeof data.currentIndex === 'number' && data.currentIndex >= 0 && data.currentIndex < playQueue.value.length) {
      currentQueueIndex.value = data.currentIndex
    }
    if (data.playMode && ['list', 'loop', 'single', 'random'].includes(data.playMode)) {
      playMode.value = data.playMode
    }
    if (data.queueSource === 'mood' && loadParkedMainQueue()) {
      queueSource.value = 'mood'
    } else if (data.queueSource === 'podcast') {
      queueSource.value = 'podcast'
      loadParkedMainQueue()
    } else if (data.queueSource === 'radio') {
      queueSource.value = 'radio'
      loadParkedMainQueue()
    } else {
      queueSource.value = 'main'
      loadParkedPodcastQueue()
    }
    activeDynamicList.value = data.activeDynamicList === ROAM_PLAYLIST_ID ? ROAM_PLAYLIST_ID : null
  } catch {}
  finally {
    queueStateHydrated = true
  }
}

// 队列恢复放到首帧后，避免 localStorage 大 JSON 解析堵开页样式
if (typeof requestAnimationFrame === 'function') {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      try { loadQueueState() } catch {}
    })
  })
} else {
  setTimeout(() => {
    try { loadQueueState() } catch {}
  }, 0)
}

export const currentLyricText = computed(() => {
  if (!lyricLines.value.length) return ''
  const idx = activeLyricIdx.value
  if (idx >= 0) return lyricLines.value[idx]?.text || ''
  return lyricLines.value[0]?.text || ''
})

/** 当前可编辑标签的本地文件路径（兼容队列 key / 会话恢复） */
export const currentLocalTrackPath = computed(() => {
  const fromPlaying = getTrackFilePath(currentPlaying.value)
  if (fromPlaying) return fromPlaying
  const idx = currentQueueIndex.value
  if (idx < 0 || idx >= playQueue.value.length) return ''
  const entry = playQueue.value[idx]
  if (entry?.key?.startsWith('local:')) return entry.key.slice(6)
  return getTrackFilePath(entry?.item)
})

export function pauseLocalPlayback() {
  try { audio?.pause() } catch {}
  try {
    if (audio && dlnaCastingUdn.value) {
      audio.muted = true
      // 投屏时彻底禁止本机出声；部分浏览器 pause 后仍可能短暂继续
      if (typeof audio.volume === 'number') audio.dataset.lemonVol = String(audio.volume)
      audio.volume = 0
    }
  } catch {}
  endPlaybackBuffer()
  if (!dlnaCastingUdn.value) {
    isPaused.value = true
    clearMidStallWatch()
  }
  syncMediaSessionPlaybackState()
}

let dlnaPollTimer = 0
let dlnaClockTimer = 0
let dlnaIgnoreStopUntil = 0
let dlnaSeenPlaying = false
let dlnaPollBusy = false
let dlnaClockStartedAt = 0
let dlnaClockFrozenElapsed = 0
let dlnaClockFrozen = false
let dlnaEndedOnce = false
/** 服务端持有队列并切歌；页面关闭后仍能下一首 */
let dlnaServerOwned = false
let dlnaSessionSyncTimer = 0
let applyingServerDlna = false
/** 小米等设备 Position 不可用：进度只走墙钟，不因 STOPPED/PAUSED 冻住 */
let dlnaWallClockOnly = false
/** 插播模式：服务端队列含「原先投屏列表」，禁止用本机列表覆盖 */
let dlnaKeepServerQueue = false

function slimQueueForDlna() {
  const all = playQueue.value
  const idx = currentQueueIndex.value
  const max = 400
  let start = 0
  let list = all
  if (all.length > max) {
    start = Math.max(0, idx)
    list = all.slice(start, start + max)
  }
  return {
    index: Math.max(0, idx - start),
    queue: list.map((e) => {
      const item = pickItemFields(e.item, e.key)
      if (item) {
        delete item.lyric
        delete item.ylyric
      }
      return { key: e.key, source: e.source, item }
    }),
  }
}

function scheduleDlnaSessionSync() {
  if (!dlnaCastingUdn.value || applyingServerDlna || dlnaKeepServerQueue) return
  if (dlnaSessionSyncTimer) clearTimeout(dlnaSessionSyncTimer)
  dlnaSessionSyncTimer = setTimeout(() => {
    dlnaSessionSyncTimer = 0
    if (!dlnaCastingUdn.value || dlnaKeepServerQueue) return
    const snap = slimQueueForDlna()
    api.dlna.session({
      udn: dlnaCastingUdn.value,
      queue: snap.queue,
      playMode: playMode.value,
      quality: getPlayQuality(),
    }).catch(() => {})
  }, 500)
}

function applyServerNowPlaying(data, { forceFollow = false } = {}) {
  if (!data?.active && !data?.item && !Number.isFinite(Number(data?.index))) return
  const udn = String(data.udn || dlnaCastingUdn.value || '')
  syncDlnaServerCastFromSession({ ...data, udn, active: true })
  // 仅本机正处于跟投（或强制恢复）时才同步本地播放器；否则只更新观察态，不劫持试听
  if (!forceFollow && !dlnaCastingUdn.value) {
    return
  }
  applyingServerDlna = true
  try {
    if (udn && dlnaCastingUdn.value !== udn) {
      dlnaCastingUdn.value = udn
      pauseLocalPlayback()
      isPaused.value = Boolean(data.paused)
    }
    if (!dlnaCastingDeviceName.value) {
      rememberDlnaDeviceName(dlnaServerCast.value?.deviceName || loadRememberedDlnaDeviceName() || '投屏设备')
    }
    dlnaServerOwned = true
    const incomingKey = data.key
      || (data.item ? getTrackKey(data.item, data.source || data.item.source) : '')
    let idx = -1
    if (incomingKey) {
      idx = playQueue.value.findIndex((q) => (
        q.key === incomingKey || getTrackKey(q.item, q.source) === incomingKey
      ))
    }
    if (idx < 0 && playQueue.value.length === (data.queueLength || -1)) {
      idx = Number(data.index)
    }
    if (idx >= 0 && idx < playQueue.value.length) {
      currentQueueIndex.value = idx
      const { item, source } = playQueue.value[idx]
      currentPlaying.value = cleanTrackItem({ ...item, source: item.source || source })
    } else if (data.item) {
      currentPlaying.value = cleanTrackItem({ ...data.item, source: data.source || data.item.source })
    }
    if (currentPlaying.value) {
      setCoverUrl(currentPlaying.value.picUrl || currentPlaying.value.img || '')
      applyDurationFallback(currentPlaying.value)
      const trackKey = getTrackKey(currentPlaying.value, currentPlaying.value.source)
      ensureLyricsForTrack(currentPlaying.value, currentPlaying.value.source, trackKey)
    }
    if (Number(data.duration) > 1) duration.value = Number(data.duration)
    pauseLocalPlayback()
    isPaused.value = Boolean(data.paused)
    startDlnaProgressClock(0)
    if (data.paused) freezeDlnaProgressClock()
    ensureDlnaStatusPoll()
    saveQueueState()
    updateMediaSession()
  } finally {
    queueMicrotask(() => { applyingServerDlna = false })
  }
}

function applyServerQueueEnded(data = {}) {
  const endedUdn = String(data?.endedUdn || data?.udn || '').trim()
  const fromPayload = Array.isArray(data?.udns)
    ? data.udns.map((u) => String(u || '').trim()).filter(Boolean)
    : []
  const prev = dlnaServerCast.value || {}
  const prevUdns = Array.isArray(prev.udns) ? prev.udns.filter(Boolean) : (prev.udn ? [prev.udn] : [])
  const remaining = fromPayload.length
    ? fromPayload
    : (endedUdn ? prevUdns.filter((u) => u !== endedUdn) : [])

  // 多路投屏：一台结束时若还有其它设备，保留剩余会话
  if (remaining.length || data?.active) {
    if (endedUdn && dlnaCastingUdn.value === endedUdn) releaseDlnaLocalControl()
    if (data?.active && data.udn && data.udn !== endedUdn) {
      syncDlnaServerCastFromSession({ ...data, udns: remaining.length ? remaining : data.udns })
      return
    }
    api.dlna.getSession({ queue: true }).then((s) => {
      if (s?.active || (Array.isArray(s?.udns) && s.udns.length)) syncDlnaServerCastFromSession(s)
      else if (remaining.length) {
        setDlnaServerCast({
          active: true,
          udn: remaining[0],
          udns: remaining,
          deviceName: prev.deviceName,
          item: prev.udn === endedUdn ? null : prev.item,
          paused: prev.paused,
          queue: prev.udn === endedUdn ? [] : prev.queue,
          index: prev.index,
          playMode: prev.playMode,
        })
      } else {
        setDlnaServerCast({ active: false })
      }
    }).catch(() => {
      if (remaining.length) {
        setDlnaServerCast({
          active: true,
          udn: remaining[0],
          udns: remaining,
          deviceName: prev.deviceName,
          item: prev.item,
          paused: prev.paused,
          queue: prev.queue,
          index: prev.index,
          playMode: prev.playMode,
        })
      } else {
        setDlnaServerCast({ active: false })
      }
    })
    return
  }

  // 观察端：清掉服务端投屏提示，本机试听不受影响
  if (!dlnaCastingUdn.value) {
    setDlnaServerCast({ active: false })
    return
  }
  // 播客/小米开播后的误报 STOPPED 会推 queue-ended；忽略过早结束，避免进度钟被掐死
  if (Date.now() < dlnaIgnoreStopUntil) {
    return
  }
  if (dlnaWallClockOnly) {
    const dur = dlnaTrackDuration()
    const elapsed = dlnaClockFrozen
      ? dlnaClockFrozenElapsed
      : Math.max(0, (Date.now() - dlnaClockStartedAt) / 1000)
    if (dur > 30 && elapsed < dur * 0.85) return
    if (dur <= 30 && elapsed < 90) return
  }
  applyingServerDlna = true
  try {
    dlnaServerOwned = false
    dlnaCastingUdn.value = ''
    rememberDlnaDeviceName('')
    clearDlnaController()
    setDlnaServerCast({ active: false })
    dlnaWallClockOnly = false
    dlnaKeepServerQueue = false
    stopDlnaStatusPoll()
    try {
      if (audio) {
        audio.muted = false
        const prevVol = Number(audio.dataset?.lemonVol)
        if (Number.isFinite(prevVol) && prevVol >= 0) audio.volume = Math.min(1, prevVol)
        delete audio.dataset.lemonVol
      }
    } catch {}
    isPaused.value = true
    saveQueueState()
  } finally {
    queueMicrotask(() => { applyingServerDlna = false })
  }
}

function dlnaTrackDuration() {
  const meta = displayDuration.value || 0
  const audioDur = Number(duration.value) || 0
  if (audioDur > 1 && audioDur < 86400) return audioDur
  if (meta > 1 && meta < 86400) return meta
  return 0
}

function stopDlnaProgressClock() {
  if (dlnaClockTimer) {
    clearInterval(dlnaClockTimer)
    dlnaClockTimer = 0
  }
}

function freezeDlnaProgressClock() {
  if (dlnaClockFrozen) return
  dlnaClockFrozenElapsed = Math.max(0, (Date.now() - dlnaClockStartedAt) / 1000)
  dlnaClockFrozen = true
}

function resumeDlnaProgressClock() {
  if (!dlnaClockFrozen) return
  dlnaClockStartedAt = Date.now() - dlnaClockFrozenElapsed * 1000
  dlnaClockFrozen = false
}

/**
 * 投屏进度：本机不出声，进度条跟随电视（墙钟 + 状态校正）。
 * 电视一般从 0 起播；fromSec 用于会话恢复对齐。
 */
function startDlnaProgressClock(fromSec = 0) {
  stopDlnaProgressClock()
  const pos = Math.max(0, Number(fromSec) || 0)
  currentTime.value = pos
  updateActiveLyric(pos)
  dlnaClockStartedAt = Date.now() - pos * 1000
  dlnaClockFrozenElapsed = pos
  dlnaClockFrozen = false
  dlnaEndedOnce = false
  dlnaClockTimer = setInterval(() => {
    if (!dlnaCastingUdn.value || dlnaEndedOnce || dlnaClockFrozen) return
    const elapsed = (Date.now() - dlnaClockStartedAt) / 1000
    const dur = dlnaTrackDuration()
    currentTime.value = dur > 0 ? Math.min(elapsed, dur) : elapsed
    updateActiveLyric(currentTime.value)
    if (getPodcastEpisodeId(currentPlaying.value) && Date.now() - lastPodcastProgressSaveAt > 5000) {
      flushPodcastProgress()
    }
    // 服务端持有队列时由服务端切歌；本机仅驱动进度 UI
    if (dlnaServerOwned) return
    if (dur > 3 && elapsed >= dur + 1.2) fireDlnaTrackEnded()
  }, 400)
}

function fireDlnaTrackEnded() {
  if (dlnaEndedOnce || !dlnaCastingUdn.value) return
  if (dlnaServerOwned) return
  dlnaEndedOnce = true
  dlnaIgnoreStopUntil = Date.now() + 10000
  stopDlnaProgressClock()
  onTrackEnded().catch(() => {
    dlnaEndedOnce = false
  })
}

function stopDlnaStatusPoll() {
  if (dlnaPollTimer) {
    clearInterval(dlnaPollTimer)
    dlnaPollTimer = 0
  }
  stopDlnaProgressClock()
  dlnaSeenPlaying = false
  dlnaPollBusy = false
  dlnaEndedOnce = false
}

function ensureDlnaStatusPoll() {
  if (!dlnaCastingUdn.value) return
  if (dlnaPollTimer) return
  dlnaPollTimer = setInterval(() => {
    pollDlnaStatus().catch(() => {})
  }, 2000)
}

async function pollDlnaStatus() {
  const udn = dlnaCastingUdn.value
  if (!udn || dlnaPollBusy || dlnaEndedOnce) return
  dlnaPollBusy = true
  try {
    const st = await api.dlna.status(udn)
    if (dlnaCastingUdn.value !== udn) return
    // 服务端会话丢失（热重启/进程回收）：改由本机墙钟/STOPPED 切下一首并重新投送
    if (dlnaServerOwned && st && st.session && st.session.active === false) {
      dlnaServerOwned = false
    } else if (dlnaServerOwned && st && !st.session) {
      // 兼容旧返回：无 session 字段时再探一次
      try {
        const s = await api.dlna.getSession()
        if (!s?.active) dlnaServerOwned = false
      } catch {
        dlnaServerOwned = false
      }
    }
    if (st?.wallClockOnly || st?.xiaomi) dlnaWallClockOnly = true
    const state = String(st?.state || '').toUpperCase()
    const rel = Number(st?.relTime) || 0
    const durFromTv = Number(st?.duration) || 0
    if (durFromTv > 1 && durFromTv < 86400) {
      if (!duration.value || duration.value < 1 || Math.abs(durFromTv - duration.value) > 5) {
        duration.value = durFromTv
      }
    }
    const dur = dlnaTrackDuration()
    // 播客常缺本地曲长：只要电视回报了 RelTime 就可用于同步
    const relPlausible = !dlnaWallClockOnly
      && rel > 0.4
      && rel < 86400
      && (dur < 1 || rel <= dur + 5)
    if (relPlausible) dlnaSeenPlaying = true
    if (state === 'PLAYING' || state === 'TRANSITIONING') dlnaSeenPlaying = true

    // 小米墙钟模式：忽略设备误报 PAUSED；曲终 STOPPED 且服务端未接管时由本机切歌
    if (dlnaWallClockOnly) {
      if (isPaused.value) isPaused.value = false
      if (dlnaClockFrozen) resumeDlnaProgressClock()
      try { if (audio && !audio.paused) audio.pause() } catch {}
      if (Date.now() < dlnaIgnoreStopUntil) return
      if (!dlnaServerOwned && dlnaSeenPlaying && (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT')) {
        const elapsed = dlnaClockFrozen
          ? dlnaClockFrozenElapsed
          : Math.max(0, (Date.now() - dlnaClockStartedAt) / 1000)
        if (dur > 5 ? elapsed >= Math.max(8, dur * 0.85) : elapsed >= 25) {
          fireDlnaTrackEnded()
        }
      }
      return
    }

    if (state === 'PAUSED_PLAYBACK') {
      // 播客开播缓冲期也会误报暂停；只有真正播过后再暂停才冻进度
      if (dlnaSeenPlaying) {
        freezeDlnaProgressClock()
        isPaused.value = true
      }
      return
    }
    if (state === 'PLAYING' || state === 'TRANSITIONING') {
      // 电视在播：本机静音，进度跟随电视
      if (isPaused.value) isPaused.value = false
      if (dlnaClockFrozen) resumeDlnaProgressClock()
      try { if (audio && !audio.paused) audio.pause() } catch {}
    }

    if (relPlausible && !dlnaClockFrozen) {
      const elapsed = (Date.now() - dlnaClockStartedAt) / 1000
      if (Math.abs(rel - elapsed) >= 1.5) {
        dlnaClockStartedAt = Date.now() - rel * 1000
        currentTime.value = rel
        updateActiveLyric(rel)
      }
    }

    if (Date.now() < dlnaIgnoreStopUntil) return
    if (!dlnaSeenPlaying) return
    if (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') {
      if (!dlnaServerOwned) fireDlnaTrackEnded()
    }
  } catch {
    /* 设备不回报状态时用本机曲长计时切歌 */
  } finally {
    dlnaPollBusy = false
  }
}

function rememberDlnaDeviceName(name = '') {
  const n = String(name || '').trim()
  dlnaCastingDeviceName.value = n
  try {
    if (n) localStorage.setItem(DLNA_DEVICE_NAME_KEY, n)
    else localStorage.removeItem(DLNA_DEVICE_NAME_KEY)
  } catch {}
}

function loadRememberedDlnaDeviceName() {
  try {
    return String(localStorage.getItem(DLNA_DEVICE_NAME_KEY) || '').trim()
  } catch {
    return ''
  }
}

function markDlnaController(udn = '') {
  try {
    sessionStorage.setItem(DLNA_CONTROLLER_KEY, String(udn || '1'))
  } catch {}
}

function clearDlnaController() {
  try {
    sessionStorage.removeItem(DLNA_CONTROLLER_KEY)
  } catch {}
}

function isDlnaController(udn = '') {
  try {
    const v = String(sessionStorage.getItem(DLNA_CONTROLLER_KEY) || '')
    if (!v) return false
    if (!udn) return true
    return v === String(udn) || v === '1'
  } catch {
    return false
  }
}

/**
 * 投屏成功后解除本机跟投：电视由服务端会话继续播，本机可自由试听，不再劫持播放键。
 * 保留 dlnaServerCast 观察态（停止投屏 / 当前列表仍可用）。
 */
function releaseDlnaLocalControl() {
  dlnaCastingUdn.value = ''
  clearDlnaController()
  stopDlnaProgressClock()
  stopDlnaStatusPoll()
  dlnaWallClockOnly = false
  try {
    if (audio) {
      audio.muted = false
      const prev = Number(audio.dataset?.lemonVol)
      if (Number.isFinite(prev) && prev >= 0) audio.volume = Math.min(1, prev)
      delete audio.dataset.lemonVol
    }
  } catch {}
}

function slimCastSessionEntry(raw = {}) {
  const udn = String(raw.udn || '').trim()
  if (!udn) return null
  return {
    udn,
    item: raw.item || null,
    paused: Boolean(raw.paused),
    queue: Array.isArray(raw.queue) ? raw.queue : undefined,
    index: Number.isFinite(Number(raw.index)) ? Number(raw.index) : 0,
    playMode: raw.playMode || '',
    queueLength: Number(raw.queueLength) || (Array.isArray(raw.queue) ? raw.queue.length : 0),
  }
}

function mergeCastSessions(prevSessions = [], incoming = [], fallback = null) {
  const map = new Map()
  for (const s of prevSessions) {
    const e = slimCastSessionEntry(s)
    if (e) map.set(e.udn, e)
  }
  for (const s of incoming) {
    const e = slimCastSessionEntry(s)
    if (!e) continue
    const prev = map.get(e.udn) || {}
    map.set(e.udn, {
      ...prev,
      ...e,
      item: e.item || prev.item || null,
      queue: Array.isArray(e.queue) ? e.queue : prev.queue,
      playMode: e.playMode || prev.playMode || '',
    })
  }
  if (fallback?.udn) {
    const e = slimCastSessionEntry(fallback)
    if (e) {
      const prev = map.get(e.udn) || {}
      map.set(e.udn, {
        ...prev,
        ...e,
        item: e.item || prev.item || null,
        queue: Array.isArray(e.queue) ? e.queue : prev.queue,
        playMode: e.playMode || prev.playMode || '',
      })
    }
  }
  return [...map.values()]
}

function setDlnaServerCast(partial = {}) {
  const prev = dlnaServerCast.value || {}
  let udns = Array.isArray(partial.udns)
    ? partial.udns.map((u) => String(u || '').trim()).filter(Boolean)
    : (partial.active ? (Array.isArray(prev.udns) ? [...prev.udns] : []) : [])
  const udn = String(partial.udn || (partial.active ? prev.udn : '') || '')
  if (partial.active && udn && !udns.includes(udn)) udns.push(udn)
  if (!partial.active) udns = []

  let sessions = Array.isArray(partial.sessions)
    ? mergeCastSessions([], partial.sessions)
    : (partial.active ? mergeCastSessions(prev.sessions || [], []) : [])
  if (partial.active && (partial.item != null || udn)) {
    sessions = mergeCastSessions(sessions, [], {
      udn: udn || sessions[0]?.udn || '',
      item: partial.item != null ? partial.item : undefined,
      paused: partial.paused,
      queue: Array.isArray(partial.queue) ? partial.queue : undefined,
      index: partial.index,
      playMode: partial.playMode,
    })
  }
  // 按 udns 过滤，去掉已停止设备
  if (udns.length) {
    sessions = sessions.filter((s) => udns.includes(s.udn))
    for (const id of udns) {
      if (!sessions.some((s) => s.udn === id)) {
        sessions.push({ udn: id, item: null, paused: false, queue: [], index: 0, playMode: '', queueLength: 0 })
      }
    }
  } else {
    sessions = []
  }

  const primary = sessions.find((s) => s.udn === udn) || sessions[0] || null
  const next = {
    active: Boolean(partial.active) || udns.length > 0,
    udn: udn || primary?.udn || '',
    udns,
    sessions,
    deviceName: String(partial.deviceName || prev.deviceName || '').trim(),
    item: partial.item != null
      ? partial.item
      : (primary?.item || (partial.active ? prev.item : null)),
    paused: Boolean(partial.paused ?? primary?.paused),
    queue: Array.isArray(partial.queue)
      ? partial.queue
      : (Array.isArray(primary?.queue) ? primary.queue : (partial.active ? (prev.queue || []) : [])),
    index: Number.isFinite(Number(partial.index))
      ? Number(partial.index)
      : (primary ? (Number(primary.index) || 0) : (partial.active ? (Number(prev.index) || 0) : 0)),
    playMode: partial.playMode != null
      ? String(partial.playMode || '')
      : (primary?.playMode || (partial.active ? String(prev.playMode || '') : '')),
  }
  if (!next.active) {
    next.udn = ''
    next.udns = []
    next.sessions = []
    next.item = null
    next.paused = false
    next.queue = []
    next.index = 0
    next.playMode = ''
  }
  dlnaServerCast.value = next
}

function syncDlnaServerCastFromSession(data) {
  const incomingSessions = Array.isArray(data?.sessions) ? data.sessions : []
  const fromPayload = Array.isArray(data?.udns)
    ? data.udns.map((u) => String(u || '').trim()).filter(Boolean)
    : incomingSessions.map((s) => String(s?.udn || '').trim()).filter(Boolean)
  const prevUdns = Array.isArray(dlnaServerCast.value?.udns)
    ? dlnaServerCast.value.udns.filter(Boolean)
    : (dlnaServerCast.value?.udn ? [dlnaServerCast.value.udn] : [])
  // 单路 WS 若未带 udns，合并进已有并行列表，避免冲掉其它设备
  const udns = fromPayload.length
    ? fromPayload
    : (data?.udn ? [...new Set([...prevUdns, String(data.udn)])] : prevUdns)
  if ((!data?.active || !data.udn) && !udns.length) {
    setDlnaServerCast({ active: false })
    return
  }
  const remembered = loadRememberedDlnaDeviceName()
  const patch = {
    active: true,
    udn: data.udn || udns[0] || '',
    udns,
    sessions: mergeCastSessions(
      dlnaServerCast.value?.sessions || [],
      incomingSessions,
      data?.udn ? data : null,
    ),
    deviceName: remembered || dlnaCastingDeviceName.value || dlnaServerCast.value?.deviceName || '投屏设备',
    paused: Boolean(data.paused),
  }
  // 有曲目才更新；避免空 item 把投屏窗口刷成本机试听/空
  if (data.item) patch.item = data.item
  if (Array.isArray(data.queue)) patch.queue = data.queue
  if (Number.isFinite(Number(data.index))) patch.index = Number(data.index)
  if (data.playMode != null) patch.playMode = data.playMode
  setDlnaServerCast(patch)
}

export function setDlnaCasting(udn, opts = {}) {
  dlnaCastingUdn.value = String(udn || '')
  if (opts.deviceName) rememberDlnaDeviceName(opts.deviceName)
  if (dlnaCastingUdn.value) {
    markDlnaController(dlnaCastingUdn.value)
    setDlnaServerCast({
      active: true,
      udn: dlnaCastingUdn.value,
      deviceName: dlnaCastingDeviceName.value,
      item: currentPlaying.value,
      paused: false,
    })
    pauseLocalPlayback()
    isPaused.value = false
    ensureCastDuration(currentPlaying.value)
    applyDurationFallback(currentPlaying.value, { force: true })
    // 电视从 0 起播，进度条同步从 0 走
    startDlnaProgressClock(0)
    ensureDlnaStatusPoll()
  } else {
    dlnaServerOwned = false
    rememberDlnaDeviceName('')
    clearDlnaController()
    stopDlnaStatusPoll()
  }
}

export async function stopDlnaCast() {
  const hadActivity = hasDlnaCastActivity.value
  const wasController = Boolean(dlnaCastingUdn.value)
  dlnaCastingUdn.value = ''
  rememberDlnaDeviceName('')
  clearDlnaController()
  setDlnaServerCast({ active: false })
  dlnaServerOwned = false
  dlnaWallClockOnly = false
  dlnaKeepServerQueue = false
  stopDlnaStatusPoll()
  try {
    if (audio) {
      audio.muted = false
      const prev = Number(audio.dataset?.lemonVol)
      if (Number.isFinite(prev) && prev >= 0) audio.volume = Math.min(1, prev)
      delete audio.dataset.lemonVol
    }
  } catch {}
  // 观察端停止投屏：不强制暂停本机试听
  if (wasController) {
    isPaused.value = true
    saveQueueState()
  }
  if (!hadActivity) return
  // 不带 udn：停掉该用户全部并行投屏设备
  try { await api.dlna.stop() } catch {}
}

/** 只停止某一台投屏设备，其它并行设备继续 */
export async function stopDlnaCastOnDevice(udn) {
  const id = String(udn || '').trim()
  if (!id) return
  if (dlnaCastingUdn.value === id) releaseDlnaLocalControl()
  let result = null
  try {
    result = await api.dlna.stop(id)
  } catch (e) {
    // 本地仍先摘掉该设备状态，避免 UI 卡在投屏中
    const prev = dlnaServerCast.value || {}
    const rest = (Array.isArray(prev.udns) ? prev.udns : (prev.udn ? [prev.udn] : []))
      .filter((u) => u && u !== id)
    if (!rest.length) setDlnaServerCast({ active: false })
    else {
      setDlnaServerCast({
        active: true,
        udn: rest[0],
        udns: rest,
        deviceName: prev.deviceName,
        item: prev.udn === id ? null : prev.item,
        paused: prev.paused,
        queue: prev.udn === id ? [] : prev.queue,
        index: prev.index,
        playMode: prev.playMode,
      })
    }
    throw e
  }
  if (result?.active && (result.udn || (Array.isArray(result.udns) && result.udns.length))) {
    syncDlnaServerCastFromSession(result)
  } else {
    const prev = dlnaServerCast.value || {}
    const rest = (Array.isArray(result?.udns) ? result.udns : (Array.isArray(prev.udns) ? prev.udns : []))
      .map((u) => String(u || '').trim())
      .filter((u) => u && u !== id)
    if (!rest.length) setDlnaServerCast({ active: false })
    else {
      setDlnaServerCast({
        active: true,
        udn: result?.udn || rest[0],
        udns: rest,
        deviceName: prev.deviceName,
        item: result?.item || (prev.udn === id ? null : prev.item),
        paused: Boolean(result?.paused),
        queue: Array.isArray(result?.queue) ? result.queue : (prev.udn === id ? [] : prev.queue),
        index: Number.isFinite(Number(result?.index)) ? Number(result.index) : prev.index,
        playMode: result?.playMode || prev.playMode,
      })
    }
  }
}

function looksLikeXiaomiCastTarget(udn = '', opts = {}) {
  const s = `${udn} ${opts.deviceName || ''} ${opts.name || ''} ${opts.host || ''} ${opts.location || ''}`
  return /Xiaomi|小米|Redmi|hyperDLNA|smartshare|MiTV/i.test(s)
}

/**
 * 把当前投屏会话（列表+进度曲）镜像到另一台 DLNA 设备。
 * @param {string} udn
 * @param {{ deviceName?: string, host?: string, name?: string }} [opts]
 */
export async function pushCastSessionToDlna(udn, opts = {}) {
  const target = String(udn || '').trim()
  if (!target) return
  const s = await api.dlna.getSession({ queue: true })
  if (!s?.active || !Array.isArray(s.queue) || !s.queue.length) {
    throw new Error('当前没有可投送的投屏列表')
  }
  const idx = Math.max(0, Math.min(Number(s.index) || 0, s.queue.length - 1))
  const entry = s.queue[idx] || s.queue[0]
  const t = cleanTrackItem({
    ...(entry?.item || s.item || {}),
    source: entry?.source || s.source || entry?.item?.source || '',
  })
  if (!t?.name) throw new Error('投屏列表曲目无效')

  dlnaKeepServerQueue = true
  dlnaCastingUdn.value = target
  if (opts.deviceName || opts.name) rememberDlnaDeviceName(opts.deviceName || opts.name)
  markDlnaController(target)
  setDlnaServerCast({
    active: true,
    udn: target,
    deviceName: dlnaCastingDeviceName.value || opts.deviceName || opts.name || '投屏设备',
    item: t,
    paused: false,
    queue: s.queue,
    index: idx,
    playMode: s.playMode || '',
  })

  const episodeIdEarly = t.podcastEpisodeId || (t.source === 'podcast' ? t.id : '')
  dlnaIgnoreStopUntil = Date.now() + (episodeIdEarly ? 25000 : 8000)
  dlnaSeenPlaying = false
  dlnaEndedOnce = false
  dlnaWallClockOnly = Boolean(episodeIdEarly) || looksLikeXiaomiCastTarget(target, opts)

  const source = t.podcastEpisodeId || t.source === 'podcast'
    ? 'podcast'
    : (t.source || s.source || '')
  const quality = s.quality || currentPlayQuality.value || getPlayQuality() || '128k'
  const localPath = getTrackFilePath(t) || t.localPath || ''
  const rawId = String(t.id || t.trackId || '')
  const trackId = localPath && /^[0-9a-f-]{36}$/i.test(rawId) ? rawId : ''
  const episodeId = episodeIdEarly
  const pic = String(t.picUrl || t.img || '').trim()

  currentPlaying.value = t
  setCoverUrl(pic && !pic.startsWith('blob:') ? pic : '')
  pauseLocalPlayback()
  isPaused.value = false
  ensureCastDuration(t)
  applyDurationFallback(t, { force: true })
  startDlnaProgressClock(0)
  ensureDlnaStatusPoll()

  const playBody = {
    udn: target,
    ...buildPlayPayload(t, source, quality),
    trackId: trackId || undefined,
    localPath: localPath || undefined,
    podcastEpisodeId: episodeId || undefined,
    name: t.name,
    singer: t.singer,
    album: t.album || t.albumName,
    duration: resolveTrackDurationSec(t) || undefined,
    interval: t.interval || resolveTrackDurationSec(t) || undefined,
    picUrl: pic && !pic.startsWith('blob:') ? pic : undefined,
    playMode: s.playMode || playMode.value,
    quality,
    queue: s.queue,
    index: idx,
  }
  const res = await api.dlna.play(playBody)
  dlnaServerOwned = res?.serverOwned !== false
  if (res?.xiaomi || res?.wallClockOnly || episodeId) dlnaWallClockOnly = true
  pauseLocalPlayback()
  const castDur = Number(res?.duration) || 0
  ensureCastDuration(t, castDur)
  if (castDur > 1) {
    duration.value = castDur
    if (currentPlaying.value) {
      currentPlaying.value = {
        ...currentPlaying.value,
        duration: castDur,
        interval: currentPlaying.value.interval || castDur,
      }
    }
  }
  if (episodeId) flushPodcastProgress({ force: true, reset: true })
  // 投屏交给服务端后解除本机跟投，本地可继续试听
  const sessionUdns = Array.isArray(res?.session?.udns) ? res.session.udns : []
  setDlnaServerCast({
    active: true,
    udn: target,
    udns: sessionUdns.length ? sessionUdns : [target],
    deviceName: dlnaCastingDeviceName.value || opts.deviceName || opts.name || '投屏设备',
    item: t,
    paused: false,
    queue: s.queue,
    index: idx,
    playMode: s.playMode || '',
  })
  releaseDlnaLocalControl()
  isPaused.value = true
  saveQueueState()
  updateMediaSession()
}

/**
 * 把当前曲目投到 DLNA，并带上播放队列；服务端按 playMode 连播下一首。
 * @param {string} [udn]
 * @param {{ streamRel?: string, picUrl?: string, deviceName?: string, host?: string, name?: string, queueMode?: 'replace'|'insert-resume' }} [opts]
 * queueMode: replace=用本机列表覆盖；insert-resume=先播当前曲再接原先投屏列表
 */
export async function pushPlayingToDlna(udn = dlnaCastingUdn.value, opts = {}) {
  const t = currentPlaying.value
  const target = String(udn || dlnaCastingUdn.value || '').trim()
  if (!t || !target) return
  const queueMode = opts.queueMode === 'insert-resume' ? 'insert-resume' : 'replace'
  const resumePreviousQueue = queueMode === 'insert-resume'
  dlnaKeepServerQueue = resumePreviousQueue
  dlnaCastingUdn.value = target
  if (opts.deviceName || opts.name) rememberDlnaDeviceName(opts.deviceName || opts.name)
  markDlnaController(target)
  setDlnaServerCast({
    active: true,
    udn: target,
    deviceName: dlnaCastingDeviceName.value || opts.deviceName || opts.name || '投屏设备',
    item: t,
    paused: false,
  })
  const episodeIdEarly = t.podcastEpisodeId || (t.source === 'podcast' ? t.id : '')
  // 播客实时转码开播慢，忽略误报 STOPPED / queue-ended 的窗口加长
  dlnaIgnoreStopUntil = Date.now() + (episodeIdEarly ? 25000 : 8000)
  dlnaSeenPlaying = false
  dlnaEndedOnce = false
  // 小米 Position 不可用；播客实时流转码状态更乱——一律墙钟进度
  dlnaWallClockOnly = Boolean(episodeIdEarly) || looksLikeXiaomiCastTarget(target, opts)
  const source = t.podcastEpisodeId || t.source === 'podcast'
    ? 'podcast'
    : (currentPlayPlatform.value || t.source || '')
  const quality = currentPlayQuality.value || getPlayQuality() || '128k'
  const rawId = String(t.id || t.trackId || '')
  const localPath = currentLocalTrackPath.value
  const trackId = localPath && /^[0-9a-f-]{36}$/i.test(rawId) ? rawId : ''
  const episodeId = episodeIdEarly
  const snap = slimQueueForDlna()
  const pic = String(opts.picUrl || t.picUrl || t.img || coverUrl.value || '').trim()
  const streamRel = opts.streamRel != null ? opts.streamRel : getCurrentPlayStreamRel()
  // 先起进度钟+写总时长，再等 SOAP（播客取链/转码可能很慢，避免 UI 一直 00:00）
  pauseLocalPlayback()
  isPaused.value = false
  ensureCastDuration(t)
  applyDurationFallback(currentPlaying.value || t, { force: true })
  startDlnaProgressClock(0)
  ensureDlnaStatusPoll()
  const playBody = {
    udn: target,
    ...buildPlayPayload(t, source, quality),
    trackId: trackId || undefined,
    localPath: localPath || undefined,
    podcastEpisodeId: episodeId || undefined,
    name: t.name,
    singer: t.singer,
    album: t.album || t.albumName,
    duration: resolveTrackDurationSec(t) || duration.value || undefined,
    interval: t.interval || resolveTrackDurationSec(t) || undefined,
    picUrl: pic && !pic.startsWith('blob:') ? pic : undefined,
    streamRel: streamRel || undefined,
    playMode: playMode.value,
    quality,
  }
  if (resumePreviousQueue) {
    // 服务端用旧会话队列接在当前曲后面；本机列表仅作无旧会话时的兜底
    playBody.resumePreviousQueue = true
    playBody.queue = snap.queue
    playBody.index = snap.index
  } else {
    playBody.queue = snap.queue
    playBody.index = snap.index
  }
  const res = await api.dlna.play(playBody)
  dlnaServerOwned = res?.serverOwned !== false
  if (res?.xiaomi || res?.wallClockOnly || episodeId) dlnaWallClockOnly = true
  pauseLocalPlayback()
  const castDur = Number(res?.duration) || 0
  ensureCastDuration(t, castDur)
  if (castDur > 1) {
    duration.value = castDur
    if (currentPlaying.value) {
      currentPlaying.value = {
        ...currentPlaying.value,
        duration: castDur,
        interval: currentPlaying.value.interval || castDur,
      }
    }
  }
  // 插播时不要用本机列表覆盖服务端会话；整表投送则先同步一次再解除跟投
  if (!resumePreviousQueue) {
    try {
      await api.dlna.session({
        udn: target,
        queue: snap.queue,
        playMode: playMode.value,
        quality: getPlayQuality(),
      })
    } catch {}
  }
  if (episodeId) flushPodcastProgress({ force: true, reset: true })
  const sessionUdns = Array.isArray(res?.session?.udns) ? res.session.udns : []
  const mergedUdns = sessionUdns.length
    ? sessionUdns
    : [...new Set([...(dlnaServerCast.value?.udns || []), target].filter(Boolean))]
  setDlnaServerCast({
    active: true,
    udn: target,
    udns: mergedUdns,
    deviceName: dlnaCastingDeviceName.value || opts.deviceName || opts.name || '投屏设备',
    item: t,
    paused: false,
    queue: resumePreviousQueue ? (dlnaServerCast.value?.queue || snap.queue) : snap.queue,
    index: resumePreviousQueue ? 0 : snap.index,
    playMode: playMode.value,
  })
  // 投屏交给服务端后解除本机跟投，本地可继续试听
  releaseDlnaLocalControl()
  isPaused.value = true
  saveQueueState()
  updateMediaSession()
}

async function handoffToDlnaIfCasting() {
  // 投屏由服务端会话独立运行；本机换歌/试听不再自动跟投到电视
  if (dlnaCastingUdn.value) releaseDlnaLocalControl()
}

function resolveTrackDurationSec(item) {
  if (!item) return 0
  return parseIntervalToSeconds(item.interval)
    || parseIntervalToSeconds(item.duration)
    || parseIntervalToSeconds(item.durationSec)
    || parseIntervalToSeconds(item.progress?.durationSec)
    || 0
}

/** 投屏/播客：尽量把总时长写进 duration ref，供进度条显示 */
function ensureCastDuration(track, extraSec = 0) {
  const fromTrack = resolveTrackDurationSec(track)
  const fromAudio = (audio && Number.isFinite(audio.duration) && audio.duration > 1 && audio.duration < 86400)
    ? Number(audio.duration)
    : 0
  const fromExtra = Number(extraSec) || 0
  const fromRef = Number(duration.value) || 0
  const best = Math.max(fromTrack, fromAudio, fromExtra, fromRef > 1 ? fromRef : 0)
  if (best > 1) {
    duration.value = best
    // 同步到当前曲，避免后续 fallback 又丢
    if (currentPlaying.value && resolveTrackDurationSec(currentPlaying.value) < 1) {
      currentPlaying.value = {
        ...currentPlaying.value,
        duration: best,
        interval: currentPlaying.value.interval || best,
      }
    }
  }
  return best
}

/**
 * 进度条总时长（对齐 lxserver）：
 * 有限的 audio/同步后的 duration 为准；仅在媒体尚未给出时长时用曲目元数据占位。
 * 不再与 meta Math.max，避免错误元数据把进度条总时长带偏。
 */
export const displayDuration = computed(() => {
  const d = Number(duration.value)
  if (Number.isFinite(d) && d > 0) return d
  return resolveTrackDurationSec(currentPlaying.value) || 0
})

/** 进度条用：已缓冲比例 0–1 */
export const bufferedRatio = computed(() => {
  const dur = Number(displayDuration.value) || 0
  if (!(dur > 0)) return 0
  return Math.min(1, Math.max(0, (Number(bufferedEnd.value) || 0) / dur))
})

/** 读取 audio.buffered 中覆盖当前播放点的末端（秒） */
function readBufferedEndSec(el = audio) {
  if (!el) return 0
  try {
    const ranges = el.buffered
    if (!ranges || ranges.length === 0) return 0
    const t = Number(el.currentTime) || 0
    let end = 0
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i)
      const stop = ranges.end(i)
      if (t >= start - 0.35 && t <= stop + 0.05) {
        end = Math.max(end, stop)
      } else if (start >= t && end <= 0) {
        // 尚未开始播：取第一段可播缓冲
        end = Math.max(end, stop)
      }
    }
    // 若当前点不在任何 range（seek 后空窗），仍展示已拉到的最远缓冲
    if (end <= 0) {
      for (let i = 0; i < ranges.length; i++) {
        end = Math.max(end, ranges.end(i))
      }
    }
    return end
  } catch {
    return 0
  }
}

function syncBufferedFromAudio() {
  if (!audio || !hasMediaSrc) {
    bufferedEnd.value = 0
    return
  }
  const nativeEnd = readBufferedEndSec(audio)
  const dur = Number(displayDuration.value) || Number(duration.value) || Number(audio.duration) || 0
  const end = playbackAhead
    ? playbackAhead.mergeBufferedEnd(nativeEnd, dur)
    : nativeEnd
  if (end > 0 || bufferedEnd.value > 0) bufferedEnd.value = end
}

/** 把后台预取到的 blob 接到当前播放位置，后续不再依赖慢速原生分段缓冲 */
async function promotePlaybackAheadBlob(blobUrl, { complete = false } = {}) {
  if (!audio || !blobUrl || !hasMediaSrc || playbackAheadPromoting) return
  if (dlnaCastingUdn.value || isPaused.value && !isBuffering.value) return
  const t = Number(audio.currentTime) || Number(currentTime.value) || 0
  const nativeAhead = Math.max(0, readBufferedEndSec(audio) - t)
  // 原生缓冲还很充足且预取未完成时不必打断；贴着尾巴或已下完则提升
  if (!complete && nativeAhead >= 18) return
  playbackAheadPromoting = true
  const wantPlay = !isPaused.value || isBuffering.value
  suppressAudioFocusPause += 1
  seekInProgress = true
  try {
    const mustRecreate = isMainAudioTapped() || isMediaElementBound(audio)
    if (mustRecreate) {
      recreateMainAudioElement()
      teardownPlaybackGraph({ closeContext: true })
      applyAudioOutput()
    } else {
      invalidatePlaybackGraph()
      resetAudioBeforeLoad(audio)
    }
    applyAudioCrossOrigin(audio, blobUrl)
    audio.src = blobUrl
    hasMediaSrc = true
    try { audio.load() } catch {}
    await waitForAudioReady(blobUrl, { isLocal: true, preferCanPlay: true })
    try {
      audio.currentTime = t
      currentTime.value = t
    } catch {}
    if (wantPlay && !dlnaCastingUdn.value) {
      beginPlaybackBuffer()
      try { await audio.play() } catch {}
      isPaused.value = false
      endPlaybackBuffer()
    }
    noteMidStallProgress(audio.currentTime || t)
    armMidStallWatch({ resetClock: true })
    syncBufferedFromAudio()
  } catch {
    // 提升失败则继续用原来的流式地址逻辑（若元素已坏，交 mid-stall 恢复）
  } finally {
    seekInProgress = false
    playbackAheadPromoting = false
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
}

/** 网络曲 / 本机文件共用：后台全速拉流，避免贴着原生 Range 尾巴才续下一段 */
function startNetworkPlaybackAhead(authedUrl, { quality = '', localDirectRemote = false } = {}) {
  stopPlaybackAhead()
  if (!authedUrl || /^(blob:|data:)/i.test(authedUrl)) return
  // 手机端：预取与 <audio> 抢同一条流，几秒就会 underrun 卡一下；中途 promote 换 blob 也会顿挫
  if (isMobileAudioClient() || isTouchMobileDevice()) return
  // 公网本地原格式：预取整轨会与原生 Range 抢带宽，首开更慢甚至卡死；让 <audio> 独占
  if (localDirectRemote) return
  playbackAheadUrl = authedUrl
  playbackAhead = startPlaybackAheadPrefetch({
    url: authedUrl,
    quality,
    getCurrentTime: () => Number(audio?.currentTime) || Number(currentTime.value) || 0,
    getDuration: () => Number(displayDuration.value) || Number(duration.value) || Number(audio?.duration) || 0,
    onProgress: ({ estimatedSec }) => {
      playbackAheadEstimatedSec = Number(estimatedSec) || 0
      syncBufferedFromAudio()
    },
    onPromote: (blobUrl, meta) => {
      if (playbackAheadUrl !== authedUrl) return
      promotePlaybackAheadBlob(blobUrl, { complete: Boolean(meta?.complete) }).catch(() => {})
    },
  })
}

function parseIntervalToSeconds(interval) {
  // 与试听检测同源：兼容 mm:ss、纯秒、以及 >10000 的毫秒值
  return parseClipDuration(interval)
}

function readSeekableEndSec(el = audio) {
  if (!el) return 0
  try {
    const ranges = el.seekable
    if (!ranges || ranges.length === 0) return 0
    return Number(ranges.end(ranges.length - 1)) || 0
  } catch {
    return 0
  }
}

/** 媒体真实可播范围（秒）：duration / seekable / buffered 取最大可信值 */
function resolveMediaExtentSec(el = audio) {
  if (!el) return 0
  const dur = Number(el.duration)
  const mediaDur = (Number.isFinite(dur) && dur > 0 && dur < 86400) ? dur : 0
  const seekEnd = readSeekableEndSec(el)
  const bufEnd = readBufferedEndSec(el)
  const extent = Math.max(mediaDur, seekEnd > 1 ? seekEnd : 0, bufEnd > 1 ? bufEnd : 0)
  return (extent > 0 && extent < 86400) ? extent : mediaDur
}

/**
 * 与 lxserver 一致：进度总时长 = 有限的 audio.duration；未就绪时才用元数据占位。
 * 手机拖动时差的根因是「进度条用 duration.value、seek 用 audio.duration」两套钟；
 * 这里强制把 duration.value 镜成浏览器时长，供条/换算/clamp 共用。
 */
function syncDurationFromAudio() {
  if (!audio) return
  const activeTrackKey = getTrackKey(currentPlaying.value, currentPlayPlatform.value || '')
  const playingTime = Number(audio.currentTime) || 0
  const browserDuration = Number(audio.duration)
  const browserOk = Number.isFinite(browserDuration) && browserDuration > 0 && browserDuration < 86400
  const hasVerified = verifiedAudioDuration.trackKey === activeTrackKey && verifiedAudioDuration.seconds > 0

  if (hasVerified) {
    if (
      !verifiedAudioDuration.durationMismatchLogged
      && browserOk
      && Math.abs(browserDuration - verifiedAudioDuration.sourceSeconds) >= 1.5
    ) {
      logPlayerIssue('warn', 'source and browser durations differ', {
        event: 'duration.source-browser-mismatch',
        sourceDurationSec: verifiedAudioDuration.sourceSeconds,
        browserDurationSec: browserDuration,
        currentTimeSec: playingTime,
        source: currentPlayPlatform.value,
      })
      verifiedAudioDuration.durationMismatchLogged = true
    }
    if (browserOk) {
      // 浏览器一旦给出有限时长：scrub 时钟只能跟它走（可随 VBR 上修，不跟偏长 meta）
      let next = browserDuration
      if (playingTime > next + 0.25) next = playingTime + 0.35
      if (next > verifiedAudioDuration.seconds + 0.35 && !verifiedAudioDuration.underreportedLogged) {
        logPlayerIssue('warn', 'audio playback exceeded reported duration', {
          event: 'duration.underreported',
          sourceDurationSec: verifiedAudioDuration.sourceSeconds || verifiedAudioDuration.seconds,
          browserDurationSec: browserDuration,
          currentTimeSec: playingTime,
          source: currentPlayPlatform.value,
        })
        verifiedAudioDuration.underreportedLogged = true
      }
      verifiedAudioDuration.seconds = next
      duration.value = next
      return
    }
    // 媒体时长未就绪：保留 probe/meta 占位
    duration.value = verifiedAudioDuration.seconds
    return
  }

  // Infinity / NaN：保留占位
  if (!browserOk) return

  // 投屏播客：流式 audio 可能短暂报错时长，优先 RSS 元数据
  if (dlnaCastingUdn.value && getPodcastEpisodeId(currentPlaying.value)) {
    const meta = resolveTrackDurationSec(currentPlaying.value)
    if (meta > 1) {
      duration.value = meta
      return
    }
  }

  // VBR 中段偶发大幅缩水且未到「新时长」尽头：忽略一次错报
  const prev = Number(duration.value) || 0
  if (prev > 8 && browserDuration + 1.5 < prev && playingTime > 5 && playingTime + 2 < browserDuration) {
    const extent = resolveMediaExtentSec(audio)
    if (extent >= prev - 0.5) return
  }
  duration.value = browserDuration
}

function applyDurationFallback(item, { force = false } = {}) {
  const fallback = resolveTrackDurationSec(item)
  if (fallback <= 0) return
  if (force || !(duration.value && isFinite(duration.value) && duration.value > 0)) {
    duration.value = fallback
  }
}

let previewSwitchToken = 0
let previewSwitchInFlight = false

function waitForAudioDuration(timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!audio) {
      resolve(0)
      return
    }
    const ready = () => {
      const d = Number(audio.duration)
      return d > 0 && isFinite(d) ? d : 0
    }
    const now = ready()
    if (now > 0) {
      resolve(now)
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ready())
    }
    const cleanup = () => {
      clearTimeout(timer)
      audio?.removeEventListener('loadedmetadata', finish)
      audio?.removeEventListener('durationchange', finish)
    }
    const timer = setTimeout(finish, timeoutMs)
    audio.addEventListener('loadedmetadata', finish)
    audio.addEventListener('durationchange', finish)
  })
}

function normalizeMatchText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\[【].*?[\]】]/g, '')
    .replace(/\s+/g, '')
    .trim()
}

function trackNameArtistScore(candidate, name, artist) {
  const cn = normalizeMatchText(candidate?.name || candidate?.songname || '')
  const ca = normalizeMatchText(candidate?.singer || candidate?.artist || '')
  const n = normalizeMatchText(name)
  const a = normalizeMatchText(artist)
  if (!cn || !n) return 0
  let score = 0
  if (cn === n) score += 100
  else if (cn.includes(n) || n.includes(cn)) score += 60
  else return 0
  if (a && ca) {
    if (ca === a || ca.includes(a) || a.includes(ca)) score += 40
    else score += 5
  }
  return score
}

/** MusicFree 分片平台勿与内置 tx/wy 等互搜，否则会误播成歌 */
function shouldSkipCrossPlatformMatch(fromSource, toPlatform) {
  const from = String(fromSource || '')
  const to = String(toPlatform || '')
  if (from === 'radio' || from === 'podcast' || to === 'radio' || to === 'podcast') return true
  return isMusicFreePlatformKey(fromSource) || isMusicFreePlatformKey(toPlatform)
}

async function findCrossPlatformMatch(item, platform) {
  // 电台/播客禁止按名称去音源搜歌
  if (isRadioItem(item) || isPodcastItem(item) || queueSource.value === 'radio' || queueSource.value === 'podcast') {
    return null
  }
  const name = String(item?.name || '').trim()
  const artist = String(item?.singer || item?.artist || '').trim()
  if (!name) return null
  const keyword = [name, artist].filter(Boolean).join(' ')
  try {
    const res = await api.search.search(keyword, platform, 1, { timeout: 15000 })
    const list = res?.data?.list || res?.list || []
    if (!Array.isArray(list) || !list.length) return null
    let best = null
    let bestScore = 0
    for (const row of list.slice(0, 12)) {
      const score = trackNameArtistScore(row, name, artist)
      if (score > bestScore) {
        bestScore = score
        best = row
      }
    }
    if (!best || bestScore < 60) return null
    return cleanTrackItem({ ...best, source: platform })
  } catch {
    return null
  }
}

/** 激活音源列表短缓存，避免每次点播放都先打一轮 /source/active */
let activeSourceStateCache = null
let activeSourceStateCacheAt = 0
const ACTIVE_SOURCE_STATE_TTL_MS = 20_000

/** 探针等级：越靠前越优先参与取链 */
const PROBE_LEVEL_RANK = {
  ok: 0,
  watch: 1,
  unknown: 2,
  fail: 3,
  down: 4,
}

async function fetchActiveSourceState({ force = false } = {}) {
  const now = Date.now()
  if (
    !force
    && activeSourceStateCache
    && (now - activeSourceStateCacheAt) < ACTIVE_SOURCE_STATE_TTL_MS
  ) {
    return activeSourceStateCache
  }
  try {
    const res = await api.source.active()
    activeSourceStateCache = {
      ids: Array.isArray(res?.ids) ? res.ids.map(String).filter(Boolean) : [],
      list: Array.isArray(res?.list) ? res.list : [],
      probe: (res?.probe && typeof res.probe === 'object') ? res.probe : {},
    }
    activeSourceStateCacheAt = now
    return activeSourceStateCache
  } catch {
    if (activeSourceStateCache) return activeSourceStateCache
    return { ids: [], list: [], probe: {} }
  }
}

/**
 * 某音源应尝试的平台列表（未排序）：声明平台；onlyCurrent 时仅当前曲目平台。
 */
function platformsForActiveSource(activeState, sourceId, {
  currentPlatform = '',
  onlyCurrent = false,
} = {}) {
  const cur = String(currentPlatform || '').trim()
  if (onlyCurrent) return cur && cur !== 'local' ? [cur] : []

  const entry = (activeState?.list || []).find((s) => String(s?.id) === String(sourceId))
  const declared = Object.keys(entry?.sources || {}).filter((k) => k && k !== 'local')
  const base = declared.length
    ? declared
    : Object.keys(PLATFORM_LABELS).filter((k) => k && k !== 'local')
  const rest = base.filter((k) => k !== cur)
  if (cur && cur !== 'local') {
    // 当前平台即使未出现在声明里也纳入（脚本声明可能不完整）；最终顺序由测速决定
    return [cur, ...rest]
  }
  return rest
}

function probeCellFor(activeState, sourceId, platform) {
  const plats = activeState?.probe?.[String(sourceId || '')]?.platforms
  if (!Array.isArray(plats) || !plats.length) return null
  const key = String(platform || '').trim().toLowerCase()
  return plats.find((p) => String(p?.id || '').toLowerCase() === key) || null
}

function probeLatencyMs(cell) {
  if (!cell) return Number.MAX_SAFE_INTEGER
  const level = String(cell.level || 'unknown')
  if (level === 'fail' || level === 'down') return Number.MAX_SAFE_INTEGER
  const last = Number(cell.lastMs) || 0
  const avg = Number(cell.avgMs) || 0
  if (cell.recentOk && last > 0) return last
  if (avg > 0) return avg
  if (last > 0) return last
  return Number.MAX_SAFE_INTEGER
}

/**
 * 播放取链默认顺序：按监测取链耗时（快→慢），不以激活列表/音源人为排序。
 * 无测速数据时：当前曲目平台优先，再按激活列表次序。
 */
function buildSpeedOrderedPlayAttempts(activeState, {
  currentPlatform = '',
  onlyCurrent = false,
  enabledPlatSet = null,
} = {}) {
  const ids = Array.isArray(activeState?.ids) ? activeState.ids.map(String).filter(Boolean) : []
  const cur = String(currentPlatform || '').trim()
  const attempts = []

  for (let ai = 0; ai < ids.length; ai++) {
    const sourceApiId = ids[ai]
    let platforms = platformsForActiveSource(activeState, sourceApiId, {
      currentPlatform: cur,
      onlyCurrent,
    })
    if (!platforms.length && isMusicFreePlatformKey(cur)) continue
    if (!platforms.length) platforms = cur && cur !== 'local' ? [cur] : []
    if (enabledPlatSet) {
      platforms = platforms.filter((p) => enabledPlatSet.has(p))
      // 当前曲目平台已关：勿再撞关闭平台
      if (cur && !enabledPlatSet.has(cur)) {
        platforms = platforms.filter((p) => p !== cur)
      }
    }
    for (const platform of platforms) {
      if (!platform || platform === 'local') continue
      const cell = probeCellFor(activeState, sourceApiId, platform)
      const level = String(cell?.level || 'unknown')
      attempts.push({
        sourceApiId,
        platform,
        level,
        levelRank: PROBE_LEVEL_RANK[level] ?? PROBE_LEVEL_RANK.unknown,
        ms: probeLatencyMs(cell),
        isCurrent: platform === cur,
        activationIdx: ai,
      })
    }
  }

  attempts.sort((a, b) => {
    if (a.levelRank !== b.levelRank) return a.levelRank - b.levelRank
    if (a.ms !== b.ms) return a.ms - b.ms
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    if (a.activationIdx !== b.activationIdx) return a.activationIdx - b.activationIdx
    return String(a.platform).localeCompare(String(b.platform))
  })
  return attempts
}

function buildPlayQualityLadder(preferred = getPlayQuality(), item = null) {
  const pref = normalizeListenQuality(preferred)
  // 原格式：优先曲目声明的最高档，再按阶梯回退（并保留 320k/128k 兜底）
  if (pref === PLAY_QUALITY_ORIGINAL) {
    const available = listTrackQualities(item)
    if (available.length) {
      const ordered = QUALITY_ORDER.filter((q) => available.includes(q))
      const tail = ['320k', '128k'].filter((q) => !ordered.includes(q))
      return [...ordered, ...tail]
    }
    // 无声明时从 FLAC 起试，不再默认冲母带/杜比
    return ['flac', '320k', '128k']
  }
  // 固定档：只在 FLAC → 320 → 128 内向下回退
  const listenLadder = ['flac', '320k', '128k']
  const prefIdx = listenLadder.indexOf(pref)
  if (prefIdx < 0) return [pref, ...listenLadder]
  return listenLadder.slice(prefIdx)
}

async function playUrlAndVerifyFull(item, source, {
  skipSourceIds = [],
  sourceApiId = '',
  intent,
  quality,
} = {}) {
  const q = quality || resolveTrackPlayQuality(item)
  clearCachedPlayUrl(item, source, q, sourceApiId)
  let resolvedSourceApiId = sourceApiId
  const url = await resolvePlayUrl(item, source, q, {
    skipSourceIds,
    sourceApiId: sourceApiId || undefined,
    onResolvedMeta: (meta) => { resolvedSourceApiId = meta.sourceApiId || resolvedSourceApiId },
    intent,
    // 指定音源≠强制清缓存；仅换源跳过列表 / 显式刷新时才 bypass
    refresh: Boolean(skipSourceIds?.length),
  })
  if (!url) return { ok: false }
  if (intent != null && intent !== playIntentToken) return { ok: false, aborted: true }
  let activeUrl = url
  try {
    await startPlaybackFromUrl(activeUrl, { item, source, isLocal: false, quality: q, sourceApiId: resolvedSourceApiId })
  } catch (e) {
    if (e?.aborted || (intent != null && intent !== playIntentToken)) throw e
    if (isPlayProxyUrl(activeUrl) || isAutoplayBlockedError(e) || !isRetryablePlayError(e)) throw e
    const companion = getPlayUrlCompanion(playUrlCacheKey(item, source, q, resolvedSourceApiId))
    const proxyUrl = companion?.proxyUrl || buildClientPlayProxyUrl(companion?.directUrl || activeUrl, source)
    if (!proxyUrl || urlsMatch(proxyUrl, activeUrl)) throw e
    recoverPlaybackPipeline(getTrackKey(item, source), item, source, q, resolvedSourceApiId)
    activeUrl = proxyUrl
    await startPlaybackFromUrl(activeUrl, { item, source, isLocal: false, quality: q, sourceApiId: resolvedSourceApiId })
  }
  const actual = await waitForAudioDuration()
  const expected = parseClipDuration(item.interval || item.duration)
  const preview = detectPreviewClip(actual, expected)
  const sourceId = resolvedSourceApiId || currentPlaySourceApiId || sourceApiId || ''
  const platform = item.source || source || ''
  const reportSongId = item.songId || item.songmid || item.hash || item.copyrightId || item.id || ''
  if (sourceId) {
    api.source.reportHealth(sourceId, Boolean(preview), platform, {
      actualSec: actual,
      expectedSec: expected,
      songId: reportSongId,
      quality: q,
    }).catch(() => {})
  }
  if (preview) {
    clearCachedPlayUrl(item, source, q, sourceId)
    return { ok: false, preview, sourceId, platform }
  }
  setCachedPlayUrl(item, source, q, activeUrl, sourceId)
  setCurrentPlayMeta({ platform: platform || source || '', quality: q })
  return { ok: true, platform, sourceId, quality: q }
}

function applyOnlineQueueSwitch(match, plat) {
  // 若仍停在电台/播客队列却切到歌曲平台，先退出特殊队列，避免「直播中」徽章套在歌曲上
  if (queueSource.value === 'radio' && !isRadioItem(match, plat)) {
    exitRadioQueueMode({ restore: false })
  } else if (queueSource.value === 'podcast' && !isPodcastItem(match, plat)) {
    exitPodcastQueueMode({ restore: false })
  }
  const cleaned = cleanTrackItem({ ...match, source: plat })
  const key = getTrackKey(cleaned, plat)
  const qi = currentQueueIndex.value
  if (qi >= 0 && playQueue.value[qi]) {
    playQueue.value[qi] = { key, item: cleaned, source: plat }
  }
  currentPlaying.value = cleaned
  currentPlayPlatform.value = plat
  return { cleaned, key }
}

/**
 * 试听片段自动切换：保持试听音质优先；
 * 按监测取链速度（快→慢）遍历音源×平台，再降档。
 */
async function autoSwitchFromPreview(item, source, failedSourceId) {
  const token = ++previewSwitchToken
  const intent = playIntentToken
  const preferred = getPlayQuality()
  const qualityLadder = buildPlayQualityLadder(preferred, item)
  showPlayerNotice('检测到试听时长，正在按取链速度切换查找…', 10000)

  const activeState = await fetchActiveSourceState()
  let attempts = buildSpeedOrderedPlayAttempts(activeState, {
    currentPlatform: source,
    onlyCurrent: !crossPlatformSupplement.value,
  })
  if (!attempts.length && failedSourceId) {
    attempts = [{ sourceApiId: failedSourceId, platform: source }]
  }
  if (!attempts.length) {
    attempts = [{ sourceApiId: '', platform: source }]
  }

  for (const q of qualityLadder) {
    let noticedSlowFallback = false
    for (let ai = 0; ai < attempts.length; ai++) {
      const sid = attempts[ai].sourceApiId
      const plat = attempts[ai].platform
      if (token !== previewSwitchToken || intent !== playIntentToken) return false
      // 已确认试听的组合跳过
      if (sid && sid === failedSourceId && plat === source && q === preferred) continue

      let playItem = item
      let playSource = source
      if (plat !== source) {
        if (shouldSkipCrossPlatformMatch(source, plat)) continue
        const match = await findCrossPlatformMatch(item, plat)
        if (!match) continue
        playItem = match
        playSource = plat
      }

      try {
        const skipForAttempt = playSource === source && failedSourceId && (!sid || sid !== failedSourceId)
          ? [failedSourceId]
          : []
        const result = await playUrlAndVerifyFull(playItem, playSource, {
          intent,
          quality: q,
          sourceApiId: sid || undefined,
          skipSourceIds: skipForAttempt,
        })
        if (token !== previewSwitchToken || intent !== playIntentToken) return false
        if (result.aborted) return false
        if (!result.ok) continue

        if (playSource !== source) {
          const { cleaned, key } = applyOnlineQueueSwitch(playItem, playSource)
          previewWarnedTrackKey = key
          ensureLyricsForTrack(cleaned, playSource, key)
          saveQueueState()
          showPlayerNotice(`已切换至 ${platformLabel(playSource)}，完整播放（${playQualityLabel(q)}）`, 6000)
        } else {
          setCurrentPlayMeta({ platform: playSource, quality: q })
          previewWarnedTrackKey = getTrackKey(item, source)
          showPlayerNotice(`已切换音源，完整播放（${platformLabel(playSource)} · ${playQualityLabel(q)}）`, 5000)
        }
        return true
      } catch {
        // try next faster→slower attempt / quality
      }

      if (!noticedSlowFallback && ai === 0 && q === preferred && attempts.length > 1) {
        noticedSlowFallback = true
        showPlayerNotice('较快音源不可用，正在按测速依次尝试…', 6000)
      }
    }
  }

  if (token === previewSwitchToken && intent === playIntentToken) {
    // No complete source was found. Stop the preview and move on silently.
    previewWarnedTrackKey = getTrackKey(item, source)
    try { audio?.pause() } catch {}
    isPaused.value = true
    await playNextAuto()
  }
  return false
}

function maybeWarnPreviewClip(item, source) {
  if (!item || isLocalTrack(item, source)) return
  // 直播电台 / 播客不是点播曲目，禁止按「试听片段」去切酷我等音源
  if (isRadioItem(item, source) || isPodcastItem(item, source)) return
  const trackKey = getTrackKey(item, source)
  if (!trackKey || previewWarnedTrackKey === trackKey) return
  // 只用真实音频元数据时长，避免被曲目标注时长回退污染
  const actual = audio?.duration
  if (!(actual > 0 && isFinite(actual))) return
  const expected = parseClipDuration(item.interval || item.duration)
  const info = detectPreviewClip(actual, expected)
  const sourceId = currentPlaySourceApiId
  const platform = item.source || source || ''
  const reportSongId = item.songId || item.songmid || item.hash || item.copyrightId || item.id || ''
  const reportQuality = currentPlayQuality.value || resolveTrackPlayQuality(item) || getPlayQuality() || ''
  const reportExtra = {
    actualSec: actual,
    expectedSec: expected,
    songId: reportSongId,
    quality: reportQuality,
  }
  if (info) {
    if (sourceId) api.source.reportHealth(sourceId, true, platform, reportExtra).catch(() => {})
    if (previewSwitchInFlight) {
      previewWarnedTrackKey = trackKey
      try { audio?.pause() } catch {}
      isPaused.value = true
      return
    }
    previewSwitchInFlight = true
    const switchIntent = playIntentToken
    // Don't let a known preview/ad clip play while alternate sources are being checked.
    try { audio?.pause() } catch {}
    isPaused.value = true
    autoSwitchFromPreview(item, source, sourceId)
      .then((switched) => {
        if (!switched && switchIntent === playIntentToken) previewWarnedTrackKey = trackKey
      })
      .catch(() => {
        previewWarnedTrackKey = trackKey
        if (playIntentToken !== switchIntent) return
        try { audio?.pause() } catch {}
        isPaused.value = true
        return playNextAuto()
      })
      .finally(() => {
        previewSwitchInFlight = false
      })
    return
  }
  previewWarnedTrackKey = trackKey
  if (sourceId) api.source.reportHealth(sourceId, false, platform, reportExtra).catch(() => {})
}

function pickRandomIndex(exclude = -1) {
  const len = playQueue.value.length
  if (len <= 0) return -1
  if (len === 1) return 0
  let idx
  do { idx = Math.floor(Math.random() * len) } while (idx === exclude)
  return idx
}

function resolveNextIndex(fromAuto = false) {
  const len = playQueue.value.length
  if (!len) return -1
  if (playMode.value === 'random') return pickRandomIndex(currentQueueIndex.value)
  let next = currentQueueIndex.value + 1
  if (next >= len) {
    if (playMode.value === 'loop') next = 0
    else if (fromAuto) return -1
    else return -1
  }
  return next
}

/**
 * 曾用于曲终前提前切歌；时长低估时会「时间先走完、歌还没唱完」就被切走。
 * 现改为：只校正显示时长，真正切歌交给 audio 的 ended 事件。
 */
function maybeAdvanceNearEnd() {
  if (!audio || isSilentUnlockPlayback(audio) || dlnaCastingUdn.value) return
  if (audio.paused || audio.ended || isPaused.value) return
  // 仍在播就只抬高总时长，绝不按偏短 duration 触发 onTrackEnded
  syncDurationFromAudio()
}

/** 临近曲终时预取下一曲播放链，缩短 ended→play 空窗（黑屏连播关键） */
function maybePrefetchNextPlayUrl() {
  if (nextUrlPrefetchInFlight || dlnaCastingUdn.value) return
  if (isPaused.value || !audio || audio.paused || audio.ended) return
  if (isSilentUnlockPlayback(audio)) return
  if (playMode.value === 'single') return
  if (loadingPlay.value || endedHandling) return

  // 预取可用显示时长；切歌判定仍只信 media duration（见 maybeAdvanceNearEnd）
  const dur = Math.max(
    Number.isFinite(Number(audio.duration)) ? Number(audio.duration) : 0,
    Number(duration.value) || 0,
    resolveMediaExtentSec(audio),
  )
  const t = Number(audio.currentTime) || 0
  // 黑屏/手机：更早预取（末尾约 2 分钟），前台仍约 50s
  const prefetchWindowSec = (isDocumentHidden() || isTouchMobileDevice()) ? 120 : 50
  if (!(dur > 8) || t < Math.max(4, dur - prefetchWindowSec)) return

  const nextIdx = resolveNextIndex(true)
  if (nextIdx < 0) return
  const entry = playQueue.value[nextIdx]
  if (!entry?.item) return
  if (queueEntryPluginBlockReason(entry)) return

  const item = entry.item
  const source = entry.source || item.source || ''
  const trackKey = getTrackKey(item, source)
  if (nextUrlPrefetchKey === trackKey) return

  const preferredQuality = getPlayQuality()
  const isLocal = isLocalTrack(item, source)
  const isRadio = isRadioItem(item, source)
  const isPodcast = !isRadio && isPodcastItem(item, source)
  const quality = (isLocal || isRadio || isPodcast)
    ? preferredQuality
    : resolveTrackPlayQuality(item, preferredQuality)
  const localSmooth = isLocal && shouldTranscodeLocalExt(
    fileExtOf(getTrackFilePath(item)),
    {},
  )
  const cacheQuality = localSmooth ? `${String(quality || '').replace(/:smooth$/, '')}:smooth` : quality
  if (getCachedPlayUrl(item, source, cacheQuality, currentPlaySourceApiId) || getCachedPlayUrl(item, source, quality, currentPlaySourceApiId)) {
    nextUrlPrefetchKey = trackKey
    return
  }

  nextUrlPrefetchKey = trackKey
  nextUrlPrefetchInFlight = true
  const intentAtStart = playIntentToken
  let resolvedSourceApiId = ''
  resolvePlayUrl(item, source, quality, {
    intent: intentAtStart,
    onResolvedMeta: (meta) => { resolvedSourceApiId = meta.sourceApiId || '' },
  })
    .then((url) => {
      if (!url || intentAtStart !== playIntentToken) return
      rememberLoadedPlayUrl(item, source, url, cacheQuality, resolvedSourceApiId)
      if (cacheQuality !== quality) rememberLoadedPlayUrl(item, source, url, quality, resolvedSourceApiId)
    })
    .catch(() => {
      if (nextUrlPrefetchKey === trackKey) nextUrlPrefetchKey = ''
    })
    .finally(() => {
      nextUrlPrefetchInFlight = false
    })
}

export function getTrackKey(item, source) {
  const filePath = getTrackFilePath(item)
  if (filePath) return `local:${filePath}`
  const podcastId = item?.podcastEpisodeId || (item?.source === 'podcast' || source === 'podcast' ? item?.id : '')
  if (podcastId) return `podcast:${podcastId}`
  const radioId = item?.radioStationId || (item?.source === 'radio' || source === 'radio' ? item?.id : '')
  if (radioId) return `radio:${radioId}`
  if (item?.key) return String(item.key)
  const id = item?.songmid || item?.hash || item?.songId || item?.musicId || item?.copyrightId || item?.id
  const src = item?.source || source || ''
  return `${src}:${id}`
}

export function initPlayer() {
  if (inited) return
  inited = true

  // 开发热更新 / 重复注入：清掉宿主里仍在响的旧 <audio>
  try {
    const host = document.getElementById('lemon-audio-host')
    if (host) {
      for (const el of [...host.querySelectorAll('audio')]) {
        hardStopAudioElement(el, { clearSrc: true })
        try { el.remove() } catch {}
      }
    }
  } catch {}
  clearMediaAudioCache()

  audio = createAudioElement()
  bindHtmlMediaUnlockGestures()
  try {
    const savedVolRaw = localStorage.getItem(VOLUME_KEY)
    const savedMute = localStorage.getItem(MUTE_KEY)
    if (savedVolRaw != null && savedVolRaw !== '') {
      const savedVol = Number(savedVolRaw)
      if (Number.isFinite(savedVol) && savedVol > 0.001) {
        volume.value = Math.min(1, Math.max(0, Math.round(savedVol * 100) / 100))
        volumeBeforeMute = volume.value
      } else if (Number.isFinite(savedVol) && savedVol <= 0.001) {
        // 兼容旧版：曾把静音存成 volume=0
        volume.value = 0.8
        volumeBeforeMute = 0.8
        isMuted.value = true
      }
    }
    if (savedMute === 'true') isMuted.value = true
    else if (savedMute === 'false') isMuted.value = false
  } catch {}
  applyAudioOutput()
  ensurePlaybackAudioSession()

  // 先同步恢复队列，再恢复会话；避免 rAF 延迟期间 beforeunload/visibility 把空队列写回
  if (!queueStateHydrated) {
    try { loadQueueState() } catch { queueStateHydrated = true }
  }
  restoreSessionState()
  ensurePlayerSettingsReady()

  window.addEventListener('beforeunload', () => {
    saveQueueState({ immediate: true })
    if (getPodcastEpisodeId(currentPlaying.value)) flushPodcastProgress({ force: true })
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveQueueState({ immediate: true })
      if (getPodcastEpisodeId(currentPlaying.value)) flushPodcastProgress({ force: true })
      // 仅手机端：切后台改原生输出并 close AudioContext（CarPlay）
      // 桌面端保留 Web Audio 直通，不在此强拆
      if (isMobileAudioClient() && audio && !isPaused.value && hasMediaSrc) {
        prepareNativeOutputForBackground().catch(() => {})
      } else if (isBackgroundPlayActive() && audio && !audio.paused && !isPaused.value) {
        syncMediaSessionPlaybackState()
        syncMediaSessionPosition()
      }
      return
    }
    restoreVisualizerAfterBackground().catch(() => {})
    // 来电挂断 / 从其它 App 回到页面：尝试自动续播
    if (pendingFocusResume && audio && hasMediaSrc && !dlnaCastingUdn.value) {
      void tryResumeAfterFocusInterrupt({ reason: 'visibility' })
    }
    // 黑屏连播曾被拦：回前台立刻续播已就绪的下一曲
    if (pendingBackgroundAutoplayResume && audio && hasMediaSrc && !dlnaCastingUdn.value) {
      pendingBackgroundAutoplayResume = false
      const roamKey = pendingRoamFinishedKey
      suppressAudioFocusPause += 1
      playAudioWithBackgroundRetry(audio)
        .then(() => {
          isPaused.value = false
          playerError.value = ''
          endPlaybackBuffer()
          if (roamKey) commitRoamFinishedRemoval(roamKey)
          syncMediaSessionPlaybackState()
          syncMediaSessionPosition()
        })
        .catch(() => {
          // 仍被拦：保持挂起，下次回前台或用户点播放再试
          pendingBackgroundAutoplayResume = true
        })
        .finally(() => {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        })
    }
    if (
      audio && !audio.paused && hasMediaSrc
      && !shouldAvoidWebAudio()
    ) {
      // 桌面：回前台恢复频谱直通
      ensureAudioContextRunning().then(() => ensurePlaybackGraph()).catch(() => {})
    } else if (
      (isBackgroundPlayActive() || isMobileAudioClient())
      && audio
      && !isPaused.value
      && !pendingFocusResume
      && !dlnaCastingUdn.value
    ) {
      if (audio.paused) {
        playAudioWithBackgroundRetry(audio)
          .then(() => {
            if (!audio || !hasMediaSrc || pendingFocusResume) return
            isPaused.value = false
            pendingBackgroundAutoplayResume = false
            playerError.value = ''
            endPlaybackBuffer()
            syncMediaSessionPlaybackState()
            syncMediaSessionPosition()
          })
          .catch(() => {
            pendingBackgroundAutoplayResume = true
            syncMediaSessionPlaybackState()
          })
      } else {
        syncMediaSessionPlaybackState()
        syncMediaSessionPosition()
      }
    }
  })
  window.addEventListener('pagehide', () => {
    if (getPodcastEpisodeId(currentPlaying.value)) flushPodcastProgress({ force: true })
    // 仅手机端关页时 close Context；桌面不主动拆 Web Audio
    if (isMobileAudioClient() && audio && !isPaused.value && hasMediaSrc) {
      prepareNativeOutputForBackground().catch(() => {})
    } else if (isMobileAudioClient() && audioCtx) {
      shutdownAudioContext()
    }
  })
  window.addEventListener('focus', () => { resumeAudioPlayback() })
  window.addEventListener('pageshow', (ev) => {
    // bfcache / 往返缓存恢复时宿主里可能残留多余 <audio>
    if (ev?.persisted) {
      silenceCachedAudioElements()
      silenceOrphanHostAudioElements({ exceptEl: audio })
    }
    resumeAudioPlayback()
  })

  onWS('dlna:now-playing', (data) => {
    if (!data) return
    applyServerNowPlaying(data)
  })
  onWS('dlna:queue-ended', (data) => {
    applyServerQueueEnded(data || {})
  })
  restoreDlnaSessionFromServer()
}

async function restoreDlnaSessionFromServer() {
  try {
    const s = await api.dlna.getSession({ queue: true })
    if (!s?.active || !s.udn) {
      setDlnaServerCast({ active: false })
      clearDlnaController()
      dlnaCastingUdn.value = ''
      return
    }
    syncDlnaServerCastFromSession(s)
    // 一律观察：刷新后也不恢复本机跟投，避免「投屏中本地不能播放」
    clearDlnaController()
    dlnaCastingUdn.value = ''
    stopDlnaProgressClock()
    stopDlnaStatusPoll()
    if (!dlnaCastingDeviceName.value) {
      rememberDlnaDeviceName(loadRememberedDlnaDeviceName() || s.deviceName || '投屏设备')
    }
  } catch {}
}

let endedHandling = false

async function onTrackEnded() {
  flushPlayStatSession({ fromAudio: true })
  // 曲终立刻入库，避免 45s 延后任务被下一首 cancel 掉
  if (currentPlaying.value) {
    flushPlayAudioCacheForTrack(
      currentPlaying.value,
      currentPlayPlatform.value || currentPlaying.value.source || 'local',
    )
  }
  // 服务端持有投屏队列时由服务端按 playMode 切歌，避免本机再 push 把会话时钟重置
  if (dlnaCastingUdn.value && dlnaServerOwned) return
  // 直播流结束：尝试同台重连，不切下一首
  if (isLiveRadioPlaying()) {
    const idx = resolveQueueIndexForCurrent()
    if (idx >= 0) {
      try {
        await playTrackAt(idx, { resumeTime: 0 })
        return
      } catch {
        isPaused.value = true
        showPlayerNotice('电台流已中断，请稍后重试', 4000)
        return
      }
    }
    isPaused.value = true
    return
  }
  // 单飞：ended 重入会叠出「当前又播 + 下一首也播」
  if (endedHandling) return
  endedHandling = true
  try {
    if (playMode.value === 'single') {
      if (dlnaCastingUdn.value) {
        await pushPlayingToDlna()
        return
      }
      if (audio) {
        audio.currentTime = 0
        applyAudioOutput()
        beginPlaybackBuffer()
        await audio.play()
        if (visualizerEnabled.value) scheduleAudioAnalyserRefresh()
        isPaused.value = false
      }
      return
    }
    if (activeDynamicList.value === ROAM_PLAYLIST_ID) {
      await playNextRoamAuto()
      return
    }
    await playNextAuto()
  } finally {
    endedHandling = false
  }
}

/** 漫游歌单自动连播：成功开播后再清已播；残歌少时自动续填 */
async function playNextRoamAuto() {
  autoAdvanceInFlight = true
  try {
    const finishedIdx = currentQueueIndex.value
    const finished = finishedIdx >= 0 ? playQueue.value[finishedIdx] : null
    const finishedKey = finished?.key || ''

    // 预留即将移除的一首，残歌阈值提前续填
    if (playQueue.value.length <= ROAM_REFILL_THRESHOLD + (finishedKey ? 1 : 0)) {
      maybeRefillRoamQueue()
    }

    if (!playQueue.value.length) {
      activeDynamicList.value = null
      isPaused.value = true
      return
    }

    const maxSkip = Math.min(playQueue.value.length, 8)
    const tried = new Set()
    for (let i = 0; i < maxSkip; i++) {
      let next
      if (playMode.value === 'random') {
        next = pickRandomIndex(finishedIdx)
      } else {
        next = finishedIdx + 1
        if (next >= playQueue.value.length) {
          if (playMode.value === 'loop') next = 0
          else {
            // 顺序播完：现在可以移除已播并停住
            if (finishedKey) commitRoamFinishedRemoval(finishedKey)
            isPaused.value = true
            return
          }
        }
      }
      if (next === finishedIdx && playQueue.value.length > 1) {
        next = (finishedIdx + 1) % playQueue.value.length
      }
      if (next < 0 || next >= playQueue.value.length) {
        isPaused.value = true
        return
      }
      if (tried.has(next)) {
        isPaused.value = true
        return
      }
      tried.add(next)
      // 插件停用等：跳过
      const entry = playQueue.value[next]
      const pluginBlock = queueEntryPluginBlockReason(entry)
      if (pluginBlock) {
        if (i === 0) showPlayerNotice(pluginBlock, 5000)
        continue
      }
      try {
        await playTrackAt(next, { fromAutoAdvance: true })
        if (finishedKey) commitRoamFinishedRemoval(finishedKey)
        return
      } catch (e) {
        if (e?.aborted) return
        if (e?.autoAdvanceBlocked || isAutoplayBlockedError(e)) {
          // 下一曲 UI 已切上但未真正开播：先别删上一首，回前台开播后再删
          pendingRoamFinishedKey = finishedKey
          pendingBackgroundAutoplayResume = true
          return
        }
        if (i === 0) showPlayerNotice('当前曲目无法播放，已跳过', 4000)
      }
    }
    isPaused.value = true
  } finally {
    autoAdvanceInFlight = false
  }
}

/**
 * 漫游模式下一首下标（已播已移除时）：列表/循环播当前位置，随机另选。
 */
function resolveNextRoamIndex() {
  const len = playQueue.value.length
  if (!len) return -1
  if (playMode.value === 'random') return pickRandomIndex(currentQueueIndex.value)
  let idx = currentQueueIndex.value
  if (idx < 0 || idx >= len) idx = 0
  return idx
}

/** 剩余不多于阈值时，从音乐库再抽 10 首追加到漫游歌单 + 播放队列 */
function maybeRefillRoamQueue() {
  if (activeDynamicList.value !== ROAM_PLAYLIST_ID) return
  const added = appendRoamTracks(randomPickLibraryTracks(ROAM_PICK_SIZE))
  for (const t of added) {
    const cleaned = cleanTrackItem({ ...t, source: t.source || 'local' })
    const src = cleaned.source || 'local'
    const key = getTrackKey(cleaned, src)
    if (playQueue.value.some(q => q.key === key)) continue
    playQueue.value.push({ key, item: cleaned, source: src })
  }
  saveQueueState()
}

function scheduleMediaErrorAutoSkip(reason = '') {
  if (mediaErrorAutoSkipTimer) clearTimeout(mediaErrorAutoSkipTimer)
  mediaErrorAutoSkipTimer = setTimeout(() => {
    mediaErrorAutoSkipTimer = null
    if (seekInProgress || mediaErrorAutoSkipInFlight) return
    if (!playQueue.value.length) {
      isPaused.value = true
      return
    }
    mediaErrorAutoSkipInFlight = true
    const localNoSmooth = isCurrentPlayLocal() && !smoothStreamEnabled.value
    const radioMode = isLiveRadioPlaying() || queueSource.value === 'radio'
    const run = async () => {
      const retried = await retryCurrentTrackBeforeSkip('error')
      if (retried) return
      if (radioMode) {
        // 电台：只切下一台或暂停，绝不落到歌曲列表
        const hasOtherRadio = playQueue.value.some((e, i) => (
          i !== currentQueueIndex.value && isRadioItem(e?.item, e?.source)
        ))
        if (hasOtherRadio) {
          showPlayerNotice('当前电台不可用，已切换下一台', 4500)
          logPlayerIssue('warn', reason || 'radio error auto-skip', { event: 'audio.error.autoskip' })
          await playNextAuto()
          return
        }
        playerError.value = '电台流暂时无法播放，请换台或稍后重试'
        isPaused.value = true
        return
      }
      showPlayerNotice(
        localNoSmooth
          ? (isLocalNetworkAccess()
            ? '本地原文件播放中断，已跳过本曲'
            : '远程本地直出中断。可在设置开启「弱网自动转码」，已跳过本曲')
          : '当前曲目各平台/音源暂不可用，已跳过',
        5500,
      )
      logPlayerIssue('warn', reason || 'media error auto-skip', { event: 'audio.error.autoskip' })
      await playNextAuto()
    }
    run()
      .catch(() => { isPaused.value = true })
      .finally(() => { mediaErrorAutoSkipInFlight = false })
  }, 350)
}

async function playNextAuto() {
  autoAdvanceInFlight = true
  try {
    try {
      const { isMoodRadioActive, playMoodRadioNext } = await import('./moodRadio.js')
      if (isMoodRadioActive()) {
        const ok = await playMoodRadioNext()
        if (ok) return
      }
    } catch {}
    if (!playQueue.value.length) {
      isPaused.value = true
      return
    }
    // 取链前保留当前真实 src：静音片保活会清 hasMediaSrc，反而丢掉连播与播放栏状态
    const radioMode = queueSource.value === 'radio'
    const maxSkip = Math.min(playQueue.value.length, 8)
    const tried = new Set()
    let skipCount = 0
    for (let i = 0; i < maxSkip; i++) {
    const prevIdx = currentQueueIndex.value
    const next = resolveNextIndex(true)
    if (next < 0) {
      isPaused.value = true
      // 顺序播完停住时，进度条回到本曲开头，避免下次点其它歌时 UI 仍停在末尾
      try {
        if (audio && !audio.paused) audio.pause()
        if (audio) audio.currentTime = 0
      } catch {}
      currentTime.value = 0
      return
    }
    // 循环模式：已因失败跳过若干首后又绕回队首 → 停播，避免「只播几首又从头」
    if (playMode.value === 'loop' && skipCount > 0 && next <= prevIdx) {
      isPaused.value = true
      showPlayerNotice(radioMode ? '其它电台暂时无法播放，已暂停' : '后续曲目暂时无法播放，已暂停', 5000)
      return
    }
    if (tried.has(next)) {
      isPaused.value = true
      return
    }
    tried.add(next)
    const entry = playQueue.value[next]
    // 电台模式：跳过队列里误入的歌曲项，避免播歌却仍挂着「直播中」
    if (radioMode && entry && !isRadioItem(entry.item, entry.source)) {
      skipCount += 1
      continue
    }
    // 插件停用：跳过网络/播客/电台项，优先落到本地曲
    const pluginBlock = queueEntryPluginBlockReason(entry)
    if (pluginBlock) {
      skipCount += 1
      if (i === 0) showPlayerNotice(pluginBlock, 5000)
      currentQueueIndex.value = next
      continue
    }
    try {
      await playTrackAt(next, { fromAutoAdvance: true })
      return
    } catch (e) {
      if (e?.aborted) return
      // 黑屏/锁屏下自动播放被拦：下一曲已切上并就绪；回前台自动续播，勿连跳
      if (e?.autoAdvanceBlocked || isAutoplayBlockedError(e)) {
        pendingBackgroundAutoplayResume = true
        return
      }
      skipCount += 1
      // 自动连播时跳过无法播放的曲目，继续下一首
      if (i === 0) {
        const tip = String(e?.message || '')
        showPlayerNotice(
          /无网络平台|插件已停用|插件商店/.test(tip)
            ? tip
            : (radioMode ? '当前电台无法播放，已跳过' : '当前曲目无法播放，已跳过'),
          5000,
        )
      }
    }
  }
  isPaused.value = true
  showPlayerNotice(radioMode ? '连续多台无法播放，已暂停' : '连续多首无法播放，已暂停', 5000)
  } finally {
    autoAdvanceInFlight = false
  }
}

function queueEntryPluginBlockReason(entry) {
  if (!entry?.item) return ''
  const src = entry.source || entry.item.source || ''
  if (isPodcastItem(entry.item, src) && !pluginFlags.value.hasPodcast) return podcastDisabledMessage()
  if (isRadioItem(entry.item, src) && !pluginFlags.value.hasRadio) return radioDisabledMessage()
  if (!isLocalTrack(entry.item, src) && !isPodcastItem(entry.item, src) && !isRadioItem(entry.item, src)
    && !canPlayOnlineTracks()) {
    return onlinePlayDisabledMessage()
  }
  return ''
}

function normalizeAudioCacheMaxMB(raw) {
  const n = Number.parseInt(String(raw ?? ''), 10)
  const allowed = AUDIO_CACHE_MAX_MB_OPTIONS.map((o) => Number(o.value))
  if (allowed.includes(n)) return n
  return 512
}

/** 从一份完整 settings 套用播放器相关项（启动时只 GET 一次） */
export async function applyPlayerSettingsFromMap(settings = {}) {
  const prevViz = visualizerEnabled.value
  const s = settings && typeof settings === 'object' ? settings : {}

  if (s['player.coverStyle'] === 'card' || s['player.coverStyle'] === 'disc') {
    coverStyle.value = s['player.coverStyle']
  }

  // 可视化已下线：强制关闭并写回设置，避免旧配置再开 WebAudio
  visualizerEnabled.value = false
  visualizerStyle.value = 'classic'
  if (s['player.visualizer'] !== 'false') {
    try { await api.settings.update({ 'player.visualizer': 'false' }) } catch {}
  }
  {
    const next = resolvePlayQualityFromSettingsMap(s)
    playQuality.value = next
    if (normalizeListenQuality(s[PLAYER_PLAY_QUALITY_KEY]) !== next) {
      try {
        await api.settings.update({ [PLAYER_PLAY_QUALITY_KEY]: next })
      } catch {}
    }
  }
  crossPlatformSupplement.value = s['download.isUseOtherSource'] !== 'false'

  if (s[PLAYER_SMOOTH_STREAM_KEY] == null) {
    try {
      const { isIosLikeDevice } = await import('../utils/device.js')
      const def = isIosLikeDevice()
      smoothStreamEnabled.value = def
      try {
        await api.settings.update({ [PLAYER_SMOOTH_STREAM_KEY]: def ? 'true' : 'false' })
      } catch {}
    } catch {
      smoothStreamEnabled.value = false
    }
  } else {
    smoothStreamEnabled.value = s[PLAYER_SMOOTH_STREAM_KEY] !== 'false'
  }

  if (s[PLAYER_AUDIO_CACHE_ENABLED_KEY] == null) {
    audioCacheEnabled.value = true
  } else {
    audioCacheEnabled.value = s[PLAYER_AUDIO_CACHE_ENABLED_KEY] !== 'false'
  }
  audioCacheMaxMB.value = normalizeAudioCacheMaxMB(s[PLAYER_AUDIO_CACHE_MAX_MB_KEY])
  setPlayAudioCachePrefs({
    enabled: audioCacheEnabled.value,
    maxBytes: audioCacheMaxMB.value * 1024 * 1024,
  })

  if (prevViz) {
    await restoreNativeAudioOutput({ releaseContext: true })
  }
  await applyBackgroundPlayMode()
}

export async function loadCoverStyle() {
  try {
    const settings = await api.settings.get()
    if (settings['player.coverStyle'] === 'card' || settings['player.coverStyle'] === 'disc') {
      coverStyle.value = settings['player.coverStyle']
    }
  } catch {}
}

export async function loadVisualizerSetting() {
  const prev = visualizerEnabled.value
  visualizerEnabled.value = false
  visualizerStyle.value = 'classic'
  try { await api.settings.update({ 'player.visualizer': 'false' }) } catch {}
  if (prev) await restoreNativeAudioOutput({ releaseContext: true })
  await applyBackgroundPlayMode()
}

export async function loadPlayQualitySetting() {
  try {
    const settings = await api.settings.get()
    playQuality.value = resolvePlayQualityFromSettingsMap(settings)
    crossPlatformSupplement.value = settings['download.isUseOtherSource'] !== 'false'
  } catch {
    playQuality.value = DEFAULT_PLAY_QUALITY
    crossPlatformSupplement.value = true
  }
}

export async function loadSmoothStreamSetting() {
  try {
    const settings = await api.settings.get()
    if (settings[PLAYER_SMOOTH_STREAM_KEY] == null) {
      const { isIosLikeDevice } = await import('../utils/device.js')
      const def = isIosLikeDevice()
      smoothStreamEnabled.value = def
      try {
        await api.settings.update({ [PLAYER_SMOOTH_STREAM_KEY]: def ? 'true' : 'false' })
      } catch {}
    } else {
      smoothStreamEnabled.value = settings[PLAYER_SMOOTH_STREAM_KEY] !== 'false'
    }
  } catch {
    try {
      const { isIosLikeDevice } = await import('../utils/device.js')
      smoothStreamEnabled.value = isIosLikeDevice()
    } catch {
      smoothStreamEnabled.value = false
    }
  }
  if (isMobileAudioClient() && smoothStreamEnabled.value && visualizerEnabled.value) {
    visualizerEnabled.value = false
    try {
      await api.settings.update({ 'player.visualizer': 'false' })
    } catch {}
    try {
      await applyBackgroundPlayMode()
    } catch {}
  }
}

export async function loadAudioCacheSetting() {
  try {
    const settings = await api.settings.get()
    if (settings[PLAYER_AUDIO_CACHE_ENABLED_KEY] == null) {
      audioCacheEnabled.value = true
    } else {
      audioCacheEnabled.value = settings[PLAYER_AUDIO_CACHE_ENABLED_KEY] !== 'false'
    }
    audioCacheMaxMB.value = normalizeAudioCacheMaxMB(settings[PLAYER_AUDIO_CACHE_MAX_MB_KEY])
  } catch {
    audioCacheEnabled.value = true
    audioCacheMaxMB.value = 512
  }
  setPlayAudioCachePrefs({
    enabled: audioCacheEnabled.value,
    maxBytes: audioCacheMaxMB.value * 1024 * 1024,
  })
}

export async function getAudioCacheStats() {
  return getPlayAudioCacheStats()
}

export async function clearAudioCache() {
  await clearPlayAudioCache()
}

export { formatCacheBytes }

/** 启动时只拉一次 /settings，再分发到封面/频谱/音质/转码/缓存 */
function ensurePlayerSettingsReady() {
  if (!playerSettingsReadyPromise) {
    playerSettingsReadyPromise = loadPlayerSettings().catch(() => {})
  }
  return playerSettingsReadyPromise
}

export async function loadPlayerSettings() {
  let settings = {}
  try {
    settings = (await api.settings.get()) || {}
  } catch {}
  await applyPlayerSettingsFromMap(settings)
}

export function openFullscreenPlayer() {
  if (!currentPlaying.value) return
  showFullscreenPlayer.value = true
  showQueuePanel.value = false
}

export function closeFullscreenPlayer() {
  showFullscreenPlayer.value = false
}

/** 建立 Web Audio 播放/分析链路（主音频直通） */
export async function ensureAudioAnalyser() {
  return ensurePlaybackGraph()
}

export function prepareAnalyserSample() {}

export function scheduleAudioAnalyserRefresh() {
  if (!visualizerEnabled.value || backgroundNativeOverride || !audio || audio.paused) return
  if (shouldAvoidWebAudio()) return
  const trySetup = () => { ensurePlaybackGraph().catch(() => {}) }
  trySetup()
  requestAnimationFrame(trySetup)
  for (const delay of PLAYBACK_GRAPH_RETRY_DELAYS) {
    setTimeout(trySetup, delay)
  }
}

export function resetAudioAnalyserForTrack() {
  invalidatePlaybackGraph()
  scheduleAudioAnalyserRefresh()
}

export function promoteElementAnalyser() {
  scheduleAudioAnalyserRefresh()
}

export function getAnalyserMode() {
  return visualizerEnabled.value && analyser ? 'direct' : null
}

export function getAnalyser() {
  return analyser
}

export function getFrequencyData(target) {
  if (!analyser) return null
  const buf = target || new Uint8Array(analyser.frequencyBinCount)
  analyser.getByteFrequencyData(buf)
  return buf
}

export function isPlayingItem(item) {
  if (!item || !currentPlaying.value) return false
  const key = getTrackKey(item, item.source)
  const curKey = getTrackKey(currentPlaying.value, currentPlaying.value.source)
  return key === curKey
}

export function isActiveTrack(item, source) {
  if (!item || currentQueueIndex.value < 0) return false
  const entry = playQueue.value[currentQueueIndex.value]
  if (!entry) return false
  return entry.key === getTrackKey(item, source || item.source)
}

export function isInQueue(item, source) {
  const key = getTrackKey(item, source)
  return playQueue.value.some(q => q.key === key)
}

let playUrlAbort = null
/** 当前播放解析到的音源脚本 id（用于健康统计） */
let currentPlaySourceApiId = ''
let smoothWarmupTimer = 0
let smoothWarmupPath = ''

function cancelPlayUrlFetch() {
  playUrlAbort?.abort()
  playUrlAbort = null
}

/** 后台预热队列下一首本地无损 → AAC，减轻切歌卡顿 */
function scheduleSmoothWarmupNext() {
  if (!preferLocalSmoothTranscode()) return
  if (smoothWarmupTimer) {
    clearTimeout(smoothWarmupTimer)
    smoothWarmupTimer = 0
  }
  smoothWarmupTimer = setTimeout(() => {
    smoothWarmupTimer = 0
    try {
      const idx = currentQueueIndex.value
      const next = playQueue.value[idx + 1]
      if (!next?.item) return
      if (!isLocalTrack(next.item, next.source)) return
      const filePath = getTrackFilePath(next.item)
      if (!filePath) return
      const ext = (() => {
        const base = String(filePath).replace(/\\/g, '/').split('/').pop() || ''
        const i = base.lastIndexOf('.')
        return i >= 0 ? base.slice(i + 1).toLowerCase() : ''
      })()
      if (!ext || !LOCAL_SMOOTH_EXTS.has(ext)) return
      if (filePath === smoothWarmupPath) return
      smoothWarmupPath = filePath
      api.play.smoothWarmup?.(filePath).catch(() => {})
    } catch {}
  }, 1200)
}

const LOCAL_TRACK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function localStreamTrackId(item) {
  const tid = String(item?.trackId || '').trim()
  if (LOCAL_TRACK_ID_RE.test(tid)) return tid
  const id = String(item?.id || '').trim()
  if (!LOCAL_TRACK_ID_RE.test(id)) return ''
  if (item?.songId || item?.songmid || item?.hash || item?.copyrightId || item?.musicId || item?.strMediaMid) return ''
  if (item?.source && item.source !== 'local') return ''
  return id
}

function fileExtOf(filePath) {
  const base = String(filePath).replace(/\\/g, '/').split('/').pop() || ''
  const i = base.lastIndexOf('.')
  return i >= 0 ? base.slice(i + 1).toLowerCase() : ''
}

/**
 * 「弱网自动转码」开关是否作用于当前本地文件。
 * 网络良好（局域网）直出原文件；APE/DSD 等浏览器无法直出仍转码。
 */
function localTrackNeedsForcedSmooth(item, ext = '') {
  const e = String(ext || fileExtOf(getTrackFilePath(item)) || '').toLowerCase()
  if (LOCAL_FORCE_TRANSCODE_EXTS.has(e)) return true
  const hint = [
    item?.format,
    item?.quality,
    item?.codec,
    item?.container,
  ].map((v) => String(v || '').toLowerCase()).join(' ')
  // 杜比 / ALAC：扩展名仍是 m4a，但浏览器解不了
  if (/alac|atmos|dolby|truehd|\bdts\b|ec-3|eac3|ac-3/.test(hint)) return true
  return false
}

function shouldTranscodeLocalExt(ext, { forceDirectLocal = false, forceSmoothLocal = false } = {}) {
  if (!ext || forceDirectLocal) return false
  if (LOCAL_FORCE_TRANSCODE_EXTS.has(ext)) return true
  if (forceSmoothLocal) {
    // 格式强制或用户已确认转码：走可修复扩展名
    return LOCAL_REPAIR_EXTS.has(ext)
  }
  // 未开开关：直出原格式（APE/DSD 除外）
  if (!smoothStreamEnabled.value) return false
  // 网络良好（局域网）：即使开了开关也优先直出原文件
  if (isLocalNetworkAccess()) return false
  // 弱网 / 远程访问 + 已开「弱网自动转码」：首轮就走 AAC
  return LOCAL_SMOOTH_EXTS.has(ext)
}

/** 是否优先走流畅转码（用户开关）；公网默认仍可直出原格式，卡住再回退 */
function preferLocalSmoothTranscode() {
  return Boolean(smoothStreamEnabled.value)
}

/** 本地曲目展示用音质/格式（优先文件扩展名与元数据） */
function resolveLocalPlayQualityLabel(item, { smooth = false } = {}) {
  const filePath = getTrackFilePath(item)
  const ext = fileExtOf(filePath)
  // 强制转码格式仍显示原封装名（勿被 smooth 盖成「流畅」）
  if (ext === 'ape') return 'APE'
  if (ext === 'dsf' || ext === 'dff' || ext === 'dsd') return 'DSD'
  if (smooth) return 'smooth'
  const bits = Number(item?.bitsPerSample || item?.bitDepth || 0)
  const rate = Number(item?.sampleRate || 0)
  const br = Number(item?.bitrate || 0)
  if (ext === 'flac' || String(item?.format || '').toLowerCase().includes('flac')) {
    if (bits >= 24 || rate > 48000) return 'flac24bit'
    return 'flac'
  }
  if (ext === 'wav') return 'WAV'
  if (ext === 'm4a' || ext === 'aac' || ext === 'alac') {
    if (String(item?.format || '').toLowerCase().includes('alac') || ext === 'alac') return 'ALAC'
    return ext === 'm4a' ? 'M4A' : 'AAC'
  }
  if (ext === 'ogg' || ext === 'oga') return 'OGG'
  if (ext === 'mp3' || ext === 'mpeg') {
    if (br >= 300) return '320k'
    if (br >= 160) return '192k'
    if (br > 0) return '128k'
    return 'MP3'
  }
  const fmt = String(item?.format || '').trim()
  if (fmt) return fmt
  if (ext) return ext.toUpperCase()
  return '本地'
}

function setCurrentPlayMeta({ platform = '', quality = '', isLocal = false } = {}) {
  if (isLocal || platform === 'local') {
    currentPlayPlatform.value = 'local'
  } else if (platform) {
    currentPlayPlatform.value = String(platform)
  }
  if (quality != null && quality !== '') {
    currentPlayQuality.value = String(quality)
  }
}

function buildLocalStreamUrl(item, { smooth = false } = {}) {
  const filePath = getTrackFilePath(item)
  const ext = fileExtOf(filePath)
  const base = ext === 'ape'
    ? '/api/play/local-ape'
    : (smooth || ext === 'dsf' || ext === 'dff'
      ? '/api/play/local-smooth'
      : '/api/play/local')
  const tid = localStreamTrackId(item)
  if (tid) return `${base}?trackId=${encodeURIComponent(tid)}`
  if (filePath) return `${base}?path=${encodeURIComponent(filePath)}`
  return ''
}

async function resolvePlayUrl(item, source, quality = getPlayQuality(), options = {}) {
  if (isLocalTrack(item, source)) {
    // 优先用短 trackId 流地址，避免中文长路径 + token 被网关截断
    // APE / DSF / DFF 始终转码；其余 AAC 流畅转码仅在开关打开（或显式 forceSmoothLocal）时启用
    const filePath = getTrackFilePath(item)
    const ext = fileExtOf(filePath)
    const wantSmooth = shouldTranscodeLocalExt(ext, options)
    const direct = buildLocalStreamUrl(item, { smooth: wantSmooth })
    if (direct) {
      if (!options.refresh) {
        setCachedPlayUrl(item, 'local', wantSmooth ? `${quality}:smooth` : quality, direct)
      }
      return direct
    }
    const res = await api.play.getUrl({
      ...buildPlayPayload(item, 'local', quality),
      ...(wantSmooth ? { smooth: true } : {}),
    }, { signal: options.signal })
    return res.url || ''
  }

  const cached = getCachedPlayUrl(item, source, quality, options.sourceApiId || '')
  if (cached && !options.refresh && !(options.skipSourceIds?.length)) {
    options.onResolvedMeta?.({ url: cached, sourceApiId: options.sourceApiId || '' })
    return cached
  }

  const payload = buildPlayPayload(item, source, quality)
  if (options.sourceApiId) payload.sourceApiId = options.sourceApiId
  if (options.skipSourceIds?.length) payload.skipSourceIds = options.skipSourceIds
  if (options.refresh) payload.refresh = true

  try {
    const res = await api.play.getUrl(payload, { signal: options.signal })
    if (options.intent != null && options.intent !== playIntentToken) return ''
    if (res.sourceInfo?.switched) notifySourceSwitch(res.sourceInfo)
    const resolvedSourceApiId = res.sourceInfo?.id || options.sourceApiId || ''
    if (resolvedSourceApiId) currentPlaySourceApiId = resolvedSourceApiId
    const proxyUrl = res.proxyUrl || ''
    const directUrl = res.directUrl || ''
    const isHls = Boolean(res.hls) || isHlsPlayUrl(res.url || '') || isHlsPlayUrl(directUrl)
    // 直连排第一（HTTPS CDN）；无直连再用服务端给的 url / 代理
    // HLS 电台必须走本站 /play/hls 代理（改写分片），不要用外链 directUrl
    let url = ''
    if (isHls) url = res.url || proxyUrl || ''
    else if (directUrl && isDirectCdnUrl(directUrl)) url = directUrl
    else if (isDirectCdnUrl(res.url || '')) url = res.url
    else if (proxyUrl) url = proxyUrl
    else url = res.url || ''
    const fallbackProxy = proxyUrl || buildClientPlayProxyUrl(directUrl || url, source || item?.source || '')
    // 记下代理兜底：直连失败（CORS/解码/过期）再切代理，对齐 lxserver
    if (url || fallbackProxy || directUrl) {
      setPlayUrlCompanion(playUrlCacheKey(item, source, quality, resolvedSourceApiId), {
        proxyUrl: isHls ? (res.url || fallbackProxy) : fallbackProxy,
        directUrl: isHls ? '' : (directUrl || (isDirectCdnUrl(url) ? url : '')),
        mode: isHls ? 'hls' : (isDirectCdnUrl(url) ? 'direct' : 'proxy'),
        sourceApiId: resolvedSourceApiId,
      })
    }
    options.onResolvedMeta?.({
      url,
      sourceApiId: resolvedSourceApiId,
      actualDurationSec: Number(res.actualDurationSec) || 0,
      hls: isHls,
    })
    // 仅播放成功后再写入缓存（见 rememberLoadedPlayUrl），避免把失效链留下导致连点仍失败
    if (url && !(options.skipSourceIds?.length)) {
      currentPlayPlatform.value = String(source || item.source || '')
    }
    return url
  } catch (e) {
    if (e.aborted) {
      const err = new Error('播放已取消')
      err.aborted = true
      throw err
    }
    if (!options._fallbackHandled && isSourceFallbackError(e)) {
      const offer = getSourceFallbackOffer(e)
      const picked = await askSourceFallback(offer, { item, source, quality })
      if (options.intent != null && options.intent !== playIntentToken) {
        const err = new Error('播放已取消')
        err.aborted = true
        throw err
      }
      if (!picked) throw new Error('已取消切换音源')
      return resolvePlayUrl(item, source, quality, {
        ...options,
        sourceApiId: picked,
        skipSourceIds: [...(options.skipSourceIds || []), offer?.failedId].filter(Boolean),
        _fallbackHandled: true,
      })
    }
    throw e
  }
}

function canReuseLoadedAudio(url, item, source) {
  if (!audio || !hasMediaSrc || !url) return false
  if (audio.error) return false
  if (!urlsMatch(audio.src, url)) return false
  if (!currentPlaying.value) return false
  return getTrackKey(currentPlaying.value, currentPlaying.value.source)
    === getTrackKey(item, source)
}

/** 播放失败后重建管道：坏链缓存 + 卡死的 Audio 元素（刷新页面才好的主因） */
function recoverPlaybackPipeline(trackKey, item, source, quality = getPlayQuality(), sourceApiId = currentPlaySourceApiId) {
  clearCachedPlayUrl(item, source, quality)
  if (sourceApiId) clearCachedPlayUrl(item, source, quality, sourceApiId)
  clearCachedPlayUrl(item, source, `${quality}:smooth`)
  if (sourceApiId) clearCachedPlayUrl(item, source, `${quality}:smooth`, sourceApiId)
  if (trackKey) destroyMediaAudioCacheEntry(trackKey)
  hasMediaSrc = false
  // 黑屏下重建会丢掉自动播放权限，下一曲连播必挂；优先原地复位
  if (isDocumentHidden() && audio && !audio.error) {
    try {
      teardownPlaybackGraph({ closeContext: true })
      resetAudioBeforeLoad(audio)
    } catch {}
    applyAudioOutput()
    return
  }
  recreateMainAudioElement()
  applyAudioOutput()
}

async function startPlaybackFromUrl(url, { resumeTime = 0, item, source, isLocal = false, quality = getPlayQuality(), sourceApiId = '', actualDurationSec = 0 } = {}) {
  const intentAtStart = playIntentToken
  const stillCurrentIntent = () => intentAtStart === playIntentToken
  /** 本轮占用的元素；intent 取消时必须停它，不能只 pause 全局 audio（可能已被下一首换掉） */
  let ownedEl = null
  const stopOwnedIfStale = () => {
    if (stillCurrentIntent()) return false
    try { ownedEl?.pause() } catch {}
    try { if (ownedEl) ownedEl.muted = true } catch {}
    if (audio && audio !== ownedEl) {
      // 全局已指向新曲：只停本轮旧元素
    } else {
      try { audio?.pause() } catch {}
    }
    return true
  }

  // 自动连播延迟 stash：新曲真正换源前再收上一曲元素，避免掐尾又丢缓存
  if (pendingStashTrackKey) {
    const stashKey = pendingStashTrackKey
    pendingStashTrackKey = ''
    try { stashMediaAudio(stashKey) } catch {}
  }

  // 切歌 / 刷新 / HMR 残留：先清掉其它仍在响的 <audio>
  silenceCachedAudioElements()
  silenceOrphanHostAudioElements({ exceptEl: audio })

  if (!audio) {
    if (!inited) initPlayer()
    else {
      silenceOrphanHostAudioElements({ exceptEl: null })
      audio = createAudioElement()
    }
  }
  ownedEl = audio

  clearPlaybackKickWatch()
  stopPlaybackAhead()
  // 先把 UI 进度归零，避免上一曲 ended 后进度条仍停在末尾
  if (!resumeTime) currentTime.value = 0
  duration.value = 0
  bufferedEnd.value = 0
  if (item) applyDurationFallback(item)
  const authedUrl = withStreamAuth(url)
  const suppliedDuration = Number(actualDurationSec)
  if (!isLocal && suppliedDuration > 0 && suppliedDuration < 86400) {
    bindVerifiedAudioDuration(
      getTrackKey(item, source || item?.source || ''),
      suppliedDuration,
      item,
    )
  }
  if (isLocal && /\/api\/play\/local(?:-ape|-smooth)?(?:\?|$)/.test(String(authedUrl))) {
    fetch(authedUrl, { method: 'HEAD', credentials: 'include', cache: 'no-store' })
      .then((res) => {
        if (!res.ok || intentAtStart !== playIntentToken) return
        const seconds = Number(res.headers.get('x-audio-duration'))
        if (!(seconds > 0 && seconds < 86400)) return
        const key = getTrackKey(item, source || item?.source || 'local')
        if (key !== getTrackKey(currentPlaying.value, currentPlayPlatform.value || 'local')) return
        bindVerifiedAudioDuration(key, seconds, item || currentPlaying.value)
      })
      .catch(() => {})
  }
  const srcChanged = !urlsMatch(audio.src, url) || Boolean(audio.error)
  // 同链复用且停在 ended/近结尾：必须重载，否则 early play 会从末尾闪播约 1 秒再 ended
  const durHint = Number(audio.duration) || 0
  const tHint = Number(audio.currentTime) || 0
  const stuckNearEnd = Boolean(audio.ended)
    || (durHint > 1 && tHint >= Math.max(0, durHint - 1.5))
    || (durHint > 1 && tHint / durHint >= 0.97)
  const mustReloadSameSrc = !srcChanged && !(resumeTime > 0) && stuckNearEnd
  // MediaElementSource 绑定过的元素上改 src：Chromium/Edge 易出现「假播放、进度 00:00」
  const graphDirty = Boolean(
    (srcChanged || mustReloadSameSrc) && (isMainAudioTapped() || isMediaElementBound(audio)),
  )
  // 黑屏/锁屏：绝不为换源重建 <audio>（会丢掉自动播放权限导致无法连播下一曲）
  // 仅元素已 error 时才重建；图绑定则拆 Web Audio 后在同一元素上改 src
  const mustRecreate = Boolean(audio.error || (graphDirty && !isDocumentHidden()))

  suppressAudioFocusPause += 1
  try {
    if (mustRecreate) {
      recreateMainAudioElement()
      ownedEl = audio
      teardownPlaybackGraph({ closeContext: true })
      applyAudioOutput()
      silenceOrphanHostAudioElements({ exceptEl: audio })
    } else if (srcChanged || mustReloadSameSrc) {
      if (graphDirty) {
        teardownPlaybackGraph({ closeContext: true })
      }
      invalidatePlaybackGraph()
      resetAudioBeforeLoad(audio)
    }
    applyAudioCrossOrigin(audio, url)
    try { audio.muted = false } catch {}
    try { audio.loop = false } catch {}
    const liveHint = isRadioItem(item, source) || Boolean(item?.isLive)
    await bindAudioMediaSource(audio, url, {
      // 电台 HLS：只要地址/元数据像 m3u8 就走 hls.js（勿依赖 liveHint，避免漏判）
      preferHls: isHlsPlayUrl(url) || Boolean(item?.hls) || (liveHint && isHlsPlayUrl(item?.streamUrl || '')),
    })
    hasMediaSrc = true
  } finally {
    suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
  }
  ownedEl = audio

  if (stopOwnedIfStale()) return

  // 直播 / 在线 / 本地 /local|/local-smooth 都不做中途 blob 提升：
  // 换 src 会顿挫甚至「播几秒又从头」；让 <audio> 原生 Range 独占即可。
  const isLive = isRadioItem(item, source) || Boolean(item?.isLive)
  const localSmoothUrl = isLocal && /\/api\/play\/local-smooth(?:\?|$)/.test(String(url || ''))
  const repairing = localSmoothUrl
  const localSameOriginStream = Boolean(
    isLocal
    && /\/api\/play\/local(?:-smooth|-ape)?(?:\?|$)/.test(stripStreamAuth(url || '')),
  )
  const onlineStream = !isLocal && !isLive
  // 公网本地原格式：勿与原生 Range 抢带宽
  const localDirectRemote = Boolean(isLocal && !localSmoothUrl && !isLocalNetworkAccess())
  if (
    !isLive
    && !localSameOriginStream
    && !localSmoothUrl
    && !onlineStream
    && !isDirectCdnUrl(authedUrl)
  ) {
    const aheadQuality = isLocal
      ? resolveLocalPlayQualityLabel(item, { smooth: localSmoothUrl })
      : quality
    startNetworkPlaybackAhead(authedUrl, {
      quality: aheadQuality,
      localDirectRemote,
    })
  }

  // early play 前先 seek：复用元素时若仍停在末尾，会先响约 1 秒再触发 ended，UI 进度也被 timeupdate 拉回去
  if (!isLive) {
    if (resumeTime > 0) {
      try { audio.currentTime = resumeTime } catch {}
      currentTime.value = resumeTime
    } else {
      try {
        if (audio.ended || (audio.currentTime || 0) > 0.05) audio.currentTime = 0
      } catch {}
      currentTime.value = 0
    }
  }

  // 外网本地与在线一样尽早 play；流畅转码仍等更多缓冲
  // 尽早 kick play：先等 canplay/预缓冲再 play 会明显拉长「点了没声」。
  // 流畅转码首包慢，桌面仍可先 play；失败由 waitForAudioReady / 重试兜底。
  // 手机/直播更要先 play，否则等就绪后用户手势已丢失，容易假缓冲不出声。
  const earlyPlay = true

  unlockAudioFromGesture()
  beginPlaybackBuffer()
  // 黑屏/自动连播：绝不要等 AudioContext（会拖长空窗并丢掉播放权限）
  const skipWebAudioKick = isDocumentHidden() || autoAdvanceInFlight || localDirectRemote
  if (earlyPlay && !dlnaCastingUdn.value && stillCurrentIntent()) {
    try {
      // 公网本地直出：先别建 AudioContext，抢 CPU/延迟首声；出声后再挂频谱
      if (!shouldAvoidWebAudio() && !skipWebAudioKick) await ensureAudioContextRunning()
      if (stopOwnedIfStale()) return
      suppressAudioFocusPause += 1
      try {
        const earlyEl = audio
        ownedEl = earlyEl
        const early = (isDocumentHidden() || autoAdvanceInFlight)
          ? playAudioWithBackgroundRetry(earlyEl)
          : earlyEl.play()
        if (!stillCurrentIntent()) {
          try { earlyEl.pause() } catch {}
          try { earlyEl.muted = true } catch {}
          return
        }
        if (early && typeof early.then === 'function') {
          early.then(() => {
            if (stillCurrentIntent() && audio === earlyEl) markHtmlMediaUnlocked()
            else {
              try { earlyEl.pause() } catch {}
              try { earlyEl.muted = true } catch {}
            }
          }).catch(() => {})
        }
      } finally {
        suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
      }
    } catch {}
  }

  const readyWaitStartedAt = Date.now()
  await waitForAudioReady(authedUrl, {
    isLocal,
    isLive,
    preferCanPlay: Boolean(isLive || (isLocal && (repairing || localSmoothUrl))),
    preferCanPlayThrough: Boolean(isLocal && localSmoothUrl),
    backgroundAdvance: Boolean(isDocumentHidden() || autoAdvanceInFlight),
  })

  if (stopOwnedIfStale()) return

  applyAudioOutput()
  const mediaTimeAfterReady = Number(audio.currentTime) || 0
  // 直播流不可 seek；带 resumeTime 常导致开播即失败或假暂停
  if (resumeTime > 0 && !isLive) {
    try {
      audio.currentTime = resumeTime
      currentTime.value = resumeTime
    } catch {}
  } else if (!isLive) {
    // We already reset the element before its early play. Rewinding here restarted
    // every track after waitForAudioReady, which is especially visible on mobile
    // lock screens where readiness can take several seconds.
    currentTime.value = mediaTimeAfterReady
    if (mediaTimeAfterReady >= 1) {
      logPlayerIssue('warn', 'preserved media progress accumulated during startup', {
        event: 'track.startup.early-progress-preserved',
        source,
        quality,
        elapsedMs: Date.now() - readyWaitStartedAt,
        mediaTimeSec: mediaTimeAfterReady,
        durationSec: Number(audio.duration) || 0,
        readyState: Number(audio.readyState) || 0,
        paused: Boolean(audio.paused),
        hidden: isDocumentHidden(),
        autoAdvance: Boolean(autoAdvanceInFlight),
      })
    }
  } else {
    currentTime.value = 0
  }

  unlockAudioFromGesture()
  if (dlnaCastingUdn.value) {
    try { audio.pause() } catch {}
    endPlaybackBuffer()
    isPaused.value = false
    syncMediaSessionPlaybackState()
  } else {
    try {
      // 流畅 / CarPlay / 公网本地直出 / 黑屏连播：先别建 AudioContext，出声后再挂
      if (!shouldAvoidWebAudio() && !skipWebAudioKick) await ensureAudioContextRunning()
      if (stopOwnedIfStale()) return
      // 早 play 已成功在播则不再二次 play（避免打断）
      if (audio.paused || audio.ended) {
        suppressAudioFocusPause += 1
        try {
          await playAudioWithBackgroundRetry(audio)
          if (stillCurrentIntent()) markHtmlMediaUnlocked()
          else {
            try { ownedEl?.pause() } catch {}
            try { if (ownedEl) ownedEl.muted = true } catch {}
            return
          }
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
      } else {
        markHtmlMediaUnlocked()
      }
    } catch (playErr) {
      if (!stillCurrentIntent()) return
      if (isAutoplayBlockedError(playErr)) {
        // 媒体已就绪：保留缓冲态；黑屏连播静默挂起，回前台自动续，勿弹「拦截」打扰
        beginPlaybackBuffer()
        isPaused.value = true
        if (autoAdvanceInFlight || isDocumentHidden()) {
          pendingBackgroundAutoplayResume = true
        } else {
          showPlayerNotice('浏览器拦截了自动播放，请再点一次播放', 6000)
        }
        watchPlaybackKickstart({
          intent: playIntentToken,
          isLocal,
          url: authedUrl,
          item,
          source,
        })
        const err = new Error('浏览器拦截了自动播放，请再点一次播放')
        err.name = 'NotAllowedError'
        err.autoplayBlocked = true
        throw err
      }
      throw playErr
    }
    if (!stillCurrentIntent()) {
      try { audio?.pause() } catch {}
      return
    }
    isPaused.value = false
    pendingBackgroundAutoplayResume = false
    if (pendingRoamFinishedKey) commitRoamFinishedRemoval(pendingRoamFinishedKey)
  }

  clearPlaybackError()
  applyAudioOutput()
  // blob: 来自预缓存，勿写入短时 URL 缓存（会被 revoke）
  if (!/^(blob:|data:)/i.test(String(url || ''))) {
    rememberLoadedPlayUrl(item, source, url, quality, sourceApiId)
  }
  {
    const local = Boolean(isLocal || isLocalTrack(item, source))
    const smooth = local && /\/api\/play\/local-smooth(?:\?|$)/.test(String(url || ''))
    const qLabel = local
      ? resolveLocalPlayQualityLabel(item, { smooth })
      : String(quality || '').replace(/:smooth$/, '')
    setCurrentPlayMeta({
      platform: local ? 'local' : (source || item?.source || ''),
      quality: qLabel,
      isLocal: local,
    })
  }
  updateActiveLyric(audio?.currentTime || currentTime.value || 0)

  // 试听预缓存：仅写入网络/同源流（blob 命中不再重复存）；音质键与本次播放一致
  // 直播电台无终点，二次拉取会占满代理并抢带宽，导致「播着播着停了」
  if (
    audioCacheEnabled.value
    && item
    && !isLive
    && !/^(blob:|data:)/i.test(String(url || ''))
  ) {
    const local = Boolean(isLocal || isLocalTrack(item, source))
    const smooth = local && /\/api\/play\/local-smooth(?:\?|$)/.test(String(url || ''))
    const storeQuality = smooth ? `${String(quality || '').replace(/:smooth$/, '')}:smooth` : quality
    // 边播边二次拉取会抢带宽；延后开始，曲终/切歌再强制 flush（见 flushPlayAudioCacheForTrack）
    const storeDelayMs = local ? 25_000 : 45_000
    scheduleStorePlayAudio(item, source || item.source || 'local', storeQuality, authedUrl, {
      delayMs: storeDelayMs,
      shouldStore: () => {
        const playing = currentPlaying.value
        return Boolean(playing)
          && getTrackKey(playing, playing.source || source) === getTrackKey(item, source)
      },
    })
  }

  // 真正出声前进度前进前保持「缓冲中」；本地/直连先走原生输出，稳定后再挂频谱
  const liveNow = isLive || isLiveRadioPlaying()
  if (
    !audio.paused
    && ((audio.currentTime || 0) > 0.05 || (liveNow && audio.readyState >= 3))
  ) {
    endPlaybackBuffer()
    // 外链直连无 CORS：不挂 MediaElementSource（否则约 1s 后静音停住）
    // 手机端 shouldAvoidWebAudio 会拦截；同源代理/本地约 1.2s 后再挂
    if (
      visualizerEnabled.value
      && !backgroundNativeOverride
      && !isDirectCdnUrl(authedUrl)
      && ((audio.currentTime || 0) >= 1.2 || liveNow)
    ) {
      await ensurePlaybackGraph()
      scheduleAudioAnalyserRefresh()
    }
  } else {
    beginPlaybackBuffer()
    watchPlaybackKickstart({
      intent: playIntentToken,
      isLocal,
      url: authedUrl,
      item,
      source,
    })
  }

  // 预热队列下一首 AAC，减轻切歌首卡
  if (isLocal && localSmoothUrl) {
    scheduleSmoothWarmupNext()
  }
}

/**
 * 开播后若长时间停在 00:00：保持缓冲态；本地再强制等 canplay 后重试一次，并推迟挂频谱。
 */
function watchPlaybackKickstart({ intent, isLocal, url, item, source }) {
  clearPlaybackKickWatch()
  const token = playbackKickToken
  const startedAt = Date.now()
  let recovered = false
  let recreated = false
  let lastMobilePlayKickAt = 0

  const tick = async () => {
    if (token !== playbackKickToken || intent !== playIntentToken) return
    if (!audio || dlnaCastingUdn.value) {
      if (dlnaCastingUdn.value) {
        try { audio?.pause() } catch {}
      }
      endPlaybackBuffer()
      return
    }
    // 缓冲中被延迟 pause 误打成暂停：清掉并继续踢启动（Edge 切歌常见）
    if (isPaused.value && isBuffering.value) {
      isPaused.value = false
    } else if (isPaused.value) {
      endPlaybackBuffer()
      return
    }
    const t = audio.currentTime || 0
    const liveKickEarly = isLiveRadioPlaying() || isRadioItem(item, source)
    // 直播流 currentTime 常停在 0；已在播且 canplay 即视为开播成功
    if (!audio.paused && (t > 0.05 || (liveKickEarly && audio.readyState >= 3))) {
      endPlaybackBuffer()
      markHtmlMediaUnlocked()
      if (visualizerEnabled.value && !backgroundNativeOverride) {
        scheduleAudioAnalyserRefresh()
      }
      return
    }

    beginPlaybackBuffer()
    const waited = Date.now() - startedAt

    // 本机/局域网本地：假播放时升到 canplay 再踢一次；外网勿强制 canplay（FLAC 会再卡数秒）
    if (isLocal && isLocalNetworkAccess() && !recovered && waited >= 1600) {
      recovered = true
      try {
        invalidatePlaybackGraph()
        if (isMainAudioTapped() || audioCtx) {
          try { await restoreNativeAudioOutput({ releaseContext: true }) } catch {}
        }
        if (intent !== playIntentToken || token !== playbackKickToken) return
        if (!urlsMatch(audio?.src || '', url)) {
          applyAudioCrossOrigin(audio, url)
          audio.src = url
          hasMediaSrc = true
          try { audio.load() } catch {}
        }
        await waitForAudioReady(url, { isLocal: true, preferCanPlay: true })
        if (intent !== playIntentToken || token !== playbackKickToken) return
        if (!shouldAvoidWebAudio()) unlockAudioFromGesture()
        suppressAudioFocusPause += 1
        try {
          await audio.play()
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
        isPaused.value = false
        applyAudioOutput()
      } catch {
        // 交给外层重试 / 错误态
      }
      playbackKickTimer = setTimeout(tick, 250)
      return
    }
    // 进度未动：再踢 play()（手机缓冲满却暂停时尤为关键）
    if (!recovered && waited >= (isLocal ? 900 : 800)) {
      recovered = true
      try {
        if (intent !== playIntentToken || token !== playbackKickToken) return
        unlockAudioFromGesture()
        suppressAudioFocusPause += 1
        try {
          await audio.play()
          markHtmlMediaUnlocked()
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
        isPaused.value = false
        applyAudioOutput()
      } catch {}
      playbackKickTimer = setTimeout(tick, 250)
      return
    }
    // 手机：缓冲已够却仍 paused 时定期再试 play（配合全局手势解锁）
    if (
      recovered
      && (isMobileAudioClient() || isTouchMobileDevice())
      && audio.paused
      && audio.readyState >= 3
      && waited >= 1600
      && waited < (liveKickEarly ? 22000 : 14000)
      && (Date.now() - lastMobilePlayKickAt) >= 1600
    ) {
      lastMobilePlayKickAt = Date.now()
      try {
        unlockAudioFromGesture()
        suppressAudioFocusPause += 1
        try {
          await audio.play()
          markHtmlMediaUnlocked()
          isPaused.value = false
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
      } catch {}
    }
    // 再踢后仍卡在 00:00：换新 <audio>（等同点一次停止），清掉 Edge 半死管线
    if (recovered && !recreated && !isMobileAudioClient() && waited >= 2200) {
      recreated = true
      try {
        if (intent !== playIntentToken || token !== playbackKickToken) return
        const keepUrl = (isHlsPlayUrl(url) || isHlsPlayUrl(activeMediaBindUrl))
          ? (url || activeMediaBindUrl)
          : (activeMediaBindUrl || audio.src || url)
        suppressAudioFocusPause += 1
        try {
          recreateMainAudioElement()
          teardownPlaybackGraph({ closeContext: true })
          applyAudioCrossOrigin(audio, keepUrl)
          await bindAudioMediaSource(audio, keepUrl, { preferHls: isHlsPlayUrl(keepUrl) })
          hasMediaSrc = true
          await waitForAudioReady(keepUrl, {
            isLocal,
            // 公网本地 FLAC：勿强制 canplay，否则再卡数秒
            preferCanPlay: Boolean(isLocal && isLocalNetworkAccess()),
          })
          if (intent !== playIntentToken || token !== playbackKickToken) return
          if (!shouldAvoidWebAudio()) unlockAudioFromGesture()
          await audio.play()
        } finally {
          suppressAudioFocusPause = Math.max(0, suppressAudioFocusPause - 1)
        }
        isPaused.value = false
        applyAudioOutput()
      } catch {}
      playbackKickTimer = setTimeout(tick, 250)
      return
    }

    const liveKick = isLiveRadioPlaying() || isRadioItem(item, source)
    // 公网本地高码率直出首包常需更久；过短会误判卡死并狂弹转码提示
    const publicWan = !isLocalNetworkAccess()
    const stallLimitMs = liveKick
      ? 22000
      : (isLocal
        ? (publicWan && !smoothStreamEnabled.value ? 32000 : (publicWan ? 22000 : 14000))
        : (publicWan
          ? (isConstrainedNetwork() || isTouchMobileDevice() ? 18000 : 15000)
          : (isConstrainedNetwork() || isTouchMobileDevice() ? 14000 : 10000)))
    if (waited >= stallLimitMs) {
      endPlaybackBuffer()
      if (intent !== playIntentToken || token !== playbackKickToken) return
      if (
        (isMobileAudioClient() || isTouchMobileDevice())
        && !liveKick
        && !audio.error
        && (Number(audio.currentTime) || 0) < 0.1
        && audio.readyState >= 2
      ) {
        logPlayerIssue('warn', 'mobile playback stayed at zero; retaining current track for a user gesture', {
          event: 'mobile.playback-not-started',
          source,
          readyState: Number(audio.readyState) || 0,
          networkState: Number(audio.networkState) || 0,
          bufferedEndSec: readBufferedEndSec(audio),
          durationSec: Number(audio.duration) || 0,
          paused: Boolean(audio.paused),
        })
        clearPlaybackKickWatch()
        pendingBackgroundAutoplayResume = true
        isPaused.value = true
        endPlaybackBuffer()
        showPlayerNotice('手机浏览器没有启动播放，请点播放继续', 6000)
        return
      }
      const retried = await retryCurrentTrackBeforeSkip('stall')
      if (retried) return
      if (liveKick) {
        const hasOtherRadio = playQueue.value.some((e, i) => (
          i !== currentQueueIndex.value && isRadioItem(e?.item, e?.source)
        ))
        if (hasOtherRadio) {
          showPlayerNotice('电台缓冲过慢，已切换下一台', 4000)
          playNextAuto().catch(() => { isPaused.value = true })
        } else {
          isPaused.value = true
          playerError.value = '电台缓冲过慢，请检查网络后重试'
        }
        return
      }
      if (playQueue.value.length > 1) {
        showPlayerNotice('加载过慢，已跳过当前曲目', 4000)
        playNextAuto().catch(() => { isPaused.value = true })
      } else {
        isPaused.value = true
        playerError.value = '音频加载过慢，请检查网络后重试'
      }
      return
    }
    playbackKickTimer = setTimeout(tick, 250)
  }

  playbackKickTimer = setTimeout(tick, 300)
}

export function addToQueue(item, source, { play = false, replace = false, mood = false } = {}) {
  const cleaned = cleanTrackItem(item)
  const src = cleaned.source || source
  ensureQueueModeForItem(cleaned, src, { mood })
  const key = getTrackKey(cleaned, src)
  let idx = playQueue.value.findIndex(q => q.key === key)

  if (idx === -1) {
    playQueue.value.push({ key, item: cleaned, source: src })
    idx = playQueue.value.length - 1
  } else if (replace) {
    playQueue.value[idx] = { key, item: cleaned, source: src }
  }

  if (play) return playTrackAt(idx)
  saveQueueState()
  return idx
}

function castQueueEntryKey(entry) {
  if (!entry) return ''
  if (entry.key) return String(entry.key)
  const item = entry.item || entry
  return getTrackKey(item, entry.source || item?.source)
}

function resolveCastTargetName(udn, session = null) {
  const id = String(udn || '').trim()
  if (!id) return '投屏设备'
  if (id === dlnaCastingUdn.value && dlnaCastingDeviceName.value) {
    return dlnaCastingDeviceName.value
  }
  const fromSession = String(session?.deviceName || '').trim()
  if (fromSession) return fromSession
  const cast = dlnaServerCast.value || {}
  if (id === cast.udn && cast.deviceName) return String(cast.deviceName)
  const remembered = loadRememberedDlnaDeviceName()
  if (remembered && (id === cast.udn || id === dlnaCastingUdn.value)) return remembered
  return '投屏设备'
}

/** 当前正在投屏的设备列表（去重） */
export function listActiveCastTargets() {
  const map = new Map()
  const cast = dlnaServerCast.value || {}
  const sessions = Array.isArray(cast.sessions) ? cast.sessions : []
  for (const s of sessions) {
    const udn = String(s?.udn || '').trim()
    if (!udn || map.has(udn)) continue
    map.set(udn, {
      udn,
      name: resolveCastTargetName(udn, s),
      item: s.item || null,
      paused: Boolean(s.paused),
    })
  }
  const udns = Array.isArray(cast.udns) ? cast.udns : []
  for (const raw of udns) {
    const udn = String(raw || '').trim()
    if (!udn || map.has(udn)) continue
    map.set(udn, {
      udn,
      name: resolveCastTargetName(udn),
      item: udn === cast.udn ? (cast.item || null) : null,
      paused: udn === cast.udn ? Boolean(cast.paused) : false,
    })
  }
  if (cast.active && cast.udn && !map.has(cast.udn)) {
    map.set(cast.udn, {
      udn: cast.udn,
      name: resolveCastTargetName(cast.udn),
      item: cast.item || null,
      paused: Boolean(cast.paused),
    })
  }
  if (dlnaCastingUdn.value && !map.has(dlnaCastingUdn.value)) {
    map.set(dlnaCastingUdn.value, {
      udn: dlnaCastingUdn.value,
      name: resolveCastTargetName(dlnaCastingUdn.value),
      item: currentPlaying.value || null,
      paused: false,
    })
  }
  return [...map.values()]
}

function castQueueForTarget(udn) {
  const id = String(udn || '').trim()
  if (id && dlnaCastingUdn.value === id && !dlnaKeepServerQueue) {
    return playQueue.value
  }
  const cast = dlnaServerCast.value || {}
  const sessions = Array.isArray(cast.sessions) ? cast.sessions : []
  const session = sessions.find((s) => s?.udn === id)
  if (session && Array.isArray(session.queue) && session.queue.length) return session.queue
  if ((!id || id === cast.udn) && Array.isArray(cast.queue)) return cast.queue
  return []
}

/** 当前投屏设备播放列表中是否已有该曲（可指定 udn；未指定时任一路有则视为已有） */
export function isInCastQueue(item, source, udn = '') {
  if (!hasDlnaCastActivity.value || !item) return false
  const key = getTrackKey(item, source || item.source)
  if (!key) return false
  const target = String(udn || '').trim()
  if (target) {
    return castQueueForTarget(target).some((e) => castQueueEntryKey(e) === key)
  }
  const targets = listActiveCastTargets()
  if (!targets.length) {
    if (dlnaCastingUdn.value && !dlnaKeepServerQueue) {
      return playQueue.value.some((q) => q.key === key)
    }
    return castQueueForTarget(dlnaServerCast.value?.udn).some((e) => castQueueEntryKey(e) === key)
  }
  return targets.some((t) => castQueueForTarget(t.udn).some((e) => castQueueEntryKey(e) === key))
}

/**
 * 将歌曲加入指定（或当前）投屏设备播放列表。
 * 本机跟投且可同步时写入试听队列；否则追加到服务端投屏会话队列。
 * @param {{ udn?: string }} [opts]
 * @returns {Promise<{ ok: boolean, reason?: string, already?: boolean, udn?: string }>}
 */
export async function addToCastQueue(item, source, opts = {}) {
  if (!hasDlnaCastActivity.value) return { ok: false, reason: 'inactive' }
  if (!item) return { ok: false, reason: 'empty' }
  const cleaned = cleanTrackItem({ ...item, source: item.source || source })
  const src = cleaned.source || source || ''
  const key = getTrackKey(cleaned, src)
  if (!key) return { ok: false, reason: 'empty' }

  let udn = String(opts?.udn || '').trim()
  if (!udn) {
    const targets = listActiveCastTargets()
    udn = targets[0]?.udn
      || String(dlnaServerCast.value?.udn || dlnaCastingUdn.value || '').trim()
  }

  // 本机跟投目标设备：试听列表即投屏列表
  if (udn && dlnaCastingUdn.value === udn && !dlnaKeepServerQueue) {
    if (playQueue.value.some((q) => q.key === key)) {
      return { ok: false, reason: 'duplicate', already: true, udn }
    }
    addToQueue(cleaned, src)
    return { ok: true, udn }
  }

  let queue = []
  let mode = playMode.value
  let reportedLen = 0
  const cast = dlnaServerCast.value || {}
  const sessionHint = (Array.isArray(cast.sessions) ? cast.sessions : []).find((s) => s?.udn === udn)
  if (sessionHint?.playMode) mode = sessionHint.playMode
  else if (udn === cast.udn && cast.playMode) mode = cast.playMode

  try {
    const s = await api.dlna.getSession({ queue: true, udn: udn || undefined })
    if (s?.active || Array.isArray(s?.queue)) {
      syncDlnaServerCastFromSession(s)
      queue = Array.isArray(s.queue) ? [...s.queue] : []
      udn = String(s.udn || udn || '').trim()
      mode = s.playMode || mode
      reportedLen = Number(s.queueLength) || queue.length
    }
  } catch {}
  if (!queue.length) {
    const localQ = castQueueForTarget(udn)
    if (localQ.length) queue = [...localQ]
  }
  // 服务端已有多首但本地未拿到完整队列时，禁止覆盖写入
  if (!queue.length && reportedLen > 0) {
    return { ok: false, reason: 'queue-unavailable', udn }
  }
  if (!udn && !hasDlnaCastActivity.value) {
    return { ok: false, reason: 'inactive' }
  }

  if (queue.some((e) => castQueueEntryKey(e) === key)) {
    return { ok: false, reason: 'duplicate', already: true, udn }
  }

  const slimItem = pickItemFields(cleaned, key)
  if (slimItem) {
    delete slimItem.lyric
    delete slimItem.ylyric
  }
  queue.push({ key, source: src, item: slimItem })

  const res = await api.dlna.session({
    udn: udn || undefined,
    queue,
    playMode: mode,
    quality: getPlayQuality(),
  })
  if (res?.active === false) {
    return { ok: false, reason: 'inactive', udn }
  }
  syncDlnaServerCastFromSession({
    ...(res || {}),
    active: true,
    udn: res?.udn || udn,
    queue: Array.isArray(res?.queue) ? res.queue : queue,
    playMode: res?.playMode || mode,
  })
  return { ok: true, udn: res?.udn || udn }
}

/**
 * 多设备投屏选设备请求
 * @type {import('vue').Ref<null | {
 *   item?: any,
 *   source?: string,
 *   entries?: Array<{ item: any, source?: string }>,
 *   resolve: (r: any) => void
 * }>}
 */
export const castDevicePickRequest = ref(null)

export function cancelCastDevicePick() {
  const req = castDevicePickRequest.value
  castDevicePickRequest.value = null
  if (req?.resolve) req.resolve({ ok: false, reason: 'cancelled' })
}

function normalizeCastEntries(entries) {
  const out = []
  const seen = new Set()
  for (const raw of entries || []) {
    const item = raw?.item || raw
    if (!item) continue
    const source = raw?.source || item.source || ''
    const cleaned = cleanTrackItem({ ...item, source: item.source || source })
    const src = cleaned.source || source || ''
    const key = getTrackKey(cleaned, src)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ item: cleaned, source: src, key })
  }
  return out
}

/**
 * 批量追加到指定（或当前）投屏设备播放列表。一次同步/一次会话写入。
 * @returns {Promise<{ ok: boolean, reason?: string, added?: number, skipped?: number, udn?: string }>}
 */
export async function addManyToCastQueue(entries, opts = {}) {
  if (!hasDlnaCastActivity.value) return { ok: false, reason: 'inactive', added: 0, skipped: 0 }
  const list = normalizeCastEntries(entries)
  if (!list.length) return { ok: false, reason: 'empty', added: 0, skipped: 0 }

  let udn = String(opts?.udn || '').trim()
  if (!udn) {
    const targets = listActiveCastTargets()
    udn = targets[0]?.udn
      || String(dlnaServerCast.value?.udn || dlnaCastingUdn.value || '').trim()
  }

  // 本机跟投：逐首写入试听队列并同步
  if (udn && dlnaCastingUdn.value === udn && !dlnaKeepServerQueue) {
    let added = 0
    let skipped = 0
    for (const e of list) {
      if (playQueue.value.some((q) => q.key === e.key)) {
        skipped += 1
        continue
      }
      addToQueue(e.item, e.source)
      added += 1
    }
    return { ok: added > 0 || skipped > 0, added, skipped, udn, already: added === 0 && skipped > 0 }
  }

  let queue = []
  let mode = playMode.value
  let reportedLen = 0
  const cast = dlnaServerCast.value || {}
  const sessionHint = (Array.isArray(cast.sessions) ? cast.sessions : []).find((s) => s?.udn === udn)
  if (sessionHint?.playMode) mode = sessionHint.playMode
  else if (udn === cast.udn && cast.playMode) mode = cast.playMode

  try {
    const s = await api.dlna.getSession({ queue: true, udn: udn || undefined })
    if (s?.active || Array.isArray(s?.queue)) {
      syncDlnaServerCastFromSession(s)
      queue = Array.isArray(s.queue) ? [...s.queue] : []
      udn = String(s.udn || udn || '').trim()
      mode = s.playMode || mode
      reportedLen = Number(s.queueLength) || queue.length
    }
  } catch {}
  if (!queue.length) {
    const localQ = castQueueForTarget(udn)
    if (localQ.length) queue = [...localQ]
  }
  if (!queue.length && reportedLen > 0) {
    return { ok: false, reason: 'queue-unavailable', added: 0, skipped: 0, udn }
  }
  if (!udn && !hasDlnaCastActivity.value) {
    return { ok: false, reason: 'inactive', added: 0, skipped: 0 }
  }

  const existing = new Set(queue.map((e) => castQueueEntryKey(e)).filter(Boolean))
  let added = 0
  let skipped = 0
  for (const e of list) {
    if (existing.has(e.key)) {
      skipped += 1
      continue
    }
    const slimItem = pickItemFields(e.item, e.key)
    if (slimItem) {
      delete slimItem.lyric
      delete slimItem.ylyric
    }
    queue.push({ key: e.key, source: e.source, item: slimItem })
    existing.add(e.key)
    added += 1
  }
  if (!added) {
    return { ok: false, reason: 'duplicate', already: true, added: 0, skipped, udn }
  }

  const res = await api.dlna.session({
    udn: udn || undefined,
    queue,
    playMode: mode,
    quality: getPlayQuality(),
  })
  if (res?.active === false) {
    return { ok: false, reason: 'inactive', added: 0, skipped, udn }
  }
  syncDlnaServerCastFromSession({
    ...(res || {}),
    active: true,
    udn: res?.udn || udn,
    queue: Array.isArray(res?.queue) ? res.queue : queue,
    playMode: res?.playMode || mode,
  })
  return { ok: true, added, skipped, udn: res?.udn || udn }
}

function openCastDevicePick(payload) {
  if (castDevicePickRequest.value?.resolve) {
    castDevicePickRequest.value.resolve({ ok: false, reason: 'cancelled' })
  }
  return new Promise((resolve) => {
    castDevicePickRequest.value = { ...payload, resolve }
  })
}

/**
 * 加入投屏列表：单设备直接加；多设备弹出选择。
 * @returns {Promise<{ ok: boolean, reason?: string, already?: boolean, udn?: string }>}
 */
export function requestAddToCastQueue(item, source) {
  if (!hasDlnaCastActivity.value) {
    return Promise.resolve({ ok: false, reason: 'inactive' })
  }
  const targets = listActiveCastTargets()
  if (!targets.length) {
    return addToCastQueue(item, source)
  }
  if (targets.length === 1) {
    return addToCastQueue(item, source, { udn: targets[0].udn })
  }
  return openCastDevicePick({
    item,
    source: source || item?.source || '',
  })
}

/**
 * 批量加入投屏：单设备直接加；多设备先选设备再一次性写入。
 * @param {Array<any|{ item: any, source?: string }>} entries
 */
export function requestAddManyToCastQueue(entries) {
  if (!hasDlnaCastActivity.value) {
    return Promise.resolve({ ok: false, reason: 'inactive', added: 0, skipped: 0 })
  }
  const list = normalizeCastEntries(entries)
  if (!list.length) {
    return Promise.resolve({ ok: false, reason: 'empty', added: 0, skipped: 0 })
  }
  if (list.length === 1) {
    return requestAddToCastQueue(list[0].item, list[0].source).then((res) => ({
      ...res,
      added: res?.ok ? 1 : 0,
      skipped: res?.already ? 1 : 0,
    }))
  }
  const targets = listActiveCastTargets()
  if (targets.length <= 1) {
    return addManyToCastQueue(list, { udn: targets[0]?.udn })
  }
  return openCastDevicePick({ entries: list })
}

/** 选设备弹窗确认后调用 */
export async function confirmCastDevicePick(udn) {
  const req = castDevicePickRequest.value
  if (!req) return { ok: false, reason: 'cancelled' }
  castDevicePickRequest.value = null
  try {
    const res = Array.isArray(req.entries) && req.entries.length
      ? await addManyToCastQueue(req.entries, { udn })
      : await addToCastQueue(req.item, req.source, { udn })
    req.resolve(res)
    return res
  } catch (e) {
    const fail = { ok: false, reason: e?.message || 'error' }
    req.resolve(fail)
    return fail
  }
}

/** 设置当前播放绑定的动态歌单：'roam' = 漫游歌单，null = 普通 */
export function setActiveDynamicList(listId) {
  activeDynamicList.value = listId === ROAM_PLAYLIST_ID ? ROAM_PLAYLIST_ID : null
  saveQueueState()
}

/**
 * 用指定曲目列表替换播放队列并立即播放。
 * 传 dynamic:true 时标记为漫游动态歌单（自动续填/已播清理）；默认保留完整队列。
 */
export async function startPlayTracks(tracks, sourceOverride = '', opts = {}) {
  if (sourceOverride && typeof sourceOverride === 'object') {
    opts = sourceOverride
    sourceOverride = opts.source || ''
  }

  const quiet = Boolean(opts.quiet)
  if (quiet) quietPlayDepth += 1
  try {
    const list = (tracks || []).map(t => {
      const cleaned = cleanTrackItem({ ...t, source: t.source || sourceOverride || 'local' })
      const src = cleaned.source || sourceOverride || 'local'
      const key = getTrackKey(cleaned, src)
      return { key, item: cleaned, source: src }
    }).filter(e => e.key)
    if (!list.length) return

    const listIsRadio = list.some((e) => isRadioItem(e.item, e.source))
    const listIsPodcast = !listIsRadio && list.some((e) => isPodcastItem(e.item, e.source))
    if (listIsRadio) {
      if (queueSource.value === 'mood') {
        stopMoodRadioQuiet()
        exitMoodQueueMode({ restore: true })
      } else if (queueSource.value === 'podcast') {
        exitPodcastQueueMode({ restore: true })
      }
      enterRadioQueueMode()
    } else if (listIsPodcast) {
      if (queueSource.value === 'mood') {
        stopMoodRadioQuiet()
        exitMoodQueueMode({ restore: true })
      } else if (queueSource.value === 'radio') {
        exitRadioQueueMode({ restore: true })
      }
      enterPodcastQueueMode()
    } else {
      // 歌曲列表：退出播客时只暂存播客、不要恢复旧主队列，避免取歌失败后又播回播客
      if (queueSource.value === 'mood') {
        stopMoodRadioQuiet()
        exitMoodQueueMode({ restore: false })
      } else if (queueSource.value === 'podcast') {
        exitPodcastQueueMode({ restore: false })
      } else if (queueSource.value === 'radio') {
        exitRadioQueueMode({ restore: false })
      }
    }

    const seen = new Set()
    const dedup = []
    for (const e of list) {
      if (seen.has(e.key)) continue
      seen.add(e.key)
      dedup.push({ ...e, item: cleanTrackItem({ ...e.item, source: e.source }) })
    }
    playQueue.value = dedup
    playHistory = []

    // 仅显式 dynamic:true（漫游入口）才启用已播移除/续填；普通「播放全部」保留完整队列
    activeDynamicList.value = opts.dynamic === true ? ROAM_PLAYLIST_ID : null
    if (currentQueueIndex.value >= playQueue.value.length) currentQueueIndex.value = -1
    const resumeTime = Number(opts.resumeTime) || 0
    const podcastProgress = opts.podcastProgress === 'skip' ? 'skip' : 'auto'
    try {
      await playTrackAt(0, { resumeTime, podcastProgress })
    } catch (e) {
      if (e?.aborted) return
      // 首曲失败（常见：本地文件已删）→ 自动向后跳，避免整列表报错停住
      await playNextAuto()
    }
    saveQueueState()
  } finally {
    if (quiet) quietPlayDepth = Math.max(0, quietPlayDepth - 1)
  }
}

/** 本地文件删除后，从试听队列剔除幽灵曲目 */
export function pruneQueueLocalTracks(filePaths) {
  const raw = (filePaths || []).filter(Boolean).map(String)
  if (!raw.length || !playQueue.value.length) return 0
  const removed = new Set(raw)
  const removedNorm = new Set(raw.map((p) => p.replace(/\\/g, '/').toLowerCase()))
  const goneKeys = new Set()
  for (const p of raw) {
    goneKeys.add(`local:${p}`)
    goneKeys.add(`local:${p.replace(/\\/g, '/')}`)
  }
  const prevIdx = currentQueueIndex.value
  const curKey = playQueue.value[prevIdx]?.key || ''
  const before = playQueue.value.length
  playQueue.value = playQueue.value.filter((e) => {
    const k = String(e?.key || '')
    if (goneKeys.has(k)) return false
    if (k.startsWith('local:')) {
      const p = k.slice(6)
      if (removed.has(p) || removedNorm.has(p.replace(/\\/g, '/').toLowerCase())) return false
    }
    const fp = getTrackFilePath(e?.item)
    if (fp && (removed.has(fp) || removedNorm.has(fp.replace(/\\/g, '/').toLowerCase()))) return false
    return true
  })
  const n = before - playQueue.value.length
  if (!n) return 0
  if (!playQueue.value.length) {
    currentQueueIndex.value = -1
    currentPlaying.value = null
    isPaused.value = true
    saveQueueState()
    return n
  }
  const nextIdx = playQueue.value.findIndex((e) => e.key === curKey)
  if (nextIdx >= 0) {
    currentQueueIndex.value = nextIdx
  } else {
    // 当前曲被删：索引落在「下一首」的前一位，便于 playNextAuto 的 +1 播到正确曲目
    currentQueueIndex.value = Math.min(Math.max(prevIdx, 0), playQueue.value.length) - 1
  }
  saveQueueState()
  return n
}

function isMissingLocalFileError(error) {
  const text = String(error?.message || error || '')
  return /本地文件不存在|本地文件不可用|不在允许目录|文件不存在|本地文件加载失败|请检查文件是否还在音乐库/i.test(text)
}

async function handleMissingLocalPlayFailure(item, trackKey) {
  const fp = getTrackFilePath(item)
  const paths = []
  if (fp) paths.push(fp)
  if (String(trackKey || '').startsWith('local:')) paths.push(String(trackKey).slice(6))
  const uniq = [...new Set(paths.filter(Boolean))]
  if (uniq.length) {
    try {
      const { removeLibraryTracks } = await import('./library.js')
      removeLibraryTracks(uniq)
    } catch {
      pruneQueueLocalTracks(uniq)
    }
  } else if (trackKey) {
    const idx = playQueue.value.findIndex((e) => e.key === trackKey)
    if (idx >= 0) {
      playQueue.value.splice(idx, 1)
      if (currentQueueIndex.value >= idx) currentQueueIndex.value = Math.max(-1, currentQueueIndex.value - 1)
      saveQueueState()
    }
  }
}

export function removeFromQueue(index) {
  if (index < 0 || index >= playQueue.value.length) return
  const removedEntry = playQueue.value[index]
  playQueue.value.splice(index, 1)
  // 漫游模式：手动移除队列曲目时，同步从漫游歌单移除
  if (activeDynamicList.value === ROAM_PLAYLIST_ID && removedEntry?.item) {
    removeRoamTrack(removedEntry.item)
  }
  if (currentQueueIndex.value === index) {
    if (playQueue.value.length) {
      const next = Math.min(index, playQueue.value.length - 1)
      playTrackAt(next).catch(() => stopPlay({ clearCurrent: true }))
    } else {
      stopPlay({ clearCurrent: true })
    }
  } else if (currentQueueIndex.value > index) {
    currentQueueIndex.value--
  }
  saveQueueState()
}

export function clearQueue() {
  playQueue.value = []
  playHistory = []
  currentQueueIndex.value = -1
  activeDynamicList.value = null
  stopPlay({ clearCurrent: true })
  // 清空的是当前模式列表；心情模式下不销毁已暂存的主列表
  saveQueueState()
}

/** 登出 / 切账号：清空内存态并停止播放（不写回上一用户队列） */
export function resetPlaybackForAuthChange() {
  try { stopPlay({ clearCurrent: true }) } catch {
    try { pauseLocalPlayback() } catch {}
  }
  pendingBackgroundAutoplayResume = false
  pendingRoamFinishedKey = ''
  playQueue.value = []
  playHistory = []
  currentQueueIndex.value = -1
  activeDynamicList.value = null
  currentPlaying.value = null
  currentTime.value = 0
  isPaused.value = true
  try { cancelSourceFallback() } catch {}
}

export function togglePlayMode() {
  const modes = ['list', 'loop', 'single', 'random']
  const i = modes.indexOf(playMode.value)
  playMode.value = modes[(i + 1) % modes.length]
  saveQueueState()
}

/** 投屏列表循环按钮顺序：列表循环 → 顺序播放 → 随机播放 → 单曲循环 */
export const CAST_PLAY_MODES = ['loop', 'list', 'random', 'single']
export const CAST_PLAY_MODE_LABELS = {
  loop: '列表循环',
  list: '顺序播放',
  random: '随机播放',
  single: '单曲循环',
}

export function castPlayModeLabelOf(mode) {
  const key = String(mode || '').trim()
  return CAST_PLAY_MODE_LABELS[key] || CAST_PLAY_MODE_LABELS.list
}

/**
 * 点选投屏列表某一首，让接收设备立即播放。
 * @param {number} index
 * @param {string} [udn]
 */
export async function playCastQueueAt(index, udn = '') {
  const idx = Number(index)
  if (!Number.isFinite(idx) || idx < 0) throw new Error('无效曲目')
  const prev = dlnaServerCast.value || {}
  const targetUdn = String(udn || prev.udn || dlnaCastingUdn.value || '').trim()

  // 服务端会话：直接切到指定 index
  if (prev.active || targetUdn) {
    try {
      const res = await api.dlna.playIndex({
        udn: targetUdn || undefined,
        index: idx,
      })
      syncDlnaServerCastFromSession({
        ...(res || {}),
        active: true,
        udn: res?.udn || targetUdn,
        index: Number.isFinite(Number(res?.index)) ? Number(res.index) : idx,
        queue: Array.isArray(res?.queue) ? res.queue : prev.queue,
        item: res?.item || prev.item,
        playMode: res?.playMode || prev.playMode,
      })
      return res
    } catch (e) {
      // 无服务端会话时，若本机跟投则走本地队列
      if (!dlnaCastingUdn.value) throw e
    }
  }

  if (dlnaCastingUdn.value) {
    await playTrackAt(idx)
    await pushPlayingToDlna(dlnaCastingUdn.value)
    return { ok: true, index: idx, udn: dlnaCastingUdn.value }
  }
  throw new Error('当前没有投屏会话')
}

/**
 * 切换投屏会话播放模式，并写回服务端（服务端按 mode 自动切歌）。
 * 顺序：列表循环 → 顺序播放 → 随机播放 → 单曲循环
 * @param {string} [udn]
 */
export async function cycleCastPlayMode(udn = '') {
  const prev = dlnaServerCast.value || {}
  const targetUdn = String(udn || prev.udn || dlnaCastingUdn.value || '').trim()
  const sessions = Array.isArray(prev.sessions) ? prev.sessions : []
  const card = targetUdn ? sessions.find((s) => s?.udn === targetUdn) : null
  const current = String(
    card?.playMode || prev.playMode || playMode.value || 'loop',
  ).trim()
  const idx = CAST_PLAY_MODES.indexOf(current)
  const next = CAST_PLAY_MODES[(idx >= 0 ? idx + 1 : 0) % CAST_PLAY_MODES.length]

  // 本机跟投时同步试听 playMode，避免停投后模式不一致
  if (dlnaCastingUdn.value && (!targetUdn || targetUdn === dlnaCastingUdn.value)) {
    playMode.value = next
    saveQueueState()
  }

  // 先乐观更新 UI（含 sessions 卡片上的 playMode）
  if (prev.active || targetUdn || dlnaCastingUdn.value) {
    setDlnaServerCast({
      active: true,
      udn: targetUdn || prev.udn || dlnaCastingUdn.value || '',
      udns: Array.isArray(prev.udns) && prev.udns.length
        ? prev.udns
        : undefined,
      deviceName: prev.deviceName,
      item: prev.item,
      paused: prev.paused,
      queue: prev.queue,
      index: prev.index,
      playMode: next,
      sessions: prev.sessions,
    })
  }

  try {
    const res = await api.dlna.session({
      udn: targetUdn || undefined,
      playMode: next,
    })
    syncDlnaServerCastFromSession({
      ...(res || {}),
      active: true,
      udn: res?.udn || targetUdn || prev.udn || '',
      playMode: res?.playMode || next,
    })
    return res?.playMode || next
  } catch (e) {
    // 已有投屏观察态时保留本地切换；无会话则把错误抛给 UI
    if (prev.active || dlnaCastingUdn.value || hasDlnaCastActivity.value) return next
    throw e
  }
}

/** 播放网络电台（直播流） */
export async function playRadioStation(stationOrTrack) {
  const radioOrigin = (stationOrTrack?.source === 'radio-browser' || stationOrTrack?.radioOrigin === 'radio-browser')
    ? 'radio-browser'
    : (stationOrTrack?.source === 'user' || stationOrTrack?.radioOrigin === 'user')
      ? 'user'
      : (stationOrTrack?.radioOrigin || '')
  const track = stationOrTrack?.radioStationId || stationOrTrack?.source === 'radio' || stationOrTrack?.source === 'radio-browser'
    ? {
        id: stationOrTrack.radioStationId || stationOrTrack.id || stationOrTrack.stationuuid || stationOrTrack.url,
        radioStationId: stationOrTrack.radioStationId || stationOrTrack.id || '',
        name: stationOrTrack.name || '网络电台',
        singer: stationOrTrack.singer || '直播',
        album: stationOrTrack.tags || stationOrTrack.album || '网络电台',
        albumName: stationOrTrack.tags || stationOrTrack.albumName || '网络电台',
        picUrl: stationOrTrack.favicon || stationOrTrack.picUrl || stationOrTrack.img || '',
        img: stationOrTrack.favicon || stationOrTrack.img || stationOrTrack.picUrl || '',
        source: 'radio',
        radioOrigin,
        homepage: stationOrTrack.homepage || '',
        streamUrl: stationOrTrack.url || stationOrTrack.streamUrl || '',
        isLive: true,
        hls: isHlsPlayUrl(stationOrTrack.url || stationOrTrack.streamUrl || ''),
        duration: 0,
      }
    : {
        id: stationOrTrack.id,
        radioStationId: stationOrTrack.id,
        name: stationOrTrack.name || '网络电台',
        singer: '直播',
        album: stationOrTrack.tags || '网络电台',
        albumName: stationOrTrack.tags || '网络电台',
        picUrl: stationOrTrack.favicon || '',
        img: stationOrTrack.favicon || '',
        source: 'radio',
        radioOrigin,
        homepage: stationOrTrack.homepage || '',
        streamUrl: stationOrTrack.url || '',
        isLive: true,
        hls: isHlsPlayUrl(stationOrTrack.url || ''),
        duration: 0,
      }
  await playItem(track, 'radio')
}

export async function playItem(item, activeSource, { mood = false } = {}) {
  ensureQueueModeForItem(item, activeSource, { mood })

  if (activeDynamicList.value) activeDynamicList.value = null

  const key = getTrackKey(item, activeSource)
  const idx = playQueue.value.findIndex(q => q.key === key)

  if (isPlayingItem(item)) {
    await resumeOrTogglePause()
    return
  }

  // 同一首已暂停且媒体已加载：直接续播，不重新拉链接
  if (idx >= 0 && currentPlaying.value && getTrackKey(currentPlaying.value, currentPlaying.value.source) === key) {
    currentQueueIndex.value = idx
    if (hasPlayableAudioSrc() && isPaused.value) {
      await resumeOrTogglePause()
      return
    }
    await playTrackAt(idx, { resumeTime: hasPlayableAudioSrc() ? currentTime.value : 0 })
    return
  }

  await addToQueue(item, activeSource, { play: true, replace: true, mood })
}

export async function resumeOrTogglePause() {
  unlockAudioFromGesture()
  if (!currentPlaying.value) return
  if (!hasPlayableAudioSrc()) {
    const idx = resolveQueueIndexForCurrent()
    if (idx >= 0) {
      await playTrackAt(idx, { resumeTime: currentTime.value })
    }
    return
  }
  await togglePause()
}

export async function playTrackAt(index, {
  fromHistory = false,
  resumeTime = 0,
  skipFailedCombos = false,
  podcastProgress = 'auto',
  /** 用户确认开转码后的单次强制 /local-smooth（不静默默认转码） */
  forceSmoothLocalOnce = false,
  /** 自动连播：自动播放被拦时抛错，避免 playNextAuto 误判成功 */
  fromAutoAdvance = false,
} = {}) {
  if (index < 0 || index >= playQueue.value.length) return
  await ensurePlayerSettingsReady()
  if (index < 0 || index >= playQueue.value.length) return

  flushPlayStatSession({ fromAudio: true })

  if (!skipFailedCombos) failedPlayCombos.clear()
  else markCurrentPlayComboFailed()

  const prevIndex = currentQueueIndex.value
  if (!fromHistory && prevIndex >= 0 && prevIndex !== index) {
    playHistory.push(prevIndex)
  }

  const { item, source } = playQueue.value[index]
  // 先清掉其它未开始的延后入库；勿 abort 已在下载的任务
  cancelScheduledPlayAudioStores({ abortActive: false })
  // 再立刻把上一首入库（必须在 cancel 之后，否则 delayMs:0 会被刚清掉）
  if (prevIndex >= 0 && prevIndex !== index) {
    const prev = playQueue.value[prevIndex]
    if (prev?.item) {
      flushPlayAudioCacheForTrack(prev.item, prev.source || prev.item.source || 'local')
    }
  }
  // A manual track switch invalidates any pending stall recovery for the old
  // track before the new intent starts loading.
  clearMidStallWatch()
  const trackKey = getTrackKey(item, source)
  const prevPlayingKey = currentPlaying.value
    ? getTrackKey(currentPlaying.value, currentPlayPlatform.value || currentPlaying.value.source || 'local')
    : ''
  if (prevPlayingKey && prevPlayingKey !== trackKey) {
    lastGoodPlaybackSec = Math.max(0, Number(resumeTime) || 0)
  } else if (resumeTime > lastGoodPlaybackSec) {
    lastGoodPlaybackSec = Number(resumeTime) || lastGoodPlaybackSec
  }
  // 尽早作废 pointerdown 静音 WAV 解锁，并标 loading，避免 finishUnlock 清掉真实 src
  const intent = ++playIntentToken
  nextUrlPrefetchKey = ''
  falseEndedRecoverCount = 0
  loadingPlay.value = item.id
  beginPlaybackBuffer()

  // 自动连播：取链前不要 pause/mute 当前曲，否则黑屏会丢掉自动播放权限，且听感上提前掐尾
  // 用户手势切歌仍立刻停旧声，避免双声
  const keepPlayingUntilSwap = Boolean(fromAutoAdvance)
  if (!keepPlayingUntilSwap) {
    muteCurrentAudioForSwitch()
  }
  silenceCachedAudioElements()
  silenceOrphanHostAudioElements({ exceptEl: audio })

  if (lyricTrackKey !== trackKey) {
    resetLyricState()
  }

  if (prevIndex >= 0 && prevIndex !== index) {
    // 自动连播也要 stash：否则刚听完的歌元素被丢弃，切回只能重新缓冲
    const prevEntry = playQueue.value[prevIndex]
    if (prevEntry?.key) {
      if (keepPlayingUntilSwap) {
        // 连播先别 pause 掐尾；等新曲真正接管时再 stash（见 startPlaybackFromUrl 前）
        pendingStashTrackKey = prevEntry.key
      } else {
        stashMediaAudio(prevEntry.key)
      }
    } else if (!keepPlayingUntilSwap) {
      hardStopAudioElement(audio, { clearSrc: true })
      silenceCachedAudioElements()
    }
  } else if (!keepPlayingUntilSwap) {
    // 同曲重进或无上一曲：仍清掉缓存里其它在播元素，防止双声叠加
    silenceCachedAudioElements()
  }
  silenceOrphanHostAudioElements({ exceptEl: audio })
  unlockAudioFromGesture()

  currentQueueIndex.value = index

  const enrichedItem = { ...item }
  if (!getTrackFilePath(enrichedItem) && trackKey.startsWith('local:')) {
    enrichedItem.localPath = trackKey.slice(6)
  }
  currentPlaying.value = cleanTrackItem(enrichedItem)
  verifiedAudioDuration = { trackKey: '', seconds: 0, sourceSeconds: 0 }
  setCoverUrl(item.picUrl || item.img || '')
  const filePath = getTrackFilePath(item)
  if (!coverUrl.value && filePath && item.hasPicture !== false) {
    setCoverUrl(localCoverUrl(filePath))
  }

  // 切歌立刻清进度条：取链是异步的，否则会长时间停在上一曲末尾
  // 时长走 resolveTrackDurationSec（兼容 mm:ss / 毫秒），勿用 Number() 把 "03:45" 变成 NaN
  if (!(resumeTime > 0)) {
    currentTime.value = 0
    duration.value = resolveTrackDurationSec(enrichedItem) || 0
    bufferedEnd.value = 0
  }

  // 切歌后立刻拉歌词，不等待播放链解析；避免长时间「暂无歌词」
  ensureLyricsForTrack(enrichedItem, source, trackKey)

  saveQueueState()

  cancelPlayUrlFetch()
  const playUrlController = new AbortController()
  playUrlAbort = playUrlController

  playerError.value = ''
  clearPlayerNotice()
  previewWarnedTrackKey = ''
  // 清空前保留上次成功音源，乐观直取仍可指定；阶梯回退按测速排序
  const previousPlaySourceApiId = currentPlaySourceApiId
  currentPlaySourceApiId = ''
  previewSwitchToken++
  previewSwitchInFlight = false
  const isLocal = isLocalTrack(item, source)
  const isRadio = isRadioItem(item, source)
  const isPodcast = !isRadio && isPodcastItem(item, source)
  currentPlayPlatform.value = isLocal ? 'local' : String(source || item.source || '')
  const preferredQuality = getPlayQuality()
  // 原音质等偏好先解析成真实档位，避免 musicUrl(quality=original) 被音源拒绝
  const initialQuality = (isLocal || isRadio || isPodcast)
    ? preferredQuality
    : resolveTrackPlayQuality(enrichedItem || item, preferredQuality)
  currentPlayQuality.value = isLocal
    ? resolveLocalPlayQualityLabel(enrichedItem || item)
    : isRadio
      ? '直播'
      : String(initialQuality || '')

  // 插件能力门控：停用音源/播客/电台后，收藏歌单与推荐里的对应曲目不得再播
  // 已有 flags 时不阻塞起播（后台按 TTL 刷新）；仅首次未拉过才 await
  try {
    const boot = ensurePluginFlagsForPlay()
    if (boot) await boot
  } catch {}
  if (isPodcast && !pluginFlags.value.hasPodcast) {
    const msg = podcastDisabledMessage()
    endPlaybackBuffer()
    loadingPlay.value = null
    playerError.value = msg
    showPlayerNotice(msg, 6500)
    isPaused.value = true
    throw new Error(msg)
  }
  if (isRadio && !pluginFlags.value.hasRadio) {
    const msg = radioDisabledMessage()
    endPlaybackBuffer()
    loadingPlay.value = null
    playerError.value = msg
    showPlayerNotice(msg, 6500)
    isPaused.value = true
    throw new Error(msg)
  }
  if (!isLocal && !isRadio && !isPodcast && !canPlayOnlineTracks()) {
    const msg = onlinePlayDisabledMessage()
    endPlaybackBuffer()
    loadingPlay.value = null
    playerError.value = msg
    showPlayerNotice(msg, 6500)
    isPaused.value = true
    throw new Error(msg)
  }

  // 曾处于跟投态时先解除，本机按正常试听播，不把换歌推到电视
  if (dlnaCastingUdn.value) releaseDlnaLocalControl()
  // 在线：试听音质优先；本地 / 电台 / 播客不走音质档与跨平台
  const qualityLadder = (isLocal || isRadio || isPodcast)
    ? [preferredQuality]
    : buildPlayQualityLadder(preferredQuality, enrichedItem || item)
  // 在线链容易过期；本地流经 Vite 代理偶发 ECONNRESET。失败后清缓存 + 重建 Audio 再试
  const maxAttempts = isLocal ? 3 : 2
  const audioBrokenAtStart = Boolean(audio?.error)

  async function playWithProxyFallback(url, playItem, playSource, quality, cacheQuality, sourceApiId = '', actualDurationSec = 0) {
    const local = isLocalTrack(playItem, playSource)
    const companionKey = playUrlCacheKey(playItem, playSource, quality, sourceApiId)
    const companion = getPlayUrlCompanion(companionKey)
      || getPlayUrlCompanion(playUrlCacheKey(playItem, playSource, cacheQuality, sourceApiId))
    // 缓存若是旧代理链、但仍有直连：先直连（直连排第一）
    let primary = url
    const mobileSeekResume = !local
      && resumeTime > 1
      && (isMobileAudioClient() || isTouchMobileDevice())
    // 手机拖动/续播：优先同源代理。CDN 直连 Range 在 iOS 上常回 200 或错段，
    // 表现为拖到中后段却立刻 EOF，或时间停在末尾却播出中间一段。
    if (mobileSeekResume) {
      const proxyUrl = companion?.proxyUrl
        || (isPlayProxyUrl(url) ? url : '')
        || buildClientPlayProxyUrl(companion?.directUrl || url, playSource)
      if (proxyUrl) primary = proxyUrl
    } else if (
      !local
      && companion?.directUrl
      && isDirectCdnUrl(companion.directUrl)
      && isPlayProxyUrl(url)
    ) {
      primary = companion.directUrl
    }
    const probePreviewToken = previewSwitchToken
    try {
      await startPlaybackFromUrl(primary, {
        resumeTime,
        item: playItem,
        source: playSource,
        isLocal: local,
        quality,
        sourceApiId,
        actualDurationSec,
      })
      // 直连「假成功」探测：约 1s 后仍无进度/已暂停/报错 → 切代理（对齐 lxserver）
      // 黑屏下定时器会被严重节流，易误判失败并触发重建管道，破坏锁屏连播
      if (!local && isDirectCdnUrl(primary) && !isDocumentHidden()) {
        await new Promise((r) => setTimeout(r, 1000))
        if (
          intent !== playIntentToken
          || previewSwitchInFlight
          || probePreviewToken !== previewSwitchToken
          || (isPaused.value && !audio?.error)
          || !urlsMatch(audio?.src || '', primary)
        ) {
          return
        }
        const t0 = Number(audio?.currentTime) || 0
        const failed = Boolean(audio?.error)
          || Boolean(audio?.paused)
          || t0 < 0.15
        if (failed) {
          throw Object.assign(new Error('直连播放异常，改用代理'), { code: 'DIRECT_PLAY_FAILED' })
        }
      }
      return
    } catch (e) {
      if (
        e?.aborted
        || intent !== playIntentToken
        || previewSwitchInFlight
        || probePreviewToken !== previewSwitchToken
        || (isPaused.value && !audio?.error && e?.code === 'DIRECT_PLAY_FAILED')
      ) {
        throw e
      }
      if (local || isPlayProxyUrl(primary) || isAutoplayBlockedError(e)) throw e
      if (!isRetryablePlayError(e) && e?.code !== 'DIRECT_PLAY_FAILED') throw e
      const proxyUrl = companion?.proxyUrl
        || buildClientPlayProxyUrl(companion?.directUrl || primary, playSource)
      if (!proxyUrl || urlsMatch(proxyUrl, primary)) throw e
      // 直连失败 → 同源代理（对齐 lxserver 自动代理）
      clearCachedPlayUrl(playItem, playSource, cacheQuality, sourceApiId)
      recoverPlaybackPipeline(getTrackKey(playItem, playSource), playItem, playSource, quality, sourceApiId)
      await startPlaybackFromUrl(proxyUrl, {
        resumeTime,
        item: playItem,
        source: playSource,
        isLocal: false,
        quality,
        sourceApiId,
        actualDurationSec,
      })
      rememberLoadedPlayUrl(playItem, playSource, proxyUrl, cacheQuality, sourceApiId)
      setPlayUrlCompanion(companionKey, {
        ...(companion || {}),
        proxyUrl,
        directUrl: companion?.directUrl || (isDirectCdnUrl(primary) ? primary : ''),
        mode: 'proxy',
        sourceApiId,
      })
    }
  }

  async function tryPlayAtQuality(playItem, playSource, quality, {
    forceRefresh = false,
    forceDirectLocal = false,
    forceSmoothLocal = false,
    sourceApiId = '',
    skipSourceIds = [],
  } = {}) {
    if (sourceApiId) currentPlaySourceApiId = sourceApiId
    const playKey = getTrackKey(playItem, playSource)
    const localUseSmooth = isLocalTrack(playItem, playSource)
      && !forceDirectLocal
      && shouldTranscodeLocalExt(fileExtOf(getTrackFilePath(playItem)), { forceDirectLocal, forceSmoothLocal })
    const cacheQuality = localUseSmooth ? `${quality}:smooth` : quality
    // 插件化后几乎每次都会带 sourceApiId；不能因此绕过缓存，否则相对内置音源「点了就播」严重倒退
    const bypassCache = forceRefresh || Boolean(skipSourceIds?.length)
    // 本地磁盘预缓存：音质键必须与本次一致（含 :smooth），避免低音质顶高音质
    if (!bypassCache && audioCacheEnabled.value) {
      try {
        const blobUrl = await getCachedAudioObjectUrl(playItem, playSource, cacheQuality)
        if (blobUrl) {
          await startPlaybackFromUrl(blobUrl, {
            resumeTime,
            item: playItem,
            source: playSource,
            isLocal: isLocalTrack(playItem, playSource),
            quality,
          })
          return
        }
      } catch {}
    }
    const cachedUrl = bypassCache ? '' : getCachedPlayUrl(playItem, playSource, cacheQuality, sourceApiId)
    let resolvedSourceApiId = sourceApiId
    let resolvedDurationSec = remoteDurationByTrack.get(playKey) || 0
    const cachedMedia = cachedUrl ? takeMediaAudioCache(playKey, cachedUrl) : null
    if (cachedMedia) {
      await activateCachedAudio(cachedMedia, { resumeTime })
      rememberLoadedPlayUrl(playItem, playSource, cachedUrl, cacheQuality, sourceApiId)
      const local = isLocalTrack(playItem, playSource)
      setCurrentPlayMeta({
        platform: local ? 'local' : playSource,
        quality: local
          ? resolveLocalPlayQualityLabel(playItem, { smooth: String(cacheQuality).includes('smooth') })
          : quality,
        isLocal: local,
      })
    } else if (!bypassCache && canReuseLoadedAudio(cachedUrl, playItem, playSource)) {
      await playWithProxyFallback(cachedUrl, playItem, playSource, quality, cacheQuality, sourceApiId, resolvedDurationSec)
    } else {
      const url = cachedUrl || await resolvePlayUrl(playItem, playSource, quality, {
        signal: playUrlController.signal,
        intent,
        refresh: bypassCache,
        forceDirectLocal,
        forceSmoothLocal,
        sourceApiId: sourceApiId || undefined,
        skipSourceIds,
        onResolvedMeta: (meta) => {
          resolvedSourceApiId = meta.sourceApiId || resolvedSourceApiId
          const foundDuration = Number(meta.actualDurationSec) || 0
          if (foundDuration > 0 && foundDuration < 86400) {
            resolvedDurationSec = foundDuration
            remoteDurationByTrack.set(playKey, foundDuration)
            while (remoteDurationByTrack.size > 500) {
              remoteDurationByTrack.delete(remoteDurationByTrack.keys().next().value)
            }
          }
        },
      })
      if (!url) throw new Error('获取播放链接失败')
      await playWithProxyFallback(url, playItem, playSource, quality, cacheQuality, resolvedSourceApiId, resolvedDurationSec)
    }
  }

  async function finishOnlinePlay(playItem, playSource) {
    if (intent !== playIntentToken) {
      try { audio?.pause() } catch {}
      return false
    }
    syncDurationFromAudio()
    applyDurationFallback(playItem)
    maybeWarnPreviewClip(playItem, playSource)

    const cleaned = cleanTrackItem(playItem)
    currentPlaying.value = cleaned
    isPaused.value = false
    const recentSnap = { ...cleaned, source: playSource }
    recordRecentPlay(recentSnap)
    beginPlayStatSession(recentSnap)
    setCoverUrl(playItem.picUrl || playItem.img || '')
    // 电台 / 播客不要去音源搜封面（否则会按台名打 QQ 搜索刷屏且拖慢）
    if (!isRadioItem(playItem, playSource) && !isPodcastItem(playItem, playSource)) {
      fetchCover(playItem, playSource)
    }
    ensureLyricsForTrack(playItem, playSource, getTrackKey(playItem, playSource))
    updateActiveLyric(audio?.currentTime || 0)
    saveQueueState()
    updateMediaSession()
    try {
      const { isMoodRadioActive, syncMoodRadioFromPlaying } = await import('./moodRadio.js')
      if (isMoodRadioActive()) syncMoodRadioFromPlaying(currentPlaying.value)
    } catch {}
    await handoffToDlnaIfCasting()
    if (getPodcastEpisodeId(cleaned)) {
      const restart = podcastProgress === 'skip' && !(resumeTime > 0)
      touchPodcastHistory(cleaned, {
        resumeSec: resumeTime > 0 ? resumeTime : 0,
        reset: restart,
      })
      // skip：调用方已指定续播/重头；auto：拉取服务端进度自动续听
      if (podcastProgress === 'skip' || resumeTime > 0) {
        podcastProgressRestoreToken += 1
      } else {
        restorePodcastProgress(cleaned)
      }
    }
    return true
  }

  try {
    let lastError = null

    // —— 本地：默认直出原格式；仅「弱网自动转码」开关 / 强制格式才走 AAC ——
    // APE / DSF / DFF 始终转码，不受开关影响
    if (isLocal) {
      const quality = preferredQuality
      let usedSmoothFallback = false
      let usedDecodeSmoothRetry = Boolean(forceSmoothLocalOnce)
      const localExt = fileExtOf(filePath)
      const forceFormatTranscode = localTrackNeedsForcedSmooth(enrichedItem || item, localExt)
      const wantLocalSmooth = preferLocalSmoothTranscode() || forceSmoothLocalOnce
      const canAlwaysRepair = LOCAL_ALWAYS_REPAIR_EXTS.has(localExt)
      // 设置开启 / 格式强制 / M4A 类 always-repair；或无损直出解码失败时允许单次转 AAC
      const canRepairThisFile = LOCAL_REPAIR_EXTS.has(localExt)
        && (wantLocalSmooth || forceFormatTranscode || canAlwaysRepair || LOCAL_SMOOTH_EXTS.has(localExt))
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (intent !== playIntentToken) return
        if (attempt > 0 || audioBrokenAtStart) {
          recoverPlaybackPipeline(trackKey, item, source, quality)
          if (attempt > 0) await new Promise((r) => setTimeout(r, 250 * attempt))
        }
        try {
          // 默认直出原格式；wantLocalSmooth / 失败回退时 forceSmoothLocal
          // M4A/ALAC/杜比：forceFormatTranscode / always-repair 可走转码
          const forceDirectLocal = !forceFormatTranscode
            && !usedDecodeSmoothRetry
            && (!wantLocalSmooth || usedSmoothFallback)
          const forceSmoothLocal = Boolean(
            forceFormatTranscode
            || usedDecodeSmoothRetry
            || (forceSmoothLocalOnce && !usedSmoothFallback),
          )
          await tryPlayAtQuality(enrichedItem, source, quality, {
            forceRefresh: attempt > 0 || audioBrokenAtStart || forceSmoothLocalOnce,
            forceDirectLocal,
            forceSmoothLocal,
          })
          if (intent !== playIntentToken) {
            try { audio?.pause() } catch {}
            return
          }
          syncDurationFromAudio()
          applyDurationFallback(item)
          currentPlaying.value = cleanTrackItem(enrichedItem)
          isPaused.value = false
          const recentSnap = { ...currentPlaying.value, source }
          recordRecentPlay(recentSnap)
          beginPlayStatSession(recentSnap)
          setCoverUrl(item.picUrl || item.img || '')
          ensureLyricsForTrack(enrichedItem, source, trackKey)
          if (!coverUrl.value && filePath && item.hasPicture !== false) {
            setCoverUrl(item.picUrl || item.img || localCoverUrl(filePath))
          }
          fetchLocalMeta(item)
          updateActiveLyric(audio?.currentTime || 0)
          saveQueueState()
          updateMediaSession()
          if ((forceSmoothLocalOnce || usedDecodeSmoothRetry) && !forceFormatTranscode) {
            noticeUnlessQuiet(
              forceSmoothLocalOnce ? '已改用流畅转码播放' : '已按设置转码播放',
              3500,
            )
          } else if (forceSmoothLocal && attempt > 0) {
            showPlayerNotice('浏览器无法直出该文件，已改为转码播放', 3500)
          } else if (forceDirectLocal && wantLocalSmooth && attempt > 0) {
            showPlayerNotice('流畅转码不可用，已改直出原文件', 3500)
          }
          await handoffToDlnaIfCasting()
          return
        } catch (e) {
          if (e.aborted || intent !== playIntentToken) throw e
          lastError = e
          logPlayerIssue('warn', `本地播放失败，准备重试 ${attempt + 1}/${maxAttempts}`, {
            item,
            source,
            attempt: attempt + 1,
            err: e?.message || e,
          })
          recoverPlaybackPipeline(trackKey, item, source, quality)
          const msg = String(e?.message || '')
          if (
            !usedDecodeSmoothRetry
            && canRepairThisFile
            && /解码|无法播放|链接失效|NotSupported|MEDIA_ERR_SRC|DEMUXER|PTS is not defined|本地文件暂时|NEED_SMOOTH|无法解码/i.test(msg)
          ) {
            usedDecodeSmoothRetry = true
            continue
          }
          // 关转码：普通格式不偷偷切 AAC；仅直出重试
          if (!wantLocalSmooth && !forceFormatTranscode && !canAlwaysRepair) {
            if (attempt + 1 >= maxAttempts || !isRetryablePlayError(e)) throw e
            continue
          }
          if (!forceFormatTranscode && !usedSmoothFallback && /ffmpeg|转码|流畅/i.test(msg)) {
            usedSmoothFallback = true
            continue
          }
          if (attempt + 1 >= maxAttempts || !isRetryablePlayError(e)) throw e
        }
      }
      if (lastError) throw lastError
      return
    }

    // —— 电台 / 播客：直连流地址，不走音源插件、音质档与跨平台匹配 ——
    if (isRadio || isPodcast || queueSource.value === 'radio' || queueSource.value === 'podcast') {
      const streamSource = (isRadio || queueSource.value === 'radio') ? 'radio' : 'podcast'
      const quality = streamSource === 'radio' ? 'live' : preferredQuality
      currentPlayPlatform.value = streamSource
      if (streamSource === 'radio') currentPlayQuality.value = '直播'
      let lastStreamError = null
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (intent !== playIntentToken) return
        if (attempt > 0 || audioBrokenAtStart) {
          recoverPlaybackPipeline(trackKey, enrichedItem, streamSource, quality)
          if (attempt > 0) await new Promise((r) => setTimeout(r, 250 * attempt))
        }
        try {
          // 直播不走磁盘预缓存（无终点）；forceRefresh 避免吃到错误音源缓存
          await tryPlayAtQuality(enrichedItem, streamSource, quality, {
            forceRefresh: streamSource === 'radio' || attempt > 0 || audioBrokenAtStart,
          })
          if (await finishOnlinePlay(enrichedItem, streamSource)) {
            failedPlayCombos.clear()
            return
          }
          return
        } catch (e) {
          if (e.aborted || intent !== playIntentToken) throw e
          lastStreamError = e
          // 自动播放被拦：媒体已就绪，重建 <audio> 会丢掉手机解锁，越修越播不了
          if (!isAutoplayBlockedError(e)) {
            recoverPlaybackPipeline(trackKey, enrichedItem, streamSource, quality)
          }
          if (attempt + 1 >= maxAttempts || !isRetryablePlayError(e) || isAutoplayBlockedError(e)) break
        }
      }
      if (lastStreamError) {
        const msg = String(lastStreamError?.message || lastStreamError || '')
        if (isAutoplayBlockedError(lastStreamError)) throw lastStreamError
        if (streamSource === 'radio' && /获取播放链接失败|无法获取该音质/i.test(msg)) {
          throw new Error('电台直播流暂时无法播放，请换台或检查流地址')
        }
        throw lastStreamError
      }
      throw new Error(streamSource === 'radio' ? '电台直播流暂时无法播放，请换台或检查流地址' : '播客音频无法播放')
    }

    // —— 在线：先乐观直取当前平台，失败再走「音质 → 多源 → 跨平台」阶梯 ——
    // 双保险：电台队列绝不能落入搜歌逻辑
    if (queueSource.value === 'radio' || queueSource.value === 'podcast') {
      throw new Error(queueSource.value === 'radio'
        ? '电台直播流暂时无法播放，请换台或检查流地址'
        : '播客音频无法播放')
    }

    // 乐观路径：不拉激活列表、不指定 sourceApiId、不绕过缓存（对齐插件化前点播）
    if (!skipFailedCombos) {
      try {
        if (audioBrokenAtStart) {
          recoverPlaybackPipeline(trackKey, enrichedItem, source, initialQuality)
        }
        await tryPlayAtQuality(enrichedItem, source, initialQuality, {
          forceRefresh: audioBrokenAtStart,
          sourceApiId: previousPlaySourceApiId || undefined,
        })
        if (await finishOnlinePlay(enrichedItem, source)) {
          failedPlayCombos.clear()
          return
        }
        return
      } catch (e) {
        if (e.aborted || intent !== playIntentToken) throw e
        if (isAutoplayBlockedError(e)) throw e
        lastError = e
        if (!isAutoplayBlockedError(e)) {
          recoverPlaybackPipeline(trackKey, enrichedItem, source, initialQuality)
        }
      }
    }

    const activeState = await fetchActiveSourceState()
    const enabledKeys = Object.keys(discoverState.sources || {})
    const enabledPlatSet = (discoverSourcesLoaded.value || enabledKeys.length)
      ? new Set(enabledKeys)
      : null
    const playAttempts = buildSpeedOrderedPlayAttempts(activeState, {
      currentPlatform: source,
      onlyCurrent: !crossPlatformSupplement.value,
      enabledPlatSet,
    })
    if (!playAttempts.length) {
      lastError = new Error('没有可用的音乐平台，请在设置 → 音源管理中开启')
    }

    for (let qi = 0; qi < qualityLadder.length; qi++) {
      const quality = qualityLadder[qi]
      if (intent !== playIntentToken) return
      if (qi > 0) {
        noticeUnlessQuiet(`正在以 ${playQualityLabel(quality)} 继续查找…`, 6000)
      }

      for (let ai = 0; ai < playAttempts.length; ai++) {
        const sourceApiId = playAttempts[ai].sourceApiId
        const plat = playAttempts[ai].platform
        if (intent !== playIntentToken) return

        if (qi === 0 && ai === 1) {
          noticeUnlessQuiet('较快取链不可用，正在按测速依次尝试…', 6000)
        }

        let playItem = enrichedItem
        let playSource = source
        if (plat !== source) {
          if (shouldSkipCrossPlatformMatch(source, plat)) continue
          if (qi === 0 && ai === 0) {
            noticeUnlessQuiet('当前平台无此音质，正在按测速跨平台查找…', 8000)
          }
          const match = await findCrossPlatformMatch(enrichedItem, plat)
          if (!match) continue
          playItem = match
          playSource = plat
        }

        const comboKey = playComboKey(sourceApiId, playSource, quality)
        if (failedPlayCombos.has(comboKey)) continue

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (intent !== playIntentToken) return
          if (attempt > 0 || (qi === 0 && ai === 0 && audioBrokenAtStart)) {
            recoverPlaybackPipeline(
              getTrackKey(playItem, playSource),
              playItem,
              playSource,
              quality,
            )
          }
          try {
            await tryPlayAtQuality(playItem, playSource, quality, {
              forceRefresh: attempt > 0
                || skipFailedCombos
                || (qi === 0 && ai === 0 && audioBrokenAtStart),
              sourceApiId: sourceApiId || undefined,
            })
            if (playSource !== source) {
              const { cleaned } = applyOnlineQueueSwitch(playItem, playSource)
              if (await finishOnlinePlay(cleaned, playSource)) {
                noticeUnlessQuiet(`已切换至 ${platformLabel(playSource)}（${playQualityLabel(quality)}）`, 5000)
                failedPlayCombos.clear()
                return
              }
              return
            }
            if (await finishOnlinePlay(playItem, playSource)) {
              failedPlayCombos.clear()
              return
            }
            return
          } catch (e) {
            if (e.aborted || intent !== playIntentToken) throw e
            lastError = e
            failedPlayCombos.add(comboKey)
            if (!isAutoplayBlockedError(e)) {
              recoverPlaybackPipeline(
                getTrackKey(playItem, playSource),
                playItem,
                playSource,
                quality,
              )
            }
            if (attempt + 1 >= maxAttempts || !isRetryablePlayError(e) || isAutoplayBlockedError(e)) break
          }
        }
      }
    }

    if (lastError) {
      const lastText = String(lastError?.message || lastError || '')
      if (/平台「.+」已关闭|平台已关闭/.test(lastText)) {
        throw new Error('没有可用的音乐平台，请在设置 → 音源管理中开启')
      }
      throw lastError
    }
    throw new Error('获取播放链接失败')
  } catch (e) {
    if (intent === playIntentToken) {
      if (e.aborted) return
      // 缓冲已就绪但被浏览器拦 play：保留媒体与缓冲态；切勿重建
      if (isAutoplayBlockedError(e)) {
        beginPlaybackBuffer()
        isPaused.value = true
        // 黑屏/自动连播：不弹「浏览器拦截」（下一曲其实已就绪，回前台会续播）
        if (fromAutoAdvance || isDocumentHidden()) {
          pendingBackgroundAutoplayResume = true
          playerError.value = ''
          clearPlayerNotice()
          const err = new Error('浏览器拦截了自动播放，请再点一次播放')
          err.name = 'NotAllowedError'
          err.autoplayBlocked = true
          err.autoAdvanceBlocked = true
          throw err
        }
        playerError.value = e.message || '浏览器拦截了自动播放，请再点一次播放'
        showPlayerNotice(playerError.value, 6000)
        return
      }
      endPlaybackBuffer()
      // 最终失败也重建，保证用户再点不会卡在坏 Audio / 坏链
      if (isRetryablePlayError(e)) {
        recoverPlaybackPipeline(trackKey, item, source, preferredQuality)
      }
      const message = formatPlayClientError(e) || String(e?.message || '')
      if (isMissingLocalFileError(e) || isMissingLocalFileError(message)) {
        // 文件已删：清队列/库引用后抛出让 playNextAuto 继续，勿先暂停卡住
        await handleMissingLocalPlayFailure(item, trackKey)
        playerError.value = ''
        showPlayerNotice('本地文件已不存在，已跳过', 3500)
        logPlayerIssue('warn', message || '本地文件不存在', { item, source, stage: 'playTrackAt.missing' })
        throw new Error(message || '本地文件不存在')
      }
      // 关转码时本地直出硬失败：公网可静默单次 AAC；再弹窗；拒绝后跳下一曲 / 报错
      if (isLocal && !preferLocalSmoothTranscode() && trackFallbackRetryDepth === 0) {
        const qIdx = currentQueueIndex.value
        if (qIdx >= 0 && await trySilentSmoothRetryLocal(qIdx, item, source, 'error')) {
          return
        }
        const offer = await maybeOfferSmoothStreamOnWeakNet(true)
        if (offer === 'enabled') {
          playerError.value = ''
          trackFallbackRetryDepth += 1
          try {
            await playTrackAt(currentQueueIndex.value, { fromHistory: true, resumeTime: 0 })
            return
          } finally {
            trackFallbackRetryDepth = Math.max(0, trackFallbackRetryDepth - 1)
          }
        }
        if (playQueue.value.length > 1 && playNextAutoDepth === 0) {
          playerError.value = ''
          const tip = isLocalNetworkAccess()
            ? '局域网直出失败，已跳过本曲'
            : '本地原文件暂时无法播放。可在设置开启「弱网自动转码」后再试，已跳过本曲'
          showPlayerNotice(tip, 6500)
          logPlayerIssue('warn', message || tip, { item, source, stage: 'playTrackAt.local-direct-skip' })
          playNextAutoDepth += 1
          try {
            await playNextAuto()
          } finally {
            playNextAutoDepth = Math.max(0, playNextAutoDepth - 1)
          }
          return
        }
      }
      // MusicFree 听书等：取链失败时直接提示真实原因，勿让用户以为只是「无音质」
      if (isMusicFreePlatformKey(source) && message) {
        showPlayerNotice(message, 8000)
      }
      isPaused.value = true
      playerError.value = message
      if (isLocal && !preferLocalSmoothTranscode() && message) {
        const hint = isLocalNetworkAccess()
          ? '局域网直出失败，请检查文件或路径'
          : '本地原文件暂时无法播放。可在设置中开启「弱网自动转码」后重试'
        playerError.value = hint
        showPlayerNotice(hint, 6500)
      }
      if (message) {
        logPlayerIssue('error', message, { item, source, err: e?.message || e, stage: 'playTrackAt' })
      }
      if (!message && !(isLocal && !preferLocalSmoothTranscode())) return
      throw new Error(message || playerError.value || '播放失败')
    }
  } finally {
    if (intent === playIntentToken) loadingPlay.value = null
  }
}

function formatPlayClientError(e) {
  if (isBenignPlayInterrupt(e)) return ''
  return formatUserError(e, '播放失败，请稍后重试')
}

const AUDIO_ELEMENT_ERROR_TEXT = {
  1: '音频加载被中止',
  2: '网络异常，无法加载音频',
  3: '音频解码失败，文件可能已损坏',
  // 浏览器对 403/过期链/空响应也常报 code=4，不完全是真格式问题
  4: '播放链接失效或浏览器无法解码该音频，请重试',
}

function isCurrentPlayLocal() {
  const item = currentPlaying.value
  return isLocalTrack(item, item?.source || 'local')
}

function getAudioElementError(el = audio) {
  const code = el?.error?.code
  if (isCurrentPlayLocal()) {
    if (code === 1) return '本地音频加载被中止，请再点一次播放'
    if (code === 2) return '本地文件加载失败，请检查文件是否还在音乐库目录内'
    if (code === 3) return '本地音频解码失败，文件可能已损坏'
    if (code === 4) {
      return smoothStreamEnabled.value
        ? '本地文件暂时无法播放，请再点一次'
        : '本地文件暂时无法播放。网络不佳时可在设置开启「弱网自动转码」'
    }
  }
  if (isLiveRadioPlaying() || isRadioItem(currentPlaying.value)) {
    if (code === 2) return '电台网络中断，请再点播放或换台'
    if (code === 3 || code === 4) {
      return '电台流暂时无法播放，可能已失效或格式不兼容，请换台重试'
    }
  }
  if (code && AUDIO_ELEMENT_ERROR_TEXT[code]) return AUDIO_ELEMENT_ERROR_TEXT[code]
  return ''
}

function isRetryablePlayError(error) {
  const text = String(error?.message || error || '')
  if (error?.aborted || isBenignPlayInterrupt(error) || isAutoplayBlockedError(error)) return false
  if (isMissingLocalFileError(error)) return true
  // 单平台关闭：继续换其它平台；仅全部失败时才把最后错误抛给 UI
  return /平台「.+」已关闭|平台已关闭|请在设置\s*→\s*音源管理中开启|播放链接失效|无法播放该音频|无法解码|电台流暂时|电台网络中断|音频加载超时|本地音频加载超时|本地文件暂时无法播放|本地文件加载失败|网络异常|音频加载被中止|音频解码失败|音频加载失败|获取播放链接失败|获取.*音质.*失败|未获取到URL|获取URL失败|直连播放异常|流畅|转码|ffmpeg/i.test(text)
    || /NotSupportedError|no supported sources|MEDIA_ERR_SRC_NOT_SUPPORTED|MEDIA_ERR_NETWORK|MEDIA_ERR_ABORTED|DIRECT_PLAY_FAILED/i.test(text)
}

function isBenignPlayInterrupt(error) {
  const text = String(error?.message || error || '')
  return /The play\(\) request was interrupted by a call to pause\(\)/i.test(text)
    || /play\(\) request was interrupted/i.test(text)
}

function waitForAudioReady(expectedUrl = '', {
  isLocal = false,
  isLive = false,
  preferCanPlay = false,
  preferCanPlayThrough = false,
  backgroundAdvance = false,
} = {}) {
  const repairing = isLocal && /\/api\/play\/local-smooth(?:\?|$)/.test(String(expectedUrl || ''))
  const mobileClient = isMobileAudioClient() || isTouchMobileDevice()
  // 弱网只用真实网络约束；勿把「手机」一律当慢网（局域网 Wi‑Fi 也会被拖成多秒软等待）
  const slowNet = isConstrainedNetwork()
  const bgAdvance = Boolean(backgroundAdvance || isDocumentHidden() || autoAdvanceInFlight)
  // 手机流量/弱网拉长就绪等待，减少误判超时后连跳又绕回第一首
  let timeoutMs
  if (isLive) {
    // 公共台首包慢较常见；过短会误判失败并停在「缓冲中」
    timeoutMs = (slowNet || mobileClient) ? 28000 : 20000
  } else if (isLocal) {
    if (preferCanPlayThrough || repairing || (preferCanPlay && smoothStreamEnabled.value)) {
      timeoutMs = slowNet ? 60000 : 45000
    } else {
      timeoutMs = slowNet ? 35000 : (mobileClient ? 28000 : 20000)
    }
  } else {
    timeoutMs = slowNet ? 28000 : (mobileClient ? 18000 : 12000)
  }
  // 黑屏连播：缩短等待，尽快 play 保住会话（宁可边缓冲边播）
  if (bgAdvance) timeoutMs = Math.min(timeoutMs, isLocal ? 12000 : 9000)
  // 开播门槛：
  // - 本地默认 metadata(1)；卡住重试 preferCanPlay → canplay(3)；流畅转码 → canplaythrough(4)
  // - 网络曲：至少 canplay(3)，并尽量预缓冲数秒再播，减轻「播一半就停等缓冲」
  // - 直播电台：canplay 即可，不攒预缓冲（无终点）
  // 假播放由 watchPlaybackKickstart 兜底
  const minReady = (() => {
    if (preferCanPlayThrough) return 4
    // 黑屏连播：有当前数据即可，勿死等 canplay
    if (bgAdvance) return isLocal ? 1 : 2
    if (preferCanPlay || isLive || !isLocal) return 3
    return 1
  })()
  // soft wait：优先出声；本地直出一律 0，公网也勿人为空等
  const softCanPlayMs = (() => {
    if (bgAdvance || isLive) return 0
    if (preferCanPlay || preferCanPlayThrough) return 0
    if (isLocal) return 0
    if (mobileClient) return slowNet ? 400 : 0
    return slowNet ? 800 : 0
  })()
  /** 开播前少攒缓冲：本地直出立即放行；在线弱网略攒。直播/黑屏连播不预缓冲 */
  const wantPrebufferSec = (isLive || bgAdvance)
    ? 0
    : (isLocal
      ? 0
      : (slowNet ? (mobileClient ? 1.5 : 2) : 0))
  return new Promise((resolve, reject) => {
    if (!audio) { resolve(); return }
    // hls.js 绑定时 audio.src 会变成 blob:，不能再和 /api/play/hls 地址做 urlsMatch
    const hlsBound = Boolean(radioHls) || isHlsPlayUrl(expectedUrl) || isHlsPlayUrl(activeMediaBindUrl)
    const matchesExpected = () => {
      if (!expectedUrl) return true
      if (hlsBound && radioHls) return true
      if (hlsBound && String(audio.src || '').startsWith('blob:')) return true
      return urlsMatch(audio.src, expectedUrl)
    }
    // 早 play 已在出声：不要再为预缓冲空等
    const alreadyAudible = () => (
      matchesExpected()
      && !audio.paused
      && !audio.error
      && audio.readyState >= Math.min(2, minReady)
    )
    const bufferedAhead = () => {
      const nativeEnd = readBufferedEndSec(audio)
      const t = Number(audio?.currentTime) || 0
      const dur = Number(audio?.duration) || Number(duration.value) || 0
      const end = playbackAhead
        ? playbackAhead.mergeBufferedEnd(nativeEnd, dur)
        : nativeEnd
      return Math.max(0, end - t)
    }
    const hasEnoughPrebuffer = () => {
      if (wantPrebufferSec <= 0 || audio.readyState >= 4) return true
      if (alreadyAudible()) return true
      // 开播门槛：原生或后台预取任一达到目标即可
      if (bufferedAhead() >= wantPrebufferSec) return true
      // 预取已明显超过「当前目标缓冲点」也放行
      const t = Number(audio?.currentTime) || 0
      const dur = Number(audio?.duration) || Number(duration.value) || 0
      if (playbackAheadEstimatedSec >= Math.min(wantPrebufferSec, targetBufferedEndSec(t, dur))) return true
      return false
    }
    if (
      matchesExpected()
      && !audio.error
      && (
        alreadyAudible()
        || (audio.readyState >= minReady && hasEnoughPrebuffer())
      )
    ) {
      syncDurationFromAudio()
      syncBufferedFromAudio()
      resolve()
      return
    }
    let settled = false
    let softTimer = null
    const metaAt = Date.now()
    const isStale = () => {
      if (!expectedUrl || !audio) return false
      if (hlsBound && (radioHls || String(audio.src || '').startsWith('blob:'))) return false
      return !urlsMatch(audio.src, expectedUrl)
    }
    const cleanup = () => {
      if (softTimer) {
        clearTimeout(softTimer)
        softTimer = null
      }
      audio?.removeEventListener('loadedmetadata', onMaybeReady)
      audio?.removeEventListener('canplay', onMaybeReady)
      audio?.removeEventListener('canplaythrough', onMaybeReady)
      audio?.removeEventListener('progress', onMaybeReady)
      audio?.removeEventListener('durationchange', onMaybeReady)
      audio?.removeEventListener('error', onError)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      if (isStale()) {
        reject(Object.assign(new Error('播放已取消'), { aborted: true }))
        return
      }
      if (isLocal && !err?.aborted) {
        logPlayerIssue('error', err?.message || '本地音频未就绪', { event: 'waitForAudioReady' })
      }
      reject(err instanceof Error ? err : new Error(formatPlayClientError(err)))
    }
    const finish = () => {
      if (settled) return
      if (isStale()) {
        fail(Object.assign(new Error('播放已取消'), { aborted: true }))
        return
      }
      if (audio.error) {
        const detail = getAudioElementError(audio)
        fail(new Error(detail || '音频加载失败，请尝试其他歌曲'))
        return
      }
      if (!alreadyAudible() && audio.readyState < minReady) return
      settled = true
      cleanup()
      syncDurationFromAudio()
      syncBufferedFromAudio()
      resolve()
    }
    const onMaybeReady = () => {
      if (!audio || audio.error) {
        finish()
        return
      }
      syncBufferedFromAudio()
      // 已经在出声：立刻放行，勿再软等待
      if (alreadyAudible()) {
        finish()
        return
      }
      // 本地弱网：已到 canplay 立刻开播；否则等满 soft 窗口再接受 HAVE_CURRENT_DATA
      if (isLocal && softCanPlayMs > 0 && audio.readyState >= 2 && audio.readyState < 3) {
        if (!softTimer) {
          const left = Math.max(0, softCanPlayMs - (Date.now() - metaAt))
          softTimer = setTimeout(() => {
            softTimer = null
            if (audio && audio.readyState >= 2 && !audio.error) finish()
          }, left)
        }
        return
      }
      // 网络曲：canplay 后尽量再等预缓冲秒数；窗口到点则开播
      if (!isLocal && softCanPlayMs > 0 && audio.readyState >= minReady && !hasEnoughPrebuffer()) {
        if (!softTimer) {
          const left = Math.max(0, softCanPlayMs - (Date.now() - metaAt))
          softTimer = setTimeout(() => {
            softTimer = null
            if (audio && audio.readyState >= minReady && !audio.error) finish()
          }, left)
        }
        return
      }
      finish()
    }
    const onError = () => {
      if (isStale()) {
        fail(Object.assign(new Error('播放已取消'), { aborted: true }))
        return
      }
      const detail = getAudioElementError(audio)
      fail(new Error(detail || '音频加载失败，请尝试其他歌曲'))
    }
    audio.addEventListener('loadedmetadata', onMaybeReady)
    audio.addEventListener('canplay', onMaybeReady)
    audio.addEventListener('canplaythrough', onMaybeReady)
    audio.addEventListener('progress', onMaybeReady)
    audio.addEventListener('durationchange', onMaybeReady)
    audio.addEventListener('error', onError)
    // 已有部分状态时主动踢一次
    onMaybeReady()
    setTimeout(() => {
      if (settled) return
      if (isStale()) {
        fail(Object.assign(new Error('播放已取消'), { aborted: true }))
        return
      }
      if (audio.error) {
        onError()
        return
      }
      if (audio.readyState >= minReady) finish()
      else if (isLocal && audio.readyState >= 2) finish()
      else fail(new Error(isLocal ? '本地音频加载超时，请检查文件是否存在或路径是否有效' : '音频加载超时，请检查网络或文件路径'))
    }, timeoutMs)
  })
}

export async function playNext() {
  try {
    const { isMoodRadioActive, playMoodRadioNext } = await import('./moodRadio.js')
    if (isMoodRadioActive()) {
      const ok = await playMoodRadioNext()
      if (ok) return
    }
  } catch {}
  if (!playQueue.value.length) return
  // 电台队列：切下一台（若只有一台则重连）
  if (queueSource.value === 'radio' && playQueue.value.length <= 1) {
    const idx = Math.max(0, currentQueueIndex.value)
    await playTrackAt(idx, { resumeTime: 0 })
    return
  }
  const next = resolveNextIndex(false)
  if (next < 0) {
    if (playMode.value === 'loop') {
      await playTrackAt(0)
      return
    }
    // 漫游歌单播到末尾：自动续填后再从第一首继续
    if (activeDynamicList.value === ROAM_PLAYLIST_ID) {
      maybeRefillRoamQueue()
      if (playQueue.value.length) await playTrackAt(0)
    }
    return
  }
  await playTrackAt(next)
}

export async function playPrev() {
  if (!playQueue.value.length) return
  if (isLiveRadioPlaying()) {
    // 直播不可回退进度；有多台时切上一台，否则重连
    if (playQueue.value.length <= 1) {
      const idx = Math.max(0, currentQueueIndex.value)
      await playTrackAt(idx, { resumeTime: 0 })
      return
    }
  } else if (audio && audio.currentTime > 3) {
    seekTo(0)
    return
  }
  if (playMode.value === 'random' && playHistory.length) {
    const idx = playHistory.pop()
    await playTrackAt(idx, { fromHistory: true })
    return
  }
  let prev = currentQueueIndex.value - 1
  if (prev < 0) {
    if (playMode.value === 'loop' || playMode.value === 'random') prev = playQueue.value.length - 1
    else return
  }
  await playTrackAt(prev, { fromHistory: true })
}

export async function togglePause() {
  if (!currentPlaying.value) return
  unlockAudioFromGesture()
  // 跟投态点播放/暂停：只解除跟投并操作本机，不停止电视投屏
  if (dlnaCastingUdn.value) {
    releaseDlnaLocalControl()
  }

  // 缓冲中再点：已有媒体则按「暂停」处理；尚未就绪才取消整次加载
  if (isBuffering.value) {
    if (hasPlayableAudioSrc()) {
      clearPendingFocusResume()
      try { audio.pause() } catch {}
      endPlaybackBuffer()
      isPaused.value = true
      clearMidStallWatch()
      syncMediaSessionPlaybackState()
      saveQueueState()
      return
    }
    clearPendingFocusResume()
    cancelPlaybackIntent()
    syncMediaSessionPlaybackState()
    saveQueueState()
    return
  }

  if (!hasPlayableAudioSrc()) {
    const idx = resolveQueueIndexForCurrent()
    if (idx >= 0) {
      try {
        await playTrackAt(idx, { resumeTime: currentTime.value })
      } catch (e) {
        playerError.value = e?.message || '播放失败'
      }
    }
    return
  }
  if (audio.paused || isPaused.value) {
    beginPlaybackBuffer()
    applyAudioOutput()
    try {
      unlockAudioFromGesture()
      ensurePlaybackAudioSession()
      // 仅频谱直通需要 AudioContext；流畅/后台原生模式禁止创建，避免 CarPlay 断续
      if (!shouldAvoidWebAudio()) {
        await ensureAudioContextRunning()
      }
      await audio.play()
      clearPlaybackError()
      clearPendingFocusResume()
      pendingBackgroundAutoplayResume = false
      if (pendingRoamFinishedKey) commitRoamFinishedRemoval(pendingRoamFinishedKey)
      // 勿只等 playing 事件：本地流/代理偶发不触发时 UI 会一直卡在缓冲（显示暂停图标却无声）
      endPlaybackBuffer()
      isPaused.value = false
      allowMediaSessionAfterUserPlay()
      noteMidStallProgress(audio.currentTime)
      armMidStallWatch({ resetClock: true })
      saveQueueState()
      if (!shouldAvoidWebAudio()) {
        await ensurePlaybackGraph()
        scheduleAudioAnalyserRefresh()
      }
      updateMediaSession()
      syncMediaSessionPosition()
    } catch (e) {
      endPlaybackBuffer()
      isPaused.value = true
      clearMidStallWatch()
      syncMediaSessionPlaybackState()
      if (isBenignPlayInterrupt(e)) {
        playerError.value = ''
      } else if (e?.name === 'NotAllowedError') {
        playerError.value = '浏览器拦截了自动播放，请再点一次播放'
      } else {
        playerError.value = formatPlayClientError(e) || '播放失败'
      }
    }
  } else {
    // 用户主动暂停：取消来电后续播，避免挂断后误开声
    clearPendingFocusResume()
    audio.pause()
    endPlaybackBuffer()
    isPaused.value = true
    clearMidStallWatch()
    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()
    saveQueueState()
  }
  syncMediaSessionPlaybackState()
}

/**
 * 停止媒体输出。默认保留 currentPlaying / 队列下标，避免服务端重启、卡顿恢复失败后栏和试听列表被清空。
 * @param {{ clearCurrent?: boolean }} [opts] clearCurrent=true 时清空当前曲（清空队列 / 登出）
 */
export function stopPlay({ clearCurrent = false } = {}) {
  clearPendingFocusResume()
  cancelPlaybackIntent()
  clearMediaAudioCache()
  stopPlaybackGraph()
  previewSwitchToken++
  previewSwitchInFlight = false
  if (audio) {
    audio.pause()
    audio.removeAttribute('src')
    try { audio.load() } catch {}
  }
  hasMediaSrc = false
  lastGoodPlaybackSec = 0
  isPaused.value = true
  currentTime.value = 0
  duration.value = 0
  currentPlayPlatform.value = ''
  currentPlayQuality.value = ''
  playerError.value = ''
  clearMediaSession()
  if (clearCurrent) {
    currentPlaying.value = null
    currentQueueIndex.value = -1
    setCoverUrl('')
    resetLyricState()
  } else if (currentPlaying.value) {
    applyDurationFallback(currentPlaying.value)
  }
  if (queueSource.value === 'radio') {
    exitRadioQueueMode({ restore: true })
  }
  saveQueueState()
}

export function seekTo(time) {
  if (isLiveRadioPlaying()) return
  void commitSeek(time)
}

/**
 * 拖动唯一时长轴：必须与进度条 displayDuration / clampSeekTime 同源。
 * 有 duration.value（已由 syncDurationFromAudio 镜成 audio.duration）时只用它，
 * 禁止再读一份 raw audio.duration 造成「指哪打哪」错位。
 */
export function getScrubDurationSec(el = audio) {
  const mirrored = Number(duration.value)
  if (Number.isFinite(mirrored) && mirrored > 0 && mirrored < 86400) return mirrored
  const media = Number(el?.duration)
  if (Number.isFinite(media) && media > 0 && media < 86400) return media
  const trackKey = getTrackKey(currentPlaying.value, currentPlayPlatform.value || '')
  if (verifiedAudioDuration.trackKey === trackKey && verifiedAudioDuration.seconds > 0) {
    return verifiedAudioDuration.seconds
  }
  return resolveTrackDurationSec(currentPlaying.value) || 0
}

function getPlaybackDurationSec(el = audio) {
  return getScrubDurationSec(el)
}

function clampSeekTime(time) {
  const t = Number(time)
  if (!Number.isFinite(t) || t < 0) return 0
  const max = getScrubDurationSec()
  // 贴尾 0.05s 极易落到「有进度无样本」的静音区；自然连播到此处却有声
  const tailPad = max > 8 ? 0.4 : 0.15
  if (max > 0.25) return Math.min(Math.max(0, t), Math.max(0, max - tailPad))
  return Math.max(0, t)
}

/** 目标时刻是否已有足够缓冲（贴尾需留一点余量，否则解码不出声） */
function seekTargetHasBuffer(el, target, slack = 0.4) {
  if (!el) return false
  try {
    const ranges = el.buffered
    if (!ranges || ranges.length === 0) return false
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i)
      const end = ranges.end(i)
      if (target >= start - 0.05 && target <= end - slack) return true
    }
  } catch {}
  return false
}

function seekTargetIsSeekable(el, target) {
  if (!el) return false
  try {
    const ranges = el.seekable
    for (let i = 0; ranges && i < ranges.length; i++) {
      if (target >= ranges.start(i) - 0.05 && target <= ranges.end(i) + 0.05) return true
    }
  } catch {}
  return false
}

/**
 * 贴尾 / 未缓冲 seek：退到已缓冲末尾内侧，避免「进度空跑、没有声音」。
 */
function adjustSeekTargetForBuffer(el, wanted) {
  let t = clampSeekTime(wanted)
  if (!el) return t
  const trackKey = getTrackKey(currentPlaying.value, currentPlayPlatform.value || '')
  if (verifiedAudioDuration.trackKey === trackKey && verifiedAudioDuration.seconds > 0) {
    // Local streams support byte ranges; the current buffer may not include a
    // valid target yet. Keep the requested position and let the browser range-seek.
    return t
  }
  const max = getPlaybackDurationSec(el)
  const nearTail = max > 3 && t >= max - 3.5
  if (!nearTail) return t
  if (seekTargetHasBuffer(el, t, 0.35)) return t
  if (seekTargetIsSeekable(el, t)) return t
  const bufEnd = readBufferedEndSec(el)
  if (bufEnd > 1.5 && bufEnd < t + 0.1) {
    return clampSeekTime(Math.max(0, bufEnd - 0.4))
  }
  // 缓冲信息不可用时，贴尾再往前留解码余量
  return clampSeekTime(Math.max(0, t - 1.25))
}

/** 拖动预览：只更新进度/歌词 UI，不改 audio（避免手机拖条狂发 Range 导致解码失败） */
export function previewSeek(time) {
  if (isLiveRadioPlaying()) return 0
  uiScrubbing = true
  // 拖动中也同步一次时长镜，避免条 max 与 clamp 中途分叉
  syncDurationFromAudio()
  const t = clampSeekTime(time)
  currentTime.value = t
  updateActiveLyric(t)
  return t
}

function waitForSeekSettle(el, target, timeoutMs = 1400) {
  return new Promise((resolve) => {
    if (!el) {
      resolve('missing')
      return
    }
    let done = false
    const finish = (reason) => {
      if (done) return
      done = true
      clearTimeout(timer)
      el.removeEventListener('seeked', onSeeked)
      el.removeEventListener('error', onError)
      resolve(reason)
    }
    const onSeeked = () => finish('seeked')
    const onError = () => finish('error')
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    el.addEventListener('seeked', onSeeked, { once: true })
    el.addEventListener('error', onError, { once: true })
    // 已贴近目标且无错误：可能即时完成
    if (!el.error && Math.abs((el.currentTime || 0) - target) < 0.35 && el.readyState >= 2) {
      finish('ready')
    }
  })
}

/** seeked 后常尚无解码帧：等到 canplay / HAVE_FUTURE_DATA 再 play，否则会无声空跑 */
function waitForSeekAudible(el, timeoutMs = 1800) {
  return new Promise((resolve) => {
    if (!el) {
      resolve('missing')
      return
    }
    if (!el.error && el.readyState >= 3) {
      resolve('ready')
      return
    }
    let done = false
    const finish = (reason) => {
      if (done) return
      done = true
      clearTimeout(timer)
      el.removeEventListener('canplay', onReady)
      el.removeEventListener('canplaythrough', onReady)
      el.removeEventListener('playing', onReady)
      el.removeEventListener('loadeddata', onReady)
      el.removeEventListener('error', onErr)
      resolve(reason)
    }
    const onReady = () => {
      if (el.readyState >= 2) finish('ready')
    }
    const onErr = () => finish('error')
    const timer = setTimeout(() => {
      finish(el.readyState >= 2 ? 'soft' : 'timeout')
    }, timeoutMs)
    el.addEventListener('canplay', onReady)
    el.addEventListener('canplaythrough', onReady)
    el.addEventListener('playing', onReady)
    el.addEventListener('loadeddata', onReady)
    el.addEventListener('error', onErr, { once: true })
  })
}

async function recoverSeekPlayback(resumeTime, token) {
  if (token !== seekRecoverToken) return
  const playing = currentPlaying.value
  if (!playing) return
  const idx = resolveQueueIndexForCurrent()
  if (idx < 0) return
  const recoveryIntent = playIntentToken
  const recoveryTrackKey = getTrackKey(playing, playing.source || 'local')
  let recoveryCancelledLogged = false
  const stillOwnsRecovery = () => (
    token === seekRecoverToken
    && recoveryIntent === playIntentToken
    && getTrackKey(currentPlaying.value, currentPlayPlatform.value || currentPlaying.value?.source || 'local') === recoveryTrackKey
  )
  const ownsOrLogCancellation = () => {
    const owns = stillOwnsRecovery()
    if (!owns && !recoveryCancelledLogged) {
      recoveryCancelledLogged = true
      logPlayerIssue('info', 'stale playback recovery cancelled after track switch', {
        event: 'track.recovery.cancelled',
        recoveryTrackKey,
        currentTrackKey: getTrackKey(currentPlaying.value, currentPlayPlatform.value || currentPlaying.value?.source || 'local'),
      })
    }
    return owns
  }

  const requestedResumeTime = Math.max(0, Number(resumeTime) || 0)
  const mediaDuration = getPlaybackDurationSec(audio)
  const currentMediaTime = Number(audio?.currentTime) || 0
  const browserDurRaw = Number(audio?.duration)
  const browserDur = (Number.isFinite(browserDurRaw) && browserDurRaw > 0 && browserDurRaw < 86400)
    ? browserDurRaw
    : 0
  const mediaEof = Math.max(browserDur, resolveMediaExtentSec(audio))
  const authDur = resolveAuthoritativeDurationSec(audio, playing)
  const metaDur = resolveTrackDurationSec(playing)
  const looksPreview = Boolean(metaDur > 0 && detectPreviewClip(Math.max(mediaEof, currentMediaTime, 1), metaDur))
  // 元素已停在自身 EOF；若曲目 meta 明显更长则抬高时长并续拉，勿当曲终
  const alreadyAtMediaEof = mediaEof > 8 && currentMediaTime >= mediaEof - 1.25
  const metaSaysMore = !looksPreview && authDur > currentMediaTime + 2.5
  if (alreadyAtMediaEof && metaSaysMore) {
    duration.value = Math.max(Number(duration.value) || 0, authDur)
    if (verifiedAudioDuration.trackKey === recoveryTrackKey) {
      verifiedAudioDuration.seconds = Math.max(verifiedAudioDuration.seconds, authDur)
    }
    logPlayerIssue('warn', 'seek recovery EOF looks underreported; continuing', {
      event: 'seek.recovery.at-end-underreported',
      requestedResumeSec: requestedResumeTime,
      currentTimeSec: currentMediaTime,
      mediaEofSec: mediaEof,
      trackDurationSec: metaDur,
      raisedDurationSec: authDur,
      source: currentPlayPlatform.value,
    })
  } else if (alreadyAtMediaEof) {
    // iOS stall at real EOF without `ended` — finish instead of end-backoff replay
    logPlayerIssue('warn', 'seek recovery treated as natural end at EOF', {
      event: 'seek.recovery.at-end',
      requestedResumeSec: requestedResumeTime,
      currentTimeSec: currentMediaTime,
      durationSec: mediaEof || mediaDuration,
      readyState: Number(audio?.readyState) || 0,
      networkState: Number(audio?.networkState) || 0,
      source: currentPlayPlatform.value,
    })
    endPlaybackBuffer()
    clearPlaybackError()
    playerError.value = ''
    await onTrackEnded()
    return
  }
  // User sought into the tail (element not already at EOF): nudge slightly earlier
  // so the browser can reacquire a decodable frame.
  const resumeAtEnd = mediaDuration > 8 && requestedResumeTime >= mediaDuration - 1.25
  const safeResumeTime = (alreadyAtMediaEof && metaSaysMore)
    ? Math.max(0, currentMediaTime - 0.35)
    : resumeAtEnd
      ? Math.max(0, mediaDuration - 3.25)
      : requestedResumeTime
  if (resumeAtEnd && !(alreadyAtMediaEof && metaSaysMore)) {
    logPlayerIssue('warn', 'seek recovery backed off from reported media end', {
      event: 'seek.recovery.end-backoff',
      requestedResumeSec: requestedResumeTime,
      resumeSec: safeResumeTime,
      durationSec: mediaDuration,
      readyState: Number(audio?.readyState) || 0,
      networkState: Number(audio?.networkState) || 0,
      source: currentPlayPlatform.value,
    })
  }

  clearPlaybackError()
  playerError.value = ''
  beginPlaybackBuffer()

  const source = playing.source || 'local'
  if (!ownsOrLogCancellation()) return
  if (
    isLocalTrack(playing, source)
    && await tryAutoSmoothRetryLocal(idx, playing, source, safeResumeTime)
  ) {
    if (token === seekRecoverToken) {
      clearPlaybackError()
      playerError.value = ''
    }
    return
  }
  if (!ownsOrLogCancellation()) return
  const quality = getPlayQuality()
  const trackKey = getTrackKey(playing, source)
  recoverPlaybackPipeline(trackKey, playing, source, quality)

  try {
    await playTrackAt(idx, { resumeTime: safeResumeTime, fromHistory: true })
    if (token === seekRecoverToken) {
      clearPlaybackError()
      playerError.value = ''
    }
  } catch (e) {
    if (token !== seekRecoverToken) return
    if (e?.aborted) return
    playerError.value = formatPlayClientError(e) || '跳转进度失败，请再点一次播放'
    isPaused.value = true
  }
}

/** 松手提交跳转：只触发一次真正的 seek；失败则按目标进度重建播放 */
export async function commitSeek(time) {
  if (isLiveRadioPlaying()) {
    uiScrubbing = false
    return
  }
  // 先锁 seek，再清 uiScrubbing：避免 iOS 慢 seek 窗口里 timeupdate 用旧 currentTime 盖掉预览
  const token = ++seekRecoverToken
  seekInProgress = true
  uiScrubbing = true
  lastUserSeekAt = Date.now()
  lastUserSeekTarget = Number(time) || 0

  const finishScrubLock = () => {
    if (token !== seekRecoverToken) return
    // UI 时钟绑定到元素真实位置，拖动链路结束
    if (audio && hasMediaSrc) {
      const actual = Number(audio.currentTime) || 0
      currentTime.value = actual
      updateActiveLyric(actual)
    }
    uiScrubbing = false
    seekInProgress = false
  }

  try {
    // 提交前镜一次时长，保证 clamp 与进度条 max 同一轴
    syncDurationFromAudio()

    if (!audio || !hasMediaSrc) {
      const t0 = clampSeekTime(time)
      currentTime.value = t0
      updateActiveLyric(t0)
      return
    }

    // 贴尾且未缓冲：先退到有数据的位置，避免「时间走完却没声音」
    let t = adjustSeekTargetForBuffer(audio, time)
    currentTime.value = t
    updateActiveLyric(t)

    // UI 仍显示播放时，即使 audio 已因缓冲假暂停，也要在 seek 后续播
    const wantPlay = !isPaused.value
    beginPlaybackBuffer()

    try {
      audio.currentTime = t
    } catch {
      await recoverSeekPlayback(t, token)
      return
    }

    const mobileSeek = isTouchMobileDevice() || isMobileAudioClient()
    let settle = await waitForSeekSettle(audio, t, mobileSeek ? 7000 : 1400)
    if (token !== seekRecoverToken) return

    if (settle === 'error' || audio?.error) {
      await recoverSeekPlayback(t, token)
      return
    }

    let settledTime = Number(audio?.currentTime) || 0
    let seekDelta = Math.abs(settledTime - t)
    if (seekDelta > 1.25 && mobileSeek && !audio?.error) {
      // iOS Safari can report seeked late for an uncached byte range. Retry the
      // same element once instead of rebuilding it and losing playback authority.
      try { audio.currentTime = t } catch {}
      settle = await waitForSeekSettle(audio, t, 7000)
      if (token !== seekRecoverToken) return
      if (settle === 'error' || audio?.error) {
        await recoverSeekPlayback(t, token)
        return
      }
      settledTime = Number(audio?.currentTime) || 0
      seekDelta = Math.abs(settledTime - t)
    }

    // Range 失败时常见：目标在中后段，落点却塌到 EOF（日志：seek 181 → current 193 ended）
    const mediaDur = getScrubDurationSec(audio)
    const collapsedToEof = mediaDur > 8
      && t < mediaDur - 2.5
      && settledTime >= mediaDur - 1.25
      && Math.abs(settledTime - t) > 2
    if (collapsedToEof) {
      logPlayerIssue('warn', 'seek collapsed to media EOF', {
        event: 'seek.collapsed-to-eof',
        targetSec: t,
        actualSec: settledTime,
        mediaDurationSec: mediaDur,
        displayDurationSec: Number(duration.value) || 0,
        seekableEndSec: readSeekableEndSec(audio),
        readyState: Number(audio?.readyState) || 0,
      })
      await recoverSeekPlayback(t, token)
      return
    }

    if (seekDelta > 1.25) {
      logPlayerIssue('warn', 'seek did not reach requested position', {
        event: 'seek.position-mismatch',
        targetSec: t,
        actualSec: settledTime,
        mediaDurationSec: Number(audio?.duration) || 0,
        displayDurationSec: Number(duration.value) || 0,
        seekableEndSec: readSeekableEndSec(audio),
        readyState: Number(audio?.readyState) || 0,
      })
      // 手机落点偏差大：重建到目标（走同源代理 / smooth），比停在错误位置更稳
      if (mobileSeek) {
        await recoverSeekPlayback(t, token)
        return
      }
      currentTime.value = settledTime
      updateActiveLyric(settledTime)
      endPlaybackBuffer()
      if (wantPlay && audio && !audio.paused && !audio.error) isPaused.value = false
      else if (wantPlay && audio?.paused) {
        isPaused.value = true
        showPlayerNotice('手机浏览器未完成跳转，已保留当前播放位置', 4500)
      }
      return
    }
    currentTime.value = settledTime
    updateActiveLyric(settledTime)

    // seeked ≠ 已有可播样本；贴尾空跑无声多半卡在这里
    let audible = await waitForSeekAudible(audio, 1800)
    if (token !== seekRecoverToken) return

    if (audible === 'error' || audio?.error) {
      await recoverSeekPlayback(t, token)
      return
    }

    // 贴尾仍无足够未来数据：再往前退 1.5s 轻量重试（比整曲重建轻）
    {
      const max = getScrubDurationSec(audio)
      if (wantPlay && max > 5 && t >= max - 3.2 && audio.readyState < 3) {
        const retryAt = clampSeekTime(Math.max(0, t - 1.5))
        if (retryAt + 0.25 < t) {
          t = retryAt
          currentTime.value = t
          updateActiveLyric(t)
          try { audio.currentTime = t } catch {}
          await waitForSeekSettle(audio, t, 1000)
          if (token !== seekRecoverToken) return
          audible = await waitForSeekAudible(audio, 1200)
          if (token !== seekRecoverToken) return
          if (audible === 'error' || audio?.error) {
            await recoverSeekPlayback(t, token)
            return
          }
        }
      }
    }

    if (wantPlay && audio && !audio.error && !isPaused.value) {
      try {
        if (!shouldAvoidWebAudio()) {
          await ensureAudioContextRunning().catch(() => {})
        }
        if (audio.paused) await audio.play()
        endPlaybackBuffer()
        isPaused.value = false
        noteMidStallProgress(audio.currentTime || t)
        armMidStallWatch({ resetClock: true })
      } catch {
        // play 被拦时保持缓冲态，交 mid-stall / 用户手势
        beginPlaybackBuffer()
      }
    } else {
      endPlaybackBuffer()
    }

    syncMediaSessionPlaybackState()
    syncMediaSessionPosition()

    const now = Date.now()
    if (now - lastSeekSaveAt > 600) {
      lastSeekSaveAt = now
      saveQueueState()
    }
    if (getPodcastEpisodeId(currentPlaying.value)) {
      flushPodcastProgress({ force: true })
    }
  } finally {
    finishScrubLock()
  }
}

export function setVolume(val) {
  const next = Math.min(1, Math.max(0, Number(val)))
  const rounded = Math.round(next * 100) / 100
  if (rounded <= 0.001) {
    volumeBeforeMute = volume.value > 0.001 ? volume.value : volumeBeforeMute
    isMuted.value = true
  } else {
    volume.value = rounded
    volumeBeforeMute = rounded
    isMuted.value = false
  }
  applyAudioOutput()
  try {
    localStorage.setItem(VOLUME_KEY, String(volumeBeforeMute > 0.001 ? volumeBeforeMute : rounded || 0.8))
    localStorage.setItem(MUTE_KEY, String(isMuted.value))
  } catch {}
}

export function toggleMute() {
  if (isMuted.value) {
    isMuted.value = false
    if (volume.value <= 0.001) {
      volume.value = volumeBeforeMute > 0.001 ? volumeBeforeMute : 0.8
    }
  } else {
    volumeBeforeMute = volume.value > 0.001 ? volume.value : volumeBeforeMute
    isMuted.value = true
  }
  applyAudioOutput()
  try { localStorage.setItem(MUTE_KEY, String(isMuted.value)) } catch {}
}

export function fmtTime(sec) {
  if (sec == null || isNaN(sec) || !isFinite(sec) || sec < 0) return '00:00'
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  // 播客常超过 60 分钟，显示 h:mm:ss，避免只见分钟被当成「没总时长」
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function toggleQueuePanel() {
  showQueuePanel.value = !showQueuePanel.value
}

function isManualLyricItem(item) {
  return Boolean(item?.lyricManual)
}

function readManualLyricsMap() {
  try {
    const raw = localStorage.getItem(MANUAL_LYRICS_STORAGE_KEY)
    const data = raw ? JSON.parse(raw) : null
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

function writeManualLyricsMap(map) {
  try {
    localStorage.setItem(MANUAL_LYRICS_STORAGE_KEY, JSON.stringify(map || {}))
  } catch {}
}

function rememberManualLyric(trackKey, lyric, ylyric = '') {
  if (!trackKey) return
  const map = readManualLyricsMap()
  map[trackKey] = {
    lyric: String(lyric || ''),
    ylyric: String(ylyric || ''),
    savedAt: Date.now(),
  }
  // 控制体积：最多保留 80 首手动歌词
  const entries = Object.entries(map).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0))
  writeManualLyricsMap(Object.fromEntries(entries.slice(0, 80)))
}

function loadRememberedManualLyric(trackKey) {
  if (!trackKey) return null
  const entry = readManualLyricsMap()[trackKey]
  if (!entry) return null
  const lyric = String(entry.lyric || '').trim()
  const ylyric = String(entry.ylyric || '').trim()
  if (!lyric && !ylyric) return null
  return { lyric, ylyric }
}

function ensureLyricsForTrack(item, source, trackKey) {
  if (isRadioItem(item, source)) {
    resetLyricState()
    return
  }
  const remembered = loadRememberedManualLyric(trackKey)
  const manual = isManualLyricItem(item) || Boolean(remembered)
  const lyric = remembered?.lyric || item.lyric || ''
  const ylyric = remembered?.ylyric || item.ylyric || ''

  if (lyric || ylyric) {
    // 记忆中的完整歌词优先写回队列，避免再次被残缺标签冲掉
    if (remembered) {
      patchQueueItem(trackKey, {
        lyric: remembered.lyric,
        ylyric: remembered.ylyric,
        lyricManual: true,
      })
      if (currentPlaying.value && getTrackKey(currentPlaying.value, currentPlaying.value.source) === trackKey) {
        currentPlaying.value = {
          ...currentPlaying.value,
          lyric: remembered.lyric,
          ylyric: remembered.ylyric,
          lyricManual: true,
        }
      }
    }
  }

  const alreadyBound = lyricTrackKey === trackKey && lyricLines.value.length
  if (alreadyBound) {
    // 已绑定但明显短于手动缓存：强制换回完整歌词
    if (remembered) {
      const boundChars = lyricLines.value.reduce((n, l) => n + String(l?.text || '').length, 0)
      const rememberedChars = String(remembered.lyric || '').length
      if (rememberedChars > boundChars + 80) {
        bindLyricsToTrack(trackKey, remembered.lyric, remembered.ylyric)
      }
    }
    if (!manual && lyricDisplayMode.value === 'word' && !lyricHasWords(lyricLines.value)) {
      if (lyricFetchingKey !== trackKey) {
        fetchLyric(item, source, { preferWords: true })
      }
    }
    return
  }
  if (lyric || ylyric) {
    bindLyricsToTrack(trackKey, lyric, ylyric)
    if (!manual && lyricDisplayMode.value === 'word' && !lyricHasWords(lyricLines.value)) {
      if (lyricFetchingKey !== trackKey) {
        fetchLyric(item, source, { preferWords: true })
      }
    }
    return
  }
  if (lyricFetchingKey === trackKey) return
  fetchLyric(item, source, { preferWords: lyricDisplayMode.value === 'word' })
}

async function fetchLyric(item, activeSource, { preferWords = false } = {}) {
  const source = item.source || activeSource
  const trackKey = getTrackKey(item, source)
  const token = ++lyricFetchToken
  lyricFetchingKey = trackKey

  const clearFetching = () => {
    if (lyricFetchingKey === trackKey && token === lyricFetchToken) {
      lyricFetchingKey = ''
    }
  }

  const applyLyric = (lyric, ylyric = '') => {
    if ((!lyric && !ylyric) || token !== lyricFetchToken) return false
    if (!currentPlaying.value) return false
    if (getTrackKey(currentPlaying.value, currentPlaying.value.source) !== trackKey) return false
    // 全屏手动改过的歌词：禁止自动拉取覆盖
    if (isManualLyricItem(currentPlaying.value) || isManualLyricItem(item) || loadRememberedManualLyric(trackKey)) {
      return false
    }
    bindLyricsToTrack(trackKey, lyric, ylyric)
    currentPlaying.value = { ...currentPlaying.value, lyric, ylyric, lyricManual: false }
    patchQueueItem(trackKey, { lyric, ylyric, lyricManual: false })
    saveQueueState()
    if (audio && !audio.paused) updateActiveLyric(audio.currentTime)
    return true
  }

  const payload = buildPlayPayload(item, source, '128k')
  // 避免把已缓存的逐行 lyric 回传导致服务端跳过拉取
  delete payload.lyric
  delete payload.ylyric
  if (preferWords) payload.preferWords = true

  const nameForSearch = normalizeLyricSearchName(item.name)
  const artistForSearch = normalizeLyricSearchName(
    Array.isArray(item.singer) ? item.singer.map((s) => s?.name || s).filter(Boolean).join(' ') : (item.singer || item.artist || ''),
  )

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (token !== lyricFetchToken) return
      try {
        const res = await api.play.getLyric({
          ...payload,
          name: attempt === 0 ? payload.name : (nameForSearch || payload.name),
          ...(attempt > 1 && artistForSearch ? { singer: artistForSearch, artist: artistForSearch } : {}),
        })
        if (res.lyric || res.ylyric) {
          if (applyLyric(res.lyric || '', res.ylyric || '')) return
        }
      } catch {}
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)))
      }
    }
  } finally {
    clearFetching()
  }
}

/** 切换到逐字时：若当前无逐字轴，强制重新拉取（优先网易 YRC） */
export async function refreshLyricsPreferWords() {
  const item = currentPlaying.value
  if (!item) return false
  // 手动选定歌词：用行时间推算逐字，不再联网覆盖
  if (isManualLyricItem(item)) {
    return canShowWordLyrics.value
  }
  lyricTrackKey = ''
  await fetchLyric(item, item.source, { preferWords: true })
  return lyricHasWords(lyricLines.value)
}

/**
 * 手动选用网络歌词应用到当前播放（并可选写回本地文件标签）
 * @returns {{ ok: boolean, savedToFile?: boolean, reason?: string }}
 */
export async function applyManualLyrics(lyric, ylyric = '', { saveToFile = true } = {}) {
  const item = currentPlaying.value
  if (!item) return { ok: false, reason: 'no-playing' }
  const text = String(lyric || '').trim()
  const ytext = String(ylyric || '').trim()
  if (!text && !ytext) return { ok: false, reason: 'empty' }

  lyricFetchToken += 1
  lyricFetchingKey = ''
  const trackKey = getTrackKey(item, item.source)
  bindLyricsToTrack(trackKey, text, ytext)
  currentPlaying.value = {
    ...currentPlaying.value,
    lyric: text,
    ylyric: ytext,
    lyricManual: true,
  }
  patchQueueItem(trackKey, { lyric: text, ylyric: ytext, lyricManual: true })
  rememberManualLyric(trackKey, text, ytext)
  saveQueueState()
  if (audio && !audio.paused) updateActiveLyric(audio.currentTime)

  let savedToFile = false
  const filePath = getTrackFilePath(item)
  if (saveToFile && filePath && text) {
    try {
      const res = await api.tag.write(filePath, { lyric: text })
      savedToFile = !res?.error
      if (savedToFile) {
        // 保留 lyricManual，避免后续读标签/补拉把选用结果冲掉
        applyLocalMetaToPlaying({ lyric: text, hasLyrics: true }, filePath)
        if (currentPlaying.value) {
          currentPlaying.value = { ...currentPlaying.value, lyricManual: true }
        }
        patchQueueItem(trackKey, { lyricManual: true })
      }
    } catch {
      savedToFile = false
    }
  }
  return { ok: true, savedToFile }
}

async function fetchCover(item, activeSource, { force = false } = {}) {
  const source = item.source || activeSource
  const trackKey = getTrackKey(item, source)
  if (!force && hasFileCover(item)) return
  const token = ++coverFetchToken
  try {
    const res = await api.play.getCover(buildPlayPayload(item, source, '128k'))
    if (token !== coverFetchToken) return
    if (res.url && currentPlaying.value) {
      const same = getTrackKey(currentPlaying.value, currentPlaying.value.source) === trackKey
      if (same) {
        setCoverUrl(res.url)
        currentPlaying.value = { ...currentPlaying.value, picUrl: res.url, img: res.url }
        patchQueueItem(trackKey, { picUrl: res.url, img: res.url })
        saveQueueState()
        updateMediaSession()
      }
    } else if (force && token === coverFetchToken) {
      const same = currentPlaying.value
        && getTrackKey(currentPlaying.value, currentPlaying.value.source) === trackKey
      if (same && hasFileCover(currentPlaying.value)) setCoverUrl('')
    }
  } catch {}
}

function normalizeLyricSearchName(name) {
  if (!name) return ''
  return String(name)
    .replace(/[《》「」『』【】[\]()（）]/g, ' ')
    .replace(/\s*(国语|粤语|英语|伴奏|纯音乐|DJ|Live|live|版|合唱版|低频公益版|3D环绕版)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function updateActiveLyric(time) {
  const lines = displayLyricLines.value
  if (!lines.length) return
  const idx = findActiveLyricIndex(lines, time)
  if (idx < 0) {
    if (activeLyricIdx.value !== -1) activeLyricIdx.value = -1
    if (activeWordIdx.value !== -1) activeWordIdx.value = -1
    return
  }
  if (idx !== activeLyricIdx.value) activeLyricIdx.value = idx

  if (effectiveLyricDisplayMode.value !== 'word') {
    if (activeWordIdx.value !== -1) activeWordIdx.value = -1
    return
  }

  const line = idx >= 0 ? lines[idx] : null
  const words = line?.words
  if (!Array.isArray(words) || !words.length) {
    if (activeWordIdx.value !== -1) activeWordIdx.value = -1
    return
  }
  const wi = resolveActiveWordIndex(
    line,
    words,
    time,
    getLyricLineEndTime(lines, idx),
  )
  if (wi !== activeWordIdx.value) activeWordIdx.value = wi
}

watch([lyricDisplayMode, displayLyricLines], () => {
  const t = Number(audio?.currentTime ?? currentTime.value)
  if (Number.isFinite(t)) updateActiveLyric(t)
})
