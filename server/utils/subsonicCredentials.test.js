import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDB } from '../db.js'
import { createUser } from './auth.js'
import {
  createSubsonicCredential,
  deleteSubsonicCredential,
  findUserIdByGuestApiKey,
  listEnabledGuestPasswords,
  listSubsonicCredentials,
  updateSubsonicCredential,
} from './subsonicCredentials.js'
import {
  authenticateSubsonic,
  setSubsonicAppPassword,
  ensureSubsonicApiKey,
} from './subsonicAuth.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lemon-subsonic-cred-'))
const configDir = path.join(tmpRoot, 'config')
let user = null

test.before(() => {
  initDB(configDir)
  user = createUser({
    username: 'cred_tester',
    password: 'loginpass1',
    displayName: '凭证测试',
    role: 'user',
  })
})

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
})

test('create apiKey + password guest credentials', () => {
  const api = createSubsonicCredential(user.id, { name: '朋友 A', type: 'apiKey' })
  assert.equal(api.type, 'apiKey')
  assert.ok(api.secret.length >= 32)
  assert.equal(api.enabled, true)

  const pwd = createSubsonicCredential(user.id, {
    name: '朋友 B',
    type: 'password',
    secret: 'guest-pass-1',
  })
  assert.equal(pwd.type, 'password')
  assert.equal(pwd.secret, 'guest-pass-1')

  const list = listSubsonicCredentials(user.id)
  assert.equal(list.length, 2)
  assert.ok(list.some((x) => x.id === api.id))
  assert.ok(list.some((x) => x.id === pwd.id))
})

test('reject short password / empty name', () => {
  assert.throws(
    () => createSubsonicCredential(user.id, { name: '短', type: 'password', secret: '123' }),
    /至少 4/,
  )
  assert.throws(
    () => createSubsonicCredential(user.id, { name: '  ', type: 'apiKey' }),
    /备注/,
  )
})

test('guest apiKey auth + disable stops auth', () => {
  const api = createSubsonicCredential(user.id, { name: '访客 Key', type: 'apiKey' })
  assert.equal(findUserIdByGuestApiKey(api.secret), user.id)

  const ok = authenticateSubsonic({ apiKey: api.secret })
  assert.equal(ok.ok, true)
  assert.equal(ok.user.username, 'cred_tester')

  updateSubsonicCredential(user.id, api.id, { enabled: false })
  assert.equal(findUserIdByGuestApiKey(api.secret), null)
  const denied = authenticateSubsonic({ apiKey: api.secret })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 44)
})

test('guest password works for p and token; disable stops it', () => {
  setSubsonicAppPassword(user.id, 'primary-app-pass')
  const guest = createSubsonicCredential(user.id, {
    name: '访客密码',
    type: 'password',
    secret: 'friend-pass-99',
  })
  assert.deepEqual(listEnabledGuestPasswords(user.id).includes('friend-pass-99'), true)

  const byP = authenticateSubsonic({ u: 'cred_tester', p: 'friend-pass-99' })
  assert.equal(byP.ok, true)

  const salt = 'xyzsalt'
  const token = createHash('md5').update(`friend-pass-99${salt}`, 'utf8').digest('hex')
  const byToken = authenticateSubsonic({ u: 'cred_tester', t: token, s: salt })
  assert.equal(byToken.ok, true)

  // 主连接密码仍可用
  const primary = authenticateSubsonic({ u: 'cred_tester', p: 'primary-app-pass' })
  assert.equal(primary.ok, true)

  updateSubsonicCredential(user.id, guest.id, { enabled: false })
  const denied = authenticateSubsonic({ u: 'cred_tester', p: 'friend-pass-99' })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 40)
})

test('multiple guest passwords all work at once; empty secret auto-generates', () => {
  const a = createSubsonicCredential(user.id, {
    name: '朋友 A 密码',
    type: 'password',
    secret: 'multi-pass-a',
  })
  const b = createSubsonicCredential(user.id, {
    name: '朋友 B 密码',
    type: 'password',
    secret: 'multi-pass-b',
  })
  const auto = createSubsonicCredential(user.id, {
    name: '自动密码',
    type: 'password',
  })
  assert.ok(auto.secret.length >= 8)
  assert.equal(authenticateSubsonic({ u: 'cred_tester', p: a.secret }).ok, true)
  assert.equal(authenticateSubsonic({ u: 'cred_tester', p: b.secret }).ok, true)
  assert.equal(authenticateSubsonic({ u: 'cred_tester', p: auto.secret }).ok, true)
  const salt = 'msalt'
  const tokenB = createHash('md5').update(`${b.secret}${salt}`, 'utf8').digest('hex')
  assert.equal(authenticateSubsonic({ u: 'cred_tester', t: tokenB, s: salt }).ok, true)
})

test('primary apiKey still works alongside guests', () => {
  const primaryKey = ensureSubsonicApiKey(user.id)
  const ok = authenticateSubsonic({ apiKey: primaryKey })
  assert.equal(ok.ok, true)
  assert.equal(ok.user.id, user.id)
})

test('apiKey with companion u is accepted; p/t/s still conflict', () => {
  const primaryKey = ensureSubsonicApiKey(user.id)
  const withUser = authenticateSubsonic({ apiKey: primaryKey, u: 'cred_tester' })
  assert.equal(withUser.ok, true)
  assert.equal(withUser.user.username, 'cred_tester')

  const emptyUser = authenticateSubsonic({ apiKey: primaryKey, u: '' })
  assert.equal(emptyUser.ok, true)

  const withPass = authenticateSubsonic({ apiKey: primaryKey, u: 'cred_tester', p: 'x' })
  assert.equal(withPass.ok, false)
  assert.equal(withPass.code, 43)

  const withToken = authenticateSubsonic({ apiKey: primaryKey, t: 'abc', s: 'salt' })
  assert.equal(withToken.ok, false)
  assert.equal(withToken.code, 43)
})

test('apiKey accepted as password for matching username', () => {
  const primaryKey = ensureSubsonicApiKey(user.id)
  const ok = authenticateSubsonic({ u: 'cred_tester', p: primaryKey })
  assert.equal(ok.ok, true)
  assert.equal(ok.user.id, user.id)

  const other = authenticateSubsonic({ u: 'cred_tester', p: 'not-a-real-api-key-value' })
  assert.equal(other.ok, false)
  assert.equal(other.code, 40)
})

test('delete guest credential', () => {
  const item = createSubsonicCredential(user.id, { name: '待删', type: 'apiKey' })
  deleteSubsonicCredential(user.id, item.id)
  assert.equal(listSubsonicCredentials(user.id).some((x) => x.id === item.id), false)
  assert.equal(findUserIdByGuestApiKey(item.secret), null)
  assert.throws(() => deleteSubsonicCredential(user.id, item.id), /不存在/)
})
