export interface PushEnvironment {
  isIOS: boolean;
  isAndroid: boolean;
  isStandalone: boolean;
  requiresIosHomeScreen: boolean;
  supportsPush: boolean;
  permission: NotificationPermission | 'unsupported';
}

export function detectPushEnvironment(): PushEnvironment {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);

  const navStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  const displayStandalone = window.matchMedia?.('(display-mode: standalone)').matches ?? false;
  const isStandalone = navStandalone || displayStandalone;

  const supportsPush =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const requiresIosHomeScreen = isIOS && !isStandalone;

  return {
    isIOS,
    isAndroid,
    isStandalone,
    requiresIosHomeScreen,
    supportsPush,
    permission: 'Notification' in window ? Notification.permission : 'unsupported'
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArrayEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function syncOrValidateSubscription(userId?: string): Promise<boolean> {
  const sub = await getExistingSubscription();
  if (!sub) return false;

  try {
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) return true;
    const { publicKey } = (await keyRes.json()) as { publicKey: string };
    const serverKey = urlBase64ToUint8Array(publicKey);
    const existingKey = sub.options?.applicationServerKey
      ? new Uint8Array(sub.options.applicationServerKey)
      : null;

    if (existingKey && !uint8ArrayEqual(existingKey, serverKey)) {
      // Stale subscription from an old VAPID key (e.g. Worker -> VPS migration)
      await sub.unsubscribe();
      return false;
    }

    if (userId) {
      const env = detectPushEnvironment();
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          platform: env.isIOS ? 'ios-pwa' : env.isAndroid ? 'android-chrome' : 'desktop',
          standalone: env.isStandalone,
          subscription: sub.toJSON()
        })
      });
    }
    return true;
  } catch {
    return true;
  }
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  return navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

export async function getExistingSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

export async function subscribeToWebPush(userId: string): Promise<PushSubscription> {
  const env = detectPushEnvironment();
  if (env.requiresIosHomeScreen) {
    throw new Error('Trên iPhone, bạn cần Thêm vào Màn hình chính trước khi bật thông báo.');
  }
  if (!env.supportsPush) {
    throw new Error('Trình duyệt hiện tại không hỗ trợ Web Push API.');
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Bạn chưa cấp quyền hiển thị thông báo cho trình duyệt.');
  }

  const reg = (await registerServiceWorker()) || (await navigator.serviceWorker.ready);
  await navigator.serviceWorker.ready;

  const keyRes = await fetch('/api/push/vapid-public-key');
  if (!keyRes.ok) throw new Error('Không lấy được VAPID public key từ server.');
  const { publicKey } = (await keyRes.json()) as { publicKey: string };

  const serverKeyBytes = urlBase64ToUint8Array(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub?.options?.applicationServerKey) {
    const existingBytes = new Uint8Array(sub.options.applicationServerKey);
    if (!uint8ArrayEqual(existingBytes, serverKeyBytes)) {
      await sub.unsubscribe();
      sub = null;
    }
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: serverKeyBytes as unknown as BufferSource
    });
  }

  const saveRes = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId,
      platform: env.isIOS ? 'ios-pwa' : env.isAndroid ? 'android-chrome' : 'desktop',
      standalone: env.isStandalone,
      subscription: sub.toJSON()
    })
  });
  if (!saveRes.ok) {
    throw new Error('Không lưu được đăng ký Web Push lên server.');
  }
  return sub;
}

export async function unsubscribeFromWebPush(): Promise<void> {
  const sub = await getExistingSubscription();
  if (!sub) return;
  await fetch('/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: sub.endpoint })
  });
  await sub.unsubscribe();
}
