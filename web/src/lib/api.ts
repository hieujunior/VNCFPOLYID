export interface UserProfile {
  id: string;
  email: string;
  name: string;
  code: string;
  role: string;
  department: string;
  campus: string;
  avatar?: string;
  birthday?: string;
  faceImages?: { id: string; url: string; timeget: string; idCamera: string }[];
  bifaceRegistered: boolean;
}

export interface CheckinRecord {
  id: string;
  userId: string;
  type_checkin: 'checkin' | 'checkout';
  shift: string;
  locationName: string;
  latitude: number;
  longitude: number;
  distanceMeters: number;
  timeIn?: string;
  timeOut?: string;
  imageUrl?: string;
  timestamp: string;
  status: string;
}

export interface CheckinConfig {
  requireFace: boolean;
  requireGps: boolean;
  shifts: { id: string; name: string; start: string; end: string }[];
}

export interface CampusLocation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

export interface MessageItem {
  id: string;
  title: string;
  body: string;
  sender: string;
  createdAt: string;
  imageUrl?: string;
  read: boolean;
}

function authHeaders(token: string | null): HeadersInit {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  const backendUrl = localStorage.getItem('fpoly_backend_url');
  if (backendUrl) h['x-backend-url'] = backendUrl;
  return h;
}

export async function loginGoogle(payload: {
  credential?: string;
  email?: string;
  name?: string;
  code?: string;
}) {
  const res = await fetch('/api/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

export async function loginEmail(email: string, password: string) {
  const res = await fetch('/api/login_app/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  return res.json();
}

export async function getStaffProfile(token: string) {
  const res = await fetch('/api/staff/get_by_token', { headers: authHeaders(token) });
  if (res.status === 401) {
    return { unauthorized: true };
  }
  return res.json();
}

export async function getCheckinConfigs(token: string): Promise<{ data: CheckinConfig }> {
  const res = await fetch('/api/mobile_checkin/mobile_checkin_configs/', {
    headers: authHeaders(token)
  });
  return res.json();
}

export async function getCheckinLocations(token: string): Promise<{ data: CampusLocation[] }> {
  const res = await fetch('/api/mobile_checkin/mobile_checkin_config_location/staff/', {
    headers: authHeaders(token)
  });
  return res.json();
}

export async function getAttendanceHistory(token: string): Promise<{ data: CheckinRecord[] }> {
  const res = await fetch('/api/time_keeping/get_by_id_staff', {
    headers: authHeaders(token)
  });
  return res.json();
}

export async function submitCheckin(
  token: string,
  payload: {
    type_checkin: 'checkin' | 'checkout';
    shift: string;
    locationName: string;
    latitude?: number;
    longitude?: number;
    note?: string;
  }
) {
  const res = await fetch('/api/time_keeping/staff_checkin', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify(payload)
  });
  return res.json();
}

export async function getMessages(token: string): Promise<{ data: MessageItem[] }> {
  const res = await fetch('/api/message/get_list_history', { headers: authHeaders(token) });
  return res.json();
}

export async function getDepartmentMembers(token: string) {
  const res = await fetch('/api/department/supervisor/get_by_id_staff/', {
    headers: authHeaders(token)
  });
  return res.json();
}

export async function getDaysOffStats(token: string) {
  const res = await fetch('/api/daysoff_form/statistic_all', {
    headers: authHeaders(token)
  });
  return res.json();
}

export async function sendTestPush(userId: string) {
  const res = await fetch('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId })
  });
  return res.json();
}

export async function updatePassword(token: string, oldPassword: string, newPassword: string) {
  const res = await fetch('/api/staff/update_password', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ oldPassword, newPassword })
  });
  return res.json();
}
