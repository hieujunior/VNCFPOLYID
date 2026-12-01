import {
  VapidKeys,
  encryptEmail,
  encryptWebPushPayload,
  generateVapidKeys,
  signVapidJwt
} from './crypto';

export interface Env {
  ASSETS: Fetcher;
  FPOLY_KV: KVNamespace;
  VAPID_SUBJECT: string;
  EMAIL_AES_KEY?: string;
  EMAIL_AES_IV?: string;
}

interface SessionData {
  tokenBackend: string;
  tokenCloud: string;
  backendUrl: string;
  idCompany: number;
  idStaff: string;
  id: number;
  objectId: string;
  email: string;
  code: string;
  name: string;
  role: string;
  department: string;
  birthday: string;
}

interface PushSubRecord {
  userId: string;
  platform: string;
  standalone: boolean;
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
}

interface PollUserState {
  email: string;
  code: string;
  backendUrl: string;
  idCompany: number;
  idStaff: string;
  tokenBackend: string;
  lastTimeGet: string;
}

interface PollState {
  cursor: number;
  users: Record<string, PollUserState>;
}

const CLOUD_URL = 'https://cloud.poly.edu.vn';
const BIFACE_APP_URL = 'https://biface.poly.edu.vn';
const SESSION_TTL_SECONDS = 90 * 86400; // 90 days rolling
const MAX_USERS_PER_CRON_TICK = 12; // keeps subrequests well below Free tier 50 limit

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

function getCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('Cookie') || '';
  for (const part of cookie.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function getSessionId(req: Request): string | null {
  const auth = req.headers.get('Authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return bearer || getCookie(req, 'fpoly_sid');
}

async function getSession(req: Request, env: Env): Promise<{ sid: string; sess: SessionData } | null> {
  const sid = getSessionId(req);
  if (!sid) return null;
  const raw = await env.FPOLY_KV.get(`sess:${sid}`);
  if (!raw) return null;
  return { sid, sess: JSON.parse(raw) as SessionData };
}

async function refreshUpstreamToken(env: Env, email: string, code: string) {
  const encrypted = encryptEmail(email, env.EMAIL_AES_KEY || '', env.EMAIL_AES_IV || '');
  const res = await fetch(`${CLOUD_URL}/api/login_app/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: encrypted,
      token_device: '',
      uuid: 'D2E5F748-7532-47CE-A475-3DED0A2364A1',
      type_os: 1,
      code: code || 'fptpoly'
    })
  });
  const data = (await res.json()) as {
    token_backend?: string;
    token_cloud?: string;
    backend_url?: string;
    id_company?: number;
    status?: number;
    message?: string;
  };
  if (!data.token_backend) return null;
  const backendUrl =
    data.backend_url && !data.backend_url.startsWith('http')
      ? `https://${data.backend_url}`
      : data.backend_url || 'https://biface2.poly.edu.vn';
  return {
    tokenBackend: data.token_backend,
    tokenCloud: data.token_cloud || '',
    backendUrl,
    idCompany: Number(data.id_company || 128)
  };
}

/**
 * Performs an authenticated upstream request, silently refreshing the 7-day
 * upstream JWT if expired and updating KV so the user rarely needs to re-login.
 */
async function upstreamFetch(
  env: Env,
  sess: SessionData,
  sid: string | null,
  targetUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  const makeHeaders = (token: string) => ({
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> | undefined),
    Authorization: `Bearer ${token}`
  });

  let res = await fetch(targetUrl, { ...init, headers: makeHeaders(sess.tokenBackend) });
  if (res.status === 401 && sess.email) {
    const refreshed = await refreshUpstreamToken(env, sess.email, sess.code);
    if (refreshed) {
      sess.tokenBackend = refreshed.tokenBackend;
      sess.tokenCloud = refreshed.tokenCloud;
      sess.backendUrl = refreshed.backendUrl;
      if (sid) {
        await env.FPOLY_KV.put(`sess:${sid}`, JSON.stringify(sess), {
          expirationTtl: SESSION_TTL_SECONDS
        });
      }
      res = await fetch(targetUrl, { ...init, headers: makeHeaders(sess.tokenBackend) });
    }
  }
  return res;
}

async function getOrCreateVapidKeys(env: Env): Promise<VapidKeys> {
  const cached = await env.FPOLY_KV.get('vapid:keys');
  if (cached) return JSON.parse(cached) as VapidKeys;
  const created = await generateVapidKeys();
  await env.FPOLY_KV.put('vapid:keys', JSON.stringify(created));
  return created;
}

function parseAppMessages(
  rawBody: {
    data?: Array<{
      id?: unknown;
      _id?: unknown;
      content?: unknown;
      created_at?: string;
      is_seen?: boolean;
      read?: boolean;
    }>;
  },
  companyId: number
) {
  const list = Array.isArray(rawBody?.data) ? rawBody.data : [];
  return list.map((row, idx) => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed =
        typeof row.content === 'string'
          ? JSON.parse(row.content)
          : (row.content as Record<string, unknown>) || {};
    } catch {
      parsed = {};
    }
    const rawImg = String(parsed.url_image || '');
    const fileName = rawImg ? rawImg.split('/').pop() || '' : '';
    const imageUrl = fileName ? `/api/media/1/${encodeURIComponent(fileName)}?c=${companyId}` : '';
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

async function sendWebPush(
  env: Env,
  userId: string,
  payload: Record<string, unknown>,
  cachedSubs?: PushSubRecord[],
  cachedVapid?: VapidKeys
) {
  const vapid = cachedVapid || (await getOrCreateVapidKeys(env));
  const allSubs: PushSubRecord[] =
    cachedSubs || JSON.parse((await env.FPOLY_KV.get('push:subs')) || '[]');
  const targets = userId ? allSubs.filter((s) => !s.userId || s.userId === userId) : allSubs;

  const bodyText = JSON.stringify({
    title: payload.title || 'VNCFPOLYID Thông báo',
    body: payload.body || '',
    icon: payload.icon || '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: payload.tag || 'fpolyid-push',
    url: payload.url || '/notifications',
    data: payload.data || {}
  });

  let mutated = false;
  let sent = 0;

  for (const entry of targets) {
    try {
      const endpointUrl = new URL(entry.subscription.endpoint);
      const audience = `${endpointUrl.protocol}//${endpointUrl.host}`;
      const jwt = await signVapidJwt(
        audience,
        env.VAPID_SUBJECT || 'mailto:admin@vnc.io.vn',
        vapid.privateJwk
      );
      const encrypted = await encryptWebPushPayload(
        bodyText,
        entry.subscription.keys.p256dh,
        entry.subscription.keys.auth
      );
      const res = await fetch(entry.subscription.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400'
        },
        body: encrypted
      });
      if (res.ok || res.status === 201) {
        sent++;
      } else if (res.status === 404 || res.status === 410) {
        const idx = allSubs.findIndex((s) => s.subscription.endpoint === entry.subscription.endpoint);
        if (idx >= 0) {
          allSubs.splice(idx, 1);
          mutated = true;
        }
      }
    } catch {
      // skip failed push
    }
  }

  if (mutated && !cachedSubs) {
    await env.FPOLY_KV.put('push:subs', JSON.stringify(allSubs));
  }

  return { targeted: targets.length, sent, subsMutated: mutated };
}

async function upsertPollUser(env: Env, user: PollUserState) {
  if (!user.idStaff || !user.email) return;
  const raw = await env.FPOLY_KV.get('push:poll_state');
  const state: PollState = raw ? JSON.parse(raw) : { cursor: 0, users: {} };
  const prev = state.users[user.idStaff];
  state.users[user.idStaff] = {
    ...user,
    lastTimeGet: user.lastTimeGet || prev?.lastTimeGet || ''
  };
  await env.FPOLY_KV.put('push:poll_state', JSON.stringify(state));
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    const [rawSubs, rawState, vapid] = await Promise.all([
      env.FPOLY_KV.get('push:subs'),
      env.FPOLY_KV.get('push:poll_state'),
      getOrCreateVapidKeys(env)
    ]);

    const subs: PushSubRecord[] = rawSubs ? JSON.parse(rawSubs) : [];
    const state: PollState = rawState ? JSON.parse(rawState) : { cursor: 0, users: {} };
    if (!subs.length || !Object.keys(state.users).length) return;

    const activeUserIds = Array.from(
      new Set(subs.map((s) => s.userId).filter((uid) => Boolean(uid && state.users[uid])))
    );
    if (!activeUserIds.length) return;

    const total = activeUserIds.length;
    const count = Math.min(total, MAX_USERS_PER_CRON_TICK);
    const start = state.cursor % total;
    const batch: string[] = [];
    for (let i = 0; i < count; i++) {
      batch.push(activeUserIds[(start + i) % total]);
    }
    state.cursor = (start + count) % total;

    let subsMutated = false;
    let stateMutated = total > MAX_USERS_PER_CRON_TICK;

    for (const uid of batch) {
      const u = state.users[uid];
      try {
        let msgRes = await fetch(`${u.backendUrl}/api/staff/app/message`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${u.tokenBackend}`
          },
          body: JSON.stringify({
            id_company: u.idCompany,
            id_staff: u.idStaff,
            index: 1,
            item_per_page: 5
          })
        });

        if (msgRes.status === 401) {
          const refreshed = await refreshUpstreamToken(env, u.email, u.code);
          if (!refreshed) continue;
          u.tokenBackend = refreshed.tokenBackend;
          u.backendUrl = refreshed.backendUrl;
          stateMutated = true;
          msgRes = await fetch(`${u.backendUrl}/api/staff/app/message`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${u.tokenBackend}`
            },
            body: JSON.stringify({
              id_company: u.idCompany,
              id_staff: u.idStaff,
              index: 1,
              item_per_page: 5
            })
          });
        }

        if (!msgRes.ok) continue;
        const rawJson = (await msgRes.json()) as {
          data?: Array<{
            id?: unknown;
            _id?: unknown;
            content?: unknown;
            created_at?: string;
            is_seen?: boolean;
            read?: boolean;
          }>;
        };
        const messages = parseAppMessages(rawJson, u.idCompany).filter((m) => m.timeGet);
        if (!messages.length) continue;

        const newestTime = messages[0].timeGet;
        if (!u.lastTimeGet) {
          // Initialize watermark on first poll without spamming historical scans
          u.lastTimeGet = newestTime;
          stateMutated = true;
          continue;
        }

        const newOnes = messages.filter((m) => m.timeGet > u.lastTimeGet).reverse();
        if (!newOnes.length) continue;

        u.lastTimeGet = newestTime;
        stateMutated = true;

        for (const m of newOnes) {
          const pushRes = await sendWebPush(
            env,
            uid,
            {
              title: `VNCFPOLYID — ${m.title}`,
              body: m.body,
              icon: m.imageUrl || '/icons/icon-192.png',
              url: '/notifications',
              tag: `fpolyid-${m.timeGet}`
            },
            subs,
            vapid
          );
          if (pushRes.subsMutated) subsMutated = true;
        }
      } catch {
        // continue polling other users
      }
    }

    const writes: Promise<void>[] = [];
    if (stateMutated) writes.push(env.FPOLY_KV.put('push:poll_state', JSON.stringify(state)));
    if (subsMutated) writes.push(env.FPOLY_KV.put('push:subs', JSON.stringify(subs)));
    if (writes.length) await Promise.all(writes);
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    if (!p.startsWith('/api/')) {
      return env.ASSETS.fetch(req);
    }

    if (p === '/api/health') {
      const rawSubs = await env.FPOLY_KV.get('push:subs');
      const count = rawSubs ? (JSON.parse(rawSubs) as unknown[]).length : 0;
      return json({ ok: true, edge: 'cloudflare-worker', cron: '* * * * *', subscriptionsCount: count });
    }

    if (p === '/api/push/vapid-public-key') {
      const vapid = await getOrCreateVapidKeys(env);
      return json({ publicKey: vapid.publicKey });
    }

    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const body = (await req.json()) as Partial<PushSubRecord>;
      if (
        !body.subscription?.endpoint ||
        !body.subscription?.keys?.p256dh ||
        !body.subscription?.keys?.auth
      ) {
        return json({ ok: false, message: 'Invalid PushSubscription' }, 400);
      }
      const sessionInfo = await getSession(req, env);
      const rawSubs = await env.FPOLY_KV.get('push:subs');
      const subs: PushSubRecord[] = rawSubs ? JSON.parse(rawSubs) : [];
      const userId = sessionInfo?.sess.idStaff || body.userId || '';
      const rec: PushSubRecord = {
        userId,
        platform: body.platform || 'unknown',
        standalone: Boolean(body.standalone),
        subscription: body.subscription
      };
      const idx = subs.findIndex((s) => s.subscription.endpoint === rec.subscription.endpoint);
      if (idx >= 0) subs[idx] = rec;
      else subs.push(rec);
      await env.FPOLY_KV.put('push:subs', JSON.stringify(subs));

      if (sessionInfo?.sess) {
        await upsertPollUser(env, {
          email: sessionInfo.sess.email,
          code: sessionInfo.sess.code,
          backendUrl: sessionInfo.sess.backendUrl,
          idCompany: sessionInfo.sess.idCompany,
          idStaff: sessionInfo.sess.idStaff,
          tokenBackend: sessionInfo.sess.tokenBackend,
          lastTimeGet: ''
        });
      }

      return json({ ok: true, totalSubscriptions: subs.length });
    }

    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const { endpoint } = (await req.json()) as { endpoint?: string };
      const rawSubs = await env.FPOLY_KV.get('push:subs');
      const subs: PushSubRecord[] = rawSubs ? JSON.parse(rawSubs) : [];
      const next = subs.filter((s) => s.subscription.endpoint !== endpoint);
      await env.FPOLY_KV.put('push:subs', JSON.stringify(next));
      return json({ ok: true, totalSubscriptions: next.length });
    }

    if (p === '/api/push/test' && req.method === 'POST') {
      const sessionInfo = await getSession(req, env);
      const body = (await req.json().catch(() => ({}))) as {
        userId?: string;
        title?: string;
        body?: string;
      };
      const result = await sendWebPush(env, sessionInfo?.sess.idStaff || body.userId || '', {
        title: body.title || 'VNCFPOLYID — Thử nghiệm Web Push',
        body: body.body || 'Thông báo đẩy hoạt động ngay cả khi bạn không mở trang!',
        url: '/notifications',
        tag: 'fpolyid-test'
      });
      return json({ ok: true, ...result });
    }

    // --- Auth: Google Sign-In (90-day opaque session + auto-refreshing upstream token) ---
    if (p === '/api/auth/google' && req.method === 'POST') {
      const { credential, email: rawEmail, name: rawName, code } = (await req.json()) as {
        credential?: string;
        email?: string;
        name?: string;
        code?: string;
      };
      let email = rawEmail || '';
      let name = rawName || '';
      let picture = '';

      if (credential && credential.split('.').length === 3) {
        try {
          const pad = '='.repeat((4 - (credential.split('.')[1].length % 4)) % 4);
          const b64 = (credential.split('.')[1] + pad).replace(/-/g, '+').replace(/_/g, '/');
          const claims = JSON.parse(atob(b64)) as {
            email?: string;
            name?: string;
            picture?: string;
          };
          email = claims.email || email;
          name = claims.name || name;
          picture = claims.picture || '';
        } catch {
          return json({ success: false, message: 'Google credential không hợp lệ' }, 400);
        }
      }
      if (!email) return json({ success: false, message: 'Không lấy được email từ Google.' }, 400);

      const schoolCode = code || 'fptpoly';
      const authResult = await refreshUpstreamToken(env, email, schoolCode);
      if (!authResult) {
        return json({ success: false, message: 'Đăng nhập thất bại' }, 401);
      }

      let prof: Record<string, unknown> = {};
      try {
        const pRes = await fetch(`${CLOUD_URL}/api/user/biface_getbytoken`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authResult.tokenCloud || authResult.tokenBackend}`
          }
        });
        if (pRes.ok) {
          const pj = (await pRes.json()) as { data?: Record<string, unknown> };
          if (pj.data) prof = pj.data;
        }
      } catch {
        // ignore
      }

      const sid = crypto.randomUUID();
      const session: SessionData = {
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
            ? String((prof.level as { name?: string }).name || 'Sinh viên')
            : 'Sinh viên',
        department:
          typeof prof.department === 'object' && prof.department
            ? String((prof.department as { name?: string }).name || '')
            : '',
        birthday: String(prof.birthday || '')
      };

      await Promise.all([
        env.FPOLY_KV.put(`sess:${sid}`, JSON.stringify(session), {
          expirationTtl: SESSION_TTL_SECONDS
        }),
        upsertPollUser(env, {
          email: session.email,
          code: session.code,
          backendUrl: session.backendUrl,
          idCompany: session.idCompany,
          idStaff: session.idStaff,
          tokenBackend: session.tokenBackend,
          lastTimeGet: ''
        })
      ]);

      return json(
        {
          success: true,
          token: sid,
          user: {
            id: session.idStaff || session.email,
            email: session.email,
            name: session.name,
            code: session.idStaff,
            role: session.role,
            department: session.department,
            campus: 'beface.vnc.io.vn',
            avatar: picture,
            bifaceRegistered: true
          }
        },
        200,
        {
          'Set-Cookie': `fpoly_sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`
        }
      );
    }

    if (p === '/api/logout_app' && req.method === 'POST') {
      const sessionInfo = await getSession(req, env);
      if (sessionInfo) {
        await env.FPOLY_KV.delete(`sess:${sessionInfo.sid}`);
        await fetch(`${sessionInfo.sess.backendUrl}/api/logout_app`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sessionInfo.sess.tokenBackend}` }
        }).catch(() => {});
      }
      return json(
        { success: true },
        200,
        { 'Set-Cookie': 'fpoly_sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' }
      );
    }

    // --- Media proxy: hides biface.poly.edu.vn completely ---
    const mediaMatch = p.match(/^\/api\/media\/(0|1)\/([^/]+)$/);
    if (mediaMatch && req.method === 'GET') {
      const kind = mediaMatch[1];
      const file = decodeURIComponent(mediaMatch[2]);
      const sessionInfo = await getSession(req, env);
      const companyId = url.searchParams.get('c') || String(sessionInfo?.sess.idCompany || 128);
      const upstream = await fetch(`${BIFACE_APP_URL}/view/image/${kind}/${companyId}/${file}`);
      if (!upstream.ok) return new Response(null, { status: 404 });
      return new Response(upstream.body, {
        status: 200,
        headers: {
          'Content-Type': upstream.headers.get('Content-Type') || 'image/png',
          'Cache-Control': 'public, max-age=86400'
        }
      });
    }

    // Authenticated routes below
    const sessionInfo = await getSession(req, env);
    if (!sessionInfo) return json({ success: false, message: 'Phiên đăng nhập hết hạn' }, 401);
    const { sid, sess } = sessionInfo;

    if (p === '/api/staff/get_by_token') {
      const up = await upstreamFetch(env, sess, sid, `${sess.backendUrl}/api/staff/get_by_token`);
      if (!up.ok) return json({ success: false }, up.status);
      const upJson = (await up.json()) as { data?: Record<string, unknown> };
      const d = upJson.data || {};
      const objectId = String(d.object_id || sess.objectId || '');
      const companyId = Number(d.id_company || sess.idCompany || 128);
      let avatar = '';
      let faceImages: Array<{ id: string; url: string; timeget: string; idCamera: string }> = [];

      if (objectId) {
        const [imgRes, allRes] = await Promise.all([
          fetch(`${BIFACE_APP_URL}/api/staff/getImageFace/${objectId}`).catch(() => null),
          fetch(`${BIFACE_APP_URL}/api/staff/getAllFace/${objectId}`).catch(() => null)
        ]);
        if (imgRes?.ok) {
          const ij = (await imgRes.json()) as { data?: { imgFace?: string } };
          if (ij.data?.imgFace) {
            avatar = `/api/media/1/${encodeURIComponent(ij.data.imgFace)}?c=${companyId}`;
          }
        }
        if (allRes?.ok) {
          const aj = (await allRes.json()) as {
            img?: Array<{ _id?: string; imgFace?: string; timeget?: string; idCamera?: string }>;
          };
          if (Array.isArray(aj.img)) {
            faceImages = aj.img
              .filter((x) => x?.imgFace)
              .map((x) => ({
                id: String(x._id || x.imgFace),
                url: `/api/media/0/${encodeURIComponent(x.imgFace!)}?c=${companyId}`,
                timeget: String(x.timeget || ''),
                idCamera: String(x.idCamera || '')
              }));
          }
        }
      }

      return json({
        success: true,
        data: {
          id: String(d.id_staff || sess.idStaff),
          email: String(d.email || sess.email),
          name: String(d.name || sess.name),
          code: String(d.id_staff || sess.idStaff),
          role:
            typeof d.level === 'object' && d.level
              ? String((d.level as { name?: string }).name || sess.role)
              : sess.role,
          department:
            typeof d.department === 'object' && d.department
              ? String((d.department as { name?: string }).name || sess.department)
              : sess.department,
          campus: 'beface.vnc.io.vn',
          birthday: String(d.birthday || ''),
          avatar: avatar || faceImages[0]?.url || '',
          faceImages,
          bifaceRegistered: true
        }
      });
    }

    if (p === '/api/time_keeping/get_by_id_staff') {
      const end = new Date();
      const start = new Date(end.getTime() - 30 * 86400_000);
      const [tkRes, msgRes] = await Promise.all([
        upstreamFetch(env, sess, sid, `${sess.backendUrl}/api/time_keeping/get_by_id_staff`, {
          method: 'POST',
          body: JSON.stringify({
            id_staff: sess.id || sess.idStaff,
            start_date: start.toISOString().slice(0, 10),
            end_date: end.toISOString().slice(0, 10)
          })
        }),
        upstreamFetch(env, sess, sid, `${sess.backendUrl}/api/staff/app/message`, {
          method: 'POST',
          body: JSON.stringify({
            id_company: sess.idCompany,
            id_staff: sess.idStaff,
            index: 1,
            item_per_page: 50
          })
        }).catch(() => null)
      ]);

      const appMessages = msgRes?.ok ? parseAppMessages(await msgRes.json(), sess.idCompany) : [];
      if (!tkRes.ok) return json({ success: false, data: [] });
      const tkJson = (await tkRes.json()) as {
        data?: { timekeepings?: Array<Record<string, unknown>> };
      };
      const rawList = Array.isArray(tkJson.data?.timekeepings) ? tkJson.data!.timekeepings! : [];
      const mapped = rawList
        .map((item) => {
          const timeInStr = String(item.time_in || '').replace('T', ' ');
          const dateStr = String(item.time_in || item.date || '').slice(0, 10);
          const cam = String(item.box_engine_id || '');
          const matched =
            appMessages.find((m) => m.timeGet && m.timeGet === timeInStr) ||
            appMessages.find((m) => m.timeGet.startsWith(dateStr) && (!cam || m.idCamera === cam));
          const shiftObj = (item.shift || {}) as {
            name?: string;
            time_in?: string;
            time_out?: string;
          };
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

      return json({ success: true, data: mapped });
    }

    if (p === '/api/message/get_list_history') {
      const msgRes = await upstreamFetch(env, sess, sid, `${sess.backendUrl}/api/staff/app/message`, {
        method: 'POST',
        body: JSON.stringify({
          id_company: sess.idCompany,
          id_staff: sess.idStaff,
          index: Number(url.searchParams.get('index') || 1),
          item_per_page: Number(url.searchParams.get('limit') || 30)
        })
      });
      if (!msgRes.ok) return json({ success: false, data: [] });
      const raw = (await msgRes.json()) as {
        data?: Array<{
          id?: unknown;
          _id?: unknown;
          content?: unknown;
          created_at?: string;
          is_seen?: boolean;
          read?: boolean;
        }>;
        count?: number;
      };
      return json({
        success: true,
        data: parseAppMessages(raw, sess.idCompany),
        count: raw.count ?? 0
      });
    }

    if (p === '/api/mobile_checkin/mobile_checkin_configs/') {
      return json({ success: true, data: { requireFace: false, requireGps: false, shifts: [] } });
    }
    if (p === '/api/mobile_checkin/mobile_checkin_config_location/staff/') {
      return json({ success: true, data: [] });
    }
    if (p === '/api/department/supervisor/get_by_id_staff/' || p === '/api/daysoff_form/statistic_all') {
      return json({ success: false, data: null });
    }

    return json({ success: false, message: 'Not found' }, 404);
  }
};
