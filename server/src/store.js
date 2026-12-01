import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SUBS_FILE = path.join(DATA_DIR, 'subscriptions.json');
const DB_FILE = path.join(DATA_DIR, 'mock-db.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const POLL_STATE_FILE = path.join(DATA_DIR, 'poll-state.json');

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(filePath, fallback) {
  ensureDataDir();
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(fallback, null, 2));
    return structuredClone(fallback);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  ensureDataDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

const DEFAULT_DB = {
  users: [
    {
      id: 'FPOLY_PH12345',
      email: 'sinhvien@fpt.edu.vn',
      name: 'Nguyễn Văn An',
      code: 'PH12345',
      role: 'Sinh viên / Nhân sự',
      department: 'Công nghệ thông tin — FPT Polytechnic',
      campus: 'Cơ sở Hà Nội (Tòa P)',
      avatar: '',
      bifaceRegistered: true
    }
  ],
  locations: [
    {
      id: 'loc-hn-1',
      name: 'FPT Polytechnic Hà Nội — Tòa P (Trịnh Văn Bô)',
      latitude: 21.0381328,
      longitude: 105.7467871,
      radiusMeters: 300
    },
    {
      id: 'loc-hcm-1',
      name: 'FPT Polytechnic HCM — Công viên Phần mềm Quang Trung',
      latitude: 10.852939,
      longitude: 106.629545,
      radiusMeters: 300
    }
  ],
  configs: {
    requireFace: false,
    requireGps: true,
    allowMockBypassGps: true,
    shifts: [
      { id: 'ca-1', name: 'Ca 1 (07:15 - 09:15)', start: '07:15', end: '09:15' },
      { id: 'ca-2', name: 'Ca 2 (09:25 - 11:25)', start: '09:25', end: '11:25' },
      { id: 'ca-3', name: 'Ca 3 (12:00 - 14:00)', start: '12:00', end: '14:00' },
      { id: 'ca-4', name: 'Ca 4 (14:10 - 16:10)', start: '14:10', end: '16:10' },
      { id: 'ca-5', name: 'Ca 5 (16:20 - 18:20)', start: '16:20', end: '18:20' }
    ]
  },
  checkins: [
    {
      id: 'chk-init-1',
      userId: 'FPOLY_PH12345',
      type_checkin: 'checkin',
      shift: 'Ca 1 (07:15 - 09:15)',
      locationName: 'FPT Polytechnic Hà Nội — Tòa P (Trịnh Văn Bô)',
      latitude: 21.0381328,
      longitude: 105.7467871,
      distanceMeters: 18,
      timestamp: new Date(Date.now() - 86400_000).toISOString(),
      status: 'success'
    }
  ],
  messages: [
    {
      id: 'msg-1',
      title: 'Chào mừng đến VNCFPOLYID',
      body: 'Bạn có thể nhận thông báo Web Push ngay cả khi đóng trình duyệt.',
      sender: 'Hệ thống BiFace',
      createdAt: new Date(Date.now() - 3600_000).toISOString(),
      read: false
    }
  ]
};

export function getSubscriptions() {
  return readJson(SUBS_FILE, []);
}

export function saveSubscription(record) {
  const subs = getSubscriptions();
  const idx = subs.findIndex((s) => s.subscription?.endpoint === record.subscription?.endpoint);
  if (idx >= 0) {
    subs[idx] = { ...subs[idx], ...record, updatedAt: new Date().toISOString() };
  } else {
    subs.push({ ...record, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  writeJson(SUBS_FILE, subs);
  return subs;
}

export function removeSubscriptionByEndpoint(endpoint) {
  const subs = getSubscriptions().filter((s) => s.subscription?.endpoint !== endpoint);
  writeJson(SUBS_FILE, subs);
  return subs;
}

export function getDb() {
  return readJson(DB_FILE, DEFAULT_DB);
}

export function updateDb(mutator) {
  const db = getDb();
  const next = mutator(db) || db;
  writeJson(DB_FILE, next);
  return next;
}

// --- Opaque 90-day sessions ---
export function getSessionById(sid) {
  if (!sid) return null;
  const sessions = readJson(SESSIONS_FILE, {});
  const entry = sessions[sid];
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt < Date.now()) {
    delete sessions[sid];
    writeJson(SESSIONS_FILE, sessions);
    return null;
  }
  return entry;
}

export function saveSession(sid, data, ttlSeconds = 90 * 86400) {
  const sessions = readJson(SESSIONS_FILE, {});
  const now = Date.now();
  for (const [k, v] of Object.entries(sessions)) {
    if (v?.expiresAt && v.expiresAt < now) delete sessions[k];
  }
  sessions[sid] = { ...data, expiresAt: now + ttlSeconds * 1000 };
  writeJson(SESSIONS_FILE, sessions);
}

export function deleteSession(sid) {
  if (!sid) return;
  const sessions = readJson(SESSIONS_FILE, {});
  if (sid in sessions) {
    delete sessions[sid];
    writeJson(SESSIONS_FILE, sessions);
  }
}

// --- Poll state & deduplication ---
export function getPollState() {
  const state = readJson(POLL_STATE_FILE, { users: {}, recentKeys: {} });
  if (!state.users) state.users = {};
  if (!state.recentKeys) state.recentKeys = {};
  return state;
}

export function savePollState(state) {
  writeJson(POLL_STATE_FILE, state);
}

export function upsertPollUser(user) {
  if (!user?.idStaff || !user?.email) return;
  const state = getPollState();
  const prev = state.users[user.idStaff];
  state.users[user.idStaff] = {
    ...user,
    lastTimeGet: user.lastTimeGet || prev?.lastTimeGet || ''
  };
  savePollState(state);
}

export function isDuplicatePush(dedupKey, windowMs = 90_000) {
  const state = getPollState();
  const ts = state.recentKeys[dedupKey];
  if (!ts) return false;
  return Date.now() - ts < windowMs;
}

export function markPushSent(dedupKey) {
  const state = getPollState();
  const now = Date.now();
  for (const [k, ts] of Object.entries(state.recentKeys)) {
    if (now - ts > 600_000) delete state.recentKeys[k];
  }
  state.recentKeys[dedupKey] = now;
  savePollState(state);
}
