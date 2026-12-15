import { Router } from 'express'
import { authRouter } from './auth.js'
import { settingsRouter } from './settings.js'
import { sourceRouter } from './source.js'
import { searchRouter } from './search.js'
import { albumRouter } from './album.js'
import { playlistRouter } from './playlist.js'
import { discoverRouter } from './discover.js'
import { downloadRouter } from './download.js'
import { tagRouter } from './tag.js'
import { playRouter } from './play.js'
import { pathsRouter } from './paths.js'
import { aboutRouter } from './about.js'
import { healthRouter } from './health.js'
import { libraryRouter } from './library.js'
import { albumSyncRouter } from './albumSync.js'
import { qualityUpgradeRouter } from './qualityUpgrade.js'
import { backupRouter } from './backup.js'
import { podcastRouter } from './podcast.js'
import { radioRouter } from './radio.js'
import { dlnaRouter } from './dlna.js'
import { handlePluginPublicHttp, pluginsRouter, sendPluginAsset } from './plugins.js'
import { openApiPublicRouter } from './openApi.js'
import { optionalAuth, requireAuth, requireStreamAuth } from '../middleware/auth.js'
import { isTicketEligibleRequest } from '../utils/streamTicket.js'
import { featureUsageMiddleware } from '../utils/featureUsage.js'

export const apiRouter = Router()

// 未鉴权：元信息 / OpenAPI / 文档（亦挂在 /api 与 /api/v1）
apiRouter.use(openApiPublicRouter)

apiRouter.use('/auth', authRouter)
apiRouter.use('/health', healthRouter)

// 插件前端 ES module / CSS：浏览器 dynamic import 不带 Authorization，经 optionalAuth 解析 Cookie/Token 后按插件权限拦截
apiRouter.get('/plugins/assets/:pluginId/*relPath', optionalAuth, sendPluginAsset)

// 插件声明 routes.public 时注册的公开子路由（免全局 Web 会话鉴权，由插件自身或 api.services.authenticateRequest 控制访问）
apiRouter.use('/plugins/pub/:pluginId', handlePluginPublicHttp)

// 媒体票据仅限明确的媒体播放/封面/代理 GET/HEAD 路由；其余业务与管理接口一律强制会话鉴权
apiRouter.use((req, res, next) => {
  if (isTicketEligibleRequest(req)) {
    return requireStreamAuth(req, res, next)
  }
  return requireAuth(req, res, next)
})
apiRouter.use(featureUsageMiddleware)

apiRouter.use('/settings', settingsRouter)
apiRouter.use('/source', sourceRouter)
apiRouter.use('/search', searchRouter)
apiRouter.use('/album', albumRouter)
apiRouter.use('/playlist', playlistRouter)
apiRouter.use('/discover', discoverRouter)
apiRouter.use('/download', downloadRouter)
apiRouter.use('/tag', tagRouter)
apiRouter.use('/play', playRouter)
apiRouter.use('/paths', pathsRouter)
apiRouter.use('/about', aboutRouter)
apiRouter.use('/library/album-sync', albumSyncRouter)
apiRouter.use('/library/quality-upgrade', qualityUpgradeRouter)
apiRouter.use('/library', libraryRouter)
apiRouter.use('/podcasts', podcastRouter)
apiRouter.use('/radio', radioRouter)
apiRouter.use('/plugins', pluginsRouter)
apiRouter.use('/dlna', dlnaRouter)
apiRouter.use('/backup', backupRouter)
