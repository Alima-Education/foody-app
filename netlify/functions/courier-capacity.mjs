import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const CAPACITY = Math.max(1, Number.parseInt(process.env.COURIER_CAPACITY || '3', 10) || 3);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff'
    }
  });
}

function getAdminDb() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT belum dikonfigurasi.');
  const serviceAccount = JSON.parse(raw);
  if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT tidak lengkap.');
  }
  const app = getApps()[0] || initializeApp({ credential: cert(serviceAccount) });
  return getFirestore(app);
}

export default async (request) => {
  if (request.method !== 'GET') {
    return json({ ok: false, error: 'Method not allowed.' }, 405);
  }

  try {
    const db = getAdminDb();
    const snapshot = await db.collection('orders')
      .where('status', 'in', ['Diproses', 'Dikirim'])
      .get();

    // Satu kurir dihitung satu kali, meskipun menangani lebih dari satu pesanan.
    const activeCourierIds = new Set();
    for (const order of snapshot.docs) {
      const courier = order.get('kurir');
      if (typeof courier === 'string' && courier.trim()) {
        activeCourierIds.add(courier.trim());
      }
    }

    const activeCouriers = activeCourierIds.size;
    return json({
      ok: true,
      capacity: CAPACITY,
      activeCouriers,
      full: activeCouriers >= CAPACITY,
      message: 'Kurir sedang bertugas, mungkin pesanan sedikit lebih lama.'
    });
  } catch (error) {
    console.error('courier-capacity:', error);
    return json({ ok: false, error: 'Pemeriksaan kapasitas kurir gagal.' }, 503);
  }
};
