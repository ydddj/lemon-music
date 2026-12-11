<template>
  <div class="login-page">
    <div class="login-card card">
      <div class="login-brand">
        <img :src="APP_ICON_URL" alt="柠檬音乐" class="login-logo" />
        <h1>{{ defaultAdminPending ? '初始化创建管理员账户' : '登录柠檬音乐' }}</h1>
        <p class="login-sub">{{ defaultHint }}</p>
      </div>

      <!-- 首次安装：直接创建管理员，不再引导默认账号登录 -->
      <form v-if="defaultAdminPending" class="login-form" @submit.prevent="submitBootstrap">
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
          <input v-model="displayName" type="text" autocomplete="name" placeholder="管理员（可选）" />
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
        <label class="remember">
          <input v-model="remember" type="checkbox" />
          <span>保持登录（30 天）</span>
        </label>
        <p class="field-hint">账号仅支持字母和数字；密码支持字母、数字与常见符号。两次密码须一致。</p>
        <p v-if="error" class="login-error">{{ error }}</p>
        <button class="btn-primary login-btn" type="submit" :disabled="loading">
          {{ loading ? '创建中…' : '创建并进入' }}
        </button>
      </form>

      <form v-else class="login-form" @submit.prevent="submitLogin">
        <label class="field">
          <span>用户名</span>
          <input v-model="username" type="text" autocomplete="username" placeholder="用户名" required />
        </label>
        <label class="field">
          <span class="field-label-row">
          <span>密码</span>
            <button type="button" class="forgot-link" @click="showForgot = true">忘记密码？</button>
          </span>
          <input v-model="password" type="password" autocomplete="current-password" placeholder="请输入密码" required />
        </label>
        <label class="remember">
          <input v-model="remember" type="checkbox" />
          <span>保持登录（30 天）</span>
        </label>
        <p class="field-hint remember-hint">勾选后会写入浏览器 Cookie，飞牛手机端关闭应用后再打开也可保持登录。</p>
        <p v-if="error" class="login-error">{{ error }}</p>
        <button class="btn-primary login-btn" type="submit" :disabled="loading">
          {{ loading ? '登录中…' : '登录' }}
        </button>
      </form>
            </div>

    <div v-if="showForgot" class="modal-overlay" @click.self="showForgot = false">
      <div class="modal-card" role="dialog" aria-labelledby="forgot-title" aria-modal="true">
        <div class="modal-head">
          <h2 id="forgot-title">忘记密码怎么办</h2>
          <button type="button" class="modal-close" aria-label="关闭" @click="showForgot = false">×</button>
        </div>
        <div class="modal-body">
          <p class="lead">
            忘记密码时，要在 <b>NAS 的命令行</b>里执行一条命令，<b>只改登录密码</b>。
            不会清空歌单、收藏、下载任务或音乐文件。文件管理器里点来点去<b>无法</b>改这个密码。
          </p>

          <section class="step">
            <h3>先分清两套账号</h3>
            <ul>
              <li><b>飞牛系统账号</b>：登录飞牛网页 / SSH 用的，一般是装 NAS 时设的管理员。</li>
              <li><b>柠檬音乐账号</b>：登录本页用的（首次安装时你自己创建的管理员账号）。</li>
            </ul>
            <p>下面命令里的「用户名 / 新密码」指的是<b>柠檬音乐账号</b>；SSH 登录用的是<b>飞牛系统账号</b>。</p>
          </section>

          <section class="step">
            <h3>方式一：在飞牛网页里操作（推荐，不用装软件）</h3>
            <ol>
              <li>用<b>电脑浏览器</b>打开飞牛系统（手机 App 里通常没有完整终端）。</li>
              <li>打开 <b>控制面板 → 终端</b>（有的版本叫「SSH」或「终端服务」）。若 SSH 是关的，先打开「允许 SSH」，保存。</li>
              <li>再打开飞牛的 <b>「终端」</b>应用（或控制面板里的网页终端），用<b>飞牛系统账号</b>登录。看到类似 <code>#</code> 或 <code>$</code> 的提示符即可。</li>
              <li>飞牛终端里<b>不要</b>输入 <code>npm ...</code>（系统没有 npm，会报 <code>command not found</code>）。整行复制下面这条即可：</li>
            </ol>
            <pre class="cmd">PATH=/var/apps/nodejs_v22/target/bin:$PATH CONFIG_PATH=/vol1/@appdata/lemon-music/config node /var/apps/lemon-music/target/scripts/reset-password.js --list</pre>
            <p>记住列表里的用户名，再执行重置（把 <code>用户名</code> 和 <code>新密码</code> 换成你的；新密码建议字母+数字，不要空格、不要中文）：</p>
            <pre class="cmd">PATH=/var/apps/nodejs_v22/target/bin:$PATH CONFIG_PATH=/vol1/@appdata/lemon-music/config node /var/apps/lemon-music/target/scripts/reset-password.js 用户名 新密码</pre>
            <p>示例：账号是 <code>admin</code>、新密码是 <code>MyPass123</code>，最后两段写成 <code>admin MyPass123</code>。</p>
          </section>

          <section class="step">
            <h3>方式二：电脑外部终端连到 NAS</h3>
            <p>适合已经开了 SSH、习惯用电脑连 NAS 的情况。工具任选其一：</p>
            <ul>
              <li><b>Windows 11</b>：开始菜单搜「终端」或「PowerShell」（也可用 PuTTY）。</li>
              <li><b>Windows 10</b>：开始菜单搜「cmd」或「PowerShell」。</li>
              <li><b>Mac</b>：启动台 → 其他 → 终端。</li>
              <li><b>Linux</b>：系统自带终端。</li>
            </ul>
            <p>先连上 NAS（把 IP 和飞牛用户名换成你的，例如 <code>192.168.1.8</code>）：</p>
            <pre class="cmd">ssh 飞牛用户名@NAS的IP地址</pre>
            <p>提示输入密码时，输入<b>飞牛系统密码</b>（输入时屏幕往往不显示圆点，直接打完回车即可）。连上后再粘贴上面的 <code>--list</code> / 重置命令。</p>
          </section>

          <section class="step">
            <h3>命令失败时看这里</h3>
            <ul>
              <li>提示 <code>npm: command not found</code>：这是正常的。飞牛请用上面那条以 <code>PATH=/var/apps/nodejs_v22</code> 开头的命令，不要用 <code>npm</code>。</li>
              <li>提示找不到 <code>node</code>：到飞牛<b>应用中心</b>安装 <b>Node.js v22</b>，并确认柠檬音乐依赖了它，然后重试。</li>
              <li>提示找不到配置、或显示「没有任何用户」：配置在 <code>@appdata</code>，不是 <code>@appconf</code>。也可能不在 vol1。把命令里的路径改成实际卷，例如 <code>/vol2/@appdata/lemon-music/config</code>。也可执行 <code>find /vol1 /vol2 -name "lx-music.db"</code> 查找。</li>
              <li>提示没有权限：用飞牛<b>管理员</b>账号登录终端，不要用普通用户。</li>
            </ul>
          </section>

          <section class="step">
            <h3>Docker / 自己跑源码</h3>
            <p>Docker：</p>
            <pre class="cmd">docker compose exec lemon-music node scripts/reset-password.js --list
docker compose exec lemon-music node scripts/reset-password.js 用户名 新密码</pre>
            <p>电脑源码目录（<b>飞牛不要用 npm</b>）：</p>
            <pre class="cmd">npm run auth:reset-password -- --list
npm run auth:reset-password -- 用户名 新密码</pre>
          </section>

          <section class="step">
            <h3>重置成功后</h3>
            <ol>
              <li>回到本登录页，用柠檬音乐「用户名 + 新密码」登录。</li>
              <li>若还是登不进去，用浏览器无痕窗口，或清除本站 Cookie / 站点数据后再试。</li>
              <li>登录后可在「设置 → 账号管理」再改密码；管理员也可在那里给别人重置（那就不用命令行了）。</li>
            </ol>
          </section>

          <section class="step warn">
            <h3>请不要这样做</h3>
            <ul>
              <li>不要为了找回密码去清空用户数据、删配置目录，或卸载时勾选抹掉数据——歌单和设置会一起没。</li>
              <li>命令只在你自己的 NAS / 电脑上执行；不要把新密码发给陌生人。</li>
            </ul>
          </section>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn-primary" @click="showForgot = false">知道了</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { login, setAuthSession } from '../utils/auth.js'
import { api } from '../api.js'
import { APP_ICON_URL } from '../utils/appIcon.js'

const route = useRoute()
const router = useRouter()

const username = ref('')
const displayName = ref('管理员')
const password = ref('')
const confirmPassword = ref('')
const remember = ref(true)
const loading = ref(false)
const error = ref('')
const defaultAdminPending = ref(false)
const showForgot = ref(false)

const defaultHint = computed(() => (
  defaultAdminPending.value
    ? '首次安装请创建管理员账号与密码，创建完成后即可进入应用。'
    : '请输入用户名和密码。'
))

function validateAdminForm() {
  const name = username.value.trim()
  if (name.length < 2) return '用户名至少 2 个字符'
  if (!/^[a-zA-Z0-9]+$/.test(name)) return '用户名仅支持字母和数字'
  if (password.value.length < 6) return '密码至少 6 个字符'
  if (/\s/.test(password.value)) return '密码不能包含空格'
  if (!/^[A-Za-z0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]+$/.test(password.value)) {
    return '密码仅支持字母、数字和常见符号'
  }
  if (password.value !== confirmPassword.value) return '两次输入的密码不一致'
  return ''
}

onMounted(async () => {
  try {
    const data = await api.auth.status()
    defaultAdminPending.value = Boolean(data?.defaultAdminPending)
  } catch {}
})

async function submitBootstrap() {
  error.value = validateAdminForm()
  if (error.value) return
  loading.value = true
  try {
    const res = await api.auth.bootstrapAdmin({
      username: username.value.trim(),
      displayName: displayName.value.trim() || username.value.trim(),
      password: password.value,
      confirmPassword: confirmPassword.value,
      remember: remember.value,
    })
    if (res?.token) setAuthSession(res.token, res.user)
    const redirect = String(route.query.redirect || '').trim()
    router.replace(redirect && redirect.startsWith('/') ? redirect : '/library')
  } catch (e) {
    error.value = e.message || '创建失败'
  } finally {
    loading.value = false
  }
}

async function submitLogin() {
  error.value = ''
  loading.value = true
  try {
    const data = await login(username.value, password.value, remember.value)
    const redirect = String(route.query.redirect || '').trim()
    if (data?.user?.mustChangePassword) {
      router.replace({ name: 'ChangeDefaultAccount', query: redirect ? { redirect } : {} })
      return
    }
    router.replace(redirect && redirect.startsWith('/') ? redirect : '/library')
  } catch (e) {
    error.value = e.message || '登录失败'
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
.login-sub { margin: 0 auto; max-width: 40ch; color: var(--text-secondary); font-size: 14px; line-height: 1.55; }
.login-form { display: flex; flex-direction: column; gap: 14px; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--text-secondary); }
.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.field input { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: var(--radius); border: 1px solid var(--border); background: var(--bg-input); color: var(--text); font-size: 15px; }
.field-hint { margin: -4px 0 0; font-size: 12px; line-height: 1.45; color: var(--text-muted); }
.remember-hint { margin-top: 2px; }
.remember { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-secondary); }
.login-error { margin: 0; color: var(--error); font-size: 13px; white-space: pre-line; }
.login-btn { width: 100%; min-height: 44px; font-size: 15px; }
.forgot-link {
  margin: 0;
  padding: 0;
  border: none;
  background: none;
  color: var(--accent, #b35a35);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
}
.forgot-link:hover { text-decoration: underline; }
.modal-overlay {
  position: fixed; inset: 0; z-index: 1000;
  background: rgba(0, 0, 0, 0.45);
  display: flex; align-items: center; justify-content: center;
  padding: 20px;
  box-sizing: border-box;
}
.modal-card {
  width: min(560px, 100%);
  max-height: min(86vh, 860px);
  overflow: auto;
  background: var(--bg-elevated, var(--bg));
  border-radius: 14px;
  box-shadow: var(--shadow);
  border: 1px solid var(--border);
}
.modal-head {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 16px 18px 8px;
  position: sticky; top: 0; background: inherit; z-index: 1;
}
.modal-head h2 { margin: 0; font-size: 18px; }
.modal-close {
  border: none; background: transparent; color: var(--text-muted);
  font-size: 24px; line-height: 1; cursor: pointer; padding: 4px 8px;
}
.modal-body { padding: 4px 18px 12px; font-size: 14px; line-height: 1.55; color: var(--text-secondary); }
.modal-body .lead { margin: 0 0 12px; color: var(--text); }
.modal-body .step { margin: 0 0 16px; }
.modal-body h3 { margin: 0 0 8px; font-size: 15px; color: var(--text); }
.modal-body ul, .modal-body ol { margin: 0 0 8px; padding-left: 1.25em; }
.modal-body .cmd {
  display: block; margin: 8px 0; padding: 10px 12px;
  background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px;
  font-size: 12px; line-height: 1.45; overflow-x: auto; white-space: pre-wrap; word-break: break-all;
}
.modal-body .warn h3 { color: var(--error); }
.modal-foot { padding: 8px 18px 16px; display: flex; justify-content: flex-end; }
@media (max-width: 768px) {
  .login-page { align-items: flex-start; padding-top: max(32px, env(safe-area-inset-top)); }
  .login-card { max-width: none; padding: 24px 20px; margin-top: clamp(0px, 6vh, 40px); }
  .field input { font-size: 16px; min-height: 48px; }
  .login-btn { min-height: 48px; }
}
</style>
