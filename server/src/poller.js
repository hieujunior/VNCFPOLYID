import {
  getPollState,
  getSubscriptions,
  isDuplicatePush,
  markPushSent,
  savePollState
} from './store.js';
import { sendPushToUser } from './pushService.js';
import { isProxyMode, parseAppMessages, refreshUpstreamToken } from './upstream.js';

/**
 * Checks whether the current time falls within the configured Vietnam (UTC+7)
 * school/work polling window (default 06:30 - 22:00), or always true if POLL_24_7=true.
 */
export function isWithinPollWindow(now = new Date()) {
  if (String(process.env.POLL_24_7 || '').toLowerCase() === 'true') {
    return true;
  }
  const vnTotalHours = ((now.getUTCHours() + 7) % 24) + now.getUTCMinutes() / 60;
  const startHour = Number(process.env.POLL_START_HOUR ?? 6.5);
  const endHour = Number(process.env.POLL_END_HOUR ?? 22);
  return vnTotalHours >= startHour && vnTotalHours <= endHour;
}

/**
 * Handles Path 1 (Instant Webhook Push < 1s) triggered by an Android FCM bridge
 * or external notifier. Deduplicates against Path 2 (4s Fallback Poller).
 */
export async function handleInstantPush({ userId, title, body, timeGet, imageUrl }) {
  const normalizedUid = String(userId || '').trim();
  const normalizedTime = String(timeGet || '').trim();
  const normalizedBody = String(body || '').trim();

  const dedupKey = normalizedTime
    ? `${normalizedUid || 'all'}::${normalizedTime}`
    : `${normalizedUid || 'all'}::${normalizedBody.slice(0, 80)}`;

  if (isDuplicatePush(dedupKey)) {
    return { ok: true, deduplicated: true, targeted: 0, sent: 0 };
  }

  markPushSent(dedupKey);

  if (normalizedUid && normalizedTime) {
    const state = getPollState();
    const u = state.users[normalizedUid];
    if (u && (!u.lastTimeGet || normalizedTime > u.lastTimeGet)) {
      u.lastTimeGet = normalizedTime;
      savePollState(state);
    }
  }

  const pushRes = await sendPushToUser(normalizedUid || null, {
    title: title || 'VNCFPOLYID — Check in',
    body: normalizedBody || 'Bạn vừa có lượt điểm danh mới.',
    icon: imageUrl || '/icons/icon-192.png',
    url: '/notifications',
    tag: `vncfpolyid-instant-${Date.now()}`
  });

  return { ok: true, deduplicated: false, ...pushRes };
}

/**
 * Starts Path 2 (Automatic 4s Fallback Poller) during configured school hours.
 * Auto-refreshes expired 7-day upstream JWTs silently via encryptEmail.
 */
export function startFallbackPoller() {
  if (!isProxyMode() || process.env.POLLER_ENABLED === 'false') {
    return null;
  }

  const intervalMs = Math.max(3000, Number(process.env.POLL_INTERVAL_MS || 4000));
  let running = false;

  const tick = async () => {
    if (running) return;
    if (!isWithinPollWindow()) return;

    running = true;
    try {
      const subs = getSubscriptions();
      const state = getPollState();
      if (!subs.length || !Object.keys(state.users).length) return;

      const activeUserIds = Array.from(
        new Set(subs.map((s) => s.userId).filter((uid) => Boolean(uid && state.users[uid])))
      );
      if (!activeUserIds.length) return;

      const concurrency = Math.max(1, Number(process.env.POLL_CONCURRENCY || 10));
      let stateMutated = false;

      const pollOneUser = async (uid) => {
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
            }),
            signal: AbortSignal.timeout(6000)
          });

          if (msgRes.status === 401) {
            const refreshed = await refreshUpstreamToken(u.email, u.code);
            if (!refreshed.ok) return;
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
              }),
              signal: AbortSignal.timeout(6000)
            });
          }

          if (!msgRes.ok) return;
          const rawJson = await msgRes.json();
          const messages = parseAppMessages(rawJson, u.idCompany).filter((m) => m.timeGet);
          if (!messages.length) return;

          const newestTime = messages[0].timeGet;
          if (!u.lastTimeGet) {
            u.lastTimeGet = newestTime;
            stateMutated = true;
            return;
          }

          const newOnes = messages.filter((m) => m.timeGet > u.lastTimeGet).reverse();
          if (!newOnes.length) return;

          u.lastTimeGet = newestTime;
          stateMutated = true;

          for (const m of newOnes) {
            const dedupKey = `${uid}::${m.timeGet}`;
            if (isDuplicatePush(dedupKey)) continue;
            markPushSent(dedupKey);
            await sendPushToUser(uid, {
              title: `VNCFPOLYID — ${m.title}`,
              body: m.body,
              icon: m.imageUrl || '/icons/icon-192.png',
              url: '/notifications',
              tag: `vncfpolyid-${m.timeGet}`
            });
          }
        } catch {
          // continue polling other active users
        }
      };

      for (let i = 0; i < activeUserIds.length; i += concurrency) {
        const chunk = activeUserIds.slice(i, i + concurrency);
        await Promise.allSettled(chunk.map((uid) => pollOneUser(uid)));
      }

      if (stateMutated) {
        savePollState(state);
      }
    } finally {
      running = false;
    }
  };

  console.log(`[fpolyid-poller] Fallback poller started (interval=${intervalMs}ms, window=06:30-22:00 VN)`);
  return setInterval(tick, intervalMs);
}
