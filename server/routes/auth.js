import { Router } from 'express'
import multer from 'multer'
import {
  createSession,
  createUser,
  deleteSession,
  deleteUser,
  findUserByUsername,
  findUserByEmail,
  getSession,
  getUserCount,
  listUsers,
  migrateAuthData,
  toPublicUser,
  updateUserPassword,
  updateUserProfile,
  updateUserByAdmin,
  verifyPassword,
  setUserEmail,
  markEmailVerified,
  findUserById,
  deleteUserSessions,
  completeDefaultAdminCredentials,
  ensureDefaultAdmin,
  findPendingDefaultAdmin,
  hasPendingDefaultAdmin,
} from '../utils/auth.js'
import {
  applyAvatarPreset,
  deleteUserAvatar,
  listAvatarPresets,
  readUserAvatarById,
  saveUserAvatar,
} from '../utils/userAvatar.js'
import {
  getDownloadPathPolicy,
  setPathsAccessPolicy,
  normalizePathsAccessPolicy,
} from '../utils/filePaths.js'
import { recordClientApp, recordClientSurface, resolveLemonClientId } from '../utils/featureUsage.js'
import {
  getDownloadAllowed,
  setDownloadAllowed,
  isDownloadAllowedForUser,
} from '../utils/downloadPermission.js'
import {
  getGlobalActiveSourceIds,
  getUnionActiveSourceIds,
  getUserSourceAccessSummary,
  getUserSourcePolicy,
  normalizeSourcePolicy,
  setUserSourcePolicy,
} from '../utils/activeSources.js'
import {
  validateExistingSourceIds,
  syncSourceSandboxes,
} from '../utils/sourcePolicySync.js'
import { requireAdmin, requireAuth } from '../middleware/auth.js'
import { createAuthToken, consumeAuthToken, peekAuthToken } from '../utils/authTokens.js'
import { setAuthCookie, clearAuthCookie } from '../utils/authCookie.js'
import {
  isMailConfigured,
  sendVerificationEmail,
  sendPasswordResetEmail,
  testMailConnection,
  mailConfigToSettings,
  normalizeMailConfig,
} from '../utils/mail.js'
import { setGlobalSettings } from '../utils/userSettings.js'
import { writeSetupHint, writeLocalCredentials } from '../utils/setupHint.js'

function assertSetupPhase() {
  if (getUserCount() > 0) {
    const err = new Error('系统已初始化')
    err.status = 400
    throw err
  }
}

function applySetupMail(mail) {
  if (!mail?.host) return false
  const entries = mailConfigToSettings({ ...mail, enabled: mail.enabled !== false })
  if (!Object.keys(entries).length) return false
  setGlobalSettings(entries)
  return true
}

export const authRouter = Router()

const loginAttempts = new Map()
const forgotAttempts = new Map()
const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_ATTEMPTS = 8
const FORGOT_WINDOW_MS = 15 * 60_000
const FORGOT_MAX_ATTEMPTS = 5

const GENERIC_RESET_MSG = '若该账号已绑定并验证邮箱，重置链接已发送，请查收邮件（含垃圾箱）'

function getClientKey(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

function checkLoginRateLimit(req) {
  const key = getClientKey(req)
  const now = Date.now()
  const record = loginAttempts.get(key)
  if (!record || now - record.start > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { start: now, count: 0 })
    return true
  }
  if (record.count >= LOGIN_MAX_ATTEMPTS) return false
  return true
}

function pruneAttemptMap(map, windowMs, maxSize = 2000) {
  const now = Date.now()
  for (const [k, v] of map) {
    if (!v || now - v.start > windowMs) map.delete(k)
  }
  if (map.size <= maxSize) return
  const overflow = map.size - maxSize
  let i = 0
  for (const k of map.keys()) {
    map.delete(k)
    if (++i >= overflow) break
  }
}

function recordLoginAttempt(req, success) {
  const key = getClientKey(req)
  if (success) {
    loginAttempts.delete(key)
    return
  }
  const now = Date.now()
  const record = loginAttempts.get(key)
  if (!record || now - record.start > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { start: now, count: 1 })
  } else {
    record.count += 1
  }
  pruneAttemptMap(loginAttempts, LOGIN_WINDOW_MS)
}

function checkForgotRateLimit(req) {
  const key = getClientKey(req)
  const now = Date.now()
  const record = forgotAttempts.get(key)
  if (!record || now - record.start > FORGOT_WINDOW_MS) {
    forgotAttempts.set(key, { start: now, count: 0 })
    return true
  }
  return record.count < FORGOT_MAX_ATTEMPTS
}

function recordForgotAttempt(req) {
  const key = getClientKey(req)
  const now = Date.now()
  const record = forgotAttempts.get(key)
  if (!record || now - record.start > FORGOT_WINDOW_MS) {
    forgotAttempts.set(key, { start: now, count: 1 })
  } else {
    record.count += 1
  }
  pruneAttemptMap(forgotAttempts, FORGOT_WINDOW_MS)
}

async function trySendVerification(req, user) {
  if (!user?.email || !isMailConfigured()) return false
  const token = createAuthToken(user.id, 'email_verify')
  await sendVerificationEmail(req, user, token)
  return true
}

authRouter.get('/status', (_req, res) => {
  try {
    ensureDefaultAdmin()
  } catch (e) {
    console.warn('[auth] 初始化默认管理员失败:', e?.message || e)
  }
  res.json({
    setupRequired: getUserCount() === 0,
    defaultAdminPending: hasPendingDefaultAdmin(),
    authenticated: false,
  })
})

authRouter.post('/setup/test-mail', async (req, res) => {
  try {
    assertSetupPhase()
    const { mail, to } = req.body || {}
    const testTo = String(to || '').trim()
    if (!testTo) return res.status(400).json({ error: '请填写测试收件邮箱' })
    const cfg = normalizeMailConfig({ ...mail, enabled: true })
    await testMailConnection(testTo, cfg)
    res.json({ ok: true, message: '测试邮件已发送，请查收' })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message })
  }
})

authRouter.post('/setup', async (req, res) => {
  try {
    assertSetupPhase()
    const { username, password, displayName, email, mail, recoveryMode = 'mail' } = req.body || {}
    const useMailRecovery = recoveryMode !== 'local'
    const mailSaved = useMailRecovery ? applySetupMail(mail) : false

    const user = createUser({
      username: username || 'admin',
      password,
      displayName: displayName || username || '管理员',
      role: 'admin',
      email: useMailRecovery ? email : '',
    })
    migrateAuthData(user.id)

    let verificationSent = false
    if (useMailRecovery) {
      try {
        verificationSent = await trySendVerification(req, user)
      } catch (e) {
        console.warn('[邮件] 初始化验证邮件发送失败:', e.message)
      }
    }

    const configPath = req.app?.locals?.configPath
    const credentialsFile = !useMailRecovery
      ? writeLocalCredentials(configPath, {
        username: user.username,
        password,
        displayName: user.display_name || user.username,
      })
      : null
    const hintFile = writeSetupHint(configPath, {
      username: user.username,
      email: user.email || '',
      mailConfigured: isMailConfigured(),
      verificationSent,
      recoveryMode: useMailRecovery ? 'mail' : 'local',
      credentialsFile,
    })

    const hintParts = []
    if (credentialsFile) hintParts.push(`账号已保存至：${credentialsFile}`)
    if (hintFile) hintParts.push(`初始化说明已保存至：${hintFile}`)

    const session = createSession(user.id, true)
    setAuthCookie(res, session.token, session.ttl || Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000)))
    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: toPublicUser(user),
      verificationSent,
      mailConfigured: isMailConfigured(),
      mailSaved,
      recoveryMode: useMailRecovery ? 'mail' : 'local',
      credentialsFile,
      hintFile,
      hintMessage: hintParts.join('\n'),
    })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message })
  }
})

authRouter.post('/login', (req, res) => {
  try {
    if (!checkLoginRateLimit(req)) {
      return res.status(429).json({ error: '登录尝试过于频繁，请稍后再试' })
    }

    const { username, password, remember = true } = req.body || {}
    const user = findUserByUsername(username)
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordLoginAttempt(req, false)
      return res.status(401).json({ error: '用户名或密码错误' })
    }

    recordLoginAttempt(req, true)
    try {
      recordClientSurface(user.id, req.headers?.['user-agent'])
      recordClientApp(user.id, resolveLemonClientId(req))
    } catch {}
    const session = createSession(user.id, Boolean(remember))
    setAuthCookie(res, session.token, session.ttl || Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000)))
    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      remember: session.remember,
      user: toPublicUser(user),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

authRouter.post('/logout', requireAuth, (req, res) => {
  deleteSession(req.authToken)
  clearAuthCookie(res)
  res.json({ ok: true })
})

authRouter.get('/me', requireAuth, (req, res) => {
  // 返回 token，便于飞牛 WebView 清掉 localStorage 后从 Cookie 会话回填
  res.json({ user: req.user, token: req.authToken })
})

authRouter.patch('/profile', requireAuth, (req, res) => {
  try {
    const user = updateUserProfile(req.user.id, {
      displayName: req.body?.displayName,
      username: req.body?.username,
    })
    res.json({ ok: true, user: toPublicUser(user) })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
})

authRouter.get('/avatar-presets', requireAuth, (_req, res) => {
  res.json({ presets: listAvatarPresets() })
})

authRouter.get('/avatar/:userId', requireAuth, (req, res) => {
  const userId = String(req.params.userId || '').trim()
  const targetId = userId === 'me' ? req.user.id : userId
  const data = readUserAvatarById(targetId)
  if (!data?.buffer?.length) {
    return res.status(404).json({ error: '未设置头像' })
  }
  // Web 侧 URL 已带 ?v=updated_at；此处再禁长缓存，避免代理/浏览器粘住旧图
  res.set('Cache-Control', 'private, no-cache, must-revalidate')
  res.type(data.mime || 'image/jpeg')
  return res.send(data.buffer)
})

authRouter.post('/avatar', requireAuth, (req, res) => {
  avatarUpload.single('avatar')(req, res, (err) => {
    if (err) {
      const tooLarge = err?.code === 'LIMIT_FILE_SIZE'
      return res.status(400).json({ error: tooLarge ? '头像不能超过 2MB' : (err.message || '上传失败') })
    }
    try {
      const file = req.file
      if (!file?.buffer?.length) {
        return res.status(400).json({ error: '请选择图片' })
      }
      const user = saveUserAvatar(req.user.id, file.buffer)
      res.json({ ok: true, user: toPublicUser(user) })
    } catch (e) {
      res.status(400).json({ error: e.message || '上传失败' })
    }
  })
})

authRouter.post('/avatar/preset', requireAuth, (req, res) => {
  try {
    const user = applyAvatarPreset(req.user.id, req.body?.id || req.body?.presetId)
    res.json({ ok: true, user: toPublicUser(user) })
  } catch (e) {
    res.status(400).json({ error: e.message || '应用预设失败' })
  }
})

authRouter.delete('/avatar', requireAuth, (req, res) => {
  try {
    const user = deleteUserAvatar(req.user.id)
    res.json({ ok: true, user: toPublicUser(user) })
  } catch (e) {
    res.status(400).json({ error: e.message || '删除失败' })
  }
})

authRouter.post('/complete-default-account', requireAuth, (req, res) => {
  try {
    const user = completeDefaultAdminCredentials(req.user.id, {
      username: req.body?.username,
      password: req.body?.password,
      confirmPassword: req.body?.confirmPassword,
      displayName: req.body?.displayName,
    })
    res.json({ ok: true, user: toPublicUser(user) })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message })
  }
})

/**
 * 首次安装：无需先用默认账号登录，直接创建管理员用户名/密码并签发会话。
 * 仅在 must_change_password 待初始化时可用。
 */
authRouter.post('/bootstrap-admin', (req, res) => {
  try {
    ensureDefaultAdmin()
    const pending = findPendingDefaultAdmin()
    if (!pending) {
      return res.status(400).json({ error: '系统已完成管理员初始化，请直接登录' })
    }
    const user = completeDefaultAdminCredentials(pending.id, {
      username: req.body?.username,
      password: req.body?.password,
      confirmPassword: req.body?.confirmPassword,
      displayName: req.body?.displayName,
    })
    const remember = req.body?.remember !== false
    const session = createSession(user.id, remember)
    setAuthCookie(res, session.token, session.ttl || Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000)))
    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: toPublicUser(user),
    })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message })
  }
})

authRouter.post('/change-password', requireAuth, (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body || {}
    const user = findUserByUsername(req.user.username)
    if (!verifyPassword(oldPassword, user.password_hash)) {
      return res.status(400).json({ error: '原密码不正确' })
    }
    updateUserPassword(user.id, newPassword)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

function withUserAccessFlags(user) {
  if (!user) return user
  const publicUser = toPublicUser(user)
  const policy = getDownloadPathPolicy(publicUser.id)
  const allowDownload = isDownloadAllowedForUser(publicUser)
  const srcSummary = getUserSourceAccessSummary(publicUser.id)
  return {
    ...publicUser,
    downloadPathPolicy: policy,
    pathsAccessPolicy: policy,
    allowDownload,
    downloadAllowed: allowDownload,
    sourcePolicy: srcSummary.sourcePolicy,
    isFollowingDefault: srcSummary.isFollowingDefault,
    activeSourceCount: srcSummary.effectiveSourceCount,
    customSourceIds: srcSummary.customSourceIds,
    effectiveSourceIds: srcSummary.effectiveSourceIds,
  }
}

function parseAdminSourcePolicyUpdate(body = {}, targetRole = 'user') {
  const hasPolicyField = body.sourcePolicy != null
  const hasIdsField = body.sourceIds != null || body.customSourceIds != null
  if (!hasPolicyField && !hasIdsField) return null

  const rawPolicy = hasPolicyField ? body.sourcePolicy : 'custom'
  const policy = normalizeSourcePolicy(rawPolicy, null)
  if (!policy) {
    const err = new Error('无效的音源策略，仅支持 default / custom / disabled')
    err.status = 400
    err.code = 'INVALID_SOURCE_POLICY'
    throw err
  }
  if (targetRole === 'admin' && policy === 'disabled') {
    const err = new Error('管理员账号不可禁用在线音源')
    err.status = 400
    err.code = 'ADMIN_SOURCE_DISABLE_FORBIDDEN'
    throw err
  }
  let validIds = null
  if (policy === 'custom') {
    const rawIds = body.sourceIds != null ? body.sourceIds : body.customSourceIds
    validIds = rawIds != null ? validateExistingSourceIds(rawIds) : []
  }
  return { policy, validIds }
}

/** @deprecated 使用 withUserAccessFlags */
function withDownloadPathPolicy(user) {
  return withUserAccessFlags(user)
}

authRouter.get('/users', requireAuth, requireAdmin, (_req, res) => {
  const globalDefaultSourceIds = getGlobalActiveSourceIds()
  res.json({
    globalDefaultSourceIds,
    users: listUsers().map((u) => {
      const policy = getDownloadPathPolicy(u.id)
      const allowDownload = u.role === 'admin' ? true : getDownloadAllowed(u.id)
      const srcSummary = getUserSourceAccessSummary(u.id)
      return {
        ...u,
        downloadPathPolicy: policy,
        pathsAccessPolicy: policy,
        allowDownload,
        downloadAllowed: allowDownload,
        sourcePolicy: srcSummary.sourcePolicy,
        isFollowingDefault: srcSummary.isFollowingDefault,
        activeSourceCount: srcSummary.effectiveSourceCount,
        customSourceIds: srcSummary.customSourceIds,
        effectiveSourceIds: srcSummary.effectiveSourceIds,
      }
    }),
  })
})

authRouter.post('/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const {
      username, password, displayName, role, email,
      downloadPathPolicy, pathsAccessPolicy,
      allowDownload, downloadAllowed,
    } = req.body || {}
    const normalizedRole = role === 'admin' ? 'admin' : 'user'
    const sourcePolicyUpdate = parseAdminSourcePolicyUpdate(req.body || {}, normalizedRole)

    const user = createUser({
      username,
      password,
      displayName,
      role: normalizedRole,
      email: email || '',
    })
    const policy = normalizePathsAccessPolicy(pathsAccessPolicy || downloadPathPolicy)
    setPathsAccessPolicy(user.id, policy)
    if (user.role !== 'admin') {
      const allowed = allowDownload != null ? allowDownload : downloadAllowed
      setDownloadAllowed(user.id, allowed != null ? allowed : true)
    } else {
      setDownloadAllowed(user.id, true)
    }
    let loadErrors = []
    if (sourcePolicyUpdate) {
      const prevUnion = getUnionActiveSourceIds()
      setUserSourcePolicy(user.id, sourcePolicyUpdate.policy, sourcePolicyUpdate.validIds)
      const synced = await syncSourceSandboxes(prevUnion)
      loadErrors = synced.loadErrors
    }
    res.json({ ok: true, user: withUserAccessFlags(user), verificationSent: false, ...(loadErrors.length ? { loadErrors } : {}) })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

authRouter.delete('/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: '不能删除当前登录账号' })
    }
    const prevUnion = getUnionActiveSourceIds()
    deleteUser(req.params.id)
    await syncSourceSandboxes(prevUnion)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

authRouter.post('/users/:id/reset-password', requireAuth, requireAdmin, (req, res) => {
  try {
    const { password } = req.body || {}
    updateUserPassword(req.params.id, password)
    deleteUserSessions(req.params.id)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

authRouter.put('/users/:id/source-policy', requireAuth, requireAdmin, async (req, res) => {
  try {
    const target = findUserById(req.params.id)
    if (!target) return res.status(404).json({ error: '用户不存在' })
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const parsed = parseAdminSourcePolicyUpdate(body, target.role)
    if (!parsed) {
      return res.status(400).json({ error: '请提供有效的音源策略（default / custom / disabled）' })
    }
    const prevUnion = getUnionActiveSourceIds()
    setUserSourcePolicy(target.id, parsed.policy, parsed.validIds)
    const { loadErrors } = await syncSourceSandboxes(prevUnion)
    res.json({ ok: true, user: withUserAccessFlags(target), loadErrors })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

authRouter.patch('/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const existing = findUserById(req.params.id)
    if (!existing) return res.status(404).json({ error: '用户不存在' })
    const nextRole = req.body?.role === 'admin'
      ? 'admin'
      : (req.body?.role === 'user' ? 'user' : existing.role)
    const sourcePolicyUpdate = parseAdminSourcePolicyUpdate(req.body || {}, nextRole)

    const prevUnion = getUnionActiveSourceIds()
    const prevPolicy = getUserSourcePolicy(existing.id)

    const user = updateUserByAdmin(req.params.id, {
      displayName: req.body?.displayName,
      email: req.body?.email,
      role: req.body?.role,
    })
    if (req.body?.downloadPathPolicy != null || req.body?.pathsAccessPolicy != null) {
      setPathsAccessPolicy(user.id, req.body.pathsAccessPolicy || req.body.downloadPathPolicy)
    }
    if (req.body?.allowDownload != null || req.body?.downloadAllowed != null) {
      const allowed = req.body.allowDownload != null ? req.body.allowDownload : req.body.downloadAllowed
      setDownloadAllowed(user.id, user.role === 'admin' ? true : allowed)
    } else if (user.role === 'admin') {
      setDownloadAllowed(user.id, true)
    }

    let loadErrors = []
    if (sourcePolicyUpdate) {
      setUserSourcePolicy(user.id, sourcePolicyUpdate.policy, sourcePolicyUpdate.validIds)
      const synced = await syncSourceSandboxes(prevUnion)
      loadErrors = synced.loadErrors
    } else if (user.role === 'admin' && prevPolicy === 'disabled') {
      const synced = await syncSourceSandboxes(prevUnion)
      loadErrors = synced.loadErrors
    }

    res.json({ ok: true, user: withUserAccessFlags(user), ...(loadErrors.length ? { loadErrors } : {}) })
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
})

/** 忘记密码：通过已验证邮箱发送重置链接 */
authRouter.post('/forgot-password', async (req, res) => {
  try {
    if (!checkForgotRateLimit(req)) {
      return res.status(429).json({ error: '请求过于频繁，请稍后再试' })
    }
    recordForgotAttempt(req)

    if (!isMailConfigured()) {
      return res.status(400).json({
        error: '邮件服务未配置，请联系管理员或使用 NAS 命令行重置密码',
        code: 'MAIL_NOT_CONFIGURED',
      })
    }

    const account = String(req.body?.account || req.body?.email || req.body?.username || '').trim()
    if (!account) {
      return res.status(400).json({ error: '请输入用户名或邮箱' })
    }

    const user = findUserByEmail(account) || findUserByUsername(account)
    if (user?.email && user.email_verified) {
      const token = createAuthToken(user.id, 'password_reset')
      await sendPasswordResetEmail(req, user, token)
    }

    res.json({ ok: true, message: GENERIC_RESET_MSG })
  } catch (e) {
    console.error('[邮件] 找回密码失败:', e.message)
    res.json({ ok: true, message: GENERIC_RESET_MSG })
  }
})

/** 通过邮件令牌重置密码 */
authRouter.post('/reset-password', (req, res) => {
  try {
    const { token, password } = req.body || {}
    // 先校验密码，避免错误输入直接烧掉邮件令牌
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: '密码至少 6 个字符' })
    }
    if (!peekAuthToken(token, 'password_reset')) {
      return res.status(400).json({ error: '链接无效或已过期，请重新申请' })
    }
    const consumed = consumeAuthToken(token, 'password_reset')
    if (!consumed) return res.status(400).json({ error: '链接无效或已过期，请重新申请' })
    updateUserPassword(consumed.userId, password)
    deleteUserSessions(consumed.userId)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 验证邮箱 */
authRouter.post('/verify-email', (req, res) => {
  try {
    const token = req.body?.token || req.query?.token
    const consumed = consumeAuthToken(token, 'email_verify')
    if (!consumed) return res.status(400).json({ error: '验证链接无效或已过期' })
    markEmailVerified(consumed.userId)
    res.json({ ok: true, user: toPublicUser(findUserById(consumed.userId)) })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 登录用户重新发送验证邮件 */
authRouter.post('/resend-verification', requireAuth, async (req, res) => {
  try {
    if (!isMailConfigured()) {
      return res.status(400).json({ error: '邮件服务未配置，请管理员在设置中配置 SMTP' })
    }
    const user = findUserById(req.user.id)
    if (!user?.email) return res.status(400).json({ error: '请先绑定邮箱' })
    if (user.email_verified) return res.json({ ok: true, message: '邮箱已验证' })
    await trySendVerification(req, user)
    res.json({ ok: true, message: '验证邮件已发送' })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 登录用户绑定/修改邮箱 */
authRouter.post('/bind-email', requireAuth, async (req, res) => {
  try {
    const { email } = req.body || {}
    const user = setUserEmail(req.user.id, email)
    let verificationSent = false
    if (isMailConfigured()) {
      verificationSent = await trySendVerification(req, user)
    }
    res.json({
      ok: true,
      user: toPublicUser(user),
      verificationSent,
      message: verificationSent ? '验证邮件已发送' : '邮箱已保存，请管理员配置 SMTP 后发送验证邮件',
    })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

/** 测试 SMTP（管理员） */
authRouter.post('/mail/test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const to = String(req.body?.to || '').trim()
    if (!to) return res.status(400).json({ error: '请填写收件邮箱' })
    await testMailConnection(to)
    res.json({ ok: true, message: '测试邮件已发送' })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

export function validateWsToken(token) {
  return getSession(token)
}
