<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { fetchAuthMe, loginAdmin, logoutAdmin } from './lib/api';
import DispatchConsole from './views/DispatchConsole.vue';

const checking = ref(true);
const authEnabled = ref(false);
const authenticated = ref(false);
const username = ref<string | null>(null);

const loginUser = ref('admin');
const loginPass = ref('');
const loginError = ref('');
const loggingIn = ref(false);

async function checkAuth(): Promise<void> {
  checking.value = true;
  try {
    const res = await fetchAuthMe();
    authEnabled.value = res.authEnabled;
    authenticated.value = res.authenticated;
    username.value = res.username;
  } catch {
    authEnabled.value = false;
    authenticated.value = true;
  } finally {
    checking.value = false;
  }
}

async function submitLogin(): Promise<void> {
  loginError.value = '';
  if (!loginUser.value.trim() || !loginPass.value) {
    loginError.value = '请输入账号和密码';
    return;
  }
  loggingIn.value = true;
  try {
    const res = await loginAdmin(loginUser.value.trim(), loginPass.value);
    authenticated.value = res.authenticated;
    username.value = res.username;
    loginPass.value = '';
  } catch (err) {
    loginError.value = err instanceof Error ? err.message : '登录失败';
  } finally {
    loggingIn.value = false;
  }
}

async function handleLogout(): Promise<void> {
  try {
    await logoutAdmin();
  } finally {
    authenticated.value = false;
    username.value = null;
  }
}

onMounted(checkAuth);
</script>

<template>
  <div v-if="checking" class="auth-screen">
    <div class="auth-card"><p class="muted">正在验证登录状态...</p></div>
  </div>

  <div v-else-if="authEnabled && !authenticated" class="auth-screen">
    <form class="auth-card" @submit.prevent="submitLogin">
      <div class="brand-line">
        <span class="dot"></span>
        <span>远程调度指挥台 · 安全登录</span>
      </div>
      <h1>管理员登录</h1>
      <p class="muted">公网云部署模式已启用身份鉴权、HTTPS 与拉流/推流 Token 校验</p>

      <label class="field">
        <span>账号</span>
        <input v-model="loginUser" autocomplete="username" placeholder="admin" />
      </label>

      <label class="field">
        <span>密码</span>
        <input v-model="loginPass" type="password" autocomplete="current-password" placeholder="请输入管理员密码" />
      </label>

      <div v-if="loginError" class="err-box">{{ loginError }}</div>

      <button type="submit" class="login-btn" :disabled="loggingIn">
        {{ loggingIn ? '正在验证...' : '登录指挥台' }}
      </button>
    </form>
  </div>

  <DispatchConsole v-else :auth-enabled="authEnabled" :username="username" @logout="handleLogout" />
</template>

<style scoped>
.auth-screen {
  width: 100%;
  height: 100%;
  background: radial-gradient(circle at top, #132234 0%, #070b11 72%);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.auth-card {
  width: 100%;
  max-width: 390px;
  background: rgba(15, 23, 34, 0.95);
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 18px;
  padding: 28px 24px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}

.brand-line {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #38bdf8;
  font-weight: 600;
  margin-bottom: 10px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #38bdf8;
  box-shadow: 0 0 10px #38bdf8;
}

.auth-card h1 {
  margin: 0 0 6px;
  font-size: 22px;
}

.muted {
  margin: 0 0 18px;
  color: #8ea2b8;
  font-size: 12px;
  line-height: 1.5;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
  font-size: 13px;
  color: #cbd5e1;
}

.field input {
  background: #080d14;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 10px;
  padding: 11px 12px;
  color: #f8fafc;
  font-size: 14px;
}

.field input:focus {
  outline: none;
  border-color: #38bdf8;
}

.err-box {
  background: rgba(239, 68, 68, 0.16);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fecaca;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  margin-bottom: 12px;
}

.login-btn {
  width: 100%;
  border: 0;
  background: linear-gradient(135deg, #0ea5e9, #0284c7);
  color: #fff;
  font-weight: 700;
  font-size: 15px;
  padding: 12px;
  border-radius: 10px;
  cursor: pointer;
}

.login-btn:disabled {
  opacity: 0.65;
}
</style>
