import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { initVapid } from './vapid.js';
import {
  getDb,
  getSubscriptions,
  removeSubscriptionByEndpoint,
  saveSubscription,
  updateDb
} from './store.js';
import { sendPushToUser } from './pushService.js';
import {
  encryptEmail,
  forwardUpstream,
  isProxyMode,
  mockCheckin,
  mockLoginEmail
} from './upstream.js';

const app = express();
const PORT = Number(process.env.PORT || 4000);
const vapid = initVapid();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

function resolveUserId(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer mock_token_')) {
    return auth.replace('Bearer mock_token_', '').trim();
  }
  const claims = decodeBearerClaims(req);
  if (claims.id_staff) return claims.id_staff;
  return req.body?.userId || req.query?.userId || 'FPOLY_PH12345';
}

function decodeBearerClaims(req) {
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (token.split('.').length !== 3) return {};
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mode: isProxyMode() ? 'proxy' : 'mock',
    subscriptionsCount: getSubscriptions().length,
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
  const subs = saveSubscription({
    userId: userId || resolveUserId(req),
    platform: platform || 'unknown',
    standalone: Boolean(standalone),
    subscription
  });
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
    title: title || 'FPOLYID — Thử nghiệm Web Push',
    body: body || 'Thông báo đẩy hoạt động ngay cả khi bạn không mở trang!',
    url: '/notifications',
    tag: 'fpolyid-test'
  });
  res.json({ ok: true, ...result });
});

// --- FPOLYID Auth & Profile endpoints ---
app.post('/api/auth/google', async (req, res) => {
  const { credential, email: rawEmail, name: rawName } = req.body || {};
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
      const encrypted = encryptEmail(email);
      const upstream = await forwardUpstream(req, '/api/login_app/email', {
        method: 'POST',
        body: {
          email: encrypted,
          token_device: req.body?.token_device || '',
          uuid: req.body?.uuid || 'D2E5F748-7532-47CE-A475-3DED0A2364A1',
          type_os: Number.isInteger(req.body?.type_os) ? req.body.type_os : 1,
          code: req.body?.code || 'fptpoly'
        }
      });
      if (!upstream.ok) {
        console.error('[auth/google] upstream error:', upstream.status, upstream.body);
        const msg =
          upstream.body?.message ||
          upstream.body?.mess ||
          upstream.body?.msg ||
          upstream.body?.error ||
          `Đăng nhập trường thất bại (HTTP ${upstream.status})`;
        return res.status(upstream.status).json({
          success: false,
          message: msg,
          upstream: upstream.body
        });
      }
      const raw = upstream.body || {};
      const token = raw.token_backend || raw.token || raw.data?.token_backend || raw.data?.token;
      const backendUrl = raw.backend_url || raw.data?.backend_url || '';
      if (!token) {
        const msg =
          raw.status === 10003
            ? 'Tài khoản chưa được đăng kí trên hệ thống BIFACE (status: 10003). Vui lòng chọn đúng tài khoản @fpt.edu.vn.'
            : raw.message || `Đăng nhập trường thất bại (status: ${raw.status ?? 'unknown'})`;
        return res.status(401).json({
          success: false,
          message: msg,
          raw
        });
      }
      const resolvedBackendUrl =
        backendUrl && !backendUrl.startsWith('http')
          ? `https://${backendUrl}`
          : backendUrl || 'https://cloud.poly.edu.vn';

      let profileData = {};
      try {
        const profRes = await fetch('https://cloud.poly.edu.vn/api/user/biface_getbytoken', {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${raw.token_cloud || token}`
          }
        });
        if (profRes.ok) {
          const profJson = await profRes.json();
          if (profJson?.data) profileData = profJson.data;
        }
      } catch {
        // ignore optional profile hydration failure
      }

      let jwtClaims = {};
      try {
        if (token.split('.').length === 3) {
          jwtClaims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        }
      } catch {
        // ignore
      }

      return res.json({
        success: true,
        token,
        backend_url: resolvedBackendUrl,
        token_cloud: raw.token_cloud,
        token_mess: raw.token_mess,
        user: {
          id: profileData.id_staff || jwtClaims.id_staff || raw.code || email,
          email: profileData.email || email,
          name: profileData.name || name || raw.name || email.split('@')[0],
          code: profileData.id_staff || jwtClaims.id_staff || raw.code || '',
          role: profileData.level?.name || 'Sinh viên / Nhân sự',
          department:
            profileData.department?.name ||
            (raw.id_company ? `Đơn vị #${raw.id_company}` : 'FPT Polytechnic'),
          campus: resolvedBackendUrl.replace(/^https?:\/\//, ''),
          avatar: picture,
          bifaceRegistered: true
        },
        raw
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

app.get('/api/staff/get_by_token', async (req, res) => {
  if (isProxyMode()) {
    try {
      const upstream = await forwardUpstream(req, '/api/staff/get_by_token');
      if (!upstream.ok) return res.status(upstream.status).json(upstream.body);
      const d = upstream.body?.data || {};
      const objectId = d.object_id || '';
      const companyId = d.id_company || 128;
      let avatar = '';
      let faceImages = [];

      if (objectId) {
        try {
          const [imgRes, allRes] = await Promise.all([
            fetch(`https://biface.poly.edu.vn/api/staff/getImageFace/${objectId}`),
            fetch(`https://biface.poly.edu.vn/api/staff/getAllFace/${objectId}`)
          ]);
          if (imgRes.ok) {
            const imgJson = await imgRes.json();
            if (imgJson?.data?.imgFace) {
              avatar = `https://biface.poly.edu.vn/view/image/1/${companyId}/${imgJson.data.imgFace}`;
            }
          }
          if (allRes.ok) {
            const allJson = await allRes.json();
            if (Array.isArray(allJson?.img)) {
              faceImages = allJson.img
                .filter((x) => x?.imgFace)
                .map((x) => ({
                  id: x._id || x.imgFace,
                  url: `https://biface.poly.edu.vn/view/image/0/${companyId}/${x.imgFace}`,
                  timeget: x.timeget || '',
                  idCamera: x.idCamera || ''
                }));
            }
          }
        } catch {
          // ignore face image fetch errors
        }
      }

      return res.json({
        success: true,
        data: {
          ...d,
          avatar: avatar || faceImages[0]?.url || '',
          faceImages
        }
      });
    } catch (err) {
      return res.status(502).json({ success: false, message: err.message });
    }
  }
  const db = getDb();
  return res.json({ success: true, data: db.users[0] });
});

app.post('/api/staff/update_password', async (req, res) => {
  if (isProxyMode()) {
    const upstream = await forwardUpstream(req, '/api/staff/update_password');
    return res.status(upstream.status).json(upstream.body);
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
    const upstream = await forwardUpstream(req, '/api/logout_app');
    return res.status(upstream.status).json(upstream.body);
  }
  return res.json({ success: true });
});

// --- Check-in & Location Config endpoints ---
app.get('/api/mobile_checkin/mobile_checkin_configs/', async (req, res) => {
  if (isProxyMode()) {
    try {
      const claims = decodeBearerClaims(req);
      const suffix = claims.id_company ? `${claims.id_company}` : '';
      const upstream = await forwardUpstream(req, `/api/mobile_checkin/mobile_checkin_configs/${suffix}`);
      if (upstream.ok) return res.json(upstream.body);
    } catch {
      // fall through to default shifts
    }
    return res.json({ success: true, data: getDb().configs });
  }
  return res.json({ success: true, data: getDb().configs });
});

app.get('/api/mobile_checkin/mobile_checkin_config_location/staff/', async (req, res) => {
  if (isProxyMode()) {
    try {
      const claims = decodeBearerClaims(req);
      const suffix = claims.id || claims.id_staff || '';
      const upstream = await forwardUpstream(
        req,
        `/api/mobile_checkin/mobile_checkin_config_location/staff/${suffix}`
      );
      if (upstream.ok) return res.json(upstream.body);
    } catch {
      // fall through
    }
    return res.json({ success: true, data: [] });
  }
  return res.json({ success: true, data: getDb().locations });
});

function parseAppMessages(rawBody, companyId = 128) {
  const list = Array.isArray(rawBody?.data) ? rawBody.data : [];
  return list.map((row, idx) => {
    let parsed = {};
    try {
      parsed = typeof row.content === 'string' ? JSON.parse(row.content) : row.content || {};
    } catch {
      parsed = {};
    }
    const rawImg = parsed.url_image || '';
    const fileName = rawImg ? rawImg.split('/').pop() : '';
    const imageUrl = fileName
      ? `https://biface.poly.edu.vn/view/image/1/${companyId}/${fileName}`
      : '';
    return {
      id: String(row.id || row._id || `msg-${idx}`),
      title: parsed.title || 'Thông báo BiFace',
      body: parsed.message || (typeof row.content === 'string' ? row.content : ''),
      sender: parsed.id_camera ? `Máy BiFace #${parsed.id_camera}` : parsed.name_department || 'BiFace',
      createdAt: parsed.time_get
        ? parsed.time_get.replace(' ', 'T')
        : row.created_at || new Date().toISOString(),
      timeGet: parsed.time_get || '',
      idCamera: String(parsed.id_camera || ''),
      imageUrl,
      read: Boolean(row.is_seen ?? row.read)
    };
  });
}

app.all('/api/time_keeping/get_by_id_staff', async (req, res) => {
  if (isProxyMode()) {
    try {
      const claims = decodeBearerClaims(req);
      const end = new Date();
      const start = new Date(end.getTime() - 30 * 86400_000);
      const startDate = start.toISOString().slice(0, 10);
      const endDate = end.toISOString().slice(0, 10);
      const [upstream, msgUpstream] = await Promise.all([
        forwardUpstream(req, '/api/time_keeping/get_by_id_staff', {
          method: 'POST',
          body: req.body && Object.keys(req.body).length
            ? req.body
            : { id_staff: claims.id || claims.id_staff, start_date: startDate, end_date: endDate }
        }),
        forwardUpstream(req, '/api/staff/app/message', {
          method: 'POST',
          body: {
            id_company: claims.id_company || 128,
            id_staff: claims.id_staff,
            index: 1,
            item_per_page: 50
          }
        }).catch(() => ({ ok: false, body: null }))
      ]);

      const appMessages = msgUpstream.ok
        ? parseAppMessages(msgUpstream.body, claims.id_company || 128)
        : [];

      if (upstream.ok) {
        const rawList = Array.isArray(upstream.body?.data?.timekeepings)
          ? upstream.body.data.timekeepings
          : Array.isArray(upstream.body?.data)
            ? upstream.body.data
            : [];
        const mapped = rawList
          .map((item) => {
            const timeInStr = (item.time_in || '').replace('T', ' ');
            const dateStr = (item.time_in || item.date || '').slice(0, 10);
            const cam = String(item.box_engine_id || '');
            const matchedMsg =
              appMessages.find((m) => m.timeGet && m.timeGet === timeInStr) ||
              appMessages.find(
                (m) => m.timeGet.startsWith(dateStr) && (!cam || m.idCamera === cam)
              );
            const imgFile = item.image_face || item.imgFace || item.image || item.img_in || '';
            const companyId = claims.id_company || 128;
            const imageUrl =
              matchedMsg?.imageUrl ||
              (imgFile ? `https://biface.poly.edu.vn/view/image/1/${companyId}/${imgFile}` : '');

            return {
              id: String(item.id || `${item.date}-${item.shift?.name || ''}`),
              userId: item.id_staff || claims.id_staff || '',
              type_checkin: item.time_out ? 'checkout' : 'checkin',
              shift: item.shift?.name
                ? `${item.shift.name} (${item.shift.time_in?.slice(0, 5)} - ${item.shift.time_out?.slice(0, 5)})`
                : 'Ca học',
              locationName:
                [item.name_department, item.box_engine_id ? `Máy BiFace #${item.box_engine_id}` : '']
                  .filter(Boolean)
                  .join(' • ') || 'FPT Polytechnic',
              latitude: 0,
              longitude: 0,
              distanceMeters: 0,
              timeIn: item.time_in || '',
              timeOut: item.time_out || '',
              imageUrl,
              timestamp: item.time_in || item.date || new Date().toISOString(),
              status: 'success'
            };
          })
          .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        return res.json({ success: true, data: mapped, raw: upstream.body });
      }
      return res.json({ success: false, data: [], upstream: upstream.body });
    } catch (err) {
      return res.json({ success: false, data: [], message: err.message });
    }
  }
  return res.json({ success: true, data: getDb().checkins });
});

app.post('/api/time_keeping/staff_checkin', async (req, res) => {
  const userId = resolveUserId(req);
  let checkinData;
  let success = true;

  if (isProxyMode()) {
    try {
      const upstream = await forwardUpstream(req, '/api/time_keeping/staff_checkin');
      success = upstream.ok;
      checkinData = upstream.body;
      if (!success) {
        return res.status(upstream.status).json(upstream.body);
      }
    } catch (err) {
      return res.status(502).json({ success: false, message: err.message });
    }
  } else {
    checkinData = mockCheckin(req.body);
  }

  // Trigger Web Push notification on successful attendance
  const timeStr = new Date(checkinData?.timestamp || Date.now()).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit'
  });
  const isCheckout = req.body?.type_checkin === 'checkout';
  const pushResult = await sendPushToUser(userId, {
    title: isCheckout ? 'FPOLYID — Điểm danh ra thành công' : 'FPOLYID — Điểm danh thành công',
    body: `Bạn đã ${isCheckout ? 'checkout' : 'checkin'} lúc ${timeStr}${checkinData?.shift ? ` • ${checkinData.shift}` : ''}`,
    url: '/notifications',
    tag: 'fpolyid-checkin',
    data: { checkinId: checkinData?.id, timestamp: checkinData?.timestamp }
  });

  return res.json({
    success: true,
    data: checkinData,
    push: pushResult
  });
});

// --- Messages & Department endpoints ---
app.all('/api/message/get_list_history', async (req, res) => {
  if (isProxyMode()) {
    try {
      const claims = decodeBearerClaims(req);
      const upstream = await forwardUpstream(req, '/api/staff/app/message', {
        method: 'POST',
        body: {
          id_company: claims.id_company || 128,
          id_staff: claims.id_staff,
          index: Number(req.query.index || 1),
          item_per_page: Number(req.query.limit || 30)
        }
      });
      if (upstream.ok) {
        return res.json({
          success: true,
          data: parseAppMessages(upstream.body, claims.id_company || 128),
          count: upstream.body?.count ?? 0
        });
      }
      return res.json({ success: false, data: [], upstream: upstream.body });
    } catch (err) {
      return res.json({ success: false, data: [], message: err.message });
    }
  }
  return res.json({ success: true, data: getDb().messages });
});

app.post('/api/message/send_message', async (req, res) => {
  if (isProxyMode()) {
    const upstream = await forwardUpstream(req, '/api/message/send_message');
    return res.status(upstream.status).json(upstream.body);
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
    tag: 'fpolyid-message'
  });
  return res.json({ success: true, data: msg, push });
});

app.get('/api/department/supervisor/get_by_id_staff/', async (req, res) => {
  if (isProxyMode()) {
    try {
      const claims = decodeBearerClaims(req);
      const suffix = claims.id || claims.id_staff || '';
      const upstream = await forwardUpstream(
        req,
        `/api/department/supervisor/get_by_id_staff/${suffix}`
      );
      if (upstream.ok) return res.json(upstream.body);
    } catch {
      // fall through
    }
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
    try {
      const upstream = await forwardUpstream(req, '/api/daysoff_form/statistic_all');
      if (upstream.ok) return res.json(upstream.body);
    } catch {
      // fall through
    }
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
  app.use(express.static(webDistDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(webDistDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`[fpolyid-server] Listening on http://localhost:${PORT} (mode=${isProxyMode() ? 'proxy' : 'mock'})`);
});
