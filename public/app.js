/* Chatly client — vanilla JS single-page app. */

'use strict';

// v8.3: warm-up fetch — wakes the free-tier server the moment the page loads,
// so the first real call (session check) doesn't eat the cold-start lag.
fetch('/api/health', { cache: 'no-store' }).catch(() => {});

const $ = (id) => document.getElementById(id);

const state = {
  me: null,
  meExtra: null,      // v8.3: /api/me extras (name, bio, email, privacy)
  chats: [],            // DM conversation list
  groups: [],           // group list (v7.1)
  active: null,         // { kind:'dm'|'group', partnerId, username, groupId, groupName, messages: [], myRole }
  online: new Set(),    // online user ids
  ws: null,
  wsTimer: null,
  wsDelay: 1000,        // v8.3: reconnect backoff, ms (1s -> 15s cap)
  typing: new Map(),    // userId -> timeout id for "typing" indicator
  groupTyping: new Map(), // groupId -> Map(username -> timeout id) (v7.1)
  tempSeq: 0,
  authEmail: '',       // email a code was sent to
  authLogin: '',       // email/username typed on the login step
  authPass: '',        // password typed on the login step (kept for the code retry)
  authMode: 'login',   // 'login' | 'signup' — which flow the code step finishes
  replyTo: null,        // v6.7: { id, sender, snippet } — message being replied to
  stickers: [],         // v8.3: bundled sticker pack manifest
  mentionOnly: false,   // v8.3: group filter — only messages mentioning me
  listQuery: '',        // v8.3: chat-list search text
  convoQuery: '',       // v8.3: in-conversation search text
  convoHits: [],        // v8.3: message ids matching convo search
  convoHitIdx: 0,
  lastAddedName: null,  // v8.3: name just added to a group (history notice)
  schedTimer: null,     // v8.3: scheduled-message ticker
  outbox: [],           // v8.3.1: payloads queued while the socket is (re)connecting
  pendingAcks: new Map(), // v8.3.1: tempId -> ack-watchdog timer id
  pendingMsgs: {},      // v8.3.1: convo key -> optimistic messages not yet acked
  sessionExpired: false, // v8.3.1: set when the server says the session is gone
  splashDone: false,    // v8.3.1: splash shows only on the first boot
};

// v7.1: message scope for the active conversation ('group' inside a group chat).
function msgScope() {
  return (state.active && state.active.kind === 'group') ? 'group' : 'dm';
}

// ---------------------------------------------------------------- helpers

function show(viewId) {
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== viewId;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    if (res.status === 401 && state.me) {
      // v8.3.1: session expired (sessions live 7 days) — stop looping
      // silently and take her to the login screen with a plain message.
      state.sessionExpired = true;
      showLoginExpired();
    }
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.data = data; // v8.3: lets auth handlers read fields like `email` on errors
    throw err;
  }
  return data;
}

const esc = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtDur(s) {
  s = Math.max(0, Math.round(Number(s) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function avatarColor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h}, 45%, 42%)`;
}

// ---------------------------------------------------------------- auth (v8.3)
// Email + password, trusted device — exactly as the server offers it:
//   1. login -> POST /api/login {login, password, deviceId}
//      - known device: session cookie, then boot (no code)
//      - new device: {code_required, email} -> code step, then login + code
//      - passwordless account: 403 password_setup_required -> set-password step
//      - legacy no-email account: session + {needsEmail} -> add-email step
//   2. code  -> POST /api/login {login, password, deviceId, code} (login flow)
//      or POST /api/verify-email {email, code, deviceId} (signup flow)
// No social buttons, ever.

// v8.3: stable per-browser device id for trusted-device login. Kept in
// localStorage, survives logout — a trusted device stays trusted.
function deviceId() {
  let id = null;
  try { id = localStorage.getItem('chatly_device_id'); } catch { /* private mode */ }
  if (!id) {
    id = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID().replace(/-/g, '')
      : 'web-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    try { localStorage.setItem('chatly_device_id', id); } catch { /* private mode */ }
  }
  return id;
}

function deviceName() {
  try { return 'Web (' + (navigator.platform || 'browser') + ')'; }
  catch { return 'Web'; }
}

function authError(msg) {
  const el = $('auth-error');
  el.textContent = msg;
  el.hidden = !msg;
}

function showAuthStep(step) {
  for (const s of ['login', 'code', 'setpw', 'addemail', 'signup', 'reset']) {
    $('auth-step-' + s).hidden = step !== s;
  }
  authError('');
}

function friendlyAuthError(err, fallback) {
  const code = (err && err.message) || '';
  return {
    bad_credentials: 'Wrong email/username or password.',
    not_verified: 'Please verify your email address first.',
    email_not_configured: 'Email is not set up on this server yet. Try again later.',
    email_send_failed: 'Could not send the email. Try again.',
    bad_code: 'Wrong verification code.',
    expired: 'That code expired. Request a new one.',
    too_soon: 'A code was just sent — wait a minute before asking again.',
    weak_password: 'Password must be at least 6 characters.',
    already_set: 'This account already has a password. Log in with it.',
    username_taken: 'That username is taken.',
    email_taken: 'That email is already registered.',
    invalid_email: 'That email address looks invalid.',
    invalid_username: 'Username must be 3–20 letters, numbers or _.',
  }[code] || fallback || code || 'Something went wrong. Try again.';
}

// Shared success handling for the login + code flows.
function handleLoginSuccess(data) {
  state.me = data.user;
  if (data.needsEmail) {
    showAuthStep('addemail');
    $('input-addemail').focus();
  } else {
    boot();
  }
}

// ---- step: login (email/username + password) ----
$('form-auth-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const login = $('input-login').value.trim();
  const password = $('input-password').value;
  if (!login || !password) return;
  const btn = $('btn-login');
  btn.disabled = true;
  btn.textContent = 'Logging in…';
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ login, password, deviceId: deviceId(), deviceName: deviceName() }),
    });
    state.authLogin = login;
    state.authPass = password;
    if (data.code_required) {
      state.authMode = 'login';
      state.authEmail = data.email || login;
      $('auth-email-shown').textContent = state.authEmail;
      $('input-code').value = '';
      showAuthStep('code');
      $('input-code').focus();
    } else {
      handleLoginSuccess(data);
    }
  } catch (err) {
    if (err && err.data && err.data.error === 'password_setup_required') {
      state.authEmail = (err.data.email || login);
      $('setpw-email-shown').textContent = state.authEmail;
      showAuthStep('setpw');
    } else {
      authError(friendlyAuthError(err, 'Login failed. Check your details and try again.'));
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Log in';
  }
});

// ---- step: code (new device, or signup verification) ----
$('form-auth-code').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('input-code').value.trim();
  if (!/^\d{6}$/.test(code)) { authError('Enter the 6-digit code from your email.'); return; }
  const btn = $('btn-verify');
  btn.disabled = true;
  btn.textContent = 'Verifying…';
  try {
    let data;
    if (state.authMode === 'signup') {
      data = await api('/api/verify-email', {
        method: 'POST',
        body: JSON.stringify({ email: state.authEmail, code, deviceId: deviceId(), deviceName: deviceName() }),
      });
    } else {
      data = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ login: state.authLogin, password: state.authPass, deviceId: deviceId(), deviceName: deviceName(), code }),
      });
    }
    if (data.code_required) { authError('Wrong code. Try again.'); return; }
    handleLoginSuccess(data);
  } catch (err) {
    authError(friendlyAuthError(err, 'Wrong code. Try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify & sign in';
  }
});

$('input-code').addEventListener('input', (e) => {
  // auto-submit once all 6 digits are typed — one less tap
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
  if (e.target.value.length === 6) $('form-auth-code').requestSubmit();
});

$('btn-resend').onclick = async () => {
  const btn = $('btn-resend');
  btn.disabled = true;
  try {
    await api('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email: state.authEmail }) });
    authError('');
    $('input-code').value = '';
    $('input-code').focus();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not resend yet — wait a minute.'));
  } finally {
    btn.disabled = false;
  }
};

$('btn-change-email').onclick = () => {
  showAuthStep('login');
  $('input-login').value = state.authLogin || state.authEmail;
  $('input-login').focus();
};

// ---- step: set password (passwordless account) ----
$('btn-show-setpw').onclick = () => {
  const login = $('input-login').value.trim();
  if (!login || !login.includes('@')) {
    authError('Type your email address in the field above first, then tap this link.');
    return;
  }
  state.authEmail = login.toLowerCase();
  $('setpw-email-shown').textContent = state.authEmail;
  showAuthStep('setpw');
};

$('btn-setpw-send').onclick = async () => {
  const btn = $('btn-setpw-send');
  btn.disabled = true;
  try {
    await api('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email: state.authEmail }) });
    authError('');
    $('input-setpw-code').focus();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not send the code. Try again.'));
  } finally {
    btn.disabled = false;
  }
};

$('form-auth-setpw').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('input-setpw-code').value.trim();
  const password = $('input-setpw-password').value;
  if (!/^\d{6}$/.test(code)) { authError('Enter the 6-digit code from your email.'); return; }
  if (!password || password.length < 6) { authError('Password must be at least 6 characters.'); return; }
  const btn = $('btn-setpw-done');
  btn.disabled = true;
  btn.textContent = 'Setting password…';
  try {
    const data = await api('/api/auth/set-password', {
      method: 'POST',
      body: JSON.stringify({ email: state.authEmail, code, password, deviceId: deviceId(), deviceName: deviceName() }),
    });
    state.me = data.user;
    boot();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not set the password. Check the code and try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Set password & log in';
  }
});

// ---- step: add email (legacy no-email account migration) ----
$('btn-addemail-send').onclick = async () => {
  const email = $('input-addemail').value.trim().toLowerCase();
  if (!email || !email.includes('@')) { authError('Enter a valid email address.'); return; }
  const btn = $('btn-addemail-send');
  btn.disabled = true;
  try {
    await api('/api/set-email', { method: 'POST', body: JSON.stringify({ email }) });
    authError('');
    $('input-addemail-code').focus();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not send the code. Check the email and try again.'));
  } finally {
    btn.disabled = false;
  }
};

$('form-auth-addemail').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('input-addemail').value.trim().toLowerCase();
  const code = $('input-addemail-code').value.trim();
  if (!/^\d{6}$/.test(code)) { authError('Enter the 6-digit code from your email.'); return; }
  const btn = $('btn-addemail-done');
  btn.disabled = true;
  btn.textContent = 'Verifying…';
  try {
    await api('/api/verify-email', {
      method: 'POST',
      body: JSON.stringify({ email, code, deviceId: deviceId(), deviceName: deviceName() }),
    });
    boot();
  } catch (err) {
    authError(friendlyAuthError(err, 'Wrong code. Try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify & continue';
  }
});

$('btn-addemail-later').onclick = () => boot();

// ---- step: create account ----
$('btn-show-signup').onclick = () => showAuthStep('signup');

$('form-auth-signup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('input-signup-username').value.trim();
  const email = $('input-signup-email').value.trim().toLowerCase();
  const password = $('input-signup-password').value;
  if (!username || !email || !password) return;
  const btn = $('btn-signup');
  btn.disabled = true;
  btn.textContent = 'Creating…';
  try {
    const data = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, email, deviceId: deviceId(), deviceName: deviceName() }),
    });
    if (data.user) {
      // With an email a verification code is sent; the code step finishes it.
      state.authMode = 'signup';
      state.authEmail = email;
      $('auth-email-shown').textContent = email;
      $('input-code').value = '';
      showAuthStep('code');
      $('input-code').focus();
    } else {
      handleLoginSuccess(data);
    }
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not create the account. Try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Create account';
  }
});

// ---- step: reset password ----
$('btn-show-reset').onclick = () => {
  const login = $('input-login').value.trim();
  if (login && login.includes('@')) $('input-reset-email').value = login.toLowerCase();
  showAuthStep('reset');
};

$('btn-reset-send').onclick = async () => {
  const email = $('input-reset-email').value.trim().toLowerCase();
  if (!email || !email.includes('@')) { authError('Enter a valid email address.'); return; }
  const btn = $('btn-reset-send');
  btn.disabled = true;
  try {
    await api('/api/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    authError('');
    $('input-reset-code').focus();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not send the code. Try again.'));
  } finally {
    btn.disabled = false;
  }
};

$('form-auth-reset').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('input-reset-email').value.trim().toLowerCase();
  const code = $('input-reset-code').value.trim();
  const newPassword = $('input-reset-password').value;
  if (!/^\d{6}$/.test(code)) { authError('Enter the 6-digit code from your email.'); return; }
  if (!newPassword || newPassword.length < 6) { authError('Password must be at least 6 characters.'); return; }
  const btn = $('btn-reset-done');
  btn.disabled = true;
  btn.textContent = 'Resetting…';
  try {
    await api('/api/reset-password', { method: 'POST', body: JSON.stringify({ email, code, newPassword }) });
    $('input-login').value = email;
    showAuthStep('login');
    authError('');
    $('input-password').focus();
  } catch (err) {
    authError(friendlyAuthError(err, 'Could not reset the password. Check the code and try again.'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Reset password';
  }
});

// Back-to-login links on the secondary steps.
for (const btn of document.querySelectorAll('.btn-back-login')) {
  btn.onclick = () => showAuthStep('login');
}

// v8.3.1: the session is gone (expired / logged out elsewhere). Stop the
// socket reconnect loop and show the login screen with a plain message
// instead of reconnecting forever in silence.
function showLoginExpired() {
  clearSendState();
  clearTimeout(state.wsTimer);
  state.wsTimer = null;
  if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
  clearInterval(state.schedTimer);
  state.schedTimer = null;
  state.me = null;
  state.meExtra = null;
  state.active = null;
  show('view-auth');
  showAuthStep('login');
  authError('Your session expired — please log in again.');
}

// ---------------------------------------------------------------- boot

async function boot() {
  const firstBoot = !state.splashDone;
  state.splashDone = true;
  const t0 = Date.now();
  // v8.3.1: keep the splash up at least briefly on first load so it reads
  // as a splash, not a flicker.
  const splashWait = async () => {
    if (!firstBoot) return;
    const left = 900 - (Date.now() - t0);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
  };
  try {
    const data = await api('/api/me');
    state.me = data.user;
    state.meExtra = data;
  } catch {
    await splashWait();
    const wasExpired = state.sessionExpired;
    state.sessionExpired = false;
    show('view-auth');
    showAuthStep('login');
    if (wasExpired) authError('Your session expired — please log in again.');
    return;
  }
  await splashWait();
  show('view-chats');
  renderCachedChats(); // v8.3: cached list paints instantly, then refresh below
  connectWs();
  await Promise.all([loadChats(), loadGroups()]); // v8.3: parallel, not sequential
  renderProfile();
  loadStickers();
  startSchedTicker();
}

// v8.3: cached chat list (names + previews only, no message bodies) so the
// list renders instantly on load while the fresh fetch runs.
function chatCacheKey() { return 'chatly.cache.chats'; }
function saveCachedChats() {
  try {
    localStorage.setItem(chatCacheKey(), JSON.stringify({
      savedAt: Date.now(), chats: state.chats, groups: state.groups,
    }));
  } catch {}
}
function renderCachedChats() {
  try {
    const raw = localStorage.getItem(chatCacheKey());
    if (!raw) return;
    const c = JSON.parse(raw);
    if (!c || Date.now() - c.savedAt > 24 * 60 * 60 * 1000) return;
    state.chats = c.chats || [];
    state.groups = c.groups || [];
    renderChats();
  } catch {}
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function connectWs() {
  if (state.ws) { try { state.ws.close(); } catch {} }
  const ws = new WebSocket(wsUrl());
  state.ws = ws;

  ws.onopen = () => {
    clearTimeout(state.wsTimer);
    state.wsDelay = 1000; // v8.3: backoff resets on a good connect
    $('conn-banner').hidden = true;
    $('conn-banner-convo').hidden = true;
    flushOutbox(); // v8.3.1: send anything queued while the socket was down
    // re-sync state after (re)connect
    loadChats();
    loadGroups(); // v7.1
    if (state.active) {
      if (state.active.kind === 'group') openGroup(state.active.groupId);
      else openChat(state.active.partnerId, state.active.username);
    }
  };
  ws.onclose = (ev) => {
    if (ev && ev.code === 4401) {
      // v8.3.1: session expired — don't reconnect forever; go to login.
      state.sessionExpired = true;
      showLoginExpired();
      return;
    }
    if (!state.me) return; // logged out — no reconnect loop
    $('conn-banner').hidden = false;
    $('conn-banner-convo').hidden = false;
    // v8.3: exponential backoff with jitter: 1s, 2s, 4s, 8s … capped at 15s
    const delay = state.wsDelay;
    state.wsDelay = Math.min(15000, state.wsDelay * 2);
    state.wsTimer = setTimeout(connectWs, delay + Math.random() * 500);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleWs(msg);
  };
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

// ---- v8.3.1: send reliability (outbox + ack watchdog) ----
// Cold Faable starts: the socket is still connecting when she hits send.
// Old behaviour sent once and threw the message away. Now the payload is
// queued, flushed the moment the socket opens, and watched: if no 'sent'
// ack arrives within 15s the bubble is marked failed (dimmed, "not sent")
// instead of looking sent forever.
const ACK_TIMEOUT_MS = 15000;

function pendingKeyFor(active) {
  if (!active) return null;
  return active.kind === 'group' ? 'group:' + active.groupId : 'dm:' + active.partnerId;
}
function pendingFor(active) {
  const k = pendingKeyFor(active);
  return (k && state.pendingMsgs[k]) || [];
}
function rememberPending(active, m) {
  const k = pendingKeyFor(active);
  if (!k) return;
  (state.pendingMsgs[k] = state.pendingMsgs[k] || []).push(m);
}
function forgetPending(tempId) {
  for (const k of Object.keys(state.pendingMsgs)) {
    state.pendingMsgs[k] = state.pendingMsgs[k].filter((m) => m.tempId !== tempId);
    if (!state.pendingMsgs[k].length) delete state.pendingMsgs[k];
  }
}
// Add an optimistic message to the open conversation and remember it across
// reconnect re-syncs (openChat/openGroup reload history from the server).
function addOptimistic(m) {
  if (!state.active) return;
  state.active.messages.push(m);
  rememberPending(state.active, m);
  renderMessages();
}
function armAckWatchdog(tempId) {
  if (tempId == null) return;
  clearAckWatchdog(tempId);
  state.pendingAcks.set(tempId, setTimeout(() => {
    state.pendingAcks.delete(tempId);
    markFailed(tempId, 'timeout');
  }, ACK_TIMEOUT_MS));
}
function clearAckWatchdog(tempId) {
  const t = state.pendingAcks.get(tempId);
  if (t != null) { clearTimeout(t); state.pendingAcks.delete(tempId); }
}
// Plain-language reason for a failed send, shown as the bubble's tooltip.
function failTextFor(reason) {
  return {
    invalid_ttl: 'Disappearing messages can be at most 7 days — this one was longer.',
    too_large: 'That file is too large to send.',
    bad_reply_to: 'The message you replied to is gone.',
    timeout: 'Not sent — the connection was too slow. Check your connection and try again.',
    invalid_message: "That message couldn't be sent.",
  }[reason] || "That message couldn't be sent.";
}
// The watchdog fired (or the server rejected the send): dim the bubble and
// say so, and stop retrying that payload.
function markFailed(tempId, reason) {
  state.outbox = state.outbox.filter((p) => p.tempId !== tempId);
  const m = state.active && state.active.messages.find((x) => x.tempId === tempId);
  if (m) {
    m.failed = true;
    m.failReason = reason;
    renderMessages();
  }
}
// Send now if the socket is open, else queue until it opens. Either way the
// payload is watched for its ack — never fire-and-forget.
function queueSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    wsSend(payload);
    armAckWatchdog(payload.tempId);
  } else {
    if (!state.outbox.some((p) => p.tempId === payload.tempId)) state.outbox.push(payload);
    armAckWatchdog(payload.tempId);
  }
  return true;
}
function flushOutbox() {
  if (!state.outbox.length) return;
  const queued = state.outbox;
  state.outbox = [];
  for (const p of queued) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      wsSend(p);
      armAckWatchdog(p.tempId);
    } else {
      state.outbox.push(p); // socket dropped again mid-flush — keep waiting
    }
  }
}
function clearSendState() {
  for (const t of state.pendingAcks.values()) clearTimeout(t);
  state.pendingAcks.clear();
  state.outbox = [];
  state.pendingMsgs = {};
}
// ---- end send reliability ----

// ---------------------------------------------------------------- chats list

async function loadChats() {
  const data = await api('/api/chats');
  state.chats = data.chats;
  renderChats();
  saveCachedChats();
}

// v7.1: groups
async function loadGroups() {
  try {
    const data = await api('/api/groups');
    state.groups = data.groups || [];
  } catch {
    state.groups = [];
  }
  renderChats();
  saveCachedChats();
}

function previewTextOf(last) {
  if (!last) return '';
  const text = String(last.body || last.snippet || '');
  if (last.kind === 'audio' || last.kind === 'voice') return voicePreview(last) || '🎤 Voice note';
  if (last.kind === 'image') {
    if (text.startsWith('sticker:')) return '😀 Sticker';
    return '🖼️ Photo' + (text ? ': ' + text.slice(0, 40) : '');
  }
  if (last.kind === 'location') return '📍 Location';
  return esc(text.slice(0, 60));
}

function groupPreviewText(last) {
  if (!last) return '';
  const who = last.sender ? esc(last.sender) + ': ' : '';
  return who + previewTextOf(last);
}

function renderChats() {
  const list = $('chat-list');
  list.innerHTML = '';
  // v8.3: list search — DMs by username, groups by name or member.
  const q = (state.listQuery || '').trim().toLowerCase();
  const matchQ = (s) => !q || String(s || '').toLowerCase().includes(q);
  const chats = state.chats.filter((c) => matchQ(c.partner && c.partner.username));
  const groups = state.groups.filter((g) =>
    matchQ(g.name) || (g.members || []).some((m) => matchQ(m)));
  const dmCount = chats.length;
  const gCount = groups.length;
  $('chats-empty').hidden = (dmCount + gCount) > 0;
  $('chats-empty').innerHTML = q
    ? 'No chats match “' + esc(state.listQuery.trim()) + '”.'
    : 'No chats yet.<br />Tap ＋ to find someone and say hi.';

  for (const c of chats) {
    const li = document.createElement('li');
    const p = c.partner;
    const last = c.lastMessage;
    const unread = c.unreadCount;
    const isOnline = state.online.has(p.id);
    const ticks = last && last.senderId === state.me.id
      ? `<span class="ticks${last.status === 2 ? ' read' : ''}">${last.status === 0 ? '✓' : '✓✓'}</span>`
      : '';
    li.innerHTML = `
      <div class="avatar" style="background:${avatarColor(p.username)}">
        ${esc(p.username[0].toUpperCase())}
        <span class="dot${isOnline ? ' online' : ''}"></span>
      </div>
      <div class="chat-meta">
        <div class="chat-name"><span>${esc(p.username)}</span>
          <span class="time">${last ? fmtTime(last.createdAt) : ''}</span></div>
        <div class="chat-preview">
          <span>${ticks} ${last ? previewTextOf(last) : ''}</span>
          ${unread ? `<span class="unread">${unread}</span>` : ''}
        </div>
      </div>`;
    li.onclick = () => openChat(p.id, p.username);
    list.appendChild(li);
  }

  // ---- groups (v7.1) ----
  for (const g of groups) {
    const li = document.createElement('li');
    const last = g.lastMessage;
    const unread = g.unreadCount;
    li.innerHTML = `
      <div class="avatar group-avatar">👥</div>
      <div class="chat-meta">
        <div class="chat-name"><span>${esc(g.name)}</span>
          <span class="time">${last ? fmtTime(last.createdAt) : ''}</span></div>
        <div class="chat-preview">
          <span>${groupPreviewText(last)}</span>
          ${unread ? `<span class="unread group-unread">${unread}</span>` : ''}
        </div>
      </div>`;
    li.onclick = () => openGroup(g.groupId);
    list.appendChild(li);
  }
}

function bumpUnread(partnerId, partnerUsername, message) {
  let chat = state.chats.find((c) => c.partner.id === partnerId);
  if (!chat) {
    chat = { partner: { id: partnerId, username: partnerUsername }, lastMessage: null, unreadCount: 0 };
    state.chats.unshift(chat);
  } else {
    state.chats = [chat, ...state.chats.filter((c) => c !== chat)];
  }
  chat.lastMessage = message;
  chat.unreadCount += 1;
  renderChats();
}

// ---------------------------------------------------------------- user search / new chat

$('btn-newchat').onclick = () => {
  const panel = $('newchat-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) $('input-search').focus();
};

// v7.1: new group
$('btn-newgroup').onclick = () => openNewGroupModal();

let searchTimer = null;
$('input-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $('input-search').value.trim();
    const ul = $('search-results');
    ul.innerHTML = '';
    if (!q) return;
    try {
      const data = await api('/api/users?q=' + encodeURIComponent(q));
      for (const u of data.users) {
        const li = document.createElement('li');
        li.innerHTML = `
          <div class="avatar" style="background:${avatarColor(u.username)}">${esc(u.username[0].toUpperCase())}</div>
          <span>${esc(u.username)}</span>`;
        li.onclick = () => {
          $('newchat-panel').hidden = true;
          $('input-search').value = '';
          ul.innerHTML = '';
          openChat(u.id, u.username);
        };
        ul.appendChild(li);
      }
      if (!data.users.length) ul.innerHTML = '<li>No users found.</li>';
    } catch { /* ignore transient search errors */ }
  }, 250);
});

// ---------------------------------------------------------------- v6.9: in-app message search

$('btn-msgsearch').onclick = () => {
  const panel = $('msgsearch-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) $('input-msgsearch').focus();
};

let msgSearchTimer = null;
$('input-msgsearch').addEventListener('input', () => {
  clearTimeout(msgSearchTimer);
  msgSearchTimer = setTimeout(runMsgSearch, 300);
});

function highlightMatch(raw, idx, len) {
  if (idx == null || idx < 0 || !len) return esc(String(raw || ''));
  const s = String(raw || '');
  return esc(s.slice(0, idx)) + '<mark>' + esc(s.slice(idx, idx + len)) + '</mark>' + esc(s.slice(idx + len));
}

async function runMsgSearch() {
  const q = $('input-msgsearch').value.trim();
  const ul = $('msgsearch-results');
  ul.innerHTML = '';
  if (q.length < 2) {
    if (q) ul.innerHTML = '<li class="empty">Type at least 2 characters.</li>';
    return;
  }
  ul.innerHTML = '<li class="empty">Searching…</li>';
  try {
    const data = await api('/api/search?q=' + encodeURIComponent(q));
    ul.innerHTML = '';
    if (!data.results || !data.results.length) {
      ul.innerHTML = '<li class="empty">No messages found.</li>';
      return;
    }
    let lastPartner = null;
    for (const r of data.results) {
      if (r.partner !== lastPartner) {
        lastPartner = r.partner;
        const h = document.createElement('li');
        h.className = 'msgsearch-group';
        h.textContent = r.partner;
        ul.appendChild(h);
      }
      const li = document.createElement('li');
      li.className = 'msgsearch-row';
      const kindTag = r.kind === 'audio' ? '🎤 ' : '';
      li.innerHTML = `<span class="msgsearch-snippet">${kindTag}${highlightMatch(r.snippet, r.matchIndex, r.matchLength)}</span>` +
        `<span class="msgsearch-time">${fmtTime(r.createdAt)}</span>`;
      li.onclick = () => {
        $('msgsearch-panel').hidden = true;
        openChatAndJump(r.partnerId, r.partner, r.id);
      };
      ul.appendChild(li);
    }
  } catch {
    ul.innerHTML = '<li class="empty">Search failed — try again.</li>';
  }
}

// Open a chat and scroll to a specific message, paging older history if needed.
async function openChatAndJump(partnerId, username, messageId) {
  await openChat(partnerId, username);
  let guard = 0;
  while (guard++ < 20 && state.active) {
    if (document.querySelector(`.bubble[data-id="${messageId}"]`)) break;
    const msgs = state.active.messages;
    if (!msgs.length) break;
    let more, hasMore = false;
    try {
      const data = await api('/api/messages/' + partnerId + '?before=' + msgs[0].id + '&limit=50');
      more = data.messages || [];
      hasMore = !!data.hasMore;
    } catch { break; }
    if (!more.length) break;
    state.active.messages = more.concat(msgs);
    renderMessages();
    if (!hasMore) break;
  }
  jumpToMessage(messageId);
}

// ---------------------------------------------------------------- conversation

function convoStatusText(partnerId) {
  if (state.typing.has(partnerId)) return 'typing…';
  return state.online.has(partnerId) ? 'online' : 'offline';
}

function refreshConvoHeader() {
  if (!state.active) return;
  const s = $('convo-status');
  s.textContent = convoStatusText(state.active.partnerId);
  s.classList.toggle('typing', state.typing.has(state.active.partnerId));
}

async function openChat(partnerId, username) {
  stopVoiceNote();
  state.active = { kind: 'dm', partnerId, username, messages: [] };
  state.mentionOnly = false;
  state.convoQuery = '';
  $('convo-header').className = 'topbar convo-header dm-head';
  $('btn-mentions').hidden = true;
  $('btn-mentions').classList.remove('on');
  $('btn-send').classList.remove('group-send');
  $('convosearch-bar').hidden = true;
  $('input-convosearch').value = '';
  $('convo-name').textContent = username;
  $('messages').innerHTML = '';
  $('btn-export').style.display = '';
  show('view-convo');
  refreshConvoHeader();
  try {
    const data = await api('/api/messages/' + partnerId);
    if (!state.active || state.active.kind !== 'dm' || state.active.partnerId !== partnerId) return;
    // v8.3.1: keep un-acked optimistic messages visible across re-syncs.
    state.active.messages = (data.messages || []).concat(pendingFor(state.active));
    renderMessages();
    // reading this chat marks partner's messages read server-side;
    // refresh the list so unread badges clear.
    loadChats();
  } catch (err) {
    $('messages').innerHTML = `<p class="empty">Couldn't load messages.</p>`;
  }
}

// v7.1: tap the convo header to open the group info panel (groups only).
$('convo-name').style.cursor = 'pointer';
$('convo-name').onclick = () => {
  if (state.active && state.active.kind === 'group') openGroupPanel();
};

function renderMessages() {
  const box = $('messages');
  box.innerHTML = '';
  let lastDay = '';
  const meName = state.me ? state.me.username : '';
  for (const m of state.active.messages) {
    // v8.3: mention filter — in a group, show only messages that mention me.
    if (state.mentionOnly && state.active.kind === 'group') {
      const body = String(m.body || '');
      if (!body.toLowerCase().includes('@' + meName.toLowerCase())) continue;
    }
    const day = new Date(m.createdAt).toDateString();
    if (day !== lastDay) {
      lastDay = day;
      const d = document.createElement('div');
      d.className = 'day-divider';
      d.textContent = new Date(m.createdAt).toLocaleDateString();
      box.appendChild(d);
    }
    const mine = m.senderId === state.me.id;
    const b = document.createElement('div');
    b.className = 'bubble ' + (mine ? 'mine' : 'theirs') + (m.deleted ? ' deleted' : '')
      + (state.active.kind === 'group' && mine ? ' group-mine' : '')
      + (m.tempId ? ' pending' : '')
      + (m.failed ? ' failed' : ''); // v8.3.1: dimmed + greyed, unmistakably unsent
    if (m.failed) b.title = failTextFor(m.failReason);
    b.dataset.id = m.id;
    const ticks = mine
      ? `<span class="ticks${m.status === 2 ? ' read' : ''}" data-ticks>${m.status === 0 ? '✓' : '✓✓'}</span>`
      : '';
    const editedTag = m.edited ? '<span class="edited-tag">edited</span>' : '';
    // v7.1: in groups, show the sender's name on other people's bubbles.
    const senderTag = (state.active && state.active.kind === 'group' && !mine && !m.deleted)
      ? `<div class="sender-name" style="color:${avatarColor(m.senderUsername || m.sender || '?')}">${esc(m.senderUsername || m.sender || '?')}</div>`
      : '';
    if (m.deleted) {
      b.innerHTML = `${senderTag}<span class="deleted-text">🚫 This message was deleted</span><span class="meta">${fmtTime(m.createdAt)}${ticks}</span>`;
    } else if (m.kind === 'audio' && m.data) {
      const uid = m.id != null ? m.id : m.tempId;
      b.innerHTML = `${senderTag}${m.body ? esc(m.body) : ''}<div class="voice-row"><button type="button" class="voice-play" data-vplay="${uid}" aria-label="Play voice note">▶</button><div class="voice-track" data-vtrack="${uid}"><div class="voice-fill" data-vfill="${uid}"></div></div><span class="voice-dur">${fmtDur(m.durationSec)}</span></div><span class="meta">${editedTag}${fmtTime(m.createdAt)}${ticks}</span>${reactionPillsHtml(m)}`;
    } else if (m.kind === 'image' && m.data) {
      // v8.3: photos render in chat; sticker sends (body "sticker:sN") render big.
      b.innerHTML = `${senderTag}${replyQuoteHtml(m)}${imageBodyHtml(m)}<span class="meta">${editedTag}${fmtTime(m.createdAt)}${ticks}</span>${reactionPillsHtml(m)}`;
    } else if (m.kind === 'location' && m.data) {
      b.innerHTML = `${senderTag}${replyQuoteHtml(m)}${locationBodyHtml(m)}<span class="meta">${editedTag}${fmtTime(m.createdAt)}${ticks}</span>${reactionPillsHtml(m)}`;
    } else if (isLocRequest(m)) {
      b.innerHTML = `${senderTag}${locationRequestHtml(m, mine)}<span class="meta">${editedTag}${fmtTime(m.createdAt)}${ticks}</span>${reactionPillsHtml(m)}`;
    } else {
      b.innerHTML = `${senderTag}${replyQuoteHtml(m)}${esc(m.body)}<span class="meta">${editedTag}${fmtTime(m.createdAt)}${ticks}</span>${reactionPillsHtml(m)}`;
    }
    wireBubbleReactions(b, m);
    if (m.failed) {
      const meta = b.querySelector('.meta');
      if (meta) meta.insertAdjacentHTML('beforeend', '<span class="fail-note"> · not sent</span>');
    }
    const qb = b.querySelector('.quote-block');
    if (qb) qb.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToMessage(qb.dataset.quote); });
    const locBtn = b.querySelector('[data-share-loc]');
    if (locBtn) locBtn.addEventListener('click', (ev) => { ev.stopPropagation(); shareMyLocation(); });
    const stk = b.querySelector('.sticker-msg');
    if (stk) stk.addEventListener('click', (ev) => { ev.stopPropagation(); playStickerSound(stickerIdOf(m)); });
    box.appendChild(b);
  }
  box.scrollTop = box.scrollHeight;
  applyConvoSearchMarks();
}

// v8.3: image / sticker bubble content.
function stickerIdOf(m) {
  const body = String(m.body || '');
  return body.startsWith('sticker:') ? body.slice(8) : null;
}
function stickerById(id) {
  return (state.stickers || []).find((s) => s.id === id) || null;
}
function imageBodyHtml(m) {
  const sid = stickerIdOf(m);
  if (sid) {
    const st = stickerById(sid);
    const src = st ? ('/stickers/' + st.file) : ('data:' + (m.mime || 'image/png') + ';base64,' + m.data);
    return `<img class="sticker-msg" src="${src}" alt="${esc(st ? st.label : 'Sticker')}" data-sticker="${esc(sid)}" />`;
  }
  const src = 'data:' + (m.mime || 'image/jpeg') + ';base64,' + m.data;
  const cap = m.body ? `<span class="bubble-caption">${esc(m.body)}</span>` : '';
  return `<img class="bubble-img" src="${src}" alt="Photo" />${cap}`;
}

// v8.3: location bubble content. Server stores data as JSON {lat, lng}.
function locationCoords(m) {
  try {
    const o = typeof m.data === 'string' ? JSON.parse(m.data) : m.data;
    if (o && Number.isFinite(Number(o.lat)) && Number.isFinite(Number(o.lng))) {
      return { lat: Number(o.lat), lng: Number(o.lng) };
    }
  } catch {}
  return null;
}
function locationBodyHtml(m) {
  const c = locationCoords(m);
  if (!c) return esc(m.body || '📍 Location');
  const maps = 'https://www.google.com/maps?q=' + c.lat + ',' + c.lng;
  return `<div class="loc-card"><div class="loc-title">📍 Location</div>` +
    `<div class="loc-coords">${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}</div>` +
    `<a href="${maps}" target="_blank" rel="noopener">Open in Maps ↗</a></div>`;
}

// v8.3: a location request is a text message starting with this marker.
const LOC_REQ_PREFIX = '📍 Location request';
function isLocRequest(m) {
  return m && m.kind !== 'location' && typeof m.body === 'string' && m.body.startsWith(LOC_REQ_PREFIX);
}
function locationRequestHtml(m, mine) {
  if (mine) {
    return `<div class="loc-req">📍 You asked for their location.<br /><span class="muted">Waiting for them to share…</span></div>`;
  }
  return `<div class="loc-req">📍 ${esc(m.senderUsername || m.sender || 'Someone')} asked you to share your location.</div>` +
    `<button type="button" class="loc-share-btn${state.active && state.active.kind === 'group' ? ' group-loc' : ''}" data-share-loc>Share my location</button>`;
}

function appendIncoming(m) {
  if (!state.active || state.active.partnerId !== m.senderId) return false;
  state.active.messages.push(m);
  // no date-divider bookkeeping here; re-render keeps it simple and correct
  renderMessages();
  wsSend({ type: 'read', from: m.senderId });
  return true;
}

function applyReceipt(ids, status) {
  if (state.active) {
    const idSet = new Set(ids);
    let changed = false;
    for (const m of state.active.messages) {
      if (idSet.has(m.id) && m.senderId === state.me.id && m.status < status) {
        m.status = status;
        changed = true;
        const el = document.querySelector(`.bubble[data-id="${m.id}"] [data-ticks]`);
        if (el) {
          el.className = 'ticks' + (status === 2 ? ' read' : '');
          el.textContent = status === 0 ? '✓' : '✓✓';
        }
      }
    }
    if (changed) loadChats(); // keep preview ticks in sync
  }
}

// ---------------------------------------------------------------- groups (v7.1)

function findGroup(groupId) {
  return state.groups.find((g) => String(g.groupId) === String(groupId));
}

function groupStatusText(g) {
  const typing = state.groupTyping.get(String(g.groupId));
  if (typing && typing.size) {
    const names = [...typing.keys()].slice(0, 2).join(', ');
    return `${names} typing…`;
  }
  const n = (g.members || []).length;
  return `${n} member${n === 1 ? '' : 's'}`;
}

function refreshGroupHeader() {
  if (!state.active || state.active.kind !== 'group') return;
  const g = findGroup(state.active.groupId) || state.active.group;
  if (!g) return;
  $('convo-name').textContent = '👥 ' + g.name;
  const s = $('convo-status');
  s.textContent = groupStatusText(g);
  s.classList.remove('typing');
}

async function openGroup(groupId) {
  stopVoiceNote();
  let g = findGroup(groupId);
  state.active = { kind: 'group', groupId: String(groupId), groupName: g ? g.name : 'Group', messages: [], group: g || null, myRole: g ? g.myRole : null };
  state.mentionOnly = false;
  state.convoQuery = '';
  $('convo-header').className = 'topbar convo-header group-head';
  $('btn-mentions').hidden = false;
  $('btn-mentions').classList.remove('on');
  $('btn-send').classList.add('group-send');
  $('convosearch-bar').hidden = true;
  $('input-convosearch').value = '';
  $('convo-name').textContent = '👥 ' + state.active.groupName;
  $('messages').innerHTML = '';
  $('btn-export').style.display = 'none'; // export is DM-only for now
  show('view-convo');
  refreshGroupHeader();
  try {
    const data = await api('/api/groups/' + encodeURIComponent(groupId) + '/history?limit=50');
    if (!state.active || state.active.kind !== 'group' || String(state.active.groupId) !== String(groupId)) return;
    // v8.3.1: keep un-acked optimistic messages visible across re-syncs.
    state.active.messages = (data.messages || []).concat(pendingFor(state.active));
    // refresh group meta (roles may have changed)
    await loadGroups();
    const g2 = findGroup(groupId);
    if (g2 && state.active && state.active.kind === 'group') {
      state.active.group = g2;
      state.active.groupName = g2.name;
      state.active.myRole = g2.myRole;
      $('convo-name').textContent = '👥 ' + g2.name;
    }
    renderMessages();
    markGroupRead();
  } catch (err) {
    $('messages').innerHTML = `<p class="empty">Couldn't load group messages.</p>`;
  }
}

async function markGroupRead() {
  if (!state.active || state.active.kind !== 'group') return;
  const msgs = state.active.messages;
  if (!msgs.length) return;
  const lastId = Math.max(...msgs.map((m) => m.id || 0));
  try {
    await api('/api/groups/' + encodeURIComponent(state.active.groupId) + '/read', {
      method: 'POST',
      body: JSON.stringify({ lastReadMsg: lastId }),
    });
    const g = findGroup(state.active.groupId);
    if (g) g.unreadCount = 0;
    renderChats();
  } catch {}
}

function bumpGroupUnread(groupId, message) {
  let g = findGroup(groupId);
  if (!g) { loadGroups(); return; }
  g.lastMessage = {
    id: message.id,
    sender: message.senderUsername || message.from,
    snippet: message.kind === 'audio' ? '🎤 Voice note' : String(message.body || '').slice(0, 80),
    createdAt: message.createdAt,
  };
  g.unreadCount = (g.unreadCount || 0) + 1;
  // move to top
  state.groups = [g, ...state.groups.filter((x) => x !== g)];
  renderChats();
}

function appendGroupIncoming(m) {
  if (!state.active || state.active.kind !== 'group' ||
      String(state.active.groupId) !== String(m.groupId)) return false;
  state.active.messages.push(m);
  renderMessages();
  markGroupRead();
  return true;
}

// ---- group info panel ----

function closeGroupPanel() {
  const p = $('group-panel');
  if (p) p.remove();
}

function openGroupPanel() {
  if (!state.active || state.active.kind !== 'group') return;
  closeGroupPanel();
  const g = findGroup(state.active.groupId) || state.active.group;
  if (!g) return;
  const isAdmin = state.active.myRole === 'admin' || g.myRole === 'admin';
  const roles = g.memberRoles || {};
  const members = (g.members || []).map((u) => {
    const role = roles[u] || 'member';
    const crown = role === 'admin' ? ' 👑' : '';
    // v7.1: admins see the remove button (server enforces creator-removes-admin).
    const canRemove = isAdmin && u !== state.me.username;
    return `<li class="gmember"><span class="avatar small" style="background:${avatarColor(u)}">${esc(u[0].toUpperCase())}</span>
      <span class="gmember-name">${esc(u)}${crown}</span>
      ${canRemove ? `<button class="link-btn" data-remove="${esc(u)}">Remove</button>` : ''}</li>`;
  }).join('');
  const p = document.createElement('div');
  p.id = 'group-panel';
  p.className = 'modal-overlay';
  // v8.3: new members already see recent history (the server history endpoint
  // is NOT filtered by join time) — say so after an add, no fake toggle.
  const historyNote = state.lastAddedName
    ? `<div class="gdesc-note">✅ ${esc(state.lastAddedName)} was added — they can already see this group's recent history.</div>`
    : '';
  state.lastAddedName = null;
  const isCreator = g.creatorId === state.me.id || g.creator === state.me.username;
  p.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>${esc(g.name)}</h3>
        <button class="icon-btn" id="gp-close" aria-label="Close">✕</button></div>
      ${g.description ? `<div class="gdesc">${renderRichDesc(g.description)}</div>` : '<p class="muted">No description yet.</p>'}
      ${isCreator ? `<button id="gp-edit-desc" class="btn-small" style="margin-top:10px">✏️ Edit description</button>` : ''}
      ${historyNote}
      <h4>Members (${(g.members || []).length})</h4>
      <ul class="gmember-list">${members}</ul>
      ${isAdmin ? `<div class="row"><input id="gp-add-input" placeholder="Add member by username…" />
        <button id="gp-add-btn" class="btn-small">Add</button></div>` : ''}
      <div class="row"><button id="gp-leave" class="btn-danger">Leave group</button></div>
    </div>`;
  document.body.appendChild(p);
  $('gp-close').onclick = closeGroupPanel;
  p.addEventListener('click', (e) => { if (e.target === p) closeGroupPanel(); });
  const editDescBtn = $('gp-edit-desc');
  if (editDescBtn) editDescBtn.onclick = () => openGroupDescEditor(g);
  p.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.onclick = async () => {
      const u = btn.dataset.remove;
      if (!window.confirm(`Remove ${u} from the group?`)) return;
      try {
        await api('/api/groups/' + encodeURIComponent(g.groupId) + '/remove', {
          method: 'POST', body: JSON.stringify({ username: u }),
        });
        closeGroupPanel();
        await loadGroups();
        openGroupPanel();
      } catch (err) { alert(err.message); }
    };
  });
  const addBtn = $('gp-add-btn');
  if (addBtn) {
    addBtn.onclick = async () => {
      const u = $('gp-add-input').value.trim();
      if (!u) return;
      try {
        const data = await api('/api/groups/' + encodeURIComponent(g.groupId) + '/add', {
          method: 'POST', body: JSON.stringify({ username: u }),
        });
        if (!data.ok || !(data.added || []).length) {
          alert(data.full ? 'Group is full (1,500 members)' : "Couldn't add " + u);
          return;
        }
        state.lastAddedName = u;
        closeGroupPanel();
        await loadGroups();
        openGroupPanel();
      } catch (err) { alert(err.message); }
    };
  }
  $('gp-leave').onclick = async () => {
    if (!window.confirm('Leave this group?')) return;
    try {
      const data = await api('/api/groups/' + encodeURIComponent(g.groupId) + '/leave', { method: 'POST', body: '{}' });
      closeGroupPanel();
      if (data.promoted) alert(`${data.promoted} is now an admin.`);
      state.active = null;
      show('view-chats');
      await loadGroups();
    } catch (err) { alert(err.message); }
  };
}

// ---- new group modal ----

function closeNewGroupModal() {
  const m = $('newgroup-modal');
  if (m) m.remove();
}

function openNewGroupModal() {
  closeNewGroupModal();
  const picked = new Map(); // username -> true
  const m = document.createElement('div');
  m.id = 'newgroup-modal';
  m.className = 'modal-overlay';
  m.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>New group</h3>
        <button class="icon-btn" id="ng-close" aria-label="Close">✕</button></div>
      <input id="ng-name" placeholder="Group name…" maxlength="80" />
      <input id="ng-search" type="search" placeholder="Add members — search username…" />
      <div id="ng-chips" class="chips"></div>
      <ul id="ng-results" class="user-list"></ul>
      <button id="ng-create" class="btn-primary">Create group</button>
    </div>`;
  document.body.appendChild(m);
  $('ng-close').onclick = closeNewGroupModal;
  m.addEventListener('click', (e) => { if (e.target === m) closeNewGroupModal(); });

  const renderChips = () => {
    $('ng-chips').innerHTML = [...picked.keys()]
      .map((u) => `<span class="chip">${esc(u)}<button data-unpick="${esc(u)}">✕</button></span>`).join('');
    m.querySelectorAll('[data-unpick]').forEach((b) => {
      b.onclick = () => { picked.delete(b.dataset.unpick); renderChips(); };
    });
  };
  let timer = null;
  $('ng-search').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = e.target.value.trim();
      const ul = $('ng-results');
      ul.innerHTML = '';
      if (!q) return;
      try {
        const data = await api('/api/users?q=' + encodeURIComponent(q));
        for (const u of data.users || []) {
          if (picked.has(u.username)) continue;
          const li = document.createElement('li');
          li.innerHTML = `<span class="avatar small" style="background:${avatarColor(u.username)}">${esc(u.username[0].toUpperCase())}</span><span>${esc(u.username)}</span>`;
          li.onclick = () => { picked.set(u.username, true); renderChips(); e.target.value = ''; ul.innerHTML = ''; };
          ul.appendChild(li);
        }
      } catch {}
    }, 300);
  });
  $('ng-create').onclick = async () => {
    const name = $('ng-name').value.trim();
    if (!name) { alert('Give the group a name.'); return; }
    try {
      const data = await api('/api/groups', {
        method: 'POST',
        body: JSON.stringify({ name, members: [...picked.keys()] }),
      });
      closeNewGroupModal();
      await loadGroups();
      openGroup(data.groupId);
    } catch (err) { alert(err.message); }
  };
  setTimeout(() => $('ng-name').focus(), 50);
}

// ---------------------------------------------------------------- reactions (web)

const REACT_EMOJIS = ['😀', '❤️', '😂', '😮', '😢', '🙏', '👍', '👎'];

function reactionPillsHtml(m) {
  const r = m.reactions || {};
  const keys = Object.keys(r).filter((e) => Array.isArray(r[e]) && r[e].length);
  if (!keys.length) return '';
  return '<div class="react-pills">' + keys.map((e) => {
    // v8.3: sticker reactions use short keys "s1".."s12" (server reaction keys
    // cap at 8 chars) and render as the sticker image, not text.
    const st = /^s\d+$/.test(e) ? stickerById(e) : null;
    const inner = st
      ? `<img class="sticker-react" src="/stickers/${st.file}" alt="${esc(st.label)}" />`
      : esc(e);
    return `<span class="rpill" data-emoji="${esc(e)}">${inner}<b>${r[e].length}</b></span>`;
  }).join('') + '</div>';
}

function wireBubbleReactions(b, m) {
  if (!m || !m.id) return; // optimistic temp message — no id yet
  if (m.deleted) return; // deleted messages have no actions
  b.addEventListener('click', (ev) => {
    if (b.classList.contains('editing')) return;
    const pill = ev.target.closest('.rpill');
    if (pill) reactTo(m, pill.dataset.emoji);
  });
  let lpTimer = null;
  const cancelLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
  b.addEventListener('touchstart', () => {
    if (b.classList.contains('editing')) return;
    cancelLp();
    lpTimer = setTimeout(() => { lpTimer = null; showReactPicker(m, b); }, 550);
  }, { passive: true });
  b.addEventListener('touchend', cancelLp);
  b.addEventListener('touchmove', cancelLp);
  b.addEventListener('contextmenu', (ev) => {
    if (b.classList.contains('editing')) return;
    ev.preventDefault();
    showReactPicker(m, b);
  });
}

function showReactPicker(m, b) {
  hideReactPicker();
  const pk = document.createElement('div');
  pk.id = 'react-picker';
  const row = document.createElement('div');
  row.className = 'react-emoji-row';
  for (const e of REACT_EMOJIS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = e;
    btn.onclick = (ev) => { ev.stopPropagation(); reactTo(m, e); };
    row.appendChild(btn);
  }
  pk.appendChild(row);
  // v8.3: sticker reactions — same server reaction, short "sN" key.
  if (state.stickers.length) {
    const srow = document.createElement('div');
    srow.className = 'react-sticker-row';
    for (const st of state.stickers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = st.label;
      btn.innerHTML = `<img src="/stickers/${st.file}" alt="${esc(st.label)}" />`;
      btn.onclick = (ev) => { ev.stopPropagation(); playStickerSound(st.id); reactTo(m, st.id); };
      srow.appendChild(btn);
    }
    pk.appendChild(srow);
  }
  if (canEditMessage(m)) {
    const eb = document.createElement('button');
    eb.type = 'button';
    eb.className = 'picker-edit';
    eb.textContent = '✏️ Edit message';
    eb.onclick = (ev) => { ev.stopPropagation(); hideReactPicker(); startInlineEdit(m); };
    pk.appendChild(eb);
  }
  const db = document.createElement('button');
  db.type = 'button';
  db.className = 'picker-delete';
  db.textContent = '🗑️ Delete message';
  db.onclick = (ev) => { ev.stopPropagation(); hideReactPicker(); deleteMessageDialog(m); };
  pk.appendChild(db);
  const rp = document.createElement('button');
  rp.type = 'button';
  rp.className = 'picker-reply';
  rp.textContent = '↩️ Reply';
  rp.onclick = (ev) => { ev.stopPropagation(); hideReactPicker(); startReply(m); };
  pk.appendChild(rp);
  const sb = document.createElement('button');
  sb.type = 'button';
  sb.className = 'picker-star';
  sb.textContent = isStarred(m) ? '★ Starred — tap to unstar' : '☆ Star message';
  sb.onclick = (ev) => { ev.stopPropagation(); hideReactPicker(); toggleStar(m); };
  pk.appendChild(sb);
  document.body.appendChild(pk);
  const r = b.getBoundingClientRect();
  pk.style.left = Math.max(8, Math.min(window.innerWidth - pk.offsetWidth - 8, r.left)) + 'px';
  pk.style.top = Math.max(8, r.top - pk.offsetHeight - 8) + 'px';
  setTimeout(() => {
    document.addEventListener('click', hideReactPicker, { once: true });
  }, 0);
}

function hideReactPicker() {
  const pk = document.getElementById('react-picker');
  if (pk) pk.remove();
}

// ---------------------------------------------------------------- replies (web, v6.7)

function replyInfoOf(m) {
  if (!m) return null;
  if (m.replyTo && m.replyTo.messageId) {
    return { id: m.replyTo.messageId, sender: m.replyTo.sender || 'user', snippet: m.replyTo.snippet || '' };
  }
  const mine = m.senderId === (state.me && state.me.id);
  return { id: m.id, sender: mine ? 'You' : (m.sender || 'user'), snippet: String(m.body || '').slice(0, 80) };
}

function ensureReplyBar() {
  let bar = document.getElementById('reply-bar');
  if (bar) return bar;
  const form = document.getElementById('form-send');
  bar = document.createElement('div');
  bar.id = 'reply-bar';
  bar.hidden = true;
  form.parentNode.insertBefore(bar, form);
  return bar;
}

function startReply(m) {
  const info = replyInfoOf(m);
  if (!info || !info.id) return;
  state.replyTo = info;
  const bar = ensureReplyBar();
  bar.hidden = false;
  bar.innerHTML = '';
  const q = document.createElement('div');
  q.className = 'reply-quote';
  const nm = document.createElement('div');
  nm.className = 'reply-quote-name';
  nm.textContent = info.sender;
  const sn = document.createElement('div');
  sn.className = 'reply-quote-snippet';
  sn.textContent = info.snippet || '(message)';
  q.appendChild(nm); q.appendChild(sn);
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'reply-cancel'; x.textContent = '✕';
  x.onclick = cancelReply;
  bar.appendChild(q); bar.appendChild(x);
  document.getElementById('input-message').focus();
}

function cancelReply() {
  state.replyTo = null;
  const bar = document.getElementById('reply-bar');
  if (bar) { bar.hidden = true; bar.innerHTML = ''; }
}

function replyQuoteHtml(m) {
  const r = m.replyTo;
  if (!r || !r.messageId) return '';
  const nm = esc(r.sender || 'user');
  const sn = esc(r.snippet || '(message)');
  return `<div class="quote-block" data-quote="${r.messageId}"><div class="quote-name">${nm}</div><div class="quote-snippet">${sn}</div></div>`;
}

function jumpToMessage(id) {
  const el = document.querySelector(`.bubble[data-id="${id}"]`);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('quote-flash');
  setTimeout(() => el.classList.remove('quote-flash'), 1200);
}

async function reactTo(m, emoji) {
  hideReactPicker();
  try {
    // session cookie authenticates the web UI (server falls back to it)
    const data = await api('/api/message/react', {
      method: 'POST',
      body: JSON.stringify({ messageId: m.id, emoji, scope: msgScope() }),
    });
    m.reactions = data.reactions;
    renderMessages();
  } catch (err) {
    // transient — picker already closed; stay quiet
  }
}

// ---------------------------------------------------------------- edit message (web)

const EDIT_WINDOW_MS = 15 * 60 * 1000;

function canEditMessage(m) {
  return !!(m && m.id && state.me && m.senderId === state.me.id &&
    (!m.kind || m.kind === 'text') && // v6.8: text only — voice notes can't be edited
    (Date.now() - m.createdAt < EDIT_WINDOW_MS));
}

function startInlineEdit(m) {
  const b = document.querySelector(`.bubble[data-id="${m.id}"]`);
  if (!b) return;
  b.classList.add('editing');
  const ta = document.createElement('textarea');
  ta.className = 'edit-box';
  ta.value = m.body;
  const bar = document.createElement('div');
  bar.className = 'edit-bar';
  const save = document.createElement('button');
  save.type = 'button'; save.className = 'edit-save'; save.textContent = 'Save';
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.className = 'edit-cancel'; cancel.textContent = 'Cancel';
  bar.append(save, cancel);
  b.innerHTML = '';
  b.append(ta, bar);
  ta.focus();
  try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch {}
  cancel.onclick = () => renderMessages();
  save.onclick = async () => {
    const text = ta.value.trim();
    if (!text || text.length > 2000) { ta.focus(); return; }
    save.disabled = true;
    try {
      const data = await api('/api/message/edit', {
        method: 'POST',
        body: JSON.stringify({ messageId: m.id, newText: text, scope: msgScope() }),
      });
      m.body = data.newText;
      m.edited = true;
      m.editedAt = data.editedAt;
      renderMessages();
      loadChats(); // chat preview may still show the old text
    } catch (err) {
      save.disabled = false;
      alert(err.message);
    }
  };
}

// ---------------------------------------------------------------- delete message (web)

const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000; // delete-for-everyone: sender only, 48h

function canDeleteEveryone(m) {
  return !!(m && m.id && state.me && m.senderId === state.me.id &&
    (Date.now() - m.createdAt < DELETE_WINDOW_MS));
}

function deleteMessageDialog(m) {
  if (!m || !m.id || m.deleted) return;
  const mine = m.senderId === state.me.id;
  if (mine && canDeleteEveryone(m)) {
    if (window.confirm('Delete this message for everyone?\n\nOK = everyone · Cancel = only for me')) {
      doWebDelete(m, 'everyone');
    } else if (window.confirm('Delete this message for you only?')) {
      doWebDelete(m, 'me');
    }
  } else if (mine) {
    if (window.confirm('Delete-for-everyone has expired for this message (48h).\n\nDelete it for you only?')) {
      doWebDelete(m, 'me');
    }
  } else {
    if (window.confirm('Delete this message for you?\n\nThe other person will still see it.')) {
      doWebDelete(m, 'me');
    }
  }
}

async function doWebDelete(m, mode) {
  try {
    await api('/api/message/delete', {
      method: 'POST',
      body: JSON.stringify({ messageId: m.id, mode, scope: msgScope() }),
    });
    if (mode === 'everyone') {
      m.deleted = true;
      m.body = '🚫 This message was deleted';
      m.reactions = {};
      m.data = null;
    } else {
      state.active.messages = state.active.messages.filter((x) => x.id !== m.id);
    }
    renderMessages();
    loadChats();
    loadGroups();
  } catch (err) {
    alert(err.message);
  }
}

// ---------------------------------------------------------------- voice notes (web, v6.8)

const VOICE_MAX_SEC = 120; // client-side cap: 2 minutes
let voiceAudio = null;
let voicePlayingUid = null;
let recStream = null, recRecorder = null, recChunks = [], recStartTs = 0;
let recTimerInt = null, recMime = '', recStopping = false;

function voicePreview(m) {
  if (!m || m.kind !== 'audio') return null;
  return '🎤 Voice note' + (m.durationSec ? ' (' + fmtDur(m.durationSec) + ')' : '');
}

function playVoiceNote(m, btn) {
  const uid = String(m.id != null ? m.id : m.tempId);
  if (voiceAudio && voicePlayingUid === uid) {
    if (voiceAudio.paused) { voiceAudio.play().catch(() => {}); btn.textContent = '⏸'; }
    else { voiceAudio.pause(); btn.textContent = '▶'; }
    return;
  }
  stopVoiceNote();
  const mime = m.mime || 'audio/mp4';
  voiceAudio = new Audio('data:' + mime + ';base64,' + m.data);
  voicePlayingUid = uid;
  const fill = document.querySelector('[data-vfill="' + uid + '"]');
  voiceAudio.addEventListener('timeupdate', () => {
    if (fill && voiceAudio && voiceAudio.duration) {
      fill.style.width = (voiceAudio.currentTime / voiceAudio.duration * 100) + '%';
    }
  });
  const reset = () => {
    btn.textContent = '▶';
    if (fill) fill.style.width = '0%';
    if (voicePlayingUid === uid) voicePlayingUid = null;
  };
  voiceAudio.addEventListener('ended', reset);
  voiceAudio.addEventListener('error', reset);
  voiceAudio.play().then(() => { btn.textContent = '⏸'; }).catch(() => { btn.textContent = '▶'; voicePlayingUid = null; });
}

function stopVoiceNote() {
  if (voiceAudio) { try { voiceAudio.pause(); } catch {} voiceAudio = null; }
  voicePlayingUid = null;
  document.querySelectorAll('.voice-play').forEach((el) => { el.textContent = '▶'; });
  document.querySelectorAll('.voice-fill').forEach((el) => { el.style.width = '0%'; });
}

function cleanupRec() {
  if (recStream) { recStream.getTracks().forEach((t) => { try { t.stop(); } catch {} }); recStream = null; }
  recRecorder = null;
  recStopping = false;
}

function blobToBase64(blob) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : '');
    };
    fr.onerror = () => resolve('');
    fr.readAsDataURL(blob);
  });
}

async function startWebRecording() {
  if (!state.active || recRecorder) return;
  if (!window.MediaRecorder || !navigator.mediaDevices) {
    alert('Voice notes are not supported in this browser.');
    return;
  }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    alert("Couldn't access the microphone.");
    return;
  }
  recChunks = [];
  recMime = '';
  if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) recMime = 'audio/webm;codecs=opus';
  else if (MediaRecorder.isTypeSupported('audio/mp4')) recMime = 'audio/mp4';
  try {
    recRecorder = recMime ? new MediaRecorder(recStream, { mimeType: recMime }) : new MediaRecorder(recStream);
  } catch {
    cleanupRec();
    alert("Couldn't start recording.");
    return;
  }
  recStopping = false;
  recRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
  recRecorder.onstop = onRecStopped;
  recRecorder.start(250);
  recStartTs = Date.now();
  $('btn-mic').classList.add('recording');
  const input = $('input-message');
  input.disabled = true;
  input.placeholder = '● 0:00 — release to send';
  recTimerInt = setInterval(() => {
    const s = Math.floor((Date.now() - recStartTs) / 1000);
    input.placeholder = '● ' + fmtDur(s) + ' — release to send';
    if (s >= VOICE_MAX_SEC) stopWebRecording(); // auto-stop at 2 minutes
  }, 500);
}

function stopWebRecording() {
  if (!recRecorder || recStopping) return;
  recStopping = true;
  clearInterval(recTimerInt);
  recTimerInt = null;
  try { recRecorder.stop(); } catch { onRecStopped(); }
}

async function onRecStopped() {
  const btn = $('btn-mic');
  if (btn) btn.classList.remove('recording');
  const input = $('input-message');
  if (input) { input.disabled = false; input.placeholder = 'Type a message'; }
  const secs = Math.round((Date.now() - recStartTs) / 1000);
  const chunks = recChunks;
  recChunks = [];
  const mime = recMime;
  cleanupRec();
  if (secs < 1 || !chunks.length) return;
  const b64 = await blobToBase64(new Blob(chunks, { type: mime || 'audio/webm' }));
  if (!b64 || b64.length > 1400000) { // ~1MB decoded cap
    alert('Voice note too long — keep it under 2 minutes.');
    return;
  }
  sendVoiceNote(b64, mime || 'audio/webm', Math.min(secs, VOICE_MAX_SEC));
}

function sendVoiceNote(b64, mime, secs) {
  if (!state.active) return;
  const tempId = 't' + (++state.tempSeq);
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: '', kind: 'audio',
    data: b64, mime, durationSec: secs, status: 0, createdAt: Date.now(),
  };
  addOptimistic(optimistic);
  // v7.1: group voice notes ride the group-message frame.
  const payload = (state.active.kind === 'group')
    ? { type: 'group-message', groupId: state.active.groupId, kind: 'audio', data: b64, mime, durationSec: secs, tempId }
    : { type: 'send', to: state.active.partnerId, kind: 'audio', data: b64, mime, durationSec: secs, tempId };
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
}

function wireMicButton() {
  const mic = $('btn-mic');
  if (!mic || mic.dataset.wired) return;
  mic.dataset.wired = '1';
  mic.addEventListener('mousedown', (e) => { e.preventDefault(); startWebRecording(); });
  mic.addEventListener('mouseup', () => stopWebRecording());
  mic.addEventListener('mouseleave', () => stopWebRecording());
  mic.addEventListener('touchstart', (e) => { e.preventDefault(); startWebRecording(); }, { passive: false });
  mic.addEventListener('touchend', (e) => { e.preventDefault(); stopWebRecording(); });
  mic.addEventListener('touchcancel', () => stopWebRecording());
  mic.addEventListener('contextmenu', (e) => e.preventDefault());
  // delegated voice-play clicks (bubbles re-render, so delegation is sturdier)
  $('messages').addEventListener('click', (ev) => {
    const vp = ev.target.closest('.voice-play');
    if (!vp || !state.active) return;
    const uid = vp.dataset.vplay;
    const m = state.active.messages.find(
      (x) => String(x.id) === uid || String(x.tempId) === uid);
    if (m && m.data) { ev.stopPropagation(); playVoiceNote(m, vp); }
  });
}

// --- sending

let typingSent = false;
let typingStopTimer = null;

// v7.1: typing target depends on conversation kind.
function typingPayload(typing) {
  if (!state.active) return null;
  if (state.active.kind === 'group') {
    return { type: 'typing', groupId: state.active.groupId, typing };
  }
  return { type: 'typing', to: state.active.partnerId, typing };
}

$('input-message').addEventListener('input', () => {
  if (!state.active) return;
  if (!typingSent) {
    wsSend(typingPayload(true));
    typingSent = true;
  }
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(() => {
    if (state.active) wsSend(typingPayload(false));
    typingSent = false;
  }, 1500);
});

$('form-send').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('input-message').value.trim();
  if (!text || !state.active) return;
  const tempId = 't' + (++state.tempSeq);
  const replyTo = state.replyTo; // v6.7: may be null
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: text, status: 0,
    createdAt: Date.now(),
  };
  if (replyTo) optimistic.replyTo = { messageId: replyTo.id, sender: replyTo.sender, snippet: replyTo.snippet, deleted: false };
  addOptimistic(optimistic);
  $('input-message').value = '';
  cancelReply();
  clearTimeout(typingStopTimer);
  if (typingSent) { wsSend(typingPayload(false)); typingSent = false; }

  // v7.1: group sends use the group-message frame.
  let payload;
  if (state.active.kind === 'group') {
    payload = { type: 'group-message', groupId: state.active.groupId, text, tempId };
  } else {
    payload = { type: 'send', to: state.active.partnerId, text, tempId };
  }
  if (replyTo) payload.replyTo = replyTo.id;
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
});

// ---------------------------------------------------------------- ws events

function handleWs(msg) {
  switch (msg.type) {
    case 'init':
      state.online = new Set(msg.online);
      renderChats();
      refreshConvoHeader();
      break;

    case 'presence': {
      if (msg.online) state.online.add(msg.userId);
      else state.online.delete(msg.userId);
      renderChats();
      refreshConvoHeader();
      break;
    }

    case 'sent': {
      // server acknowledged our optimistic message
      clearAckWatchdog(msg.tempId); // v8.3.1
      forgetPending(msg.tempId); // v8.3.1
      const m = state.active?.messages.find((x) => x.tempId === msg.tempId);
      if (m) {
        Object.assign(m, msg.message);
        m.failed = false; // v8.3.1: a late ack clears a watchdog failure
        delete m.tempId;
        renderMessages();
        loadChats();
        loadGroups(); // v7.1
      }
      break;
    }

    case 'error': {
      // v8.3.1: server rejected the send (e.g. TTL over the 7-day cap) —
      // mark the bubble failed instead of leaving it "pending" forever.
      clearAckWatchdog(msg.tempId);
      const m = state.active?.messages.find((x) => x.tempId === msg.tempId);
      if (m) markFailed(msg.tempId, msg.error || 'invalid_message');
      else if (msg.error === 'too_large') alert('That file is too large to send.');
      break;
    }

    case 'message': {
      const m = msg.message;
      const fromId = m.from ?? m.senderId;
      const shown = appendIncoming({ ...m, senderId: fromId });
      if (!shown) {
        // fetch the sender's username for the preview badge
        bumpUnread(fromId, msg.fromName || 'user', m);
        // refresh to get the real username in the list
        loadChats();
      } else {
        loadChats();
      }
      break;
    }

    case 'receipt':
      applyReceipt(msg.ids || [], msg.status || 0);
      break;

    case 'message-reaction': {
      const m = state.active?.messages.find((x) => x.id === msg.messageId);
      if (m) {
        m.reactions = msg.reactions || {};
        renderMessages();
      }
      break;
    }

    case 'reaction': {
      // v8.3: DM reactions arrive over WS as type 'reaction' (server relay);
      // same handling as the HTTP 'message-reaction' broadcast.
      const m = state.active?.messages.find((x) => x.id === msg.msgId);
      if (m) {
        m.reactions = msg.reactions || {};
        renderMessages();
      }
      break;
    }

    case 'message-edited': {
      const m = state.active?.messages.find((x) => x.id === msg.messageId);
      if (m) {
        m.body = msg.newText;
        m.edited = true;
        m.editedAt = msg.editedAt;
        renderMessages();
        loadChats();
        loadGroups(); // v7.1
      }
      break;
    }

    case 'message-deleted': {
      const m = state.active?.messages.find((x) => x.id === msg.messageId);
      if (m) {
        m.deleted = true;
        m.body = '🚫 This message was deleted';
        m.reactions = {};
        m.data = null;
        renderMessages();
        loadChats();
        loadGroups(); // v7.1
      }
      break;
    }

    case 'group-message': {
      // v7.1: live group message
      const m = msg.message;
      const gid = String(msg.groupId || (m && m.groupId) || '');
      const shown = appendGroupIncoming({ ...m, groupId: gid });
      if (!shown) {
        bumpGroupUnread(gid, { ...m, groupId: gid });
      } else {
        loadGroups();
      }
      break;
    }

    case 'error': {
      if (msg.error === 'bad_reply_to' && state.active) {
        // v6.7: server rejected our reply — drop the optimistic bubble.
        state.active.messages = state.active.messages.filter((x) => x.tempId !== msg.tempId);
        renderMessages();
        alert("Couldn't send reply — the quoted message is gone.");
      } else if (msg.error === 'too_large' && state.active) {
        // v8.3: photo over the 1 MB server cap — drop the optimistic bubble.
        state.active.messages = state.active.messages.filter((x) => x.tempId !== msg.tempId);
        renderMessages();
        alert('That photo is too large — the server caps media at 1 MB.');
      }
      break;
    }

    case 'typing': {
      // v7.1: group typing carries groupId + fromName.
      if (msg.groupId) {
        const gid = String(msg.groupId);
        if (!state.groupTyping.has(gid)) state.groupTyping.set(gid, new Map());
        const tm = state.groupTyping.get(gid);
        const who = msg.fromName || 'Someone';
        if (tm.has(who)) clearTimeout(tm.get(who));
        if (msg.typing) {
          tm.set(who, setTimeout(() => {
            tm.delete(who);
            refreshGroupHeader();
          }, 4000));
        } else {
          tm.delete(who);
        }
        refreshGroupHeader();
        break;
      }
      if (state.typing.has(msg.from)) clearTimeout(state.typing.get(msg.from));
      if (msg.typing) {
        const t = setTimeout(() => {
          state.typing.delete(msg.from);
          refreshConvoHeader();
          $('typing-line').hidden = true;
        }, 4000);
        state.typing.set(msg.from, t);
      } else {
        state.typing.delete(msg.from);
      }
      if (state.active && state.active.partnerId === msg.from) {
        refreshConvoHeader();
        const line = $('typing-line');
        if (msg.typing) {
          line.textContent = `${state.active.username} is typing…`;
          line.hidden = false;
        } else {
          line.hidden = true;
        }
      }
      break;
    }
  }
}

// ---------------------------------------------------------------- status / stories (v7.2)

const STATUS_BGS = [
  'linear-gradient(135deg,#ffb37c,#1b2a6b)', 'linear-gradient(135deg,#ff6f61,#0b5563)',
  'linear-gradient(135deg,#c3b2f5,#1e4d2b)', 'linear-gradient(135deg,#ffb37c,#0b5563)',
  'linear-gradient(135deg,#ff6f61,#1e4d2b)', 'linear-gradient(135deg,#111122,#2a2a40)',
];
let scBg = 0;
const st = { groups: [], mine: [], viewedIds: new Set() };

function ago(ts) {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}

$('btn-status').onclick = () => { show('view-status'); loadStatus(); };
$('btn-back-status').onclick = () => show('view-chats');
$('btn-addstatus').onclick = () => openStatusCreate();

async function loadStatus() {
  try {
    const feed = await api('/api/status/feed');
    const groups = feed.groups || buildGroups(feed.statuses || []);
    st.viewedIds = new Set();
    for (const g of groups) for (const id of (g.viewed || [])) st.viewedIds.add(String(id));
    st.mine = [];
    st.groups = [];
    for (const g of groups) {
      if (g.mine || (state.me && g.userId === state.me.id)) st.mine = g.items;
      else st.groups.push(g);
    }
    renderStatus();
  } catch (e) { /* keep old list on failure */ }
}

function buildGroups(statuses) {
  const map = new Map();
  for (const s of statuses) {
    const key = s.userId;
    if (!map.has(key)) map.set(key, { userId: s.userId, username: s.username, name: s.name, avatar: s.avatar, items: [], viewed: [], mine: false });
    map.get(key).items.push(s);
  }
  return [...map.values()];
}

function statusViewed(id) { return st.viewedIds.has(String(id)); }

function renderStatus() {
  const mr = $('status-mine-row');
  const nm = state.me ? state.me.username : '?';
  mr.innerHTML = `
    <div class="st-avatar mine" style="background:${avatarColor(nm)}">${esc(nm[0].toUpperCase())}<span class="st-plus">+</span></div>
    <div class="st-meta"><b>My status</b><span>${st.mine.length ? st.mine.length + (st.mine.length === 1 ? ' update' : ' updates') : 'Disappears after 24 hours'}</span></div>`;
  mr.onclick = () => {
    if (st.mine.length) openStatusViewer(st.mine, 0, true);
    else openStatusCreate();
  };
  const ul = $('status-list');
  ul.innerHTML = '';
  $('status-empty').hidden = st.groups.length > 0;
  for (const g of st.groups) {
    const unviewed = g.items.some((s) => !statusViewed(s.statusId));
    const li = document.createElement('li');
    li.className = 'st-row';
    li.innerHTML = `
      <div class="st-avatar${unviewed ? ' ring' : ''}" style="background:${avatarColor(g.username || '?')}">${esc((g.username || '?')[0].toUpperCase())}</div>
      <div class="st-meta"><b>${esc(g.username || '?')}</b><span>${g.items.length > 1 ? g.items.length + ' updates · ' : ''}${ago(g.items[0].ts)}</span></div>`;
    li.onclick = () => openStatusViewer(g.items, 0, false);
    ul.appendChild(li);
  }
}

// ---- viewer ----
let sv = { items: [], index: 0, mine: false, timer: null, progress: 0, paused: false };

function openStatusViewer(items, index, mine) {
  sv = { items, index, mine, timer: null, progress: 0, paused: false };
  $('status-viewer').hidden = false;
  $('sv-viewerlist').hidden = true;
  showStatusItem();
}

function closeStatusViewer() {
  clearInterval(sv.timer);
  $('status-viewer').hidden = true;
}

function showStatusItem() {
  clearInterval(sv.timer);
  sv.progress = 0;
  const s = sv.items[sv.index];
  if (!s) { closeStatusViewer(); return; }
  const segs = $('sv-segments');
  segs.innerHTML = '';
  sv.items.forEach((_, i) => {
    const d = document.createElement('div');
    d.className = 'sv-seg' + (i < sv.index ? ' done' : '');
    d.innerHTML = '<div class="sv-fill"></div>';
    segs.appendChild(d);
  });
  $('sv-name').textContent = s.username || '?';
  $('sv-time').textContent = ago(s.ts);
  const body = $('sv-body');
  body.innerHTML = '';
  body.style.background = STATUS_BGS[Number(s.bg) || 0];
  if (s.kind !== 'text' && s.data) {
    const img = document.createElement('img');
    img.src = 'data:image/jpeg;base64,' + s.data;
    img.className = 'sv-img';
    body.appendChild(img);
  }
  if (s.text) {
    const t = document.createElement('div');
    t.className = 'sv-text';
    t.textContent = s.text;
    body.appendChild(t);
  }
  const isMine = sv.mine;
  $('sv-del').hidden = !isMine;
  $('sv-viewers').hidden = !isMine;
  if (isMine) loadViewerCount(s.statusId);
  else api(`/api/status/${s.statusId}/view`, { method: 'POST' }).catch(() => {});
  sv.timer = setInterval(() => {
    if (sv.paused) return;
    sv.progress += 2;
    const fills = segs.querySelectorAll('.sv-seg .sv-fill');
    if (fills[sv.index]) fills[sv.index].style.width = Math.min(100, sv.progress) + '%';
    if (sv.progress >= 100) svNext();
  }, 100);
}

function svNext() {
  if (sv.index + 1 >= sv.items.length) { closeStatusViewer(); loadStatus(); return; }
  sv.index++;
  showStatusItem();
}
function svPrev() {
  if (sv.index <= 0) { sv.progress = 0; return; }
  sv.index--;
  showStatusItem();
}

async function loadViewerCount(id) {
  try {
    const r = await api(`/api/status/${id}/views`);
    $('sv-count').textContent = (r.views || []).length;
  } catch { $('sv-count').textContent = '0'; }
}

$('sv-close').onclick = () => { closeStatusViewer(); loadStatus(); };
let svDownAt = 0, svDownX = 0;
$('sv-body').addEventListener('pointerdown', (e) => { sv.paused = true; svDownAt = Date.now(); svDownX = e.clientX; });
$('sv-body').addEventListener('pointerup', (e) => {
  sv.paused = false;
  // Quick tap (not a hold): left third = previous, otherwise next.
  if (Date.now() - svDownAt < 350) {
    const r = $('sv-body').getBoundingClientRect();
    if (e.clientX - r.left < r.width / 3) svPrev(); else svNext();
  }
});
$('sv-body').addEventListener('pointercancel', () => { sv.paused = false; });

$('sv-viewers').onclick = async (e) => {
  e.stopPropagation();
  const s = sv.items[sv.index];
  const box = $('sv-viewerlist');
  try {
    const r = await api(`/api/status/${s.statusId}/views`);
    const vs = r.views || [];
    box.innerHTML = '<h4>Viewed by</h4>' + (vs.length
      ? vs.map((v) => `<div class="sv-vrow"><b>${esc(v.name || v.username)}</b><span>${ago(v.viewedAt * 1000)}</span></div>`).join('')
      : '<p class="muted">No views yet.</p>');
  } catch { box.innerHTML = '<p class="muted">Could not load views.</p>'; }
  box.hidden = !box.hidden;
};

$('sv-del').onclick = async (e) => {
  e.stopPropagation();
  const s = sv.items[sv.index];
  if (!confirm('Delete this status?')) return;
  try {
    await api(`/api/status/${s.statusId}`, { method: 'DELETE' });
    sv.items.splice(sv.index, 1);
    if (!sv.items.length) { closeStatusViewer(); loadStatus(); return; }
    if (sv.index >= sv.items.length) sv.index = sv.items.length - 1;
    showStatusItem();
    loadStatus();
  } catch (err) { alert('Could not delete: ' + err.message); }
};

// ---- create ----
function openStatusCreate() {
  scBg = 0;
  $('sc-text').value = '';
  $('sc-file').value = '';
  const bgs = $('sc-bgs');
  bgs.innerHTML = '';
  STATUS_BGS.forEach((g, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-bg' + (i === 0 ? ' sel' : '');
    b.style.background = g;
    b.onclick = () => { scBg = i; [...bgs.children].forEach((c, j) => c.classList.toggle('sel', j === i)); };
    bgs.appendChild(b);
  });
  $('status-create').hidden = false;
}
$('sc-cancel').onclick = () => { $('status-create').hidden = true; };

$('sc-post').onclick = async () => {
  const btn = $('sc-post');
  btn.disabled = true;
  try {
    const file = $('sc-file').files[0];
    const text = $('sc-text').value.trim();
    let kind = 'text', data = null;
    if (file) {
      data = await fileToStatusImage(file);
      kind = 'image';
    } else if (!text) {
      alert('Type something or pick a photo.');
      btn.disabled = false;
      return;
    }
    await api('/api/status', { method: 'POST', body: JSON.stringify({ kind, text, data, bg: scBg }) });
    $('status-create').hidden = true;
    loadStatus();
  } catch (err) { alert('Could not post: ' + err.message); }
  btn.disabled = false;
};

function fileToStatusImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const max = 1280;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      let q = 0.85, out = c.toDataURL('image/jpeg', q);
      while (out.length * 0.75 > 1024 * 1024 && q > 0.4) { q -= 0.15; out = c.toDataURL('image/jpeg', q); }
      if (out.length * 0.75 > 1024 * 1024) return reject(new Error('Photo is too large (1 MB max).'));
      resolve(out.split(',')[1]);
    };
    img.onerror = () => reject(new Error('Could not read that photo.'));
    img.src = url;
  });
}

// ---------------------------------------------------------------- v8.3: stickers

async function loadStickers() {
  try {
    const res = await fetch('/stickers/stickers.json', { cache: 'no-store' });
    const data = await res.json();
    state.stickers = data.stickers || [];
  } catch {
    state.stickers = [];
  }
  renderStickerGrid();
}

function renderStickerGrid() {
  const grid = $('sticker-grid');
  if (!grid) return;
  grid.innerHTML = '';
  for (const st of state.stickers) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'sticker-cell';
    cell.innerHTML = `<img src="/stickers/${st.file}" alt="${esc(st.label)}" /><span>${esc(st.label)}</span>`;
    cell.onclick = () => { playStickerSound(st.id); sendSticker(st); };
    grid.appendChild(cell);
  }
}

function playStickerSound(id) {
  const st = stickerById(id);
  if (!st || !st.sound) return;
  try {
    const a = new Audio('/stickers/' + st.sound);
    a.volume = 0.6;
    a.play().catch(() => {});
  } catch {}
}

async function stickerToBase64(st) {
  const res = await fetch('/stickers/' + st.file);
  const blob = await res.blob();
  return blobToBase64(blob);
}

async function sendSticker(st) {
  if (!state.active) return;
  hideStickerPicker();
  let b64 = '';
  try { b64 = await stickerToBase64(st); } catch { return; }
  if (!b64) return;
  const tempId = 't' + (++state.tempSeq);
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: 'sticker:' + st.id, kind: 'image',
    data: b64, mime: 'image/png', status: 0, createdAt: Date.now(),
  };
  addOptimistic(optimistic);
  const payload = (state.active.kind === 'group')
    ? { type: 'group-message', groupId: state.active.groupId, kind: 'image', data: b64, mime: 'image/png', text: 'sticker:' + st.id, tempId }
    : { type: 'send', to: state.active.partnerId, kind: 'image', data: b64, mime: 'image/png', text: 'sticker:' + st.id, tempId };
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
}

// ---------------------------------------------------------------- v8.3: photo send (attach menu)

function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const max = 1280;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      let q = 0.82, out = c.toDataURL('image/jpeg', q);
      while (out.length * 0.75 > 1024 * 1024 && q > 0.4) { q -= 0.15; out = c.toDataURL('image/jpeg', q); }
      if (out.length * 0.75 > 1024 * 1024) return reject(new Error('Photo is too large (1 MB max).'));
      resolve({ b64: out.split(',')[1], mime: 'image/jpeg' });
    };
    img.onerror = () => reject(new Error('Could not read that photo.'));
    img.src = url;
  });
}

async function sendPhoto(file) {
  if (!state.active || !file) return;
  let img;
  try { img = await fileToImage(file); } catch (err) { alert(err.message); return; }
  const tempId = 't' + (++state.tempSeq);
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: '', kind: 'image',
    data: img.b64, mime: img.mime, status: 0, createdAt: Date.now(),
  };
  addOptimistic(optimistic);
  const payload = (state.active.kind === 'group')
    ? { type: 'group-message', groupId: state.active.groupId, kind: 'image', data: img.b64, mime: img.mime, tempId }
    : { type: 'send', to: state.active.partnerId, kind: 'image', data: img.b64, mime: img.mime, tempId };
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
}

$('file-photo').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) sendPhoto(f);
});

// ---------------------------------------------------------------- v8.3: location (share mine / ask for theirs)

function sendLocationMessage(lat, lng) {
  if (!state.active) return;
  const tempId = 't' + (++state.tempSeq);
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: '', kind: 'location',
    data: JSON.stringify({ lat, lng }), status: 0, createdAt: Date.now(),
  };
  addOptimistic(optimistic);
  const payload = (state.active.kind === 'group')
    ? { type: 'group-message', groupId: state.active.groupId, kind: 'location', data: { lat, lng }, tempId }
    : { type: 'send', to: state.active.partnerId, kind: 'location', data: { lat, lng }, tempId };
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
}

function shareMyLocation() {
  if (!navigator.geolocation) { alert('Location is not supported in this browser.'); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => sendLocationMessage(pos.coords.latitude, pos.coords.longitude),
    () => alert("Couldn't get your location — check the browser's location permission."),
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

function sendLocationRequest() {
  if (!state.active) return;
  const text = LOC_REQ_PREFIX + ' — tap "Share my location" to send yours.';
  const tempId = 't' + (++state.tempSeq);
  const optimistic = {
    id: null, tempId, senderId: state.me.id, body: text, status: 0, createdAt: Date.now(),
  };
  addOptimistic(optimistic);
  const payload = (state.active.kind === 'group')
    ? { type: 'group-message', groupId: state.active.groupId, text, tempId }
    : { type: 'send', to: state.active.partnerId, text, tempId };
  queueSend(payload); // v8.3.1: retry until the socket opens / watchdog fires
}

// ---------------------------------------------------------------- v8.3: attach menu + sticker picker

function hideAttachMenu() { $('attach-menu').hidden = true; }
function hideStickerPicker() { $('sticker-picker').hidden = true; }

$('btn-attach').onclick = (e) => {
  e.stopPropagation();
  hideStickerPicker();
  $('attach-menu').hidden = !$('attach-menu').hidden;
};
$('btn-sticker').onclick = (e) => {
  e.stopPropagation();
  hideAttachMenu();
  const p = $('sticker-picker');
  p.hidden = !p.hidden;
  if (!p.hidden) renderStickerGrid();
};
document.addEventListener('click', (e) => {
  if (!$('attach-menu').hidden && !e.target.closest('#attach-menu') && !e.target.closest('#btn-attach')) hideAttachMenu();
  if (!$('sticker-picker').hidden && !e.target.closest('#sticker-picker') && !e.target.closest('#btn-sticker')) hideStickerPicker();
});
$('attach-menu').addEventListener('click', (e) => {
  const item = e.target.closest('[data-attach]');
  if (!item) return;
  hideAttachMenu();
  const kind = item.dataset.attach;
  if (kind === 'photo') $('file-photo').click();
  else if (kind === 'sticker') { $('sticker-picker').hidden = false; renderStickerGrid(); }
  else if (kind === 'loc') shareMyLocation();
  else if (kind === 'locreq') sendLocationRequest();
  else if (kind === 'schedule') openScheduleModal();
});

// ---------------------------------------------------------------- v8.3: scheduled messages
// Stored in localStorage (per user). They send only while this page is open
// at the due time — the UI says so plainly. Text + optional photo; video is
// not supported by the server (no video kind), so it is not offered.

const SCHED_MAX_DAYS = 14;

function schedKey() { return 'chatly.scheduled.' + (state.me ? state.me.id : 'anon'); }
function loadScheduled() {
  try { return JSON.parse(localStorage.getItem(schedKey()) || '[]'); } catch { return []; }
}
function saveScheduled(list) {
  try { localStorage.setItem(schedKey(), JSON.stringify(list)); } catch {}
}

function schedTarget() {
  if (!state.active) return null;
  if (state.active.kind === 'group') {
    return { kind: 'group', id: String(state.active.groupId), name: state.active.groupName || 'Group' };
  }
  return { kind: 'dm', id: state.active.partnerId, name: state.active.username };
}

function openScheduleModal() {
  const t = schedTarget();
  if (!t) { alert('Open a chat first, then schedule a message.'); return; }
  const dt = $('sched-datetime');
  const now = new Date(Date.now() + 5 * 60 * 1000);
  const max = new Date(Date.now() + SCHED_MAX_DAYS * 24 * 60 * 60 * 1000);
  const fmt = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  dt.min = fmt(now);
  dt.max = fmt(max);
  dt.value = fmt(new Date(Date.now() + 60 * 60 * 1000));
  $('sched-text').value = '';
  $('file-sched-photo').value = '';
  $('sched-photo-name').textContent = '';
  $('schedule-modal').hidden = false;
  setTimeout(() => $('sched-text').focus(), 50);
}
$('sched-close').onclick = () => { $('schedule-modal').hidden = true; };
$('schedule-modal').addEventListener('click', (e) => { if (e.target.id === 'schedule-modal') $('schedule-modal').hidden = true; });
$('file-sched-photo').addEventListener('change', (e) => {
  const f = e.target.files[0];
  $('sched-photo-name').textContent = f ? ('📷 ' + f.name) : '';
});
$('btn-schedule').onclick = () => openScheduleModal();

let schedPhotoB64 = null, schedPhotoMime = null;
$('sched-save').onclick = async () => {
  const t = schedTarget();
  if (!t) return;
  const text = $('sched-text').value.trim();
  const due = new Date($('sched-datetime').value).getTime();
  if (!text && !$('file-sched-photo').files[0]) { alert('Type a message or add a photo.'); return; }
  if (!due || due <= Date.now() + 60 * 1000) { alert('Pick a time at least a minute from now.'); return; }
  if (due > Date.now() + SCHED_MAX_DAYS * 24 * 60 * 60 * 1000) { alert('You can schedule up to 14 days ahead.'); return; }
  let photo = null;
  const f = $('file-sched-photo').files[0];
  if (f) {
    try {
      const img = await fileToImage(f);
      photo = { b64: img.b64, mime: img.mime };
    } catch (err) { alert(err.message); return; }
  }
  const list = loadScheduled();
  list.push({
    id: 'sched-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
    target: t, text, photo, dueAt: due, createdAt: Date.now(),
  });
  saveScheduled(list);
  $('schedule-modal').hidden = true;
  renderSchedList();
  alert('Scheduled for ' + new Date(due).toLocaleString() + '.\nKeep this page open at that time and Chatly will send it.');
};

function startSchedTicker() {
  if (state.schedTimer) return;
  state.schedTimer = setInterval(runDueScheduled, 15000);
  runDueScheduled();
}

function runDueScheduled() {
  if (!state.me) return;
  const now = Date.now();
  let list = loadScheduled();
  const due = list.filter((s) => s.dueAt <= now);
  if (!due.length) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return; // retry next tick
  for (const s of due) {
    const tempId = 't' + (++state.tempSeq);
    let payload;
    if (s.photo) {
      payload = s.target.kind === 'group'
        ? { type: 'group-message', groupId: s.target.id, kind: 'image', data: s.photo.b64, mime: s.photo.mime, text: s.text || '', tempId }
        : { type: 'send', to: s.target.id, kind: 'image', data: s.photo.b64, mime: s.photo.mime, text: s.text || '', tempId };
    } else {
      payload = s.target.kind === 'group'
        ? { type: 'group-message', groupId: s.target.id, text: s.text, tempId }
        : { type: 'send', to: s.target.id, text: s.text, tempId };
    }
    if (wsSend(payload)) {
      list = list.filter((x) => x.id !== s.id);
    }
  }
  saveScheduled(list);
  renderSchedList();
  loadChats();
  loadGroups();
}

function renderSchedList() {
  const box = $('sched-list');
  if (!box) return;
  const list = loadScheduled().sort((a, b) => a.dueAt - b.dueAt);
  if (!list.length) { box.innerHTML = '<div class="set-empty">No scheduled messages.</div>'; return; }
  box.innerHTML = '';
  for (const s of list) {
    const row = document.createElement('div');
    row.className = 'sched-row';
    const txt = document.createElement('div');
    txt.className = 'sr-text';
    const b = document.createElement('b');
    b.textContent = (s.target.kind === 'group' ? '👥 ' : '') + s.target.name + ' · ' + new Date(s.dueAt).toLocaleString();
    const sp = document.createElement('span');
    sp.textContent = (s.photo ? '🖼️ ' : '') + (s.text || 'Photo');
    txt.append(b, sp);
    const cancel = document.createElement('button');
    cancel.className = 'link-btn';
    cancel.textContent = 'Cancel';
    cancel.onclick = (ev) => {
      ev.stopPropagation();
      saveScheduled(loadScheduled().filter((x) => x.id !== s.id));
      renderSchedList();
    };
    row.append(txt, cancel);
    box.appendChild(row);
  }
}

// ---------------------------------------------------------------- v8.3: starred (pinned) messages
// The server has no shared pin flag (it pins chats, not messages), so stars
// are per-user and stored locally — they work on this device.

function starredKey() { return 'chatly.starred.' + (state.me ? state.me.id : 'anon'); }
function loadStarred() {
  try { return JSON.parse(localStorage.getItem(starredKey()) || '[]'); } catch { return []; }
}
function saveStarred(list) {
  try { localStorage.setItem(starredKey(), JSON.stringify(list)); } catch {}
}
function isStarred(m) {
  return !!m && !!m.id && loadStarred().some((s) => String(s.id) === String(m.id) && s.scope === msgScope());
}
function toggleStar(m) {
  if (!m || !m.id) return;
  let list = loadStarred();
  const scope = msgScope();
  if (list.some((s) => String(s.id) === String(m.id) && s.scope === scope)) {
    list = list.filter((s) => !(String(s.id) === String(m.id) && s.scope === scope));
  } else {
    const target = state.active.kind === 'group'
      ? { kind: 'group', id: String(state.active.groupId), name: state.active.groupName || 'Group' }
      : { kind: 'dm', id: state.active.partnerId, name: state.active.username };
    list.unshift({
      id: m.id, scope, target,
      sender: m.senderUsername || m.sender || (m.senderId === state.me.id ? 'You' : 'user'),
      snippet: m.kind === 'audio' ? '🎤 Voice note' : m.kind === 'image'
        ? (stickerIdOf(m) ? '😀 Sticker' : '🖼️ Photo')
        : m.kind === 'location' ? '📍 Location' : String(m.body || '').slice(0, 120),
      createdAt: m.createdAt,
    });
    list = list.slice(0, 100);
  }
  saveStarred(list);
  renderStarredList();
}
function renderStarredList() {
  const box = $('starred-list');
  if (!box) return;
  const list = loadStarred();
  if (!list.length) { box.innerHTML = '<div class="set-empty">No starred messages yet.<br />Long-press a message, then tap “Star message”.</div>'; return; }
  box.innerHTML = '';
  for (const s of list) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'starred-row';
    row.innerHTML = `<span style="font-size:18px">⭐</span><span class="sr-text"><b>${esc(s.target.name)} · ${esc(s.sender)}</b><span>${esc(s.snippet)}</span></span>`;
    row.onclick = async () => {
      if (s.target.kind === 'group') await openGroup(s.target.id);
      else {
        const c = state.chats.find((x) => String(x.partner.id) === String(s.target.id));
        await openChat(s.target.id, c ? c.partner.username : s.target.name);
      }
      jumpToMessage(s.id);
    };
    box.appendChild(row);
  }
}

// ---------------------------------------------------------------- v8.3: rich group descriptions
// Formatting is lightweight markup stored in the group's description field
// (server stores plain text, creator-only edit): **bold**, *italic*,
// [text](https://…), lines starting with "- " become a list. Rendered in
// group info on web; other clients see the plain markup text.

function renderRichDesc(raw) {
  let html = esc(String(raw || ''));
  // links with custom text: [text](url)
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, t, u) =>
    `<a href="${esc(u)}" target="_blank" rel="noopener">${t}</a>`);
  // bold, then italic (avoid clobbering the link markup already inserted)
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  // "- item" lines -> list
  const lines = html.split('\n');
  let out = '', inList = false;
  for (const ln of lines) {
    const item = ln.match(/^[-•]\s+(.*)$/);
    if (item) {
      if (!inList) { out += '<ul>'; inList = true; }
      out += '<li>' + item[1] + '</li>';
    } else {
      if (inList) { out += '</ul>'; inList = false; }
      out += ln + '<br />';
    }
  }
  if (inList) out += '</ul>';
  return out.replace(/(<br \/>)+$/, '');
}

function fmtWrap(textarea, before, after) {
  const start = textarea.selectionStart, end = textarea.selectionEnd;
  const val = textarea.value;
  const sel = val.slice(start, end) || 'text';
  textarea.value = val.slice(0, start) + before + sel + after + val.slice(end);
  textarea.focus();
  textarea.setSelectionRange(start + before.length, start + before.length + sel.length);
}

function openGroupDescEditor(g) {
  closeGroupPanel();
  const m = document.createElement('div');
  m.id = 'gdesc-modal';
  m.className = 'modal-overlay';
  m.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>Edit group description</h3>
        <button class="icon-btn" id="gd-close" aria-label="Close">✕</button></div>
      <div class="fmt-toolbar">
        <button type="button" data-fmt="bold"><b>B</b> Bold</button>
        <button type="button" data-fmt="italic"><i>I</i> Italic</button>
        <button type="button" data-fmt="list">• List</button>
        <button type="button" data-fmt="link">🔗 Link</button>
      </div>
      <textarea id="gd-text" rows="6" maxlength="500" placeholder="Tell members what this group is about…">${esc(g.description || '')}</textarea>
      <p class="muted">Use **bold**, *italic*, "- item" for lists, and [text](https://…) for links.</p>
      <button id="gd-save" class="btn-primary group-btn">Save description</button>
    </div>`;
  document.body.appendChild(m);
  const ta = $('gd-text');
  $('gd-close').onclick = () => { m.remove(); openGroupPanel(); };
  m.addEventListener('click', (e) => { if (e.target === m) { m.remove(); openGroupPanel(); } });
  m.querySelectorAll('[data-fmt]').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.fmt;
      if (k === 'bold') fmtWrap(ta, '**', '**');
      else if (k === 'italic') fmtWrap(ta, '*', '*');
      else if (k === 'link') fmtWrap(ta, '[', '](https://)');
      else if (k === 'list') {
        const start = ta.selectionStart;
        ta.value = ta.value.slice(0, start) + '- ' + ta.value.slice(start);
        ta.focus();
      }
    };
  });
  $('gd-save').onclick = async () => {
    try {
      await api('/api/groups/' + encodeURIComponent(g.groupId) + '/edit', {
        method: 'POST', body: JSON.stringify({ description: ta.value.trim().slice(0, 500) }),
      });
      m.remove();
      await loadGroups();
      openGroupPanel();
    } catch (err) { alert(err.message); }
  };
}

// ---------------------------------------------------------------- v8.3: mention filter + in-chat search + list search

$('btn-mentions').onclick = () => {
  state.mentionOnly = !state.mentionOnly;
  $('btn-mentions').classList.toggle('on', state.mentionOnly);
  renderMessages();
};

$('input-listsearch').addEventListener('input', (e) => {
  state.listQuery = e.target.value;
  renderChats();
});

$('btn-convosearch').onclick = () => {
  const bar = $('convosearch-bar');
  bar.hidden = !bar.hidden;
  if (!bar.hidden) $('input-convosearch').focus();
  else { state.convoQuery = ''; applyConvoSearchMarks(); }
};
$('convosearch-close').onclick = () => {
  $('convosearch-bar').hidden = true;
  $('input-convosearch').value = '';
  state.convoQuery = '';
  applyConvoSearchMarks();
};
$('input-convosearch').addEventListener('input', (e) => {
  state.convoQuery = e.target.value;
  state.convoHits = [];
  state.convoHitIdx = 0;
  applyConvoSearchMarks();
  if (state.convoHits.length) jumpToConvoHit(0);
});
$('input-convosearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && state.convoHits.length) {
    e.preventDefault();
    state.convoHitIdx = (state.convoHitIdx + 1) % state.convoHits.length;
    jumpToConvoHit(state.convoHitIdx);
  }
});
function applyConvoSearchMarks() {
  const q = (state.convoQuery || '').trim().toLowerCase();
  state.convoHits = [];
  document.querySelectorAll('.bubble').forEach((el) => el.classList.remove('search-hit'));
  if (!q || !state.active) { $('convosearch-count').textContent = ''; return; }
  for (const m of state.active.messages) {
    const body = String(m.body || '').toLowerCase();
    if (body.includes(q)) state.convoHits.push(m.id);
  }
  $('convosearch-count').textContent = state.convoHits.length
    ? `${state.convoHits.length} match${state.convoHits.length === 1 ? '' : 'es'}`
    : 'No matches';
}
function jumpToConvoHit(idx) {
  const id = state.convoHits[idx];
  if (id == null) return;
  document.querySelectorAll('.bubble').forEach((el) => el.classList.remove('search-hit'));
  const el = document.querySelector(`.bubble[data-id="${id}"]`);
  if (!el) return;
  el.classList.add('search-hit');
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  $('convosearch-count').textContent = `${idx + 1} of ${state.convoHits.length}`;
}

// ---------------------------------------------------------------- v8.3: settings (segmented profile view)

function renderSettingsLists() {
  renderStarredList();
  renderSchedList();
  loadBlockedList();
}

async function loadBlockedList() {
  const box = $('blocked-list');
  if (!box) return;
  try {
    const data = await api('/api/blocked');
    const names = data.blocked || [];
    if (!names.length) { box.innerHTML = '<div class="set-empty">Nobody blocked.</div>'; return; }
    box.innerHTML = '';
    for (const n of names) {
      const row = document.createElement('div');
      row.className = 'set-row';
      const lab = document.createElement('div');
      lab.className = 'set-label';
      lab.innerHTML = `<b>${esc(n)}</b>`;
      const un = document.createElement('button');
      un.className = 'link-btn';
      un.textContent = 'Unblock';
      un.onclick = async () => {
        try { await api('/api/unblock', { method: 'POST', body: JSON.stringify({ username: n }) }); loadBlockedList(); }
        catch (err) { alert(err.message); }
      };
      row.append(lab, un);
      box.appendChild(row);
    }
  } catch {
    box.innerHTML = '<div class="set-empty">Could not load blocked list.</div>';
  }
}

$('btn-save-profile').onclick = async () => {
  const btn = $('btn-save-profile');
  btn.disabled = true;
  try {
    const data = await api('/api/set-profile', {
      method: 'POST',
      body: JSON.stringify({ name: $('set-name').value.trim(), bio: $('set-bio').value.trim() }),
    });
    if (state.meExtra) { state.meExtra.name = data.profile.name; state.meExtra.bio = data.profile.bio; }
    $('profile-username').textContent = data.profile.name || state.me.username;
    alert('Profile saved.');
  } catch (err) { alert(err.message); }
  btn.disabled = false;
};

for (const key of ['lastseen', 'photo', 'about']) {
  $('set-privacy-' + key).addEventListener('change', async (e) => {
    try {
      await api('/api/set-privacy', { method: 'POST', body: JSON.stringify({ [key === 'lastseen' ? 'lastSeen' : key]: e.target.value }) });
    } catch (err) { alert(err.message); }
  });
}

// ---------------------------------------------------------------- profile / nav

$('btn-back').onclick = () => { state.active = null; show('view-chats'); loadChats(); };
$('btn-back-profile').onclick = () => show('view-chats');
$('btn-profile').onclick = () => { show('view-profile'); renderSettingsLists(); };

// v7.0: chat export — download full DM history as text or JSON (server endpoint).
$('btn-export').onclick = () => {
  if (!state.active) return;
  const pick = prompt('Export chat as:\n1 — Text (.txt)\n2 — JSON (.json)', '1');
  if (pick === null) return;
  const format = String(pick).trim() === '2' ? 'json' : 'text';
  const a = document.createElement('a');
  a.href = `/api/export/chat/${state.active.partnerId}?format=${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
};

function renderProfile() {
  if (!state.me) return;
  $('profile-username').textContent = (state.meExtra && state.meExtra.name) || state.me.username;
  const av = $('profile-avatar');
  av.style.background = avatarColor(state.me.username);
  av.textContent = state.me.username[0].toUpperCase();
  // v8.3: settings fields from /api/me.
  if (state.meExtra) {
    $('profile-email').textContent = state.meExtra.email || '';
    $('set-name').value = state.meExtra.name || state.me.username;
    $('set-bio').value = state.meExtra.bio || '';
    const priv = state.meExtra.privacy || {};
    if (priv.lastSeen) $('set-privacy-lastseen').value = priv.lastSeen;
    if (priv.photo) $('set-privacy-photo').value = priv.photo;
    if (priv.about) $('set-privacy-about').value = priv.about;
  }
  renderSettingsLists();
}

$('btn-logout').onclick = async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  clearSendState(); // v8.3.1: drop queued sends + ack timers
  state.sessionExpired = false;
  state.me = null;
  state.meExtra = null;
  state.active = null;
  state.chats = [];
  state.groups = [];
  if (state.ws) { try { state.ws.close(); } catch {} }
  clearTimeout(state.wsTimer);
  clearInterval(state.schedTimer);
  state.schedTimer = null;
  $('input-login').value = '';
  $('input-password').value = '';
  $('input-code').value = '';
  showAuthStep('login');
  show('view-auth');
};

// v8.3.1: show-password eye on the login form.
$('toggle-password').onclick = () => {
  const input = $('input-password');
  const eye = $('toggle-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  eye.textContent = show ? '🙈' : '👁';
  eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
};

// ---------------------------------------------------------------- start

wireMicButton();
boot();
