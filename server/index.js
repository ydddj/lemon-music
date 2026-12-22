import express from 'express'
import cors from 'cors'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'

/** 本地开发 / 发行包：加载根目录 .env 与 dau.release.env（不覆盖已有环境变量；无 dotenv 依赖） */
function loadLocalEnvFile() {
  try {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
    for (const name of ['.env', 'dau.release.env']) {
      const envPath = path.join(root, name)
      if (!fs.existsSync(envPath)) continue
      const text = fs.readFileSync(envPath, 'utf8')
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const i = line.indexOf('=')
        if (i <= 0) continue
        const key = line.slice(0, i).trim()
        let val = line.slice(i + 1).trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1)
        }
        if (!key || process.env[key] != null) continue
        process.env[key] = val
      }
    }
  } catch {}
}
loadLocalEnvFile()

import { initDB, getDB } from './db.js'
import { migrateFilePaths } from './utils/filePaths.js'
import { apiRouter } from './routes/index.js'
import { subsonicRouter } from './routes/subsonic.js'
import { shareRouter } from './routes/share.js'
import {
  absApiRouter,
  absRootRouter,
  absStreamRouter,
} from './routes/audiobookshelf.js'
import { apiVersionHeader } from './routes/openApi.js'
import {
  initDownloadQueue,
  markDownloadQueueBootReady,
  shutdownDownloadQueue,
} from './routes/download.js'
import { setupWebSocket } from './ws.js'
import { loadSource, unloadSource } from './sourceManager.js'
import {
  getUnionActiveSourceIds,
  migrateGlobalActiveSourcesToUsers,
  removeActiveSourceIdFromAllUsers,
} from './utils/activeSources.js'
import { refreshStoredSourceMeta } from './routes/source.js'
import {
  installSourceFaultHandlers,
  clearSourceFault,
  shouldRecordSourceFault,
} from './sourceFault.js'
import { installServerRuntimeLog, logRuntime } from './utils/runtimeLog.js'
import { startMemoryGuard } from './utils/memoryGuard.js'
import { startLibraryAutoWatch, stopLibraryAutoWatch } from './utils/libraryAutoWatch.js'
import { ensureDefaultAdmin } from './utils/auth.js'
import http from 'http'
import {
  createAppListenServer,
  createGatewayPrefixStripper,
  normalizeGatewayPrefix,
} from './utils/dualListen.js'
import {
  listFeiniuCertificates,
  resolveTlsListen,
  syncNativeDesktopProtocol,
  writeDesktopProtocolHint,
} from './utils/httpsConfig.js'
import { syncListenHostPreferenceToEtc } from './utils/listenHostConfig.js'

installServerRuntimeLog()
installSourceFaultHandlers()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = process.env.PORT || 7983
const DATA_PATH = process.env.DOWNLOAD_PATH || path.join(__dirname, '..', 'data')
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, '..', 'config')
const SOCKET_PATH = String(
  process.env.SOCKET_PATH || process.env.FNNAS_GATEWAY_SOCKET || '',
).trim()
const GATEWAY_PREFIX = normalizeGatewayPrefix(
  process.env.GATEWAY_PREFIX || process.env.FNNAS_GATEWAY_PREFIX || '',
)

/** 默认仅 IPv4；飞牛网页入口走统一网关。双栈需用户在设置中显式开启 LISTEN_HOST=:: */
function resolveListenHost() {
  const raw = String(process.env.LISTEN_HOST || '').trim()
  if (raw) return raw
  return '0.0.0.0'
}
const LISTEN_HOST = resolveListenHost()
try {
  const synced = syncListenHostPreferenceToEtc()
  if (synced?.ok) {
    console.log(`[listen-host] synced preference host=${synced.host} appEnv=${synced.appEnvUpdated}`)
  }
} catch (e) {
  console.warn('[listen-host] sync failed:', e?.message || e)
}

const app = express()
const tls = resolveTlsListen()
if (tls.enabled && tls.error) {
  console.error(`[https] ${tls.error}`)
  console.error('[https] 已回退为 HTTP。确认飞牛证书可读后重启应用即可。')
} else if (!tls.enabled && tls.meta?.mode === 'auto-no-cert') {
  console.log('[https] 未找到飞牛证书，当前使用 HTTP（有证书后将自动启用 HTTPS）')
  console.log('[https] 已扫描 network_cert_all.conf / network_gateway_cert.conf 与 trim_connect/ssls')
  try {
    if (listFeiniuCertificates().length === 0 && process.env.LEMON_NATIVE) {
      console.log('[https] 若飞牛「证书」里已有证书仍走 HTTP，请检查应用是否可读 /usr/trim/var/trim_connect/ssls')
    }
  } catch {}
} else if (tls.enabled && tls.meta?.certName) {
  console.log(`[https] 使用飞牛证书: ${tls.meta.certName}`)
}
const useHttps = Boolean(tls.enabled && tls.credentials && !tls.error)
// 有证书时同端口双协议：HTTP + HTTPS 均可，避免飞牛用 http 打开时空 502
const listenBundle = createAppListenServer(
  app,
  useHttps ? tls.credentials : null,
  { path: '/ws', gatewayPrefix: GATEWAY_PREFIX },
)
const server = listenBundle.listenServer
const wss = listenBundle.wss
let gatewaySocketServer = null
app.locals.httpsEnabled = useHttps
app.locals.httpsDual = Boolean(listenBundle.dual)
app.locals.httpsMeta = tls.meta || null
app.locals.gatewayPrefix = GATEWAY_PREFIX
app.locals.socketPath = SOCKET_PATH

const stripGateway = createGatewayPrefixStripper(GATEWAY_PREFIX)
if (stripGateway) app.use(stripGateway)

/** CORS：默认不反射任意 Origin；无 Origin / 同源放行；CORS_ORIGINS 白名单可跨域带凭证 */
function parseCorsOrigins() {
  const raw = String(process.env.CORS_ORIGINS || '').trim()
  if (!raw) return []
  return raw.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean)
}
const corsAllowlist = new Set(parseCorsOrigins())
app.use((req, res, next) => {
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true)
      if (corsAllowlist.has('*') || corsAllowlist.has(origin)) return cb(null, true)
      try {
        const host = String(req.headers.host || '').toLowerCase()
        const originHost = new URL(origin).host.toLowerCase()
        if (host && originHost === host) return cb(null, true)
      } catch {}
      return cb(null, false)
    },
    credentials: true,
  })(req, res, next)
})
app.use(express.json({ limit: '25mb' }))
app.use(apiVersionHeader)

app.locals.dataPath = DATA_PATH
app.locals.configPath = CONFIG_PATH

initDB(CONFIG_PATH)
migrateFilePaths(DATA_PATH)
try {
  ensureDefaultAdmin()
} catch (e) {
  console.warn('[auth] 初始化默认管理员失败:', e?.message || e)
}
import('./utils/remoteFeatureFlags.js')
  .then(({ setRemoteFeatureFlagsConfigPath, loadRemoteFeatureFlagsFromDisk }) => {
    setRemoteFeatureFlagsConfigPath(CONFIG_PATH)
    loadRemoteFeatureFlagsFromDisk(CONFIG_PATH)
  })
  .catch(() => {})
// 音源元数据刷新 / 沙箱加载放到 listen 之后后台跑，避免拖慢「应用可打开」

// Audiobookshelf 兼容（有声书入口 → 柠檬播客）：须在柠檬 /api 之前认领 ABS 路径
app.use(express.urlencoded({ extended: true }))
app.use(absRootRouter)
app.use('/api', absApiRouter)
app.use('/abs/stream', absStreamRouter)

// 兼容 Web：/api；开放客户端优先：/api/v1（同一路由器）
app.use('/api/v1', apiRouter)
app.use('/api', apiRouter)

// Subsonic / OpenSubsonic：第三方播放器连接（须在 SPA 回退之前）
app.use('/rest', subsonicRouter)
app.use('/share', shareRouter)

const publicDir = path.join(__dirname, '..', 'dist', 'public')
const publicIndex = path.join(publicDir, 'index.html')
if (fs.existsSync(publicIndex)) {
  // PWA：避免浏览器强缓存旧 SW；允许根作用域
  app.use((req, res, next) => {
    if (req.path === '/sw.js') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
      res.setHeader('Service-Worker-Allowed', '/')
    } else if (req.path === '/manifest.webmanifest') {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache')
    }
    next()
  })
  app.use(express.static(publicDir))
  // SPA 回退须包含 /login 等前端路由；勿排除 login（否则直开后端会 Cannot GET /login）
  // api/ws/rest/abs/share 已由上方路由认领；status/ping 等同理由 abs 等先匹配
  app.get(/^\/(?!api(?:\/|$)|ws(?:\/|$)|rest(?:\/|$)|abs(?:\/|$)|share(?:\/|$)).*/, (_req, res) => {
    res.sendFile(publicIndex)
  })
} else {
  // 仅起后端、尚未 npm run build 时：避免浏览器只看到光秃的 Cannot GET
  app.get(/^\/(?!api(?:\/|$)|ws(?:\/|$)|rest(?:\/|$)|abs(?:\/|$)|share(?:\/|$)).*/, (_req, res) => {
    res
      .status(503)
      .type('html')
      .send(
        '<!doctype html><meta charset="utf-8"><title>柠檬音乐</title>'
          + '<body style="font-family:system-ui;padding:2rem;line-height:1.5">'
          + '<h1>前端未构建</h1>'
          + '<p>当前只启动了后端，没有 <code>dist/public</code>。</p>'
          + '<ul>'
          + '<li>开发：请用 <code>npm run dev</code>，浏览器打开 Vite 地址（默认 <code>http://主机:5174</code>）</li>'
          + '<li>或先 <code>npm run build</code> 再 <code>npm start</code>，用后端端口打开</li>'
          + '</ul></body>',
      )
  })
}

setupWebSocket(wss)

/** 自动加载各用户激活音源的并集（故障音源跳过），须在对外服务前完成 */
async function restoreActiveSources() {
  try {
    migrateGlobalActiveSourcesToUsers()
    // 启动时清掉旧的用户向故障提示记录，并重新尝试加载；偶发失败只写日志，不让用户每次打开网页再被吓一跳
    try { clearSourceFault() } catch {}
    const ids = getUnionActiveSourceIds().filter(Boolean)

    for (const id of ids) {
      try {
        const api = getDB().prepare('SELECT id, script FROM user_apis WHERE id = ?').get(id)
        if (!api) {
          removeActiveSourceIdFromAllUsers(id)
          continue
        }
        const sources = await loadSource(api.id, api.script)
        console.log(`已自动加载音源: ${api.id}`, Object.keys(sources))
      } catch (e) {
        // 启动加载失败：本轮跳过，保留「已激活」配置以便下次启动自动重试；只写运行日志，不弹窗、不永久踢出
        try { unloadSource(id) } catch {}
        const msg = e?.message || String(e)
        console.warn(`[音源] 启动加载失败（已跳过，下次启动重试）: ${id} — ${msg}`)
        try {
          logRuntime(
            shouldRecordSourceFault(e) ? 'error' : 'warn',
            'source-boot',
            `启动加载失败（下次重试）: ${id} — ${msg}`,
            { sourceId: id },
          )
        } catch {}
      }
    }
  } catch (e) {
    console.error('自动激活音源失败:', e.message)
  }
}

// 先复位上次中断的 downloading 任务为 waiting；待插件与音源均加载就绪后再拉起下载队列与歌单调度器
initDownloadQueue({ deferPump: true })
startMemoryGuard()

/** 后台恢复音源沙箱（不阻塞端口监听） */
let sourcesRestorePromise = null
function scheduleRestoreActiveSources() {
  if (sourcesRestorePromise) return sourcesRestorePromise
  sourcesRestorePromise = restoreActiveSources()
    .catch((e) => console.error('自动激活音源失败:', e?.message || e))
    .finally(() => {
      // 允许失败后重试（极少需要）
    })
  return sourcesRestorePromise
}

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`收到 ${signal}，正在关闭服务...`)
  try {
    const dlRes = shutdownDownloadQueue()
    if (dlRes?.abortedCount || dlRes?.resetCount) {
      console.log(`[shutdown] 已中止 ${dlRes.abortedCount} 个进行中下载，复位 ${dlRes.resetCount} 条任务为 waiting（保留 .part 断点）`)
    }
  } catch (e) {
    console.warn('[shutdown] 下载队列收尾异常:', e?.message || e)
  }
  stopLibraryAutoWatch()
  import('./utils/discoverFeedWarm.js')
    .then(({ stopDiscoverFeedWarm }) => stopDiscoverFeedWarm())
    .catch(() => {})
  const finish = () => {
    listenBundle.close(() => {
      if (SOCKET_PATH) {
        try { fs.rmSync(SOCKET_PATH, { force: true }) } catch {}
      }
      process.exit(0)
    })
  }
  const afterWs = () => {
    if (gatewaySocketServer) {
      try {
        gatewaySocketServer.close(() => finish())
        return
      } catch {}
    }
    finish()
  }
  wss.close(() => afterWs())
  setTimeout(() => process.exit(1), 3000).unref()
}

function startBootJobs() {
  // 启动重活错峰：避免同一分钟内音源元数据 + 库指纹 walk + discover-warm 叠满单核
  // 0) 插件商店 + 1) 已激活音源并发加载；两者均完成后再放行下载队列与歌单循序调度器（带超时兜底）
  const pluginsBootPromise = new Promise((resolve) => {
    setImmediate(() => {
      import('./plugin/pluginStore.js')
        .then(({ bootPlugins }) => {
          console.log('[boot] 加载插件…')
          return bootPlugins()
        })
        .then((r) => {
          const n = r?.capabilities?.length || 0
          console.log(`[boot] 插件就绪（${n} 项能力）`)
        })
        .catch((e) => console.warn('[boot] 插件加载失败:', e?.message || e))
        .finally(resolve)
    })
  })

  const sourcesBootPromise = new Promise((resolve) => {
    setImmediate(() => {
      console.log('[boot] 后台加载已激活音源…')
      scheduleRestoreActiveSources()
        .then(() => {
          console.log('[boot] 音源加载完成')
        })
        .catch((e) => console.warn('[boot] 音源加载失败:', e?.message || e))
        .finally(resolve)
    })
  })

  Promise.allSettled([pluginsBootPromise, sourcesBootPromise]).then(() => {
    if (markDownloadQueueBootReady({ reason: 'boot-ready' })) {
      console.log('[boot] 插件与音源均已就绪，放行下载队列与歌单调度器')
    }
  })

  // 2) ~5min：刷新音源元数据（会读全部脚本，较重）
  setTimeout(() => {
    try {
      refreshStoredSourceMeta()
      console.log('[boot] 音源元数据已刷新')
    } catch (e) {
      console.warn('[boot] 音源元数据刷新失败:', e?.message || e)
    }
  }, 5 * 60 * 1000).unref?.()

  // 3) ~8min：播客订阅自动刷新
  setTimeout(() => {
    import('./utils/podcastAutoRefresh.js')
      .then(({ startPodcastAutoRefresh }) => startPodcastAutoRefresh())
      .catch(() => {})
  }, 8 * 60 * 1000).unref?.()

  // 4) ~10min：音源状态监测
  setTimeout(() => {
    import('./utils/sourceProbeRunner.js')
      .then(({ startSourceProbeScheduler }) => startSourceProbeScheduler())
      .catch(() => {})
  }, 10 * 60 * 1000).unref?.()

  // 5a) ~12s：首次安装且库为空时自动扫库（有路径才扫，只跑一次）
  setTimeout(() => {
    import('./utils/libraryAutoWatch.js')
      .then(({ maybeStartInitialLibraryScan }) => maybeStartInitialLibraryScan({ delayMs: 0 }))
      .catch(() => {})
  }, 12 * 1000).unref?.()

  // 5b) ~15min：音乐库目录监测（大库指纹 walk 很重）
  // 自动备份改为「用户数据变更后安静 10 分钟」触发，不再拉 GitHub 新版本备份
  setTimeout(() => {
    startLibraryAutoWatch()
  }, 15 * 60 * 1000).unref?.()

  // 6) Radio Browser 公共目录本地索引（小步分页；可用 LEMON_RADIO_WARM_BOOT_MS 提前启动）
  setTimeout(() => {
    import('./utils/radioBrowserWarm.js')
      .then(({ startRadioBrowserWarm }) => startRadioBrowserWarm())
      .catch(() => {})
  }, (() => {
    const raw = Number.parseInt(String(process.env.LEMON_RADIO_WARM_BOOT_MS || ''), 10)
    if (Number.isFinite(raw) && raw >= 0) return raw
    return 12 * 60 * 1000
  })()).unref?.()

  // 6b) 国内 FM（iptv.hacks.tools 同源 m3u，排除电视 IPTV；可用 LEMON_HACKS_FM_BOOT_MS）
  setTimeout(() => {
    import('./utils/hacksFmCatalog.js')
      .then(({ startHacksFmCatalogWarm }) => startHacksFmCatalogWarm())
      .catch(() => {})
  }, (() => {
    const raw = Number.parseInt(String(process.env.LEMON_HACKS_FM_BOOT_MS || ''), 10)
    if (Number.isFinite(raw) && raw >= 0) return raw
    return 3 * 60 * 1000
  })()).unref?.()

  // 6c) 公共电台连通/延迟静默探测（推荐页按可用+低延迟排序；可用 LEMON_RADIO_PROBE_BOOT_MS）
  setTimeout(() => {
    import('./utils/radioStreamProbe.js')
      .then(({ startRadioStreamProbe }) => startRadioStreamProbe())
      .catch(() => {})
  }, (() => {
    const raw = Number.parseInt(String(process.env.LEMON_RADIO_PROBE_BOOT_MS || ''), 10)
    if (Number.isFinite(raw) && raw >= 0) return raw
    return 5 * 60 * 1000
  })()).unref?.()

  // 6d) 播客公共目录（getpodcast.xyz + 声链；可用 LEMON_PODCAST_CATALOG_BOOT_MS）
  setTimeout(() => {
    import('./utils/podcastCatalogSync.js')
      .then(({ startPodcastCatalogWarm }) => startPodcastCatalogWarm())
      .catch(() => {})
  }, (() => {
    const raw = Number.parseInt(String(process.env.LEMON_PODCAST_CATALOG_BOOT_MS || ''), 10)
    if (Number.isFinite(raw) && raw >= 0) return raw
    return 4 * 60 * 1000
  })()).unref?.()

  // 7) ~30min：发现页预热（内部默认再隔 6h）
  setTimeout(() => {
    import('./utils/discoverFeedWarm.js')
      .then(({ startDiscoverFeedWarm }) => startDiscoverFeedWarm())
      .catch(() => {})
  }, 30 * 60 * 1000).unref?.()

  // 8) ~35min：情绪分析补跑（最耗 CPU，最后）
  setTimeout(() => {
    import('./utils/moodAnalyzeJob.js')
      .then(({ scheduleMoodAutoAnalyze }) => scheduleMoodAutoAnalyze({ delayMs: 5000 }))
      .catch(() => {})
  }, 35 * 60 * 1000).unref?.()

  // 9) 日活上报（需自行配置 LEMON_DAU_URL / LEMON_DAU_TOKEN；未配置则跳过）
  setTimeout(() => {
    import('./utils/dauReport.js')
      .then(({ startDauReporter }) => startDauReporter({ configPath: CONFIG_PATH }))
      .catch(() => {})
  }, 20 * 1000).unref?.()
}

function onPrimaryListenReady() {
  console.log(`Download path: ${DATA_PATH}`)
  console.log(`Config path: ${CONFIG_PATH}`)
  try {
    syncNativeDesktopProtocol('auto')
  } catch {}
  startBootJobs()
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => shutdown(signal))
}

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请关闭其他柠檬音乐/Node 进程后重试`)
    process.exit(1)
  }
  console.error('服务器启动失败:', err)
  process.exit(1)
})

// 桌面入口 protocol 留空，由飞牛按当前桌面 http/https 自适应（勿写死）
try {
  writeDesktopProtocolHint('auto')
  syncNativeDesktopProtocol('auto')
} catch {}

let bootStarted = false
const markReadyOnce = () => {
  if (bootStarted) return
  bootStarted = true
  onPrimaryListenReady()
}

function listenTcp() {
  server.listen(PORT, LISTEN_HOST, () => {
    const hostLabel = LISTEN_HOST === '::' ? '[::]' : LISTEN_HOST
    if (listenBundle.dual) {
      console.log(`Lemon Music TCP at http://${hostLabel}:${PORT} and https://${hostLabel}:${PORT} (dual)`)
      const name = tls.meta?.certName || ''
      const certPath = tls.meta?.certPath || ''
      console.log(`HTTPS enabled (HTTP also accepted)${name ? ` (${name})` : ''}${certPath ? `: ${certPath}` : ''}`)
    } else {
      console.log(`Lemon Music TCP at http://${hostLabel}:${PORT}`)
    }
    markReadyOnce()
  })
}

function listenGatewaySocket() {
  if (!SOCKET_PATH) return
  try {
    fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true })
  } catch {}
  try {
    fs.rmSync(SOCKET_PATH, { force: true })
  } catch {}

  // 统一网关终止 TLS，Socket 侧仅 HTTP；与 TCP 服务共用同一 Express app
  gatewaySocketServer = http.createServer(app)
  listenBundle.attachUpgrade(gatewaySocketServer)
  gatewaySocketServer.on('error', (err) => {
    console.error('统一网关 Socket 监听失败:', err?.message || err)
  })
  gatewaySocketServer.listen(SOCKET_PATH, () => {
    try {
      // 飞牛网关进程需能连上；过严权限会导致桌面入口 502
      fs.chmodSync(SOCKET_PATH, 0o666)
    } catch {}
    console.log(`Lemon Music gateway socket: ${SOCKET_PATH}${GATEWAY_PREFIX ? ` (prefix ${GATEWAY_PREFIX})` : ''}`)
    markReadyOnce()
  })
}

listenGatewaySocket()
listenTcp()
