<template>
  <div class="login-page">
    <div class="login-card card">
      <div class="login-brand">
        <img :src="APP_ICON_URL" alt="柠檬音乐" class="login-logo" />
        <h1>初始化创建管理员账户</h1>
        <p class="login-sub">请设置管理员账号与密码后再使用。账号仅支持字母和数字，密码支持字母、数字与常见符号。</p>
      </div>

      <form class="login-form" @submit.prevent="submit">
        <label class="field">
          <span>管理员账号</span>
          <input
            v-model="username"
            type="text"
            autocomplete="username"
            placeholder="字母和数字，至少 2 位"
            required
          />
        </label>
        <label class="field">
          <span>显示名称</span>
          <input v-model="displayName" type="text" autocomplete="name" placeholder="管理员" />
        </label>
        <label class="field">
          <span>密码</span>
          <input
            v-model="password"
            type="password"
            autocomplete="new-password"
            placeholder="字母、数字、符号，至少 6 位"
            required
          />
        </label>
        <label class="field">
          <span>确认密码</span>
          <input
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            placeholder="再次输入密码"
            required
          />
        </label>
        <p class="field-hint">两次密码须一致。创建完成后请使用新账号登录。</p>
        <p v-if="error" class="login-error">{{ error }}</p>
        <button class="btn-primary login-btn" type="submit" :disabled="loading">
          {{ loading ? '保存中…' : '保存并进入应用' }}
        </button>
      </form>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../api.js'
import { currentUser, patchLocalUser, logout } from '../utils/auth.js'
import { APP_ICON_URL } from '../utils/appIcon.js'
import { toRouterPath } from '../utils/appBase.js'

const route = useRoute()
const router = useRouter()

const username = ref(
  currentUser.value?.username && currentUser.value.username !== 'admin123'
    ? currentUser.value.username
    : '',
)
const displayName = ref(currentUser.value?.displayName || '管理员')
const password = ref('')
const confirmPassword = ref('')
const loading = ref(false)
const error = ref('')

function validateAdminForm() {
  const name = username.value.trim()
  if (name.length < 2) return '用户名至少 2 个字符'
  if (!/^[a-zA-Z0-9]+$/.test(name)) return '用户名仅支持字母和数字'
  if (name.toLowerCase() === 'admin123') return '请设置新用户名，不要使用默认账号'
  if (password.value.length < 6) return '密码至少 6 个字符'
  if (/\s/.test(password.value)) return '密码不能包含空格'
  if (!/^[A-Za-z0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]+$/.test(password.value)) {
    return '密码仅支持字母、数字和常见符号'
  }
  if (password.value === 'admin123') return '请设置新密码，不要继续使用默认密码'
  if (password.value !== confirmPassword.value) return '两次输入的密码不一致'
  return ''
}

async function submit() {
  error.value = validateAdminForm()
  if (error.value) return
  loading.value = true
  try {
    const res = await api.auth.completeDefaultAccount({
      username: username.value.trim(),
      displayName: displayName.value.trim() || username.value.trim(),
      password: password.value,
      confirmPassword: confirmPassword.value,
    })
    if (res.user) patchLocalUser(res.user)
    const redirect = String(route.query.redirect || '').trim()
    router.replace(toRouterPath(redirect))
  } catch (e) {
    error.value = e.message || '保存失败'
    if (String(e.message || '').includes('未登录')) {
      await logout()
      router.replace({ name: 'Login' })
    }
  } finally {
    loading.value = false
  }
}
</script>

<style scoped>
.login-page {
  width: 100%; flex: 1; min-height: 100vh; min-height: 100dvh;
  display: flex; align-items: center; justify-content: center; box-sizing: border-box;
  padding: max(24px, env(safe-area-inset-top)) max(20px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(20px, env(safe-area-inset-left));
  background: var(--bg-atmosphere, none), var(--bg);
}
.login-card { width: 100%; max-width: 420px; margin: 0 auto; padding: 32px 28px; box-shadow: var(--shadow); }
.login-brand { text-align: center; margin-bottom: 24px; }
.login-logo {
  width: 96px;
  height: 96px;
  margin-bottom: 16px;
  border-radius: 22px;
  object-fit: cover;
}
.login-brand h1 { margin: 0 0 8px; font-size: clamp(20px, 4.5vw, 24px); }
.login-sub { margin: 0 auto; max-width: 42ch; color: var(--text-secondary); font-size: 14px; line-height: 1.55; }
.login-form { display: flex; flex-direction: column; gap: 14px; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--text-secondary); }
.field input { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: var(--radius); border: 1px solid var(--border); background: var(--bg-input); color: var(--text); font-size: 15px; }
.field-hint { margin: -4px 0 0; font-size: 12px; line-height: 1.45; color: var(--text-muted); }
.login-error { margin: 0; color: var(--error); font-size: 13px; white-space: pre-line; }
.login-btn { width: 100%; min-height: 44px; font-size: 15px; }
@media (max-width: 768px) {
  .login-page { align-items: flex-start; padding-top: max(32px, env(safe-area-inset-top)); }
  .login-card { max-width: none; padding: 24px 20px; margin-top: clamp(0px, 6vh, 40px); }
  .field input { font-size: 16px; min-height: 48px; }
  .login-btn { min-height: 48px; }
}
</style>
