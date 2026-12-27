// Cloudflare Worker for Glance.
// Routes:
//   /chart?s=AAPL&r=1d|5d|1y|5y, /news?s=AAPL, /search?q=apple   (Yahoo Finance proxy)
//   /govee/<path>      Govee API pass-through. The key comes from the app in X-Govee-Key.
//   /sched             GET or PUT light schedules (stored in KV, protected by the Govee key)
//   /sched/run         POST {id} to run one schedule now (test button)
//   /eccc?bbox=...     Environment Canada city page weather pass-through (fallback if direct fetch fails)
//   /push/key          public key the app needs to subscribe to notifications
//   /rem               PUT {id, sub, items:[{id, at, text}]} upcoming reminders for one phone (same Govee key check)
//   /rem/test          POST {id} to send a test notification to that phone
// Cron trigger (every minute) runs due schedules and sends due reminders.
// KV: cfg = light schedules, rem = reminders per phone, remsent = recently sent ids, vapid = push signing key.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Govee-Key',
  'Content-Type': 'application/json'
};
const GOVEE = /^(user|device)\/[a-z-]+$/;
const GAPI = 'https://openapi.api.govee.com/router/api/v1/';
const TZ = 'America/Toronto';
const j = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: CORS });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (u.pathname.startsWith('/govee/')) {
      const p = u.pathname.slice(7);
      const key = req.headers.get('X-Govee-Key') || '';
      if (!GOVEE.test(p) || !key) return j({ error: 'bad govee request' }, 400);
      const r = await fetch(GAPI + p, {
        method: req.method === 'POST' ? 'POST' : 'GET',
        headers: { 'Govee-API-Key': key, 'Content-Type': 'application/json' },
        body: req.method === 'POST' ? await req.text() : undefined
      });
      return new Response(await r.text(), { status: r.status, headers: CORS });
    }

    if (u.pathname === '/eccc') {
      const bb = (u.searchParams.get('bbox') || '').trim();
      if (!/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/.test(bb)) return j({ error: 'bad bbox' }, 400);
      const r = await fetch(`https://api.weather.gc.ca/collections/citypageweather-realtime/items?f=json&lang=en&limit=30&bbox=${bb}`, { cf: { cacheTtl: 300, cacheEverything: true } });
      return new Response(await r.text(), { status: r.status, headers: CORS });
    }

    if (u.pathname === '/push/key' || u.pathname === '/rem' || u.pathname === '/rem/test') {
      if (!env.SCHED) return j({ error: 'storage not set up' }, 500);
      const key = (req.headers.get('X-Govee-Key') || '').trim();
      if (key.length < 8) return j({ error: 'missing key' }, 401);
      const cfg = await env.SCHED.get('cfg', 'json');
      if (cfg ? cfg.key !== key : u.pathname !== '/push/key') return j({ error: cfg ? 'wrong key' : 'no schedules' }, 403);
      const vapid = await env.SCHED.get('vapid', 'json');
      if (!vapid) return j({ error: 'push not set up' }, 500);
      if (u.pathname === '/push/key') return j({ key: vapid.pub });
      const b = await req.json().catch(() => null);
      if (!b || !/^[a-z0-9]{8,40}$/.test(b.id || '')) return j({ error: 'bad body' }, 400);
      const rem = (await env.SCHED.get('rem', 'json')) || {};
      if (u.pathname === '/rem/test' && req.method === 'POST') {
        if (!rem[b.id] || !rem[b.id].sub) return j({ error: 'phone not registered yet' }, 404);
        const st = await push(rem[b.id].sub, { title: 'Glance', body: 'Test notification. Reminders will look like this.', tag: 'test' }, vapid).catch(e => e.message);
        return j({ ok: st >= 200 && st < 300, status: st });
      }
      if (u.pathname !== '/rem' || req.method !== 'PUT') return j({ error: 'not found' }, 404);
      if (!okSub(b.sub) || !Array.isArray(b.items) || b.items.length > 100) return j({ error: 'bad body' }, 400);
      if (!rem[b.id] && Object.keys(rem).length >= 6) {
        // Drop the phone that synced longest ago (reinstalls create a new id).
        delete rem[Object.keys(rem).sort((x, y) => (rem[x].t || 0) - (rem[y].t || 0))[0]];
      }
      // The same browser subscription may only appear once, or reminders would arrive twice.
      for (const k of Object.keys(rem)) if (k !== b.id && rem[k].sub && rem[k].sub.endpoint === b.sub.endpoint) delete rem[k];
      rem[b.id] = { t: Date.now(), sub: { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } }, items: b.items.map(x => ({ id: String(x.id).slice(0, 40), at: +x.at || 0, text: String(x.text || '').slice(0, 500) })) };
      await env.SCHED.put('rem', JSON.stringify(rem));
      return j({ ok: true });
    }

    if (u.pathname === '/sched' || u.pathname === '/sched/run') {
      if (!env.SCHED) return j({ error: 'storage not set up' }, 500);
      const key = (req.headers.get('X-Govee-Key') || '').trim();
      if (key.length < 8) return j({ error: 'missing key' }, 401);
      let cfg = await env.SCHED.get('cfg', 'json');
      if (cfg && cfg.key !== key) return j({ error: 'wrong key' }, 403);
      if (u.pathname === '/sched/run' && req.method === 'POST') {
        if (!cfg) return j({ error: 'no schedules' }, 404);
        const b = await req.json().catch(() => ({}));
        const s = (cfg.s || []).find(x => x.id === b.id);
        if (!s) return j({ error: 'not found' }, 404);
        const res = await runAction(cfg.key, s, s.act === 'fade' ? 1 : null);
        return j({ ok: res.ok, msg: res.msg });
      }
      if (req.method === 'PUT') {
        const b = await req.json().catch(() => null);
        if (!b || !Array.isArray(b.s) || b.s.length > 40) return j({ error: 'bad body' }, 400);
        cfg = { key, s: b.s, lat: +b.lat || 43.7, lon: +b.lon || -79.4, log: (cfg && cfg.log) || [] };
        await env.SCHED.put('cfg', JSON.stringify(cfg));
        return j({ ok: true });
      }
      return j({ s: cfg ? cfg.s : [], log: cfg ? cfg.log : [], sunset: sunsetLocal(cfg ? cfg.lat : 43.7, cfg ? cfg.lon : -79.4) });
    }

    // Yahoo Finance proxy
    const s = (u.searchParams.get('s') || '').trim().slice(0, 15);
    const q = (u.searchParams.get('q') || '').trim().slice(0, 60);
    let target;
    if (u.pathname === '/search') {
      if (!/^[A-Za-z0-9.&' \-]+$/.test(q)) return j({ error: 'bad query' }, 400);
      target = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=6&newsCount=0`;
    } else if (!/^[A-Za-z0-9.\-^=]+$/.test(s)) return j({ error: 'bad ticker' }, 400);
    else if (u.pathname === '/chart') {
      const RG = { '1d': '15m', '5d': '60m', '1mo': '1d', '1y': '1d', '5y': '1wk' };
      const r = RG[u.searchParams.get('r')] ? u.searchParams.get('r') : '1d';
      target = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=${r}&interval=${RG[r]}`;
    }
    else if (u.pathname === '/news') target = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(s)}&quotesCount=0&newsCount=20`;
    else return j({ error: 'not found' }, 404);
    const r = await fetch(target, { headers: { 'User-Agent': UA }, cf: { cacheTtl: 120, cacheEverything: true } });
    return new Response(await r.text(), { status: r.status, headers: CORS });
  },

  async scheduled(event, env, ctx) {
    if (!env.SCHED) return;
    ctx.waitUntil(reminders(env, event.scheduledTime || Date.now()).catch(e => console.log('reminders', e.message)));
    const cfg = await env.SCHED.get('cfg', 'json');
    if (!cfg || !cfg.key || !cfg.s || !cfg.s.length) return;
    const now = localNow(new Date(event.scheduledTime || Date.now()));
    const sunset = sunsetLocal(cfg.lat, cfg.lon);
    const fired = [];
    for (const s of cfg.s) {
      if (!s.on || !Array.isArray(s.days) || s.days.indexOf(now.dow) < 0) continue;
      const start = s.mode === 'sunset' ? sunset + (+s.off || 0) : toMin(s.t);
      if (start == null) continue;
      if (s.act === 'fade') {
        const dur = Math.max(5, Math.min(60, +s.dur || 15));
        if (now.min < start || now.min > start + dur) continue;
        const r = await runAction(cfg.key, s, (now.min - start) / dur);
        if (now.min === start || now.min === start + dur) fired.push({ ts: now.stamp, id: s.id, ok: r.ok, msg: (now.min === start ? 'Fade started. ' : 'Fade finished. ') + r.msg });
      } else if (now.min === start) {
        const r = await runAction(cfg.key, s, null);
        fired.push({ ts: now.stamp, id: s.id, ok: r.ok, msg: r.msg });
      }
    }
    if (fired.length) {
      cfg.log = fired.concat(cfg.log || []).slice(0, 15);
      await env.SCHED.put('cfg', JSON.stringify(cfg));
    }
  }
};

async function gcmd(key, t, type, instance, value) {
  const r = await fetch(GAPI + 'device/control', {
    method: 'POST',
    headers: { 'Govee-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'sch' + Date.now() + Math.random().toString(36).slice(2, 6), payload: { sku: t.sku, device: t.device, capability: { type, instance, value } } })
  });
  if (!r.ok) throw new Error('Govee ' + r.status);
  const b = await r.json().catch(() => ({}));
  if (b.code && b.code !== 200) throw new Error(b.msg || b.message || 'Govee error');
}

const PRESET = { bright: [100, 5000, 0xffffff], evening: [35, 2700, 0xffa04a], night: [8, 2200, 0xff7a2a] };

// k: null for a normal action, 0..1 for a fade step
async function runAction(key, s, k) {
  const out = [];
  let ok = true;
  for (const t of s.tg || []) {
    try {
      if (s.act === 'off') await gcmd(key, t, 'devices.capabilities.on_off', 'powerSwitch', 0);
      else if (s.act === 'fade') {
        const tb = Math.max(1, Math.min(100, +s.b || 100)), tk = +s.k || 5000;
        const kk = k == null ? 1 : Math.max(0, Math.min(1, k));
        if (kk === 0 || k == null) await gcmd(key, t, 'devices.capabilities.on_off', 'powerSwitch', 1);
        await gcmd(key, t, 'devices.capabilities.range', 'brightness', Math.max(1, Math.round(1 + (tb - 1) * kk)));
        if (t.ct) await gcmd(key, t, 'devices.capabilities.color_setting', 'colorTemperatureK', Math.round(2000 + (tk - 2000) * kk));
      } else {
        const p = PRESET[s.act];
        const b = p ? p[0] : +s.b, kv = p ? p[1] : +s.k, rgb = p ? p[2] : +s.rgb;
        await gcmd(key, t, 'devices.capabilities.on_off', 'powerSwitch', 1);
        if (b) await gcmd(key, t, 'devices.capabilities.range', 'brightness', Math.max(1, Math.min(100, b)));
        if (kv && t.ct) await gcmd(key, t, 'devices.capabilities.color_setting', 'colorTemperatureK', kv);
        else if (rgb || (p && !t.ct)) await gcmd(key, t, 'devices.capabilities.color_setting', 'colorRgb', rgb || p[2]);
      }
      out.push(t.name + ' ok');
    } catch (e) { ok = false; out.push(t.name + ': ' + e.message); }
  }
  return { ok, msg: out.join(', ') };
}

function toMin(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; }

function localNow(d) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' });
  const p = {}; f.formatToParts(d).forEach(x => p[x.type] = x.value);
  const h = +p.hour % 24, m = +p.minute;
  return { min: h * 60 + m, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), stamp: p.month + ' ' + p.day + ' ' + String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') };
}

// Today's sunset in local minutes after midnight (SunCalc algorithm).
function sunsetLocal(lat, lng) {
  const rad = Math.PI / 180, dayMs = 864e5, J1970 = 2440588, J2000 = 2451545, e = rad * 23.4397;
  const d = Date.now() / dayMs - 0.5 + J1970 - J2000, lw = rad * -lng, phi = rad * lat;
  const n = Math.round(d - 0.0009 - lw / (2 * Math.PI));
  const ds = 0.0009 + lw / (2 * Math.PI) + n;
  const M = rad * (357.5291 + 0.98560028 * ds);
  const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + rad * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const w = Math.acos((Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec)));
  const a = 0.0009 + (w + lw) / (2 * Math.PI) + n;
  const Jset = J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  return localNow(new Date((Jset + 0.5 - J1970) * dayMs)).min;
}

// Sends every reminder that came due in the last 5 minutes and was not sent yet. The window covers a
// late cron run or a stale KV read. If one is ever sent twice, the shared tag replaces it on the phone.
async function reminders(env, now) {
  const rem = await env.SCHED.get('rem', 'json');
  if (!rem) return;
  const due = [];
  for (const d of Object.keys(rem)) for (const it of rem[d].items || []) if (it.at < now + 60000 && it.at > now - 300000) due.push([d, it]);
  if (!due.length) return;
  const sent = (await env.SCHED.get('remsent', 'json')) || [];
  const todo = due.filter(([d, it]) => sent.indexOf(d + it.id + it.at) < 0);
  if (!todo.length) return;
  const vapid = await env.SCHED.get('vapid', 'json');
  const done = [];
  for (const [d, it] of todo) {
    const st = await push(rem[d].sub, { title: 'Reminder', body: it.text, tag: it.id }, vapid).catch(e => e.message);
    if (st >= 200 && st < 300 || st === 404 || st === 410) done.push(d + it.id + it.at);
    else console.log('push failed', st);
  }
  if (done.length) await env.SCHED.put('remsent', JSON.stringify(done.concat(sent).slice(0, 60)));
}

// Web Push: only real browser push services are accepted as targets.
const PUSHHOST = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
function okSub(x) { return !!(x && typeof x.endpoint === 'string' && x.endpoint.length < 1200 && PUSHHOST.test(x.endpoint) && x.keys && /^[\w-]{80,100}$/.test(x.keys.p256dh) && /^[\w-]{16,40}$/.test(x.keys.auth)); }
const te = new TextEncoder();
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = t => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
// RFC 8291 message encryption (aes128gcm) signed with VAPID (RFC 8292).
async function push(sub, msg, vapid) {
  const EC = { name: 'ECDH', namedCurve: 'P-256' };
  const ua = unb64(sub.keys.p256dh), auth = unb64(sub.keys.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const eph = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode('WebPush: info\0'), ua, as), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, cat(te.encode(JSON.stringify(msg)), new Uint8Array([2]))));
  const body = cat(salt, new Uint8Array([0, 0, 16, 0, as.length]), as, ct);
  const h = b64(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))) + '.' + b64(te.encode(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'https://plebejers.github.io/Morning-App/' })));
  const sk = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sk, te.encode(h));
  const r = await fetch(sub.endpoint, { method: 'POST', body, headers: { Authorization: 'vapid t=' + h + '.' + b64(sig) + ', k=' + vapid.pub, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '14400', Urgency: 'high' } });
  return r.status;
}
