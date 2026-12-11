/**
 * 外链分享公开页 / 直链（对应 Subsonic createShare 的 url）
 */
import { Router } from 'express'
import {
  bumpShareVisit,
  getShareByIdSecret,
  resolveShareEntries,
} from '../utils/subsonicExtras.js'

export const shareRouter = Router()

shareRouter.get('/:id', (req, res) => {
  const id = String(req.params.id || '').trim()
  const secret = String(req.query.secret || '').trim()
  const share = getShareByIdSecret(id, secret)
  if (!share) return res.status(404).type('text').send('Share not found or expired')
  bumpShareVisit(id)
  const entries = resolveShareEntries(share.userId, share.entryIds || [])
  const title = share.description || 'Lemon Music Share'
  const items = entries.map((e) => {
    const stream = `/share/${encodeURIComponent(id)}/stream/${encodeURIComponent(e.id)}?secret=${encodeURIComponent(secret)}`
    return `<li><a href="${stream}">${escapeHtml(e.title || e.id)}</a> — ${escapeHtml(e.artist || '')}</li>`
  }).join('\n')
  res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a;background:#faf8f5}
h1{font-size:1.25rem} li{margin:.4rem 0} a{color:#0b6} 
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<p>${entries.length} 首 · 来自 ${escapeHtml(share.username || '')}</p>
<ul>${items || '<li>（无曲目）</li>'}</ul>
</body></html>`)
})

shareRouter.get('/:id/stream/:entryId', async (req, res) => {
  const id = String(req.params.id || '').trim()
  const secret = String(req.query.secret || '').trim()
  const entryId = String(req.params.entryId || '').trim()
  const share = getShareByIdSecret(id, secret)
  if (!share) return res.status(404).type('text').send('Share not found or expired')
  const allowed = new Set((share.entryIds || []).map(String))
  // 分享可能是专辑 id，展开后 entry 为曲目 id
  const entries = resolveShareEntries(share.userId, share.entryIds || [])
  const hit = entries.find((e) => String(e.id) === entryId)
  if (!hit && !allowed.has(entryId)) {
    return res.status(404).type('text').send('Entry not in share')
  }
  // 复用 Subsonic stream：带上分享用户上下文过重；改为 302 到需鉴权的 rest 不合适。
  // 这里返回提示让客户端用 Subsonic；音频直链走内部转发到 catalog 文件。
  try {
    const { getTrackById } = await import('../utils/libraryCache.js')
    const { userMusicDirs } = await import('../utils/subsonicCatalog.js')
    const { sendFileStream } = await import('../utils/safeFileStream.js')
    const dirs = userMusicDirs(share.userId)
    const track = getTrackById(entryId, dirs)
    if (!track?.filePath) {
      return res.status(404).type('text').send('Track file not available for public share (online/podcast not supported)')
    }
    sendFileStream(req, res, track.filePath, {
      contentType: 'application/octet-stream',
      acceptRanges: true,
    })
  } catch (e) {
    res.status(500).type('text').send(e?.message || 'stream error')
  }
})

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
