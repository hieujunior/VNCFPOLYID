import webpush from 'web-push';
import { getSubscriptions, removeSubscriptionByEndpoint } from './store.js';

/**
 * Dispatches a Web Push notification to all subscriptions matching userId
 * (or all subscriptions when userId is omitted). Expired 404/410 endpoints
 * are automatically pruned from storage.
 */
export async function sendPushToUser(userId, payload) {
  const allSubs = getSubscriptions();
  const targets = userId
    ? allSubs.filter((s) => !s.userId || s.userId === userId)
    : allSubs;

  const jsonPayload = JSON.stringify({
    title: payload.title || 'FPOLYID Thông báo',
    body: payload.body || '',
    icon: payload.icon || '/icons/icon-192.png',
    badge: payload.badge || '/icons/icon-192.png',
    tag: payload.tag || 'fpolyid-notification',
    url: payload.url || '/notifications',
    data: payload.data || {}
  });

  const results = await Promise.all(
    targets.map(async (entry) => {
      try {
        await webpush.sendNotification(entry.subscription, jsonPayload);
        return { endpoint: entry.subscription.endpoint, ok: true };
      } catch (err) {
        const statusCode = err?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          removeSubscriptionByEndpoint(entry.subscription.endpoint);
        }
        return {
          endpoint: entry.subscription.endpoint,
          ok: false,
          statusCode,
          error: err?.message || 'Push delivery failed'
        };
      }
    })
  );

  return {
    targeted: targets.length,
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  };
}
