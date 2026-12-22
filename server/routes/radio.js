import { Router } from 'express'
import path from 'path'
import { requirePluginCapability } from '../plugin/guards.js'
import { sendFileStream } from '../utils/safeFileStream.js'
import {
  listStations,
  getStation,
  addStation,
  updateStation,
  removeStation,
  resolveRadioCoverFile,
  searchRadioBrowserDetailed,
  listPublicRadioCatalog,
  resolveStreamUrl,
  stationToTrack,
  importStationsFromPlaylist,
  isStationListPlaylistUrl,
} from '../utils/radioStore.js'
import { getRadioBrowserIndexStatus, countLiveProbedStations } from '../utils/radioBrowserIndex.js'
import { getRadioBrowserWarmStatus } from '../utils/radioBrowserWarm.js'
import { getHacksFmCatalogStatus, HACKS_FM_TAG } from '../utils/hacksFmCatalog.js'
import { getRadioProbeStatus } from '../utils/radioStreamProbe.js'

export const radioRouter = Router()

radioRouter.use(requirePluginCapability('radio', '电台插件已停用，请在插件商店启用'))

function scheduleBackupAfterChange() {
  import('../utils/autoUserBackup.js')
    .then(({ scheduleAutoBackupAfterUserDataChange }) => scheduleAutoBackupAfterUserDataChange())
    .catch(() => {})
}

radioRouter.get('/stations', (req, res) => {
  try {
    res.json({ ok: true, data: listStations(req.user.id) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

radioRouter.post('/stations', async (req, res) => {
  try {
    const body = req.body || {}
    const station = await addStation(req.user.id, {
      name: body.name,
      url: body.url || body.streamUrl,
      homepage: body.homepage,
      favicon: body.favicon || body.faviconUrl,
      tags: body.tags,
      source: body.source,
      externalId: body.externalId || body.stationuuid,
    })
    scheduleBackupAfterChange()
    const importMeta = station?._import || null
    if (station && importMeta) delete station._import
    res.json({
      ok: true,
      data: station,
      ...(importMeta ? { import: importMeta } : {}),
    })
  } catch (e) {
    res.status(400).json({ error: e.message || '添加失败' })
  }
})

/** 从分类 .m3u / .pls 批量导入电台（如 live.hacks.tools 分类列表） */
radioRouter.post('/stations/import', async (req, res) => {
  try {
    const body = req.body || {}
    const url = String(body.url || body.playlistUrl || '').trim()
    if (!url) return res.status(400).json({ error: '缺少播放列表地址' })
    const result = await importStationsFromPlaylist(req.user.id, url, {
      name: body.name,
      favicon: body.favicon || body.faviconUrl,
      tags: body.tags,
      homepage: body.homepage,
      limit: body.limit,
    })
    scheduleBackupAfterChange()
    res.json({
      ok: true,
      data: {
        added: result.added,
        skipped: result.skipped,
        total: result.total,
        imported: result.imported,
        truncated: result.truncated,
        stations: result.stations,
      },
    })
  } catch (e) {
    res.status(400).json({ error: e.message || '导入失败' })
  }
})

radioRouter.patch('/stations/:id', async (req, res) => {
  try {
    const body = req.body || {}
    const patch = {}
    if (body.name !== undefined) patch.name = body.name
    if (body.url !== undefined || body.streamUrl !== undefined) {
      patch.url = body.url || body.streamUrl
    }
    if (body.homepage !== undefined) patch.homepage = body.homepage
    if (body.tags !== undefined) patch.tags = body.tags
    if (body.clearCover) patch.clearCover = true
    else if (body.favicon !== undefined || body.cover !== undefined || body.imageUrl !== undefined) {
      patch.favicon = body.favicon ?? body.cover ?? body.imageUrl
    }
    const station = updateStation(req.user.id, req.params.id, patch)
    scheduleBackupAfterChange()
    res.json({ ok: true, data: station })
  } catch (e) {
    const status = /不存在/.test(String(e.message)) ? 404 : 400
    res.status(status).json({ error: e.message || '更新失败' })
  }
})

radioRouter.delete('/stations/:id', (req, res) => {
  try {
    const ok = removeStation(req.user.id, req.params.id)
    if (!ok) return res.status(404).json({ error: '电台不存在' })
    scheduleBackupAfterChange()
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

radioRouter.get('/stations/:id', (req, res) => {
  try {
    const station = getStation(req.user.id, req.params.id)
    if (!station) return res.status(404).json({ error: '电台不存在' })
    res.json({ ok: true, data: station, track: stationToTrack(station) })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

radioRouter.get('/stations/:id/cover', (req, res) => {
  try {
    const station = getStation(req.user.id, req.params.id)
    if (!station) return res.status(404).json({ error: '电台不存在' })
    const fp = resolveRadioCoverFile(req.user.id, req.params.id)
    if (!fp) return res.status(404).json({ error: '无自定义封面' })
    const ext = path.extname(fp).toLowerCase()
    const type = ext === '.png' ? 'image/png'
      : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif'
          : 'image/jpeg'
    sendFileStream(req, res, fp, {
      contentType: type,
      cacheControl: 'public, max-age=86400',
      acceptRanges: false,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** 解析 m3u/pls / 直链为可播放地址（调试与前端预检可用；HLS 原样返回） */
radioRouter.post('/resolve', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim()
    if (!url) return res.status(400).json({ error: '缺少 url' })
    if (isStationListPlaylistUrl(url)) {
      return res.status(400).json({
        error: '这是电台列表地址，请使用导入播放列表',
        code: 'RADIO_PLAYLIST_IMPORT',
      })
    }
    const streamUrl = await resolveStreamUrl(url)
    const hls = /\.m3u8(\?|#|$)/i.test(String(streamUrl || '').split('#')[0])
    res.json({ ok: true, data: { streamUrl, hls } })
  } catch (e) {
    res.status(400).json({ error: e.message || '解析失败' })
  }
})

/** Radio Browser 公共目录搜索（本地索引优先，外网补全并回写）；scope=fm 仅国内 FM */
radioRouter.get('/search', async (req, res) => {
  try {
    const { getRemoteFeatureFlags } = await import('../utils/remoteFeatureFlags.js')
    if (getRemoteFeatureFlags().radioPublicCatalog === false) {
      return res.status(403).json({ error: '电台公共目录已关闭', code: 'RADIO_PUBLIC_DISABLED' })
    }
    const scope = String(req.query.scope || '').trim().toLowerCase()
    if (scope === 'fm') {
      const data = await listPublicRadioCatalog({
        scope: 'fm',
        limit: req.query.limit,
        offset: req.query.offset,
      })
      const liveCount = countLiveProbedStations({ tag: HACKS_FM_TAG })
      const liveOnly = liveCount >= Math.min(Number(req.query.limit) || 48, 12)
      return res.json({
        ok: true,
        data,
        meta: {
          indexCount: getRadioBrowserIndexStatus().count,
          resultCount: data.length,
          localInPage: data.length,
          remoteInPage: 0,
          from: 'local',
          servedFromLocal: true,
          scope: 'fm',
          rankedBy: 'latency',
          liveOnly,
          liveCount,
        },
      })
    }
    const { data, meta } = await searchRadioBrowserDetailed({
      q: req.query.q || req.query.name || '',
      tag: req.query.tag || '',
      country: req.query.country || '',
      countrycode: req.query.countrycode || req.query.cc || '',
      limit: req.query.limit,
      offset: req.query.offset,
      order: req.query.order,
    })
    res.json({ ok: true, data, meta })
  } catch (e) {
    res.status(502).json({ error: e.message || '搜索失败' })
  }
})

/** 公共目录本地索引状态（排查超时 / 预热进度） */
radioRouter.get('/index/status', (req, res) => {
  try {
    res.json({
      ok: true,
      data: {
        ...getRadioBrowserIndexStatus(),
        warm: getRadioBrowserWarmStatus(),
        hacksFm: getHacksFmCatalogStatus(),
        probe: getRadioProbeStatus(),
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取索引状态失败' })
  }
})
