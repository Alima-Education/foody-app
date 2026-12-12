import { getStore } from '@netlify/blobs';
import { calcOrder } from '../../constant/pricing.js';

const ID_RE = /^[A-Za-z0-9]{20}$/;
const MAX_AGE_MS = 5 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
const PAY_LABEL = { qris: 'QRIS', transfer: 'Transfer Bank', cod: 'Bayar di Tempat (COD)' };

const rupiah = (n) => 'Rp' + String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const clip = (s, n) => {
  const t = String(s ?? '').trim();
  return (t.length > n ? t.slice(0, n - 1) + '…' : t) || '-';
};

function parseCoords(text) {
  const m = String(text || '').match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}
const mapsPin = (c) => `https://www.google.com/maps?q=${c.lat},${c.lng}`;
const mapsSearch = (addr) =>
  'https://www.google.com/maps/search/?api=1&query=' +
  encodeURIComponent(String(addr || '').slice(0, 200)).replace(/\(/g, '%28').replace(/\)/g, '%29');

const TICK = String.fromCharCode(96);
const FENCE = TICK.repeat(3);
const block = (s) => FENCE + '\n' + String(s ?? '-').replace(/`/g, "'") + '\n' + FENCE;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function jwtPayload(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
  } catch {
    return null;
  }
}

function fromValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) return fromFields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  return null;
}
function fromFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromValue(v);
  return out;
}

function buildMessage(order, calc, orderId) {
  const lines = calc.lines.map((l) => `${l.qty}× ${l.name} — ${rupiah(l.price * l.qty)}`).join('\n');
  const coords = parseCoords(order.address);
  const mapLink = coords
    ? `[📍 Buka di Google Maps](${mapsPin(coords)})`
    : `[🔎 Cari alamat di Google Maps](${mapsSearch(order.address)})`;
  return {
    username: 'Foody',
    allowed_mentions: { parse: [] },
    embeds: [{
      title: clip(`🛎️ Pesanan baru ${order.code || orderId}`, 200),
      url: process.env.ADMIN_URL || undefined,
      color: 0xe8431a,
      fields: [
        { name: 'Pelanggan', value: block(clip(`${order.name || '-'}\n${order.email || '-'}`, 300)) },
        { name: 'Pesanan', value: clip(lines + (order.discount === true ? '\n_Diskon langganan 10% (lunch)_' : ''), 1000) },
        { name: 'Total (+ongkir)', value: rupiah(calc.total), inline: true },
        { name: 'Bayar', value: clip(PAY_LABEL[order.payment] || order.payment, 60), inline: true },
        { name: 'Alamat', value: block(clip(order.address, 500)) },
        { name: 'Lokasi', value: mapLink },
      ],
      timestamp: order.createdAt,
    }],
  };
}

async function handleNotify(req) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const allowed = String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = req.headers.get('origin');
  // asal yang sama (produksi, deploy preview, branch deploy) selalu boleh; ALLOWED_ORIGINS untuk asal tambahan
  const selfOrigin = new URL(req.url).origin;
  if (origin && origin !== selfOrigin && !allowed.includes(origin)) {
    console.warn('origin ditolak:', origin, 'self:', selfOrigin);
    return json({ ok: false, error: 'origin_not_allowed' }, 403);
  }

  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const claims = token ? jwtPayload(token) : null;
  const uid = claims && (claims.user_id || claims.sub);
  if (!uid || claims.aud !== projectId) return json({ ok: false, error: 'unauthorized' }, 401);

  let body;
  try { body = await req.json(); } catch { return json({ ok: false, error: 'bad_json' }, 400); }
  const orderId = body && body.orderId;
  if (typeof orderId !== 'string' || !ID_RE.test(orderId)) return json({ ok: false, error: 'bad_order_id' }, 400);

  const store = getStore('notified');
  const mark = `n:${orderId}`;
  if (await store.get(mark)) return json({ ok: true, duplicate: true });

  // baca pesanan dengan token pelanggan: Firestore Rules yang memutuskan boleh atau tidak
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/orders/${orderId}`;
  const fs = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (fs.status === 404) return json({ ok: false, error: 'order_not_found' }, 404);
    if (fs.status === 401 || fs.status === 403) {
    console.error('Firestore menolak:', fs.status, (await fs.text()).slice(0, 300));
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  if (!fs.ok) return json({ ok: false, error: 'firestore_error' }, 502);

  const order = fromFields((await fs.json()).fields || {});
  if (order.customerId !== uid) return json({ ok: false, error: 'forbidden' }, 403);
  if (order.status !== 'Baru') return json({ ok: false, error: 'not_new' }, 409);

  const age = Date.now() - Date.parse(order.createdAt);
  if (!Number.isFinite(age) || age > MAX_AGE_MS || age < -FUTURE_SKEW_MS) {
    return json({ ok: false, error: 'stale_order' }, 409);
  }

  const calc = calcOrder(order.items, order.discount === true);
  if (!calc.valid) return json({ ok: false, error: 'invalid_order' }, 422);

  await store.set(mark, String(Date.now()));
  let sent = false;
  try {
    const res = await fetch(process.env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildMessage(order, calc, orderId)),
    });
    sent = res.ok;
  } catch { sent = false; }
  if (!sent) {
    await store.delete(mark);
    return json({ ok: false, error: 'discord_failed' }, 502);
  }
  return json({ ok: true });
}

export default async (req) => {
  if (req.method !== 'POST') return json({ ok: false, error: 'not_found' }, 404);
  try {
    return await handleNotify(req);
  } catch (err) {
    console.error('notify error', err && err.message);
    return json({ ok: false, error: 'internal' }, 500);
  }
};

export const config = { path: '/notify' };