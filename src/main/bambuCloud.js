// Bambu Lab account sign-in for the cloud connection (works without "LAN only" mode).
// The same sign-in Bambu Handy and the Home Assistant integration use: e-mail + password,
// then, if Bambu asks, a code from the e-mail or a 2FA code. The password is never stored:
// only the access token (valid about 3 months), DPAPI-encrypted like the other keys.
// Requests go through Chromium's network stack (Electron session), which Bambu's Cloudflare accepts.
const { session } = require('electron');

const HOSTS = {
  global: { api: 'https://api.bambulab.com', web: 'https://bambulab.com', mqtt: 'us.mqtt.bambulab.com' },
  china: { api: 'https://api.bambulab.cn', web: 'https://bambulab.cn', mqtt: 'cn.mqtt.bambulab.com' },
};
const hosts = (region) => HOSTS[region] || HOSTS.global;

const HEADERS = {
  'Content-Type': 'application/json',
  'X-BBL-Client-Name': 'Jarvis',
  'X-BBL-Client-Type': 'homeautomation',
  'X-BBL-Client-Version': '01.00.00.00',
  'X-BBL-Language': 'ru-RU',
  'X-BBL-OS-Type': 'windows',
};

let ses = null;
const net = () => {
  if (!ses) ses = session.fromPartition('bambu-login'); // in memory: nothing is left on disk
  return ses;
};

async function call(url, { method = 'GET', body, token, headers = {} } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    res = await net().fetch(url, {
      method,
      headers: { ...HEADERS, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body == null ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
      credentials: 'include',
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'сервер Bambu не отвечает' : `нет связи с Bambu (${e.message})`);
  } finally { clearTimeout(t); }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* HTML */ }
  if (res.status === 403 && /cloudflare/i.test(text)) throw new Error('Bambu временно не пускает: попробуй через несколько минут');
  if (res.status === 429) throw new Error('слишком много попыток входа, подожди пару минут');
  return { status: res.status, json, text };
}

const fail = (r, what) => {
  const m = r.json && (r.json.message || r.json.error);
  return new Error(`${what}: ${m && m !== 'success' ? m : `ответ ${r.status}`}`);
};

// Step 1. Returns { token } or { need: 'code' } (a code was e-mailed) or { need: 'tfa', tfaKey }.
async function login({ email, password, region }) {
  email = String(email || '').trim();
  if (!email || !password) throw new Error('Нужны почта и пароль от аккаунта Bambu Lab');
  const h = hosts(region);
  const r = await call(`${h.api}/v1/user-service/user/login`, { method: 'POST', body: { account: email, password, apiError: '' } });
  if (r.status === 400 || r.status === 401) throw new Error('Bambu не принял почту или пароль');
  if (r.status !== 200 || !r.json) throw fail(r, 'Вход не удался');
  if (r.json.accessToken) return { token: r.json.accessToken };
  if (r.json.loginType === 'verifyCode') { await sendCode({ email, region }); return { need: 'code' }; }
  if (r.json.loginType === 'tfa') return { need: 'tfa', tfaKey: r.json.tfaKey };
  throw fail(r, 'Вход не удался');
}

async function sendCode({ email, region }) {
  const r = await call(`${hosts(region).api}/v1/user-service/user/sendemail/code`, { method: 'POST', body: { email: String(email).trim(), type: 'codeLogin' } });
  if (r.status !== 200) throw fail(r, 'Не удалось отправить код на почту');
}

// Step 2a: the code from the e-mail.
async function loginCode({ email, code, region }) {
  const r = await call(`${hosts(region).api}/v1/user-service/user/login`, { method: 'POST', body: { account: String(email).trim(), code: String(code).trim() } });
  if (r.status === 200 && r.json && r.json.accessToken) return { token: r.json.accessToken };
  if (r.status === 400 && r.json && r.json.code === 1) { await sendCode({ email, region }); throw new Error('Код устарел. Я отправил новый, проверь почту'); }
  if (r.status === 400) throw new Error('Неверный код');
  throw fail(r, 'Вход по коду не удался');
}

// Step 2b: two-factor code (authenticator app). The site sets the token as a cookie.
async function loginTfa({ tfaKey, code, region }) {
  const h = hosts(region);
  const s = net();
  const c = await call(`${h.web}/api/csrf`);
  if (c.status >= 400) throw new Error('Bambu не дал войти с 2FA, попробуй вход по коду из письма');
  const csrf = (await s.cookies.get({ url: h.web, name: 'bbl_csrf_token' }))[0];
  if (!csrf) throw new Error('Bambu не дал войти с 2FA, попробуй ещё раз');
  const r = await call(`${h.web}/api/sign-in/tfa`, { method: 'POST', body: { tfaKey, tfaCode: String(code).trim() }, headers: { 'x-bbl-csrf-token': csrf.value } });
  if (r.status === 400) throw new Error('Неверный код 2FA');
  if (r.status !== 200) throw fail(r, 'Вход с 2FA не удался');
  const tok = (await s.cookies.get({ url: h.web, name: 'token' }))[0];
  if (!tok) throw new Error('Bambu не выдал доступ после 2FA');
  return { token: tok.value };
}

// After sign-in: the account id (the MQTT user) and the printers bound to the account.
async function account({ token, region }) {
  const h = hosts(region);
  const p = await call(`${h.api}/v1/design-user-service/my/preference`, { token });
  if (p.status === 401) throw new Error('Вход в Bambu устарел, войди заново');
  if (!p.json || p.json.uid == null) throw fail(p, 'Не удалось узнать аккаунт');
  const b = await call(`${h.api}/v1/iot-service/api/user/bind`, { token });
  if (!b.json || !Array.isArray(b.json.devices)) throw fail(b, 'Не удалось получить список принтеров');
  const devices = b.json.devices.map((d) => ({
    id: String(d.dev_id || ''),
    name: String(d.name || d.dev_product_name || d.dev_id || ''),
    model: String(d.dev_product_name || d.dev_model_name || ''),
    online: !!d.online,
  })).filter((d) => d.id);
  await net().clearStorageData().catch(() => {}); // drop the login cookies
  return { uid: String(p.json.uid), devices };
}

module.exports = { login, loginCode, loginTfa, account, hosts };
