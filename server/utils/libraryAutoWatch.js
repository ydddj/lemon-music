/**
 * 后台监测音乐库目录（参考 Navidrome：定时比对，有变化才导入并热更新前端）。
 * - 先用「目录/文件名列表签名」快速判断，无变化则跳过全量 sync（不对每个音频 stat）
 * - 周期性强制全量比对，兜底 NAS 不刷新父目录 mtime 等边界情况
 * - 仅在 pending/removed 时启动扫标签任务并通知前端
 * - 首次安装（库为空且已配置路径）：开机后自动全量扫一次
 */
import { getDB } from '../db.js'
import {
  getLibraryAutoScanDirs,
  getLibraryWatchEnabled,
  getLibraryWatchIntervalMs,
  isPartialScan,
} from './libraryScanSettings.js'
import { syncLibraryIndexAsync } from './libraryCache.js'
import { getLibraryScanStatus, startLibraryScanJob, waitForLibraryScanJob } from './libraryScanJob.js'
import { notifyLibraryRemoved } from './libraryNotify.js'
import { markLibraryIndexDirty } from './libraryIndexState.js'
import { computeLibraryListingFingerprintAsync } from './libraryDirFingerprint.js'

const INITIAL_SCAN_DONE_KEY = 'library.scan.initialCompleted'

let timer = null
let tickInFlight = false
let started = false
let initialScanScheduled = false
/** @type {string} */
let lastListingFp = ''
let ticksSinceFullSync = 0

/** 每 N 次监测强制全量 sync 一次（默认间隔 5min 时约 1 小时） */
const FORCE_FULL_EVERY_TICKS = 12

function getSetting(key) {
  try {
    return getDB().prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value
  } catch {
    return undefined
  }
}

function setSetting(key, value) {
  getDB().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

function isInitialScanDone() {
  const raw = getSetting(INITIAL_SCAN_DONE_KEY)
  return raw === '1' || raw === 'true'
}

function markInitialScanDone() {
  setSetting(INITIAL_SCAN_DONE_KEY, '1')
}

function countLibraryIndexRows() {
  try {
    const row = getDB().prepare('SELECT COUNT(*) AS c FROM library_index').get()
    return Number(row?.c) || 0
  } catch {
    return 0
  }
}

/** 库为空且已配置扫描目录 → 需要首次扫库 */
export function needsInitialLibraryScan() {
  if (isInitialScanDone()) return false
  const dirs = getLibraryAutoScanDirs().filter(Boolean)
  if (!dirs.length) return false
  return countLibraryIndexRows() === 0
}

async function tick({ forceFull = false } = {}) {
  if (tickInFlight) return
  if (!getLibraryWatchEnabled()) return
  if (getLibraryScanStatus().running) return

  const dirs = getLibraryAutoScanDirs().filter(Boolean)
  if (!dirs.length) return

  tickInFlight = true
  try {
    ticksSinceFullSync += 1

    // 冷启动：只建签名，不立刻对每个音频 stat（避免「一开机盘狂转」）
    // 例外：首次安装库为空时走全量，见 maybeStartInitialLibraryScan
    if (!lastListingFp && !forceFull) {
      try {
        lastListingFp = await computeLibraryListingFingerprintAsync(dirs)
      } catch (e) {
        console.warn('[library-watch] 初始签名失败:', e?.message || e)
      }
      return
    }

    const needFull = forceFull || ticksSinceFullSync >= FORCE_FULL_EVERY_TICKS
    let fpBeforeSync = ''

    if (!needFull) {
      try {
        fpBeforeSync = await computeLibraryListingFingerprintAsync(dirs)
      } catch (e) {
        console.warn('[library-watch] 签名失败，回退全量比对:', e?.message || e)
      }
      if (fpBeforeSync && fpBeforeSync === lastListingFp) {
        return
      }
      if (fpBeforeSync) lastListingFp = fpBeforeSync
    }

    const syncResult = await syncLibraryIndexAsync(dirs, { partial: isPartialScan(dirs) })
    ticksSinceFullSync = 0
    // sync 不改磁盘：可复用比对前指纹，避免同轮再全量 walk（#59）
    try {
      lastListingFp = fpBeforeSync || await computeLibraryListingFingerprintAsync(dirs)
    } catch {
      /* keep previous */
    }

    const pending = syncResult.pending?.length || 0
    const removed = syncResult.removed?.length || 0
    if (!pending && !removed) return

    markLibraryIndexDirty()
    if (removed) notifyLibraryRemoved(syncResult.removed)
    startLibraryScanJob({ syncResult, dirs })
  } catch (e) {
    console.warn('[library-watch] 检测失败:', e?.message || e)
  } finally {
    tickInFlight = false
  }
}

function clearTimer() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** 按当前设置重启定时器（保存设置后调用） */
export function restartLibraryAutoWatch() {
  clearTimer()
  if (!getLibraryWatchEnabled()) return
  const ms = getLibraryWatchIntervalMs()
  timer = setInterval(() => {
    tick().catch(() => {})
  }, ms)
  if (typeof timer.unref === 'function') timer.unref()
}

export function startLibraryAutoWatch() {
  if (started) {
    restartLibraryAutoWatch()
    return
  }
  started = true
  restartLibraryAutoWatch()
  // 首次比对再延后，让页面先可交互；优先轻量签名，无变化则不砸盘
  setTimeout(() => {
    tick({ forceFull: false }).catch(() => {})
  }, 60000).unref?.()
}

/**
 * 首次安装默认扫库：有音乐路径且 library_index 为空时，开机稍后自动全量导入一次。
 * 与 15 分钟后的目录监测独立，避免新装打开应用一直空白。
 */
export function maybeStartInitialLibraryScan({ delayMs = 12000 } = {}) {
  if (initialScanScheduled) return false
  if (!needsInitialLibraryScan()) {
    if (countLibraryIndexRows() > 0 && !isInitialScanDone()) markInitialScanDone()
    return false
  }
  initialScanScheduled = true
  const wait = Math.max(0, Number(delayMs) || 0)
  console.log(`[library-watch] 首次安装：${Math.round(wait / 1000)}s 后自动扫库`)
  setTimeout(() => {
    runInitialLibraryScan().catch((e) => {
      console.warn('[library-watch] 首次扫库失败:', e?.message || e)
    })
  }, wait).unref?.()
  return true
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runInitialLibraryScan() {
  if (!needsInitialLibraryScan()) {
    if (countLibraryIndexRows() > 0) markInitialScanDone()
    return
  }

  const dirs = getLibraryAutoScanDirs().filter(Boolean)
  if (!dirs.length) return

  // 等正在进行的监测 tick 结束，避免双路 walk
  for (let i = 0; i < 120 && tickInFlight; i += 1) {
    await sleep(500)
  }

  if (getLibraryScanStatus().running) {
    await waitForLibraryScanJob()
    if (countLibraryIndexRows() > 0) markInitialScanDone()
    return
  }

  console.log('[library-watch] 开始首次全量扫库:', dirs.join(', '))
  tickInFlight = true
  let ok = false
  try {
    const syncResult = await syncLibraryIndexAsync(dirs, { partial: isPartialScan(dirs) })
    ticksSinceFullSync = 0
    try {
      lastListingFp = await computeLibraryListingFingerprintAsync(dirs)
    } catch {
      /* ignore */
    }

    const pending = syncResult.pending?.length || 0
    const removed = syncResult.removed?.length || 0
    if (pending || removed) {
      markLibraryIndexDirty()
      if (removed) notifyLibraryRemoved(syncResult.removed)
      startLibraryScanJob({ force: true, syncResult, dirs })
      await waitForLibraryScanJob()
    }
    ok = true
  } catch (e) {
    console.warn('[library-watch] 首次扫库失败:', e?.message || e)
  } finally {
    tickInFlight = false
    const indexCount = countLibraryIndexRows()
    // 有曲目，或本次 sync 正常结束（含空目录）才记完成；异常则下次启动重试
    if (ok || indexCount > 0) markInitialScanDone()
    console.log(`[library-watch] 首次扫库结束，index=${indexCount}`)
  }
}

export function stopLibraryAutoWatch() {
  started = false
  clearTimer()
}

/** 测试/手动：清空签名缓存，下次监测会重新比对 */
export function resetLibraryWatchFingerprint() {
  lastListingFp = ''
  ticksSinceFullSync = FORCE_FULL_EVERY_TICKS
}
