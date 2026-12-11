<template>
  <div class="app-auth-fallback">
    <h2>无法打开系统选目录</h2>
    <p>
      当前地址落在柠檬音乐页面内，飞牛系统选文件夹窗口没有被正确打开。
    </p>
    <ul>
      <li>请关闭本页，回到设置点击 <b>手动输入</b>，填写 NAS 绝对路径</li>
      <li>或从 <b>飞牛桌面 / 应用中心</b> 打开柠檬音乐后再选文件夹</li>
      <li>避免只用应用端口（如 <code>:7983</code>）访问时点「选择文件夹」</li>
    </ul>
    <button type="button" class="btn-primary" @click="closeOrBack">关闭</button>
  </div>
</template>

<script setup>
import { onMounted } from 'vue'

const AUTH_MSG = 'lemon-music:auth-result'

function notifyOpenerCancel() {
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({
        type: AUTH_MSG,
        result: { status: 'cancel' },
      }, window.location.origin)
    }
  } catch {}
}

function closeOrBack() {
  notifyOpenerCancel()
  try {
    window.close()
  } catch {}
  // 弹窗关不掉时退回设置
  if (!window.closed) {
    const base = String(import.meta.env.BASE_URL || '/').replace(/\/+$/, '')
    window.location.href = `${base}/settings`
  }
}

onMounted(() => {
  // 若被挂到 /app/lemon-music/app-auth/…，先尝试跳到网关根路径 /app-auth/…
  const path = window.location.pathname || ''
  const m = path.match(/^\/app\/[^/]+(\/app-auth\/.*)$/)
  if (m) {
    const target = `${window.location.origin}${m[1]}${window.location.search || ''}`
    // 直连应用端口时根路径仍是本应用 SPA，跳转也没用；仅非 7983 时尝试
    const port = String(window.location.port || '')
    if (port !== '7983') {
      window.location.replace(target)
      return
    }
  }
  notifyOpenerCancel()
})
</script>

<style scoped>
.app-auth-fallback {
  max-width: 520px;
  margin: 12vh auto;
  padding: 1.5rem 1.25rem;
  color: var(--text, #e8e4dc);
  line-height: 1.6;
}
.app-auth-fallback h2 {
  margin: 0 0 0.75rem;
  font-size: 1.25rem;
}
.app-auth-fallback p,
.app-auth-fallback li {
  color: var(--text-muted, #a39e94);
  font-size: 14px;
}
.app-auth-fallback ul {
  padding-left: 1.2rem;
  margin: 1rem 0 1.5rem;
}
.app-auth-fallback code {
  font-size: 0.9em;
}
.btn-primary {
  border: 0;
  border-radius: 8px;
  padding: 0.55rem 1rem;
  background: #e8913a;
  color: #1a1410;
  font-weight: 600;
  cursor: pointer;
}
</style>
