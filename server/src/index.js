import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { initVapid } from './vapid.js';
import {
  deleteSession,
  getDb,
  getSessionById,
  getSubscriptions,
  removeSubscriptionByEndpoint,
  saveSession,
  saveSubscription,
  updateDb,
  upsertPollUser
} from './store.js';
import { sendPushToUser } from './pushService.js';
import { handleInstantPush, startFallbackPoller } from './poller.js';
import {
  forwardUpstream,
  isProxyMode,
  mockCheckin,
  mockLoginEmail,
  parseAppMessages,
  refreshUpstreamToken
} from './upstream.js';

const app = express();
app.set('trust proxy', true);
const PORT = Number(process.env.PORT || 4000);
const SESSION_TTL_SECONDS = 90 * 86400; // 90 days rolling
const CLOUD_URL = (process.env.UPSTREAM_API_URL || 'https://cloud.poly.edu.vn').replace(/\/+$/, '');
const BIFACE_APP_URL = (process.env.UPSTREAM_APP_URL || 'https://biface.poly.edu.vn').replace(/\/+$/, '');
const vapid = initVapid();

const memCache = new Map();
const inFlight = new Map();
const mediaCache = new Map();

// Simple semaphore to avoid slamming biface.poly.edu.vn with 30 concurrent image requests
let activeMediaFetches = 0;
const mediaQueue = [];
function withMediaSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeMediaFetches++;
      fn()
        .then(resolve, reject)
        .finally(() => {
          activeMediaFetches--;
          const next = mediaQueue.shift();
          if (next) next();
        });
    };
    if (activeMediaFetches < 4) run();
    else mediaQueue.push(run);
  });
}

async function cachedCall(key, ttlMs, fn) {
  const hit = memCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => {
    try {
      const val = await fn();
      if (val !== null && val !== undefined) {
        memCache.set(key, { value: val, expiresAt: Date.now() + ttlMs });
      }
      return val;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

app.use(cors());
app.use(express.json({ limit: '2mb' }));

function getCookie(req, name) {
  const cookie = req.headers.cookie || '';
  for (const part of cookie.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function getSessionId(req) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return bearer || getCookie(req, 'fpoly_sid');
}

function resolveUserId(req) {
  const sid = getSessionId(req);
  if (sid) {
    if (sid.startsWith('mock_token_')) return sid.replace('mock_token_', '').trim();
    const sess = getSessionById(sid);
    if (sess?.idStaff) return sess.idStaff;
  }
  return req.body?.userId || req.query?.userId || 'FPOLY_PH12345';
}

function buildCookieHeader(req, sid, maxAgeSeconds) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `fpoly_sid=${sid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

async function upstreamFetch(sess, sid, targetUrl, init = {}) {
  const makeHeaders = (token) => ({
    'Content-Type': 'application/json',
    ...init.headers,
    Authorization: `Bearer ${token}`
  });

  let res = await fetch(targetUrl, {
    ...init,
    headers: makeHeaders(sess.tokenBackend),
    signal: init.signal || AbortSignal.timeout(8000)
  });

  if (res.status === 401 && sess.email) {
    const refreshed = await refreshUpstreamToken(sess.email, sess.code);
    if (refreshed.ok) {
      sess.tokenBackend = refreshed.tokenBackend;
      sess.tokenCloud = refreshed.tokenCloud;
      sess.backendUrl = refreshed.backendUrl;
      if (sid) saveSession(sid, sess, SESSION_TTL_SECONDS);
      upsertPollUser({
        email: sess.email,
        code: sess.code,
        backendUrl: sess.backendUrl,
        idCompany: sess.idCompany,
        idStaff: sess.idStaff,
        tokenBackend: sess.tokenBackend
      });
      res = await fetch(targetUrl, {
        ...init,
        headers: makeHeaders(sess.tokenBackend),
        signal: init.signal || AbortSignal.timeout(8000)
      });
    }
  }
  return res;
}

app.get('/api/health', (_req, res) => {
  const pollerEnabled = isProxyMode() && process.env.POLLER_ENABLED !== 'false';
  const pollIntervalMs = Math.max(3000, Number(process.env.POLL_INTERVAL_MS || 4000));
  res.json({
    ok: true,
    mode: isProxyMode() ? 'proxy' : 'mock',
    pollerEnabled,
    pollIntervalMs,
    subscriptionsCount: getSubscriptions().length,
    instantWebhookConfigured: Boolean(process.env.INSTANT_WEBHOOK_SECRET?.trim()),
    vapidSubject: vapid.subject
  });
});

// --- Web Push endpoints ---
app.get('/api/push/vapid-public-key', (_req, res) => {
  res.json({ publicKey: vapid.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const { subscription, userId, platform, standalone } = req.body || {};
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    return res.status(400).json({ ok: false, message: 'Invalid PushSubscription payload' });
  }
  const sid = getSessionId(req);
  const sess = sid ? getSessionById(sid) : null;
  const resolvedUid = sess?.idStaff || userId || resolveUserId(req);

  const subs = saveSubscription({
    userId: resolvedUid,
    platform: platform || 'unknown',
    standalone: Boolean(standalone),
    subscription
  });

  if (sess) {
    upsertPollUser({
      email: sess.email,
      code: sess.code,
      backendUrl: sess.backendUrl,
      idCompany: sess.idCompany,
      idStaff: sess.idStaff,
      tokenBackend: sess.tokenBackend
    });
  }

  res.json({ ok: true, totalSubscriptions: subs.length });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    return res.status(400).json({ ok: false, message: 'Missing endpoint' });
  }
  const subs = removeSubscriptionByEndpoint(endpoint);
  res.json({ ok: true, totalSubscriptions: subs.length });
});

app.post('/api/push/test', async (req, res) => {
  const userId = resolveUserId(req);
  const { title, body } = req.body || {};
  const result = await sendPushToUser(userId, {
    title: title || 'VNCFPOLYID — Thử nghiệm Web Push',
    body: body || 'Thông báo đẩy hoạt động ngay cả khi bạn không mở trang!',
    url: '/notifications',
    tag: 'vncfpolyid-test'
  });
  res.json({ ok: true, ...result });
});

// --- Path 1: Instant Webhook Push (< 1s) ---
app.post('/api/push/instant', async (req, res) => {
  const expectedSecret = process.env.INSTANT_WEBHOOK_SECRET?.trim();
  if (!expectedSecret) {
    return res.status(503).json({
      ok: false,
      message: 'INSTANT_WEBHOOK_SECRET is not configured on server'
    });
  }

  const headerSecret = req.headers['x-webhook-secret'];
  const auth = req.headers.authorization || '';
  const bearerSecret = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const provided = typeof headerSecret === 'string' ? headerSecret.trim() : bearerSecret;

  if (!provided || provided !== expectedSecret) {
    return res.status(401).json({ ok: false, message: 'Unauthorized webhook secret' });
  }

  const result = await handleInstantPush(req.body || {});
  return res.json(result);
});

// --- Auth & Profile endpoints ---
app.post('/api/auth/google', async (req, res) => {
  const { credential, email: rawEmail, name: rawName, code } = req.body || {};
  let email = rawEmail;
  let name = rawName;
  let picture = '';

  if (credential && typeof credential === 'string' && credential.split('.').length === 3) {
    try {
      const payloadJson = Buffer.from(credential.split('.')[1], 'base64url').toString('utf8');
      const claims = JSON.parse(payloadJson);
      email = claims.email || email;
      name = claims.name || name;
      picture = claims.picture || '';
    } catch {
      return res.status(400).json({ success: false, message: 'Google credential không hợp lệ' });
    }
  }

  if (!email) {
    return res.status(400).json({ success: false, message: 'Không lấy được email từ Google.' });
  }

  if (isProxyMode()) {
    try {
      const schoolCode = code || 'fptpoly';
      const authResult = await refreshUpstreamToken(email, schoolCode);
      if (!authResult.ok) {
        const raw = authResult.raw || {};
        const msg =
          raw.status === 10003
            ? 'Tài khoản chưa được đăng kí trên hệ thống BIFACE (status: 10003).'
            : raw.message || `Đăng nhập thất bại (status: ${raw.status ?? 'unknown'})`;
        return res.status(401).json({ success: false, message: msg });
      }

      let prof = {};
      try {
        const profRes = await fetch(`${CLOUD_URL}/api/user/biface_getbytoken`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authResult.tokenCloud || authResult.tokenBackend}`
          },
          signal: AbortSignal.timeout(8000)
        });
        if (profRes.ok) {
          const profJson = await profRes.json();
          if (profJson?.data) prof = profJson.data;
        }
      } catch {
        // ignore optional profile hydration error
      }

      const sid = crypto.randomUUID();
      const session = {
        tokenBackend: authResult.tokenBackend,
        tokenCloud: authResult.tokenCloud,
        backendUrl: authResult.backendUrl,
        idCompany: Number(prof.id_company || authResult.idCompany || 128),
        idStaff: String(prof.id_staff || ''),
        id: Number(prof.id || 0),
        objectId: String(prof.object_id || ''),
        email: String(prof.email || email),
        code: schoolCode,
        name: String(prof.name || name || email.split('@')[0]),
        role:
          typeof prof.level === 'object' && prof.level
            ? String(prof.level.name || 'Sinh viên')
            : 'Sinh viên',
        department:
          typeof prof.department === 'object' && prof.department
            ? String(prof.department.name || '')
            : '',
        birthday: String(prof.birthday || '')
      };

      saveSession(sid, session, SESSION_TTL_SECONDS);
      upsertPollUser({
        email: session.email,
        code: session.code,
        backendUrl: session.backendUrl,
        idCompany: session.idCompany,
        idStaff: session.idStaff,
        tokenBackend: session.tokenBackend
      });

      res.setHeader('Set-Cookie', buildCookieHeader(req, sid, SESSION_TTL_SECONDS));
      return res.json({
        success: true,
        token: sid,
        user: {
          id: session.idStaff || session.email,
          email: session.email,
          name: session.name,
          code: session.idStaff,
          role: session.role,
          department: session.department,
          campus: req.hostname || 'biface.vnc.io.vn',
          avatar: picture,
          bifaceRegistered: true
        }
      });
    } catch (err) {
      return res.status(502).json({ success: false, message: err.message });
    }
  }

  const db = getDb();
  const baseUser = db.users[0];
  const user = {
    ...baseUser,
    email,
    name: name || baseUser.name,
    avatar: picture || baseUser.avatar
  };
  return res.json({
    success: true,
    token: `mock_token_${user.id}`,
    user
  });
});

app.post('/api/login_app/email', async (req, res) => {
  if (isProxyMode()) {
    try {
      const upstream = await forwardUpstream(req, '/api/login_app/email');
      return res.status(upstream.status).json(upstream.body);
    } catch (err) {
      return res.status(502).json({ success: false, message: err.message });
    }
  }
  const { email, password } = req.body || {};
  const result = mockLoginEmail(email, password);
  return res.status(result.status).json(result.body);
});

app.post('/api/user/biface_getbytoken', async (req, res) => {
  if (isProxyMode()) {
    const upstream = await forwardUpstream(req, '/api/user/biface_getbytoken');
    return res.status(upstream.status).json(upstream.body);
  }
  const db = getDb();
  return res.json({ success: true, token: `mock_token_${db.users[0].id}`, user: db.users[0] });
});

// --- Media proxy: hides biface.poly.edu.vn from browser ---
app.get('/api/media/:kind/:file', async (req, res) => {
  const { kind, file } = req.params;
  if (kind !== '0' && kind !== '1') {
    return res.status(400).end();
  }
  const sid = getSessionId(req);
  const sess = sid ? getSessionById(sid) : null;
  const companyId = req.query.c || String(sess?.idCompany || 128);
  const cacheKey = `${kind}:${companyId}:${file}`;
  const cached = mediaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(cached.buf);
  }

  try {
    const result = await withMediaSlot(async () => {
      const upstream = await fetch(
        `${BIFACE_APP_URL}/view/image/${kind}/${encodeURIComponent(String(companyId))}/${encodeURIComponent(file)}`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!upstream.ok) return { status: upstream.status };
      const buf = Buffer.from(await upstream.arrayBuffer());
      const contentType = upstream.headers.get('content-type') || 'image/png';
      if (mediaCache.size > 300) {
        const firstKey = mediaCache.keys().next().value;
        if (firstKey) mediaCache.delete(firstKey);
      }
      mediaCache.set(cacheKey, { buf, contentType, expiresAt: Date.now() + 86_400_000 });
      return { status: 200, buf, contentType };
    });

    if (result.status !== 200) return res.status(result.status === 404 ? 404 : 502).end();
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(result.buf);
  } catch {
    return res.status(502).end();
  }
});

app.get('/api/staff/get_by_token', async (req, res) => {
  if (isProxyMode()) {
    const sid = getSessionId(req);
    const sess = getSessionById(sid);
    if (!sess) return res.status(401).json({ success: false, message: 'Phiên đăng nhập hết hạn' });

    try {
      const data = await cachedCall(`profile:${sess.idStaff}`, 300_000, async () => {
        const up = await upstreamFetch(sess, sid, `${sess.backendUrl}/api/staff/get_by_token`);
        const d = up.ok ? (await up.json())?.data || {} : {};
        const objectId = String(d.object_id || sess.objectId || '');
        const companyId = Number(d.id_company || sess.idCompany || 128);

        const faces = objectId
          ? await cachedCall(`faces:${objectId}`, 86_400_000, async () => {
              let avatar = '';
              let faceImages = [];
              const [imgRes, allRes] = await Promise.all([
                fetch(`${BIFACE_APP_URL}/api/staff/getImageFace/${objectId}`, {
                  signal: AbortSignal.timeout(8000)
                }).catch(() => null),
                fetch(`${BIFACE_APP_URL}/api/staff/getAllFace/${objectId}`, {
                  signal: AbortSignal.timeout(8000)
                }).catch(() => null)
              ]);
              if (imgRes?.ok) {
                const ij = await imgRes.json();
                if (ij?.data?.imgFace) {
                  avatar = `/api/media/1/${encodeURIComponent(ij.data.imgFace)}?c=${companyId}`;
                }
              }
              if (allRes?.ok) {
                const aj = await allRes.json();
                if (Array.isArray(aj?.img)) {
                  faceImages = aj.img
                    .filter((x) => x?.imgFace)
                    .map((x) => ({
                      id: String(x._id || x.imgFace),
                      url: `/api/media/0/${encodeURIComponent(x.imgFace)}?c=${companyId}`,
                      timeget: String(x.timeget || ''),
                      idCamera: String(x.idCamera || '')
                    }));
                }
              }
              return avatar || faceImages.length ? { avatar, faceImages } : null;
            })
          : null;

        return {
          id: String(d.id_staff || sess.idStaff),
          email: String(d.email || sess.email),
          name: String(d.name || sess.name),
          code: String(d.id_staff || sess.idStaff),
          role:
            typeof d.level === 'object' && d.level
              ? String(d.level.name || sess.role)
              : sess.role,
          department:
            typeof d.department === 'object' && d.department
              ? String(d.department.name || sess.department)
              : sess.department,
          campus: req.hostname || 'biface.vnc.io.vn',
          birthday: String(d.birthday || sess.birthday || ''),
          avatar: faces?.avatar || faces?.faceImages?.[0]?.url || '',
          faceImages: faces?.faceImages || [],
          bifaceRegistered: true
        };
      });

      return res.json({ success: true, data });
    } catch (err) {
      return res.status(502).json({ success: false, message: err.message });
    }
  }
  const db = getDb();
  return res.json({ success: true, data: db.users[0] });
});

app.post('/api/staff/update_password', async (req, res) => {
  if (isProxyMode()) {
    const sid = getSessionId(req);
    const sess = getSessionById(sid);
    if (!sess) return res.status(401).json({ success: false });
    const up = await upstreamFetch(sess, sid, `${sess.backendUrl}/api/staff/update_password`, {
      method: 'POST',
      body: JSON.stringify(req.body || {})
    });
    return res.status(up.status).json(await up.json().catch(() => ({})));
  }
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) {
    return res.status(400).json({ success: false, message: 'Bạn cần phải nhập đầy đủ thông tin.' });
  }
  if (oldPassword === newPassword) {
    return res.status(400).json({ success: false, message: 'Mật khẩu mới cần khác mật khẩu cũ' });
  }
  return res.json({ success: true, message: 'Thay đổi mật khẩu thành công!' });
});

app.post('/api/logout_app', async (req, res) => {
  if (isProxyMode()) {
    const sid = getSessionId(req);
    const sess = getSessionById(sid);
    if (sid) deleteSession(sid);
    if (sess) {
      await fetch(`${sess.backendUrl}/api/logout_app`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sess.tokenBackend}` }
      }).catch(() => {});
    }
    res.setHeader('Set-Cookie', buildCookieHeader(req, '', 0));
    return res.json({ success: true });
  }
  return res.json({ success: true });
});

// --- Check-in & Location Config endpoints ---
app.get('/api/mobile_checkin/mobile_checkin_configs/', async (req, res) => {
  if (isProxyMode()) {
    return res.json({ success: true, data: { requireFace: false, requireGps: false, shifts: [] } });
  }
  return res.json({ success: true, data: getDb().configs });
});

app.get('/api/mobile_checkin/mobile_checkin_config_location/staff/', async (req, res) => {
  if (isProxyMode()) {
    return res.json({ success: true, data: [] });
  }
  return res.json({ success: true, data: getDb().locations });
});

async function fetchAppMessagesCached(sess, sid, index = 1, limit = 50) {
  return cachedCall(`msg:${sess.idStaff}:${index}:${limit}`, 10_000, async () => {
    const msgRes = await upstreamFetch(sess, sid, `${sess.backendUrl}/api/staff/app/message`, {
      method: 'POST',
      body: JSON.stringify({
        id_company: sess.idCompany,
        id_staff: sess.idStaff,
        index,
        item_per_page: limit
      })
    });
    if (!msgRes.ok) return { ok: false, list: [], count: 0 };
    const raw = await msgRes.json();
    return { ok: true, list: parseAppMessages(raw, sess.idCompany), count: raw?.count ?? 0 };
  });
}

app.all('/api/time_keeping/get_by_id_staff', async (req, res) => {
  if (isProxyMode()) {
    const sid = getSessionId(req);
    const sess = getSessionById(sid);
    if (!sess) return res.status(401).json({ success: false, data: [] });

    try {
      const mapped = await cachedCall(`tk:${sess.idStaff}`, 15_000, async () => {
        const end = new Date();
        const start = new Date(end.getTime() - 30 * 86400_000);
        const [tkRes, msgData] = await Promise.all([
          upstreamFetch(sess, sid, `${sess.backendUrl}/api/time_keeping/get_by_id_staff`, {
            method: 'POST',
            body: JSON.stringify({
              id_staff: sess.id || sess.idStaff,
              start_date: start.toISOString().slice(0, 10),
              end_date: end.toISOString().slice(0, 10)
            })
          }),
          fetchAppMessagesCached(sess, sid, 1, 50).catch(() => ({ ok: false, list: [] }))
        ]);

        const appMessages = msgData?.list || [];
        if (!tkRes.ok) return [];

        const tkJson = await tkRes.json();
        const rawList = Array.isArray(tkJson?.data?.timekeepings) ? tkJson.data.timekeepings : [];
        return rawList
          .map((item) => {
            const timeInStr = String(item.time_in || '').replace('T', ' ');
            const dateStr = String(item.time_in || item.date || '').slice(0, 10);
            const cam = String(item.box_engine_id || '');
            const matched =
              appMessages.find((m) => m.timeGet && m.timeGet === timeInStr) ||
              appMessages.find((m) => m.timeGet.startsWith(dateStr) && (!cam || m.idCamera === cam));
            const shiftObj = item.shift || {};
            return {
              id: String(item.id || `${item.date}-${shiftObj.name || ''}`),
              userId: String(item.id_staff || sess.idStaff),
              type_checkin: item.time_out ? 'checkout' : 'checkin',
              shift: shiftObj.name
                ? `${shiftObj.name} (${shiftObj.time_in?.slice(0, 5)} - ${shiftObj.time_out?.slice(0, 5)})`
                : 'Ca học',
              locationName:
                [item.name_department, item.box_engine_id ? `Máy BiFace #${item.box_engine_id}` : '']
                  .filter(Boolean)
                  .join(' • ') || 'FPT Polytechnic',
              latitude: 0,
              longitude: 0,
              distanceMeters: 0,
              timeIn: String(item.time_in || ''),
              timeOut: String(item.time_out || ''),
              imageUrl: matched?.imageUrl || '',
              timestamp: String(item.time_in || item.date || new Date().toISOString()),
              status: 'success'
            };
          })
          .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      });

      return res.json({ success: true, data: mapped });
    } catch (err) {
      return res.json({ success: false, data: [], message: err.message });
    }
  }
  return res.json({ success: true, data: getDb().checkins });
});

app.post('/api/time_keeping/staff_checkin', async (req, res) => {
  const userId = resolveUserId(req);
  if (isProxyMode()) {
    return res.status(403).json({
      success: false,
      message: 'Tài khoản sinh viên chỉ ghi nhận điểm danh qua máy BiFace.'
    });
  }
  const checkinData = mockCheckin(req.body);
  const timeStr = new Date(checkinData?.timestamp || Date.now()).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit'
  });
  const isCheckout = req.body?.type_checkin === 'checkout';
  const pushResult = await sendPushToUser(userId, {
    title: isCheckout ? 'VNCFPOLYID — Điểm danh ra thành công' : 'VNCFPOLYID — Điểm danh thành công',
    body: `Bạn đã ${isCheckout ? 'checkout' : 'checkin'} lúc ${timeStr}${checkinData?.shift ? ` • ${checkinData.shift}` : ''}`,
    url: '/notifications',
    tag: 'vncfpolyid-checkin',
    data: { checkinId: checkinData?.id, timestamp: checkinData?.timestamp }
  });
  return res.json({ success: true, data: checkinData, push: pushResult });
});

// --- Messages & Department endpoints ---
app.all('/api/message/get_list_history', async (req, res) => {
  if (isProxyMode()) {
    const sid = getSessionId(req);
    const sess = getSessionById(sid);
    if (!sess) return res.status(401).json({ success: false, data: [] });

    try {
      const index = Number(req.query.index || 1);
      const limit = Number(req.query.limit || 30);
      const msgData = await fetchAppMessagesCached(sess, sid, index, limit);
      return res.json({
        success: msgData.ok,
        data: msgData.list,
        count: msgData.count
      });
    } catch (err) {
      return res.json({ success: false, data: [], message: err.message });
    }
  }
  return res.json({ success: true, data: getDb().messages });
});

app.post('/api/message/send_message', async (req, res) => {
  if (isProxyMode()) {
    return res.status(403).json({ success: false, message: 'Không hỗ trợ gửi tin từ vai trò sinh viên' });
  }
  const { title, body } = req.body || {};
  const msg = {
    id: `msg-${Date.now()}`,
    title: title || 'Thông báo mới',
    body: body || '',
    sender: 'Giảng viên / Quản lý',
    createdAt: new Date().toISOString(),
    read: false
  };
  updateDb((db) => {
    db.messages.unshift(msg);
  });
  const push = await sendPushToUser(resolveUserId(req), {
    title: msg.title,
    body: msg.body,
    url: '/notifications',
    tag: 'vncfpolyid-message'
  });
  return res.json({ success: true, data: msg, push });
});

app.get('/api/department/supervisor/get_by_id_staff/', async (req, res) => {
  if (isProxyMode()) {
    return res.json({ success: false, data: null });
  }
  return res.json({
    success: true,
    data: {
      department: 'Công nghệ thông tin — FPT Polytechnic',
      supervisor: 'Giảng Viên Demo',
      members: [
        { code: 'PH12345', name: 'Nguyễn Văn An', status: 'checked_in', time: '07:18' },
        { code: 'PH12346', name: 'Trần Thị Bình', status: 'checked_in', time: '07:22' },
        { code: 'PH12347', name: 'Lê Minh Cường', status: 'not_checked_in', time: null }
      ]
    }
  });
});

app.get('/api/daysoff_form/statistic_all', async (req, res) => {
  if (isProxyMode()) {
    return res.json({ success: false, data: null });
  }
  return res.json({
    success: true,
    data: { totalDaysOff: 1, approved: 1, pending: 0, remaining: 11 }
  });
});

// Serve built frontend in production
const webDistDir = path.resolve(process.cwd(), '../web/dist');
if (fs.existsSync(webDistDir)) {
  app.use(
    '/assets',
    express.static(path.join(webDistDir, 'assets'), {
      maxAge: '30d',
      immutable: true
    })
  );
  app.use(
    '/icons',
    express.static(path.join(webDistDir, 'icons'), {
      maxAge: '7d'
    })
  );
  app.use(
    express.static(webDistDir, {
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('index.html') ||
          filePath.endsWith('sw.js') ||
          filePath.endsWith('manifest.webmanifest')
        ) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    })
  );
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(webDistDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(
    `[fpolyid-server] Listening on http://localhost:${PORT} (mode=${isProxyMode() ? 'proxy' : 'mock'})`
  );
  startFallbackPoller();
});
