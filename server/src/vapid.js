import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');

/**
 * Loads VAPID keys from environment variables or persists freshly generated
 * keys to disk so subscriptions remain valid across server restarts.
 */
export function initVapid() {
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@fpolyid.local';
  let publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  let privateKey = process.env.VAPID_PRIVATE_KEY?.trim();

  if (!publicKey || !privateKey) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(VAPID_FILE)) {
      const saved = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      publicKey = saved.publicKey;
      privateKey = saved.privateKey;
    } else {
      const keys = webpush.generateVAPIDKeys();
      publicKey = keys.publicKey;
      privateKey = keys.privateKey;
      fs.writeFileSync(VAPID_FILE, JSON.stringify({ publicKey, privateKey }, null, 2));
    }
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  return { publicKey, subject };
}
