import fs from 'fs'
import { parseByteRange } from './range.js'

/**
 * 安全文件流输出：错误监听、客户端断连销毁、可选 Range/206。
 */
export function sendFileStream(req, res, filePath, {
  contentType = '',
  cacheControl = '',
  acceptRanges = true,
  contentDisposition = '',
} = {}) {
  const st = fs.statSync(filePath)
  if (contentType) res.type(contentType)
  if (cacheControl) res.setHeader('Cache-Control', cacheControl)
  if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition)
  if (acceptRanges) res.setHeader('Accept-Ranges', 'bytes')

  let start = 0
  let end = st.size - 1
  let status = 200

  if (acceptRanges && req.headers.range) {
    const range = parseByteRange(req.headers.range, st.size)
    if (!range) {
      res.status(416)
      res.setHeader('Content-Range', `bytes */${st.size}`)
      return res.end()
    }
    start = range.start
    end = range.end
    status = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`)
  }

  const length = end - start + 1
  res.status(status)
  res.setHeader('Content-Length', length)

  const stream = fs.createReadStream(filePath, { start, end })
  const cleanup = () => {
    try { stream.destroy() } catch {}
  }
  res.on('close', cleanup)
  stream.on('error', () => {
    cleanup()
    try {
      if (!res.headersSent) res.status(500).end()
      else res.destroy()
    } catch {}
  })
  stream.pipe(res)
}
