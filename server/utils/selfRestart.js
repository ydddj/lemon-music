/**
 * 飞牛原生：保存需重启才生效的配置后，后台自行 stop/start。
 * 用 detached bash 延时调用 cmd/main start（内部会先停再启），以便 HTTP 响应先返回。
 */
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'

function resolveCmdMain() {
  const pkgVar = String(process.env.PKGVAR_PATH || process.env.TRIM_PKGVAR || '').trim()
  const candidates = []
  if (pkgVar) candidates.push(path.join(pkgVar, '..', 'cmd', 'main'))
  const appDest = String(process.env.TRIM_APPDEST || process.env.APP_ROOT || '').trim()
  if (appDest) candidates.push(path.join(appDest, 'cmd', 'main'))
  // 常见飞牛布局兜底
  candidates.push('/var/apps/lemon-music/cmd/main')
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p
    } catch {}
  }
  return ''
}

function resolveAppLog(cmdMain) {
  const pkgVar = String(process.env.PKGVAR_PATH || process.env.TRIM_PKGVAR || '').trim()
  if (pkgVar) return path.join(pkgVar, 'log', 'app.log')
  if (cmdMain) return path.join(path.dirname(cmdMain), '..', 'var', 'log', 'app.log')
  return '/tmp/lemon-music-restart.log'
}

/**
 * @param {{ delayMs?: number, reason?: string }} [opts]
 * @returns {{ ok: boolean, reason?: string, delayMs?: number, cmdMain?: string }}
 */
export function scheduleNativeServiceRestart(opts = {}) {
  if (String(process.env.LEMON_NATIVE || '') !== '1') {
    return { ok: false, reason: 'not-native' }
  }
  const cmdMain = resolveCmdMain()
  if (!cmdMain) return { ok: false, reason: 'cmd-main-missing' }

  const delayMs = Math.max(300, Math.min(10000, Number(opts.delayMs) || 900))
  const delaySec = (delayMs / 1000).toFixed(1)
  const logFile = resolveAppLog(cmdMain)
  const reason = String(opts.reason || 'settings').replace(/[^a-zA-Z0-9._:-]/g, '_')

  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
  } catch {}

  // main start 会先 stop_service 再拉起，并 rewrite_app_env（读 listen-host 偏好）
  const script = [
    `echo "[$(date '+%Y-%m-%d %H:%M:%S')] self-restart scheduled reason=${reason}" >> "${logFile}" 2>/dev/null || true`,
    `sleep ${delaySec}`,
    `echo "[$(date '+%Y-%m-%d %H:%M:%S')] self-restart run ${cmdMain} restart" >> "${logFile}" 2>/dev/null || true`,
    `"${cmdMain}" restart >> "${logFile}" 2>&1`,
    `echo "[$(date '+%Y-%m-%d %H:%M:%S')] self-restart finished exit=$?" >> "${logFile}" 2>/dev/null || true`,
  ].join('; ')

  const pkgVar = String(process.env.PKGVAR_PATH || process.env.TRIM_PKGVAR || '').trim()
  const pkgEtc = String(process.env.PKGETC_PATH || process.env.TRIM_PKGETC || '').trim()
  const appDest = String(process.env.TRIM_APPDEST || '').trim()
  const childEnv = {
    ...process.env,
    TRIM_PKGVAR: process.env.TRIM_PKGVAR || pkgVar,
    TRIM_PKGETC: process.env.TRIM_PKGETC || pkgEtc,
    TRIM_APPDEST: process.env.TRIM_APPDEST || appDest,
    PKGVAR_PATH: process.env.PKGVAR_PATH || pkgVar,
    PKGETC_PATH: process.env.PKGETC_PATH || pkgEtc,
  }

  try {
    const child = spawn('/bin/bash', ['-lc', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv,
    })
    child.unref()
    return { ok: true, delayMs, cmdMain, reason }
  } catch (e) {
    return { ok: false, reason: e?.message || 'spawn-failed' }
  }
}
