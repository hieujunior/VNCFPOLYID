import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Camera,
  CheckCircle2,
  ClipboardList,
  Home,
  LogOut,
  MapPin,
  Send,
  ShieldCheck,
  User
} from 'lucide-react';
import {
  CampusLocation,
  CheckinConfig,
  CheckinRecord,
  MessageItem,
  UserProfile,
  getAttendanceHistory,
  getCheckinConfigs,
  getCheckinLocations,
  getDaysOffStats,
  getDepartmentMembers,
  getMessages,
  getStaffProfile,
  loginEmail,
  loginGoogle,
  sendTestPush,
  submitCheckin,
  updatePassword
} from './lib/api';
import {
  PushEnvironment,
  detectPushEnvironment,
  registerServiceWorker,
  subscribeToWebPush,
  syncOrValidateSubscription,
  unsubscribeFromWebPush
} from './lib/push';
import { IosInstallGuide } from './components/IosInstallGuide';

type Tab = 'home' | 'checkin' | 'history' | 'notifications' | 'profile';

function readCache<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeCache(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

function clearAuthAndCache() {
  localStorage.removeItem('fpoly_token');
  localStorage.removeItem('fpoly_backend_url');
  localStorage.removeItem('fpoly_cache_user');
  localStorage.removeItem('fpoly_cache_history');
  localStorage.removeItem('fpoly_cache_messages');
}

export function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('fpoly_token'));
  const [user, setUser] = useState<UserProfile | null>(() =>
    readCache<UserProfile | null>('fpoly_cache_user', null)
  );
  const [tab, setTab] = useState<Tab>('home');

  // Login state
  const [email, setEmail] = useState('sinhvien@fpt.edu.vn');
  const [password, setPassword] = useState('123456');
  const [schoolCode, setSchoolCode] = useState(() => localStorage.getItem('fpoly_school_code') || 'fptpoly');
  const [showEmailFallback, setShowEmailFallback] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);
  const googleBtnRef = useRef<HTMLDivElement | null>(null);

  // App data
  const [configs, setConfigs] = useState<CheckinConfig | null>(null);
  const [locations, setLocations] = useState<CampusLocation[]>([]);
  const [history, setHistory] = useState<CheckinRecord[]>(() =>
    readCache<CheckinRecord[]>('fpoly_cache_history', [])
  );
  const [messages, setMessages] = useState<MessageItem[]>(() =>
    readCache<MessageItem[]>('fpoly_cache_messages', [])
  );
  const [dept, setDept] = useState<{
    department: string;
    supervisor: string;
    members: { code: string; name: string; status: string; time: string | null }[];
  } | null>(null);
  const [daysOff, setDaysOff] = useState<{ totalDaysOff: number; remaining: number } | null>(null);

  // Check-in state
  const [selectedShift, setSelectedShift] = useState('');
  const [selectedLocation, setSelectedLocation] = useState('');
  const [coords, setCoords] = useState<{ lat: number; lon: number } | null>(null);
  const [gpsStatus, setGpsStatus] = useState('Chưa lấy vị trí GPS');
  const [checkinBanner, setCheckinBanner] = useState('');
  const [cameraOn, setCameraOn] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Web Push state
  const [pushEnv, setPushEnv] = useState<PushEnvironment>(() => detectPushEnvironment());
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [pushNotice, setPushNotice] = useState('');

  // Change password state
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [passMsg, setPassMsg] = useState('');

  useEffect(() => {
    registerServiceWorker().catch(() => {});
    setPushEnv(detectPushEnvironment());
    syncOrValidateSubscription()
      .then((valid) => setIsSubscribed(valid))
      .catch(() => {});

    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NOTIFICATION_CLICKED') {
        setTab('notifications');
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onSwMessage);
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    syncOrValidateSubscription(user.id)
      .then((valid) => setIsSubscribed(valid))
      .catch(() => {});
  }, [user?.id]);

  useEffect(() => {
    if (!token) return;
    Promise.all([
      getStaffProfile(token),
      getAttendanceHistory(token),
      getMessages(token)
    ])
      .then(([prof, hist, msgs]) => {
        if (prof?.unauthorized) {
          clearAuthAndCache();
          setToken(null);
          setUser(null);
          setHistory([]);
          setMessages([]);
          return;
        }
        if (prof?.data) {
          const d = prof.data;
          const nextUser: UserProfile = {
            id: d.id_staff || d.id || 'user',
            email: d.email || '',
            name: d.name || d.abbreviated_name || 'Sinh viên',
            code: d.id_staff || d.code || '',
            role: typeof d.level === 'object' ? d.level?.name : d.role || 'Sinh viên',
            department:
              typeof d.department === 'object' ? d.department?.name : d.department || 'FPT Polytechnic',
            campus: d.campus || localStorage.getItem('fpoly_backend_url')?.replace(/^https?:\/\//, '') || 'beface.vnc.io.vn',
            avatar: d.avatar || '',
            birthday: d.birthday || '',
            faceImages: Array.isArray(d.faceImages) ? d.faceImages : [],
            bifaceRegistered: Boolean(d.bifaceRegistered ?? true)
          };
          setUser(nextUser);
          writeCache('fpoly_cache_user', nextUser);
        }
        if (Array.isArray(hist?.data)) {
          setHistory(hist.data);
          writeCache('fpoly_cache_history', hist.data);
        }
        if (Array.isArray(msgs?.data)) {
          setMessages(msgs.data);
          writeCache('fpoly_cache_messages', msgs.data);
        }
      })
      .catch(() => {});
  }, [token]);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  useEffect(() => {
    if (token) return;
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
    if (!clientId) return;

    let cancelled = false;
    let attempts = 0;

    const tryRenderGoogleButton = () => {
      if (cancelled) return true;
      const g = (
        window as unknown as {
          google?: {
            accounts?: {
              id?: {
                initialize: (cfg: unknown) => void;
                renderButton: (el: HTMLElement, opts: unknown) => void;
              };
            };
          };
        }
      ).google;

      if (!g?.accounts?.id || !googleBtnRef.current) return false;

      g.accounts.id.initialize({
        client_id: clientId,
        callback: async (resp: { credential?: string }) => {
          if (!resp?.credential) return;
          setBusy(true);
          setLoginError('');
          try {
            const currentCode = localStorage.getItem('fpoly_school_code') || 'fptpoly';
            const res = await loginGoogle({ credential: resp.credential, code: currentCode });
            if (!res?.success || !res?.token) {
              setLoginError(res?.message || 'Đăng nhập Google thất bại.');
              return;
            }
            localStorage.setItem('fpoly_token', res.token);
            localStorage.setItem('fpoly_auth_method', 'google');
            if (res.backend_url) localStorage.setItem('fpoly_backend_url', res.backend_url);
            setToken(res.token);
            setUser(res.user);
          } catch {
            setLoginError('Không kết nối được tới server.');
          } finally {
            setBusy(false);
          }
        }
      });

      const containerWidth = googleBtnRef.current.parentElement?.clientWidth || 340;
      googleBtnRef.current.innerHTML = '';
      g.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'outline',
        size: 'large',
        width: Math.min(380, Math.max(240, containerWidth)),
        text: 'signin_with',
        locale: 'vi'
      });
      return true;
    };

    if (tryRenderGoogleButton()) return;

    const timer = window.setInterval(() => {
      attempts++;
      if (tryRenderGoogleButton() || attempts > 100) {
        window.clearInterval(timer);
      }
    }, 100);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [token]);

  async function handleGoogleDemoLogin() {
    setLoginError('');
    setBusy(true);
    try {
      const res = await loginGoogle({
        email: email || 'sinhvien@fpt.edu.vn',
        name: 'Nguyễn Văn An (Google)'
      });
      if (!res?.success || !res?.token) {
        setLoginError(res?.message || 'Đăng nhập Google thất bại');
        return;
      }
      localStorage.setItem('fpoly_token', res.token);
      localStorage.setItem('fpoly_auth_method', 'google');
      if (res.backend_url) localStorage.setItem('fpoly_backend_url', res.backend_url);
      setToken(res.token);
      setUser(res.user);
    } catch {
      setLoginError('Không kết nối được tới server.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    setBusy(true);
    try {
      const res = await loginEmail(email, password);
      if (!res?.success || !res?.token) {
        setLoginError(res?.message || 'Đăng nhập thất bại');
        return;
      }
      localStorage.setItem('fpoly_token', res.token);
      localStorage.setItem('fpoly_auth_method', 'google');
      if (res.backend_url) localStorage.setItem('fpoly_backend_url', res.backend_url);
      setToken(res.token);
      setUser(res.user);
    } catch {
      setLoginError('Không kết nối được tới server.');
    } finally {
      setBusy(false);
    }
  }

  function handleLogout() {
    clearAuthAndCache();
    setToken(null);
    setUser(null);
    setHistory([]);
    setMessages([]);
    stopCamera();
  }

  async function handleTogglePush() {
    setPushNotice('');
    setBusy(true);
    try {
      if (isSubscribed) {
        await unsubscribeFromWebPush();
        setIsSubscribed(false);
        setPushNotice('Đã tắt thông báo Web Push trên thiết bị này.');
      } else {
        await subscribeToWebPush(user?.id || 'FPOLY_PH12345');
        setIsSubscribed(true);
        setPushEnv(detectPushEnvironment());
        setPushNotice('Đã bật Web Push! Trình duyệt sẽ nhận thông báo kể cả khi bạn đóng trang.');
      }
    } catch (err) {
      setPushNotice(err instanceof Error ? err.message : 'Lỗi đăng ký Web Push.');
    } finally {
      setBusy(false);
    }
  }

  async function handleTestPush() {
    setPushNotice('');
    setBusy(true);
    try {
      const res = await sendTestPush(user?.id || 'FPOLY_PH12345');
      setPushNotice(`Đã gửi thử Web Push tới ${res.sent ?? 0}/${res.targeted ?? 0} thiết bị.`);
    } catch {
      setPushNotice('Không gửi được thông báo thử.');
    } finally {
      setBusy(false);
    }
  }

  function requestGps() {
    if (!('geolocation' in navigator)) {
      setGpsStatus('Trình duyệt không hỗ trợ GPS.');
      return;
    }
    setGpsStatus('Đang lấy tọa độ GPS...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCoords({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        setGpsStatus(
          `GPS sẵn sàng (${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)})`
        );
      },
      (err) => {
        setGpsStatus(`Không lấy được GPS (${err.message}). Sẽ dùng tọa độ cơ sở mặc định.`);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }

  async function toggleCamera() {
    if (cameraOn) {
      stopCamera();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
      streamRef.current = stream;
      setCameraOn(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      });
    } catch {
      setCheckinBanner('Không mở được camera. Bạn vẫn có thể điểm danh với GPS.');
    }
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOn(false);
  }

  async function handleCheckin(type: 'checkin' | 'checkout') {
    if (!token) return;
    setBusy(true);
    setCheckinBanner('');
    try {
      const res = await submitCheckin(token, {
        type_checkin: type,
        shift: selectedShift || 'Ca 1 (07:15 - 09:15)',
        locationName: selectedLocation || 'FPT Polytechnic',
        latitude: coords?.lat,
        longitude: coords?.lon
      });
      if (!res?.success) {
        setCheckinBanner(res?.message || 'Điểm danh thất bại.');
        return;
      }
      const pushed = res.push?.sent ?? 0;
      setCheckinBanner(
        `${type === 'checkin' ? 'Điểm danh vào' : 'Điểm danh ra'} thành công! Server đã gửi Web Push (${pushed} thiết bị).`
      );
      const [hist, msgs] = await Promise.all([
        getAttendanceHistory(token),
        getMessages(token)
      ]);
      if (hist?.data) setHistory(hist.data);
      if (msgs?.data) setMessages(msgs.data);
    } catch {
      setCheckinBanner('Lỗi kết nối khi gửi điểm danh.');
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    const res = await updatePassword(token, oldPass, newPass);
    setPassMsg(res?.message || 'Đã xử lý.');
    if (res?.success) {
      setOldPass('');
      setNewPass('');
    }
  }

  if (!token) {
    return (
      <div className="app-shell" style={{ justifyContent: 'center', padding: 20 }}>
        <div className="card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <img
              src="/icons/icon-192.png"
              alt="VNCFPOLYID"
              style={{ width: 48, height: 48, borderRadius: 12 }}
            />
            <div>
              <h1 style={{ margin: 0, fontSize: 20 }}>VNCFPOLYID</h1>
              <div className="muted">Cổng điểm danh PWA &amp; Web Push</div>
            </div>
          </div>

          <div className="muted" style={{ marginBottom: 14 }}>
            Đăng nhập bằng tài khoản Google giống trên app VNCFPOLYID.
          </div>

          {import.meta.env.VITE_GOOGLE_CLIENT_ID ? (
            <div
              style={{
                display: 'flex',
                justifyContent: 'center',
                width: '100%',
                marginBottom: 12,
                minHeight: 44
              }}
            >
              <div ref={googleBtnRef} />
            </div>
          ) : (
            <>
              <div className="field">
                <label>Email Google của bạn (ví dụ: mssv@fpt.edu.vn)</label>
                <input
                  className="input"
                  type="email"
                  placeholder="name@fpt.edu.vn"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <button
                className="btn btn-primary btn-full"
                type="button"
                onClick={handleGoogleDemoLogin}
                disabled={busy || !email.trim()}
                style={{ marginBottom: 10 }}
              >
                {busy ? 'Đang đăng nhập...' : 'Đăng Nhập Với Google'}
              </button>
              <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
                Muốn hiện popup chọn tài khoản Google tự động: thêm{' '}
                <code>VITE_GOOGLE_CLIENT_ID</code> vào <code>web/.env</code> rồi build lại.
              </div>
            </>
          )}

          {loginError && (
            <div className="badge badge-err" style={{ marginBottom: 12 }}>
              {loginError}
            </div>
          )}

          <button
            type="button"
            className="btn btn-secondary btn-full"
            onClick={() => setShowEmailFallback((v) => !v)}
            style={{ fontSize: 12, padding: '8px 12px' }}
          >
            {showEmailFallback ? 'Ẩn đăng nhập dự phòng' : 'Đăng nhập bằng Email (Dự phòng)'}
          </button>

          {showEmailFallback && (
            <form onSubmit={handleLogin} style={{ marginTop: 12 }}>
              <div className="field">
                <label>Email / Tài khoản FPT</label>
                <input
                  className="input"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label>Mật khẩu</label>
                <input
                  className="input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <button className="btn btn-outline btn-full" type="submit" disabled={busy}>
                {busy ? 'Đang đăng nhập...' : 'Đăng nhập Email'}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-title">
          <img src="/icons/icon-192.png" alt="VNCFPOLYID" />
          <span>VNCFPOLYID</span>
        </div>
        <span className="badge" style={{ background: 'rgba(255,255,255,0.2)', color: '#fff' }}>
          {user?.code || 'PWA'}
        </span>
      </header>

      <main className="page">
        {tab === 'home' && (
          <>
            <div className="card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                {user?.avatar && (
                  <img
                    src={user.avatar}
                    alt={user.name}
                    style={{
                      width: 52,
                      height: 52,
                      borderRadius: '50%',
                      objectFit: 'cover',
                      border: '2px solid #fdba74'
                    }}
                  />
                )}
                <div>
                  <div className="card-title" style={{ marginBottom: 2 }}>
                    Xin chào, {user?.name || 'Sinh viên'}
                  </div>
                  <div className="muted">
                    {user?.department} • {user?.role}
                  </div>
                </div>
              </div>
              <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span className="badge badge-ok">
                  <ShieldCheck size={14} /> BiFace đã kích hoạt
                </span>
                {daysOff && (
                  <span className="badge badge-warn">
                    Phép còn lại: {daysOff.remaining} ngày
                  </span>
                )}
              </div>
            </div>

            {pushEnv.requiresIosHomeScreen ? (
              <IosInstallGuide />
            ) : (
              <div className="card">
                <div className="card-title">
                  <Bell size={18} color="#f97316" />
                  Thông báo Web Push (Service Worker)
                </div>
                <div className="muted" style={{ marginBottom: 12 }}>
                  Khi điểm danh thành công, server gửi thông báo tới trình duyệt ngay cả khi bạn
                  không mở trang.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    className={`btn ${isSubscribed ? 'btn-secondary' : 'btn-primary'}`}
                    onClick={handleTogglePush}
                    disabled={busy}
                  >
                    {isSubscribed ? <BellOff size={16} /> : <Bell size={16} />}
                    {isSubscribed ? 'Tắt Web Push' : 'Bật thông báo Web Push'}
                  </button>
                  {isSubscribed && (
                    <button className="btn btn-outline" onClick={handleTestPush} disabled={busy}>
                      <Send size={16} /> Gửi thử
                    </button>
                  )}
                </div>
                {pushNotice && (
                  <div className="muted" style={{ marginTop: 10, color: '#0f172a' }}>
                    {pushNotice}
                  </div>
                )}
              </div>
            )}

            <div className="card">
              <div className="card-title">Điểm danh gần nhất</div>
              {history.length === 0 ? (
                <div className="muted">Chưa có dữ liệu điểm danh.</div>
              ) : (
                history.slice(0, 3).map((item) => (
                  <div className="list-item" key={item.id}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>{item.shift}</div>
                      <div className="muted">{item.locationName}</div>
                    </div>
                    <span className="badge badge-ok">
                      {new Date(item.timestamp).toLocaleTimeString('vi-VN', {
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                    </span>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {tab === 'checkin' && (
          <>
            <div className="card">
              <div className="card-title">
                <CheckCircle2 size={18} color="#f97316" />
                Điểm danh ca học / làm việc
              </div>

              <div className="field">
                <label>Chọn ca điểm danh</label>
                <select
                  className="select"
                  value={selectedShift}
                  onChange={(e) => setSelectedShift(e.target.value)}
                >
                  {(configs?.shifts || []).map((s) => (
                    <option key={s.id} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label>Cơ sở / Địa điểm</label>
                <select
                  className="select"
                  value={selectedLocation}
                  onChange={(e) => setSelectedLocation(e.target.value)}
                >
                  {locations.map((l) => (
                    <option key={l.id} value={l.name}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                <button className="btn btn-secondary" type="button" onClick={requestGps}>
                  <MapPin size={16} /> Lấy GPS
                </button>
                <button className="btn btn-secondary" type="button" onClick={toggleCamera}>
                  <Camera size={16} /> {cameraOn ? 'Tắt Camera' : 'Mở Camera'}
                </button>
              </div>

              <div className="muted" style={{ marginBottom: 12 }}>
                {gpsStatus}
              </div>

              {cameraOn && (
                <div className="camera-box" style={{ marginBottom: 12 }}>
                  <video ref={videoRef} autoPlay playsInline muted />
                </div>
              )}

              <div className="grid-2">
                <button
                  className="btn btn-primary"
                  onClick={() => handleCheckin('checkin')}
                  disabled={busy}
                >
                  Điểm danh vào
                </button>
                <button
                  className="btn btn-outline"
                  onClick={() => handleCheckin('checkout')}
                  disabled={busy}
                >
                  Điểm danh ra
                </button>
              </div>

              {checkinBanner && (
                <div className="badge badge-ok" style={{ marginTop: 12, width: '100%' }}>
                  {checkinBanner}
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'history' && (
          <>
            <div className="card">
              <div className="card-title">Bảng Điểm Danh</div>
              {history.length === 0 ? (
                <div className="muted">Chưa có dữ liệu điểm danh trong 30 ngày qua.</div>
              ) : (
                history.map((item) => (
                  <div className="list-item" key={item.id}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      {item.imageUrl && (
                        <img
                          src={item.imageUrl}
                          alt={item.shift}
                          loading="lazy"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                          style={{
                            width: 44,
                            height: 44,
                            borderRadius: 10,
                            objectFit: 'cover',
                            flexShrink: 0,
                            border: '1px solid #e2e8f0'
                          }}
                        />
                      )}
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 14 }}>{item.shift}</div>
                        <div className="muted">{item.locationName}</div>
                        <div className="muted">
                          Vào: {new Date(item.timeIn || item.timestamp).toLocaleString('vi-VN')}
                          {item.timeOut
                            ? ` • Ra: ${new Date(item.timeOut).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`
                            : ''}
                          {item.distanceMeters > 0 ? ` • cách ${item.distanceMeters}m` : ''}
                        </div>
                      </div>
                    </div>
                    <span className="badge badge-ok">Thành công</span>
                  </div>
                ))
              )}
            </div>

            {dept && (
              <div className="card">
                <div className="card-title">Danh Sách Lớp ({dept.supervisor})</div>
                {dept.members.map((m) => (
                  <div className="list-item" key={m.code}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>
                        {m.name} ({m.code})
                      </div>
                      <div className="muted">{dept.department}</div>
                    </div>
                    <span
                      className={`badge ${m.status === 'checked_in' ? 'badge-ok' : 'badge-warn'}`}
                    >
                      {m.status === 'checked_in' ? `Đã đến (${m.time})` : 'Chưa điểm danh'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'notifications' && (
          <div className="card">
            <div className="card-title">Lịch sử Thông báo</div>
            {messages.length === 0 ? (
              <div className="muted">Chưa có thông báo nào.</div>
            ) : (
              messages.map((m) => (
                <div className="list-item" key={m.id}>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                    {m.imageUrl && (
                      <img
                        src={m.imageUrl}
                        alt={m.title}
                        loading="lazy"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                        style={{
                          width: 48,
                          height: 48,
                          borderRadius: 10,
                          objectFit: 'cover',
                          flexShrink: 0,
                          border: '1px solid #e2e8f0'
                        }}
                      />
                    )}
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>{m.title}</div>
                      <div className="muted">{m.body}</div>
                      <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                        {m.sender} • {new Date(m.createdAt).toLocaleString('vi-VN')}
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'profile' && (
          <>
            <div className="card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 12 }}>
                {user?.avatar && (
                  <img
                    src={user.avatar}
                    alt={user.name}
                    style={{
                      width: 64,
                      height: 64,
                      borderRadius: '50%',
                      objectFit: 'cover',
                      border: '2px solid #f97316'
                    }}
                  />
                )}
                <div>
                  <div className="card-title" style={{ marginBottom: 2 }}>
                    Hồ sơ của bạn
                  </div>
                  <div className="muted">{user?.role}</div>
                </div>
              </div>
              <div className="list-item">
                <span className="muted">Họ và tên</span>
                <strong>{user?.name}</strong>
              </div>
              <div className="list-item">
                <span className="muted">Mã số</span>
                <strong>{user?.code}</strong>
              </div>
              <div className="list-item">
                <span className="muted">Lớp / Đơn vị</span>
                <strong>{user?.department}</strong>
              </div>
              <div className="list-item">
                <span className="muted">Email</span>
                <strong>{user?.email}</strong>
              </div>
              {user?.birthday && (
                <div className="list-item">
                  <span className="muted">Ngày sinh</span>
                  <strong>{new Date(user.birthday).toLocaleDateString('vi-VN')}</strong>
                </div>
              )}
              <div className="list-item">
                <span className="muted">Máy chủ</span>
                <strong>{user?.campus}</strong>
              </div>
            </div>

            {user?.faceImages && user.faceImages.length > 0 && (
              <div className="card">
                <div className="card-title">Ảnh cá nhân (BiFace)</div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr)',
                    gap: 8
                  }}
                >
                  {user.faceImages.slice(0, 6).map((img) => (
                    <img
                      key={img.id}
                      src={img.url}
                      alt={img.timeget}
                      title={img.timeget}
                      style={{
                        width: '100%',
                        aspectRatio: '1',
                        objectFit: 'cover',
                        borderRadius: 10,
                        border: '1px solid #e2e8f0'
                      }}
                    />
                  ))}
                </div>
              </div>
            )}

            {localStorage.getItem('fpoly_auth_method') === 'email' && (
              <div className="card">
                <div className="card-title">Đổi mật khẩu</div>
                <form onSubmit={handleChangePassword}>
                  <div className="field">
                    <label>Mật khẩu cũ</label>
                    <input
                      className="input"
                      type="password"
                      value={oldPass}
                      onChange={(e) => setOldPass(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label>Mật khẩu mới</label>
                    <input
                      className="input"
                      type="password"
                      value={newPass}
                      onChange={(e) => setNewPass(e.target.value)}
                      required
                    />
                  </div>
                  {passMsg && (
                    <div className="muted" style={{ marginBottom: 10 }}>
                      {passMsg}
                    </div>
                  )}
                  <button className="btn btn-secondary btn-full" type="submit">
                    Cập nhật mật khẩu
                  </button>
                </form>
              </div>
            )}

            <button className="btn btn-outline btn-full" onClick={handleLogout}>
              <LogOut size={16} /> Đăng xuất
            </button>
          </>
        )}
      </main>

      <nav className="bottom-nav">
        <button className={`nav-btn ${tab === 'home' ? 'active' : ''}`} onClick={() => setTab('home')}>
          <Home size={20} />
          Trang chủ
        </button>
        <button
          className={`nav-btn ${tab === 'history' ? 'active' : ''}`}
          onClick={() => setTab('history')}
        >
          <ClipboardList size={20} />
          Lịch sử
        </button>
        <button
          className={`nav-btn ${tab === 'notifications' ? 'active' : ''}`}
          onClick={() => setTab('notifications')}
        >
          <Bell size={20} />
          Thông báo
        </button>
        <button
          className={`nav-btn ${tab === 'profile' ? 'active' : ''}`}
          onClick={() => setTab('profile')}
        >
          <User size={20} />
          Hồ sơ
        </button>
      </nav>
    </div>
  );
}
export default App;
