import { createSign } from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';
const CAPACITY = Math.max(1, Number.parseInt(process.env.COURIER_CAPACITY || '3', 10) || 3);
let cachedAccessToken = null;
let cachedTokenExpiry = 0;

class CapacityError extends Error {
  constructor(code, message, status = 503) {
    super(message);
    this.name = 'CapacityError';
    this.code = code;
    this.status = status;
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, max-age=0',
    'x-content-type-options': 'nosniff'
  }
});

const b64url = (value) => Buffer.from(value).toString('base64url');

function readServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new CapacityError('CONFIG_MISSING', 'FIREBASE_SERVICE_ACCOUNT belum dikonfigurasi.');
  }

  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    throw new CapacityError('CONFIG_INVALID_JSON', 'FIREBASE_SERVICE_ACCOUNT bukan JSON yang valid.');
  }

  if (!account.project_id || !account.client_email || !account.private_key) {
    throw new CapacityError('CONFIG_INCOMPLETE', 'Service Account harus memiliki project_id, client_email, dan private_key.');
  }

  // Mendukung private key yang tersimpan dengan newline literal maupun escaped.
  account.private_key = account.private_key.replace(/\\n/g, '\n');
  return account;
}

async function getAccessToken(account) {
  if (cachedAccessToken && Date.now() < cachedTokenExpiry - 60_000) return cachedAccessToken;

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: account.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600
  }));
  const unsigned = header + '.' + claim;

  let assertion;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    assertion = unsigned + '.' + signer.sign(account.private_key, 'base64url');
  } catch {
    throw new CapacityError('PRIVATE_KEY_INVALID', 'Private key Service Account tidak valid.');
  }

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data.access_token) {
    const reason = data.error_description || data.error || 'Google menolak kredensial Service Account.';
    console.error('courier-capacity token exchange:', response.status, reason);
    throw new CapacityError('GOOGLE_TOKEN_REJECTED', 'Google menolak kredensial Service Account.');
  }

  cachedAccessToken = data.access_token;
  cachedTokenExpiry = Date.now() + Number(data.expires_in || 3600) * 1000;
  return cachedAccessToken;
}

function getStringField(fields, key) {
  const value = fields && fields[key];
  return value && typeof value.stringValue === 'string' ? value.stringValue : '';
}

async function getActiveCouriers(account, token) {
  const endpoint = 'https://firestore.googleapis.com/v1/projects/' +
    encodeURIComponent(account.project_id) +
    '/databases/(default)/documents:runQuery';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'orders' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'status' },
            op: 'IN',
            value: {
              arrayValue: {
                values: [
                  { stringValue: 'Diproses' },
                  { stringValue: 'Dikirim' }
                ]
              }
            }
          }
        },
        select: {
          fields: [
            { fieldPath: 'status' },
            { fieldPath: 'kurir' }
          ]
        }
      }
    })
  });

  const rows = await response.json().catch(() => null);
  if (!response.ok) {
    const googleMessage = rows && rows.error && rows.error.message
      ? rows.error.message
      : 'Firestore menolak permintaan.';
    console.error('courier-capacity Firestore:', response.status, googleMessage);
    const code = response.status === 403
      ? 'FIRESTORE_PERMISSION_DENIED'
      : response.status === 404
        ? 'FIRESTORE_PROJECT_NOT_FOUND'
        : 'FIRESTORE_QUERY_FAILED';
    throw new CapacityError(code, 'Tidak dapat membaca koleksi orders di Firestore.');
  }

  if (!Array.isArray(rows)) {
    throw new CapacityError('FIRESTORE_INVALID_RESPONSE', 'Respons Firestore tidak sesuai format.');
  }

  const rowError = rows.find(row => row && row.error);
  if (rowError) {
    console.error('courier-capacity Firestore query:', rowError.error);
    throw new CapacityError('FIRESTORE_QUERY_FAILED', 'Query Firestore gagal dijalankan.');
  }

  const couriers = new Set();
  for (const row of rows) {
    const fields = row && row.document && row.document.fields;
    const status = getStringField(fields, 'status');
    const courier = getStringField(fields, 'kurir').trim();

    // Admin menugaskan kurir saat status berubah dari Baru menjadi Diproses.
    if (['Diproses', 'Dikirim'].includes(status) && courier) couriers.add(courier);
  }

  return couriers.size;
}

export default async (request) => {
  if (request.method !== 'GET') {
    return json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
  }

  try {
    const account = readServiceAccount();
    const token = await getAccessToken(account);
    const activeCouriers = await getActiveCouriers(account, token);

    return json({
      ok: true,
      capacity: CAPACITY,
      activeCouriers,
      full: activeCouriers >= CAPACITY,
      message: 'Kurir sedang bertugas, mungkin pesanan sedikit lebih lama.'
    });
  } catch (error) {
    const code = error instanceof CapacityError ? error.code : 'INTERNAL_ERROR';
    const message = error instanceof CapacityError
      ? error.message
      : 'Terjadi kesalahan internal saat memeriksa kapasitas kurir.';

    console.error('courier-capacity:', code, error && error.message);
    return json({ ok: false, code, error: message }, 503);
  }
};
