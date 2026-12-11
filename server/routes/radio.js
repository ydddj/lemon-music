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
  resolveStreamUrl,
  stationToTrack,
} from '../utils/radioStore.js'
import { getRadioBrowserIndexStatus } from '../utils/radioBrowserIndex.js'
import { getRadioBrowserWarmStatus } from '../utils/radioBrowserWarm.js'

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
    res.json({ ok: true, data: station })
  } catch (e) {
    res.status(400).json({ error: e.message || '添加失败' })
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

/** 解析 m3u/pls / 直链为可播放地址（调试与前端预检可用） */
radioRouter.post('/resolve', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim()
    if (!url) return res.status(400).json({ error: '缺少 url' })
    const streamUrl = await resolveStreamUrl(url)
    res.json({ ok: true, data: { streamUrl } })
  } catch (e) {
    res.status(400).json({ error: e.message || '解析失败' })
  }
})

/** Radio Browser 公共目录搜索（本地索引优先，外网补全并回写） */
radioRouter.get('/search', async (req, res) => {
  try {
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
      },
    })
  } catch (e) {
    res.status(500).json({ error: e.message || '读取索引状态失败' })
  }
})
