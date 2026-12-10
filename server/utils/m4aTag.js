/**
 * M4A / MP4 / M4B 标签写入（依赖 ffmpeg）。
 * 浏览器与多数播放器认 iTunes ilst 原子；纯 JS 改 MP4 易损坏，故走 ffmpeg -c copy。
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { assertFfmpegFeatureReady } from './apePlay.js'
import { detectImageMime } from './fetchPic.js'
import { normalizeArtistForWrite } from './artistTag.js'

export const M4A_WRITE_EXTS = new Set(['.m4a', '.mp4', '.m4b', '.aac'])

export function canWriteM4aExt(ext) {
  return M4A_WRITE_EXTS.has(String(ext || '').toLowerCase())
}

function escapeFfmeta(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\\n')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
}

function putFfmeta(lines, key, value) {
  if (value === undefined) return
  if (value == null || value === '') {
    lines.push(`${key}=`)
    return
  }
  lines.push(`${key}=${escapeFfmeta(String(value))}`)
}

async function readExistingCommon(filePath) {
  try {
    const { parseFile } = await import('music-metadata')
    const mm = await parseFile(filePath, { duration: false, skipCovers: true })
    const c = mm?.common || {}
    const lyric = Array.isArray(c.lyrics)
      ? (c.lyrics.map((x) => (typeof x === 'string' ? x : x?.text || '')).filter(Boolean).join('\n') || '')
      : (typeof c.lyrics === 'string' ? c.lyrics : '')
    return {
      title: c.title || '',
      artist: Array.isArray(c.artists) ? c.artists.join(' / ') : (c.artist || ''),
      albumArtist: Array.isArray(c.albumartists) ? c.albumartists.join(' / ') : (c.albumartist || ''),
      album: c.album || '',
      year: c.year ? String(c.year) : '',
      genre: Array.isArray(c.genre) ? (c.genre[0] || '') : (c.genre || ''),
      comment: Array.isArray(c.comment)
        ? (c.comment.map((x) => (typeof x === 'string' ? x : x?.text || '')).filter(Boolean).join('\n') || '')
        : (typeof c.comment === 'string' ? c.comment : ''),
      lyric,
    }
  } catch {
    return {
      title: '', artist: '', albumArtist: '', album: '', year: '', genre: '', comment: '', lyric: '',
    }
  }
}

function mergeField(incoming, existing) {
  if (incoming === undefined) return existing
  if (incoming == null) return ''
  return String(incoming)
}

function buildFfmetadataFile(merged) {
  const lines = [';FFMETADATA1']
  putFfmeta(lines, 'title', merged.title)
  putFfmeta(lines, 'artist', merged.artist)
  putFfmeta(lines, 'album_artist', merged.albumArtist)
  putFfmeta(lines, 'album', merged.album)
  putFfmeta(lines, 'date', merged.year)
  putFfmeta(lines, 'genre', merged.genre)
  putFfmeta(lines, 'comment', merged.comment)
  putFfmeta(lines, 'lyrics', merged.lyric)
  return `${lines.join('\n')}\n`
}

function runFfmpeg(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let err = ''
    child.stderr?.on('data', (d) => {
      err += d.toString()
      if (err.length > 6000) err = err.slice(-6000)
    })
    child.on('error', (e) => reject(e))
    child.on('close', (code) => {
      if (code === 0) resolve()
      else {
        const tip = err.split('\n').filter(Boolean).slice(-3).join(' ')
        reject(new Error(`ffmpeg 写入 M4A 标签失败${tip ? `：${tip}` : ''}`))
      }
    })
  })
}

function coverExtFromMime(mime) {
  if (/png/i.test(mime || '')) return '.png'
  if (/webp/i.test(mime || '')) return '.webp'
  if (/gif/i.test(mime || '')) return '.gif'
  return '.jpg'
}

/** ipod/m4a 容器原生支持直拷的封面格式（JPEG / PNG）；WebP / GIF 等需转码为 MJPEG */
export function isM4aNativeCoverMime(mime) {
  return /^image\/(jpe?g|png)$/i.test(String(mime || '').trim())
}

/** 构造 M4A/MP4 写标签 ffmpeg 参数（音频始终 -c:a copy；非 JPEG/PNG 封面转码 -c:v mjpeg） */
export function buildM4aFfmpegArgs({
  inputPath,
  metaFile,
  outFile,
  coverFile = '',
  coverMime = '',
  clearPic = false,
}) {
  const args = ['-y', '-i', inputPath]
  if (coverFile) {
    const nativeCover = isM4aNativeCoverMime(coverMime)
    args.push('-i', coverFile, '-i', metaFile)
    // 0=原音频(+可能旧封面) 1=新封面 2=文本元数据；只保留音轨 + 新封面
    args.push(
      '-map', '0:a',
      '-map', '1:v:0',
      '-map_metadata', '2',
      '-c:a', 'copy',
    )
    if (nativeCover) {
      args.push('-c:v', 'copy')
    } else {
      args.push('-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '2', '-frames:v', '1')
    }
    args.push('-disposition:v:0', 'attached_pic')
  } else if (clearPic) {
    args.push('-i', metaFile)
    args.push('-map', '0:a', '-map_metadata', '1', '-c:a', 'copy')
  } else {
    args.push('-i', metaFile)
    // 保留原流（含已有封面），只替换元数据
    args.push('-map', '0', '-map_metadata', '1', '-c', 'copy')
  }
  args.push('-movflags', '+faststart', outFile)
  return args
}

/**
 * @param {string} filePath
 * @param {object} meta
 * @param {{
 *   decodePicInput?: Function,
 *   runFfmpegImpl?: Function,
 *   ffmpegBin?: string,
 *   beforeCommit?: Function,
 *   strictAtomic?: boolean,
 *   verifiedDir?: string,
 *   verifiedTarget?: string,
 *   renameSyncImpl?: Function,
 * }} [helpers]
 */
export async function writeM4aMeta(filePath, meta, {
  decodePicInput,
  runFfmpegImpl,
  ffmpegBin,
  beforeCommit,
  strictAtomic = false,
  verifiedDir = '',
  verifiedTarget = '',
  renameSyncImpl = fs.renameSync,
} = {}) {
  const ffmpeg = ffmpegBin || await assertFfmpegFeatureReady('写入 M4A/MP4 标签')
  const execFfmpeg = runFfmpegImpl || runFfmpeg
  const resolved = path.resolve(filePath)
  let targetDir = path.dirname(resolved)
  let commitTarget = resolved
  if (strictAtomic) {
    try {
      targetDir = verifiedDir || fs.realpathSync(path.dirname(resolved))
      commitTarget = verifiedTarget || path.join(targetDir, path.basename(resolved))
    } catch {
      throw Object.assign(new Error('无法解析受保护 M4A 写入目标真实目录'), { code: 'PATH_FORBIDDEN' })
    }
    if (path.dirname(commitTarget) !== targetDir) {
      throw Object.assign(new Error('M4A 目标真实目录与已核验目录不一致，已取消写入'), { code: 'FILE_CHANGED_TOCTOU' })
    }
  }
  if (!fs.existsSync(commitTarget)) throw new Error('文件不存在')

  const existing = await readExistingCommon(commitTarget)
  const merged = {
    title: mergeField(meta.title, existing.title),
    artist: meta.artist !== undefined
      ? normalizeArtistForWrite(meta.artist).display
      : existing.artist,
    albumArtist: meta.albumArtist !== undefined
      ? normalizeArtistForWrite(meta.albumArtist).display
      : existing.albumArtist,
    album: mergeField(meta.album, existing.album),
    year: meta.year !== undefined ? (meta.year == null ? '' : String(meta.year)) : existing.year,
    genre: mergeField(meta.genre, existing.genre),
    comment: mergeField(meta.comment, existing.comment),
    lyric: mergeField(meta.lyric, existing.lyric),
  }

  const picBuf = decodePicInput ? decodePicInput(meta.pic) : null
  const clearPic = meta.clearPicture === true || meta.pic === ''

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-m4a-tag-'))
  const ext = path.extname(resolved) || '.m4a'
  const metaFile = path.join(tmpDir, 'ffmeta.txt')
  const outFile = path.join(tmpDir, `out${ext}`)
  let coverFile = ''
  let coverMime = ''

  try {
    fs.writeFileSync(metaFile, buildFfmetadataFile(merged), 'utf8')

    if (picBuf?.length) {
      coverMime = detectImageMime(picBuf)
      coverFile = path.join(tmpDir, `cover${coverExtFromMime(coverMime)}`)
      fs.writeFileSync(coverFile, picBuf)
      const argsWithCover = buildM4aFfmpegArgs({
        inputPath: commitTarget,
        metaFile,
        outFile,
        coverFile,
        coverMime,
      })
      try {
        await execFfmpeg(ffmpeg, argsWithCover)
      } catch (coverErr) {
        console.warn(`[M4A标签] 嵌入封面失败（${coverMime || 'unknown'}），先尝试保留原封面仅更新文字标签: ${coverErr?.message || coverErr}`)
        try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile) } catch {}
        const preserveArgs = buildM4aFfmpegArgs({
          inputPath: commitTarget,
          metaFile,
          outFile,
          clearPic: false,
        })
        try {
          await execFfmpeg(ffmpeg, preserveArgs)
        } catch (preserveErr) {
          console.warn(`[M4A标签] 保留原流写标签仍失败，降级仅保留音轨写文字标签: ${preserveErr?.message || preserveErr}`)
          try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile) } catch {}
          const textOnlyArgs = buildM4aFfmpegArgs({
            inputPath: commitTarget,
            metaFile,
            outFile,
            clearPic: true,
          })
          await execFfmpeg(ffmpeg, textOnlyArgs)
        }
      }
    } else {
      const args = buildM4aFfmpegArgs({
        inputPath: commitTarget,
        metaFile,
        outFile,
        clearPic,
      })
      await execFfmpeg(ffmpeg, args)
    }

    const st = fs.statSync(outFile)
    if (!st.size) throw new Error('写入结果为空，已取消替换以免损坏文件')

    const base = path.basename(commitTarget)
    const stagedSameDir = path.join(
      targetDir,
      `.${base}.lemon-m4a-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
    )
    const doRename = typeof renameSyncImpl === 'function' ? renameSyncImpl : fs.renameSync
    try {
      fs.copyFileSync(outFile, stagedSameDir)
      const commitBinding = typeof beforeCommit === 'function' ? beforeCommit() : null
      if (strictAtomic && commitBinding) {
        if (commitBinding.realParent && commitBinding.realParent !== targetDir) {
          throw Object.assign(new Error('M4A 目标目录在提交前已变更，已取消写入'), { code: 'FILE_CHANGED_TOCTOU' })
        }
        if (commitBinding.realTarget && commitBinding.realTarget !== commitTarget) {
          throw Object.assign(new Error('M4A 目标文件真实路径在提交前已变更，已取消写入'), { code: 'FILE_CHANGED_TOCTOU' })
        }
      }
      if (strictAtomic) {
        try {
          doRename(stagedSameDir, commitTarget)
        } catch (renameErr) {
          throw Object.assign(
            new Error(`受保护 M4A 写标原子替换失败（已禁止非原子回退）：${renameErr?.message || renameErr}`),
            { code: 'ATOMIC_REPLACE_FAILED', cause: renameErr, originalCode: renameErr?.code },
          )
        }
      } else {
        try {
          doRename(stagedSameDir, commitTarget)
        } catch {
          const bak = `${commitTarget}.lemon-m4a-bak`
          try { fs.copyFileSync(commitTarget, bak) } catch {}
          try {
            fs.copyFileSync(stagedSameDir, commitTarget)
            try { fs.unlinkSync(bak) } catch {}
          } catch (e) {
            try {
              if (fs.existsSync(bak)) fs.copyFileSync(bak, commitTarget)
            } catch {}
            throw e
          } finally {
            try { fs.unlinkSync(stagedSameDir) } catch {}
          }
        }
      }
    } catch (e) {
      try { fs.unlinkSync(stagedSameDir) } catch {}
      throw e
    }
  } finally {
    try {
      for (const name of fs.readdirSync(tmpDir)) {
        try { fs.unlinkSync(path.join(tmpDir, name)) } catch {}
      }
      fs.rmdirSync(tmpDir)
    } catch {}
  }
}
