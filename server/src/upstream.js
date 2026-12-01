import crypto from 'node:crypto';
import { getDb, updateDb } from './store.js';

/**
 * Encrypts email using AES-128-CBC + PKCS7 (MD5-hashed key & IV) -> Base64.
 * Requires EMAIL_AES_KEY and EMAIL_AES_IV in server/.env when UPSTREAM_MODE=proxy.
 */
export function encryptEmail(email) {
  const rawKey = process.env.EMAIL_AES_KEY;
  const rawIv = process.env.EMAIL_AES_IV;
  if (!rawKey || !rawIv) {
    throw new Error('Missing EMAIL_AES_KEY or EMAIL_AES_IV in environment');
  }
  const key = crypto.createHash('md5').update(rawKey, 'utf8').digest();
  const iv = crypto.createHash('md5').update(rawIv, 'utf8').digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(email), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

export function isProxyMode() {
  return (process.env.UPSTREAM_MODE || 'mock').toLowerCase() === 'proxy';
}

export function getUpstreamBaseUrl(req) {
  const custom = req?.headers?.['x-backend-url'];
  if (typeof custom === 'string' && custom.startsWith('https://')) {
    return custom.replace(/\/+$/, '');
  }
  return (process.env.UPSTREAM_API_URL || 'https://cloud.poly.edu.vn').replace(/\/+$/, '');
}

/**
 * Forwards an API call to the upstream FPOLYID backend when UPSTREAM_MODE=proxy.
 */
export async function forwardUpstream(req, targetPath, options = {}) {
  const url = `${getUpstreamBaseUrl(req)}${targetPath}`;
  const headers = { 'Content-Type': 'application/json' };
  const authHeader = req?.headers?.authorization;
  if (authHeader) {
    headers.Authorization = authHeader;
  }

  const method = options.method || req?.method || 'GET';
  const payload = options.body !== undefined ? options.body : req?.body;
  const init = {
    method,
    headers
  };
  if (method !== 'GET' && method !== 'HEAD' && payload) {
    init.body = JSON.stringify(payload);
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, ok: res.ok, body };
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function mockLoginEmail(email, password) {
  const db = getDb();
  const user =
    db.users.find((u) => u.email.toLowerCase() === String(email || '').toLowerCase()) ||
    db.users[0];
  if (!email || !password) {
    return { status: 400, body: { success: false, message: 'Vui lòng điền đủ thông tin đăng nhập' } };
  }
  return {
    status: 200,
    body: {
      success: true,
      token: `mock_token_${user.id}`,
      user
    }
  };
}

export function mockCheckin(payload) {
  const db = getDb();
  const user = db.users[0];
  const lat = Number(payload?.latitude);
  const lon = Number(payload?.longitude);
  const loc = db.locations[0];

  let distanceMeters = 0;
  if (Number.isFinite(lat) && Number.isFinite(lon) && loc) {
    distanceMeters = haversineMeters(lat, lon, loc.latitude, loc.longitude);
  }

  const record = {
    id: `chk-${Date.now()}`,
    userId: payload?.id_staff_send_checkin || user.id,
    type_checkin: payload?.type_checkin || 'checkin',
    shift: payload?.shift || db.configs.shifts[0].name,
    locationName: payload?.locationName || loc.name,
    latitude: Number.isFinite(lat) ? lat : loc.latitude,
    longitude: Number.isFinite(lon) ? lon : loc.longitude,
    distanceMeters,
    note: payload?.note || '',
    timestamp: new Date().toISOString(),
    status: 'success'
  };

  updateDb((draft) => {
    draft.checkins.unshift(record);
    draft.messages.unshift({
      id: `msg-${Date.now()}`,
      title: record.type_checkin === 'checkout' ? 'Điểm danh ra thành công' : 'Điểm danh thành công',
      body: `Bạn đã ${record.type_checkin === 'checkout' ? 'checkout' : 'checkin'} lúc ${new Date(record.timestamp).toLocaleTimeString('vi-VN')} (${record.shift})`,
      sender: 'BiFace Check-in',
      createdAt: record.timestamp,
      read: false
    });
  });

  return record;
}

export async function refreshUpstreamToken(email, code = 'fptpoly') {
  const cloudUrl = (process.env.UPSTREAM_API_URL || 'https://cloud.poly.edu.vn').replace(/\/+$/, '');
  const encrypted = encryptEmail(email);
  const res = await fetch(`${cloudUrl}/api/login_app/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: encrypted,
      token_device: '',
      uuid: 'D2E5F748-7532-47CE-A475-3DED0A2364A1',
      type_os: 1,
      code: code || 'fptpoly'
    }),
    signal: AbortSignal.timeout(8000)
  });
  const data = await res.json();
  if (!data?.token_backend) return { ok: false, raw: data };
  const backendUrl =
    data.backend_url && !data.backend_url.startsWith('http')
      ? `https://${data.backend_url}`
      : data.backend_url || 'https://biface2.poly.edu.vn';
  return {
    ok: true,
    tokenBackend: data.token_backend,
    tokenCloud: data.token_cloud || '',
    backendUrl,
    idCompany: Number(data.id_company || 128)
  };
}

export function parseAppMessages(rawBody, companyId = 128) {
  const list = Array.isArray(rawBody?.data) ? rawBody.data : [];
  return list.map((row, idx) => {
    let parsed = {};
    try {
      parsed = typeof row.content === 'string' ? JSON.parse(row.content) : row.content || {};
    } catch {
      parsed = {};
    }
    const rawImg = String(parsed.url_image || '');
    const fileName = rawImg ? rawImg.split('/').pop() || '' : '';
    const imageUrl = fileName
      ? `/api/media/1/${encodeURIComponent(fileName)}?c=${companyId}`
      : '';
    const timeGet = String(parsed.time_get || '');
    return {
      id: String(row.id || row._id || `msg-${idx}`),
      title: String(parsed.title || 'Thông báo'),
      body: String(parsed.message || ''),
      sender: parsed.id_camera
        ? `Máy BiFace #${parsed.id_camera}`
        : String(parsed.name_department || 'Hệ thống'),
      createdAt: timeGet ? timeGet.replace(' ', 'T') : row.created_at || new Date().toISOString(),
      timeGet,
      idCamera: String(parsed.id_camera || ''),
      imageUrl,
      read: Boolean(row.is_seen ?? row.read)
    };
  });
}
