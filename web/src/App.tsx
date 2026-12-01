import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Camera,
  CheckCircle2,
  ClipboardList,
  Download,
  Home,
  LogOut,
  MapPin,
  Moon,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Sun,
  User,
  X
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

  // UI & Theme state
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('vncfpoly_theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const [loadingData, setLoadingData] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [msgQuery, setMsgQuery] = useState('');
  const [visibleMsgCount, setVisibleMsgCount] = useState(10);
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});
  const [savingPhoto, setSavingPhoto] = useState(false);
  const touchStartYRef = useRef<number | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; title: string; subtitle?: string } | null>(
    null
  );
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  const markImgFailed = useCallback((url: string) => {
    setFailedImgs((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  }, []);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  async function handleSaveLightboxImage() {
    if (!lightbox || savingPhoto) return;
    setSavingPhoto(true);
    try {
      const resp = await fetch(lightbox.src);
      if (!resp.ok) throw new Error('fetch failed');
      const blob = await resp.blob();
      const ext = blob.type.includes('png') ? 'png' : 'jpg';
      const safeTitle = lightbox.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'biface';
      const fileName = `vncfpolyid_${safeTitle}_${Date.now()}.${ext}`;
      const file = new File([blob], fileName, { type: blob.type || 'image/jpeg' });

      const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
      if (isTouch && navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: lightbox.title,
            text: lightbox.subtitle || ''
          });
          showToast('Đã mở tuỳ chọn lưu ảnh');
          return;
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') return;
        }
      }

      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
      showToast('Đã tải ảnh về máy');
    } catch {
      showToast('Không thể tải ảnh này');
    } finally {
      setSavingPhoto(false);
    }
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('vncfpoly_theme', theme);
  }, [theme]);

  const toggleTheme = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'));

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

  const loadAllData = useCallback(
    async (manual = false) => {
      if (!token) return;
      if (manual) setRefreshing(true);
      else if (!user) setLoadingData(true);

      try {
        const [prof, hist, msgs] = await Promise.all([
          getStaffProfile(token),
          getAttendanceHistory(token),
          getMessages(token)
        ]);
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
              typeof d.department === 'object'
                ? d.department?.name
                : d.department || 'FPT Polytechnic',
            campus:
              d.campus ||
              localStorage.getItem('fpoly_backend_url')?.replace(/^https?:\/\//, '') ||
              'beface.vnc.io.vn',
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
        if (manual) showToast('Đã cập nhật dữ liệu mới nhất');
      } catch {
        if (manual) showToast('Không thể làm mới, thử lại sau');
      } finally {
        setLoadingData(false);
        setRefreshing(false);
      }
    },
    [token, user, showToast]
  );

  useEffect(() => {
    if (!token) return;
    loadAllData(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return history;
    return history.filter(
      (h) =>
        h.shift.toLowerCase().includes(q) ||
        h.locationName.toLowerCase().includes(q) ||
        (h.timeIn && new Date(h.timeIn).toLocaleString('vi-VN').toLowerCase().includes(q))
    );
  }, [history, historyQuery]);

  const filteredMessages = useMemo(() => {
    const q = msgQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q) ||
        m.sender.toLowerCase().includes(q)
    );
  }, [messages, msgQuery]);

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
        showToast('Đã tắt thông báo Web Push');
      } else {
        await subscribeToWebPush(user?.id || 'FPOLY_PH12345');
        setIsSubscribed(true);
        setPushEnv(detectPushEnvironment());
        setPushNotice('Đã bật Web Push! Trình duyệt sẽ nhận thông báo kể cả khi bạn đóng trang.');
        showToast('Đã bật Web Push thành công!');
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
      const msg = `Đã gửi thử Web Push tới ${res.sent ?? 0}/${res.targeted ?? 0} thiết bị.`;
      setPushNotice(msg);
      showToast(msg);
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

  const navItems: { id: Tab; label: string; icon: JSX.Element }[] = [
    { id: 'home', label: 'Trang chủ', icon: <Home size={20} /> },
    { id: 'history', label: 'Lịch sử', icon: <ClipboardList size={20} /> },
    { id: 'notifications', label: 'Thông báo', icon: <Bell size={20} /> },
    { id: 'profile', label: 'Hồ sơ', icon: <User size={20} /> }
  ];

  const renderSkeletonHome = () => (
    <div className="grid-desktop-2">
      <div className="card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
          <div className="skeleton skeleton-circle" style={{ width: 56, height: 56 }} />
          <div style={{ flex: 1 }}>
            <div className="skeleton" style={{ height: 18, width: '65%', marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 13, width: '45%' }} />
          </div>
        </div>
        <div className="skeleton" style={{ height: 26, width: 150, borderRadius: 999 }} />
      </div>
      <div className="card">
        <div className="skeleton" style={{ height: 18, width: '55%', marginBottom: 12 }} />
        <div className="skeleton" style={{ height: 13, width: '90%', marginBottom: 8 }} />
        <div className="skeleton" style={{ height: 13, width: '75%', marginBottom: 16 }} />
        <div className="skeleton" style={{ height: 40, width: 180, borderRadius: 12 }} />
      </div>
      <div className="card" style={{ gridColumn: '1 / -1' }}>
        <div className="skeleton" style={{ height: 18, width: '40%', marginBottom: 14 }} />
        {[1, 2, 3].map((k) => (
          <div key={k} className="list-item">
            <div style={{ flex: 1 }}>
              <div className="skeleton" style={{ height: 14, width: '50%', marginBottom: 6 }} />
              <div className="skeleton" style={{ height: 12, width: '35%' }} />
            </div>
            <div className="skeleton" style={{ height: 24, width: 56, borderRadius: 999 }} />
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <div className="app-shell">
      {/* Desktop Sidebar (>= 900px) */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <img src="/icons/icon-192.png" alt="VNCFPOLYID" />
          <div>
            <div style={{ fontWeight: 700, fontSize: 16, lineHeight: 1.2 }}>VNCFPOLYID</div>
            <div className="muted" style={{ fontSize: 11 }}>
              {user?.code || 'PWA'}
            </div>
          </div>
        </div>

        <nav className="sidebar-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`sidebar-btn ${tab === item.id ? 'active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 'auto' }}>
          <button
            type="button"
            className="btn btn-secondary btn-full"
            onClick={() => loadAllData(true)}
            disabled={refreshing}
          >
            <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
            {refreshing ? 'Đang làm mới...' : 'Làm mới dữ liệu'}
          </button>
          <button type="button" className="btn btn-secondary btn-full" onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            {theme === 'dark' ? 'Giao diện Sáng' : 'Giao diện Tối'}
          </button>
          <button type="button" className="btn btn-outline btn-full" onClick={handleLogout}>
            <LogOut size={16} /> Đăng xuất
          </button>
        </div>
      </aside>

      <div className="main-area">
        {/* Mobile Topbar (< 900px) */}
        <header className="topbar">
          <div className="topbar-title">
            <img src="/icons/icon-192.png" alt="VNCFPOLYID" />
            <span>VNCFPOLYID</span>
          </div>
          <div className="topbar-actions">
            <span className="badge" style={{ background: 'rgba(255,255,255,0.2)', color: '#fff' }}>
              {user?.code || 'PWA'}
            </span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => loadAllData(true)}
              disabled={refreshing}
              title="Làm mới"
              aria-label="Làm mới dữ liệu"
            >
              <RefreshCw size={18} className={refreshing ? 'spin' : ''} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Chuyển sang Sáng' : 'Chuyển sang Tối'}
              aria-label="Đổi giao diện Sáng/Tối"
            >
              {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </header>

        <main className="page" key={tab}>
          {tab === 'home' &&
            (loadingData && !user ? (
              renderSkeletonHome()
            ) : (
              <div className="grid-desktop-2">
                <div className="card">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    {user?.avatar && (
                      <img
                        src={user.avatar}
                        alt={user.name}
                        style={{
                          width: 56,
                          height: 56,
                          borderRadius: '50%',
                          objectFit: 'cover',
                          border: '2px solid var(--brand)'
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
                  <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                      <span className="card-title-left">
                        <Bell size={18} color="#f97316" />
                        Thông báo Web Push (Service Worker)
                      </span>
                    </div>
                    <div className="muted" style={{ marginBottom: 12 }}>
                      Khi điểm danh thành công, server gửi thông báo tới trình duyệt ngay cả khi
                      bạn không mở trang.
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
                      <div className="muted" style={{ marginTop: 10, color: 'var(--text)' }}>
                        {pushNotice}
                      </div>
                    )}
                  </div>
                )}

                <div className="stats-grid" style={{ gridColumn: '1 / -1' }}>
                  <div className="stat-box">
                    <div className="stat-val">{history.length}</div>
                    <div className="stat-label">Điểm danh (30 ngày)</div>
                  </div>
                  <div className="stat-box">
                    <div className="stat-val">
                      {history[0]
                        ? new Date(history[0].timeIn || history[0].timestamp).toLocaleTimeString(
                            'vi-VN',
                            { hour: '2-digit', minute: '2-digit' }
                          )
                        : '--:--'}
                    </div>
                    <div className="stat-label">Check-in gần nhất</div>
                  </div>
                  <div className="stat-box">
                    <div
                      className="stat-val"
                      style={{ color: isSubscribed ? 'var(--ok)' : 'var(--warn)' }}
                    >
                      {isSubscribed ? 'Đang bật' : 'Chưa bật'}
                    </div>
                    <div className="stat-label">Thông báo Web Push</div>
                  </div>
                </div>

                <div className="card" style={{ gridColumn: '1 / -1' }}>
                  <div className="card-title">
                    <span>Điểm danh gần nhất</span>
                    {history.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: '6px 10px', fontSize: 12 }}
                        onClick={() => setTab('history')}
                      >
                        Xem tất cả
                      </button>
                    )}
                  </div>
                  {history.length === 0 ? (
                    <div className="muted">Chưa có dữ liệu điểm danh.</div>
                  ) : (
                    history.slice(0, 4).map((item) => (
                      <div className="list-item" key={item.id}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          {item.imageUrl &&
                            (failedImgs[item.imageUrl] ? (
                              <div className="thumb-fallback" aria-hidden="true">
                                <Camera size={20} />
                              </div>
                            ) : (
                              <img
                                src={item.imageUrl}
                                alt={item.shift}
                                className="thumb-img"
                                loading="lazy"
                                onClick={() =>
                                  setLightbox({
                                    src: item.imageUrl!,
                                    title: item.shift,
                                    subtitle: `${item.locationName} • ${new Date(
                                      item.timeIn || item.timestamp
                                    ).toLocaleString('vi-VN')}`
                                  })
                                }
                                onError={() => markImgFailed(item.imageUrl!)}
                              />
                            ))}
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 14 }}>{item.shift}</div>
                            <div className="muted">{item.locationName}</div>
                          </div>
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
              </div>
            ))}

          {tab === 'checkin' && (
            <>
              <div className="card">
                <div className="card-title">
                  <span className="card-title-left">
                    <CheckCircle2 size={18} color="#f97316" />
                    Điểm danh ca học / làm việc
                  </span>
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
            <div className={dept ? 'grid-desktop-2' : undefined}>
              <div className="card">
                <div className="card-title">
                  <span>Bảng Điểm Danh</span>
                  <span className="muted" style={{ fontWeight: 500 }}>
                    {filteredHistory.length} lượt
                  </span>
                </div>
                <div style={{ position: 'relative', marginBottom: 12 }}>
                  <Search
                    size={16}
                    style={{
                      position: 'absolute',
                      left: 12,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--muted)'
                    }}
                  />
                  <input
                    className="input"
                    style={{ paddingLeft: 36 }}
                    placeholder="Tìm theo ca, cơ sở hoặc ngày..."
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                  />
                </div>
                {loadingData && history.length === 0 ? (
                  [1, 2, 3, 4].map((k) => (
                    <div key={k} className="list-item">
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flex: 1 }}>
                        <div className="skeleton" style={{ width: 48, height: 48, borderRadius: 10 }} />
                        <div style={{ flex: 1 }}>
                          <div className="skeleton" style={{ height: 14, width: '50%', marginBottom: 6 }} />
                          <div className="skeleton" style={{ height: 12, width: '75%' }} />
                        </div>
                      </div>
                    </div>
                  ))
                ) : filteredHistory.length === 0 ? (
                  <div className="muted">
                    {historyQuery
                      ? 'Không tìm thấy kết quả phù hợp.'
                      : 'Chưa có dữ liệu điểm danh trong 30 ngày qua.'}
                  </div>
                ) : (
                  filteredHistory.map((item) => (
                    <div className="list-item" key={item.id}>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                        {item.imageUrl &&
                          (failedImgs[item.imageUrl] ? (
                            <div className="thumb-fallback" aria-hidden="true">
                              <Camera size={20} />
                            </div>
                          ) : (
                            <img
                              src={item.imageUrl}
                              alt={item.shift}
                              className="thumb-img"
                              loading="lazy"
                              onClick={() =>
                                setLightbox({
                                  src: item.imageUrl!,
                                  title: item.shift,
                                  subtitle: `${item.locationName} • Vào: ${new Date(
                                    item.timeIn || item.timestamp
                                  ).toLocaleString('vi-VN')}`
                                })
                              }
                              onError={() => markImgFailed(item.imageUrl!)}
                            />
                          ))}
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 14 }}>{item.shift}</div>
                          <div className="muted">{item.locationName}</div>
                          <div className="muted">
                            Vào: {new Date(item.timeIn || item.timestamp).toLocaleString('vi-VN')}
                            {item.timeOut
                              ? ` • Ra: ${new Date(item.timeOut).toLocaleTimeString('vi-VN', {
                                  hour: '2-digit',
                                  minute: '2-digit'
                                })}`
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
            </div>
          )}

          {tab === 'notifications' && (
            <div className="card">
              <div className="card-title">
                <span>Lịch sử Thông báo</span>
                <span className="muted" style={{ fontWeight: 500 }}>
                  {filteredMessages.length} tin
                </span>
              </div>
              <div style={{ position: 'relative', marginBottom: 12 }}>
                <Search
                  size={16}
                  style={{
                    position: 'absolute',
                    left: 12,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--muted)'
                  }}
                />
                <input
                  className="input"
                  style={{ paddingLeft: 36 }}
                  placeholder="Tìm kiếm thông báo..."
                  value={msgQuery}
                  onChange={(e) => setMsgQuery(e.target.value)}
                />
              </div>
              {loadingData && messages.length === 0 ? (
                [1, 2, 3].map((k) => (
                  <div key={k} className="list-item">
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flex: 1 }}>
                      <div className="skeleton" style={{ width: 48, height: 48, borderRadius: 10 }} />
                      <div style={{ flex: 1 }}>
                        <div className="skeleton" style={{ height: 14, width: '45%', marginBottom: 6 }} />
                        <div className="skeleton" style={{ height: 12, width: '80%' }} />
                      </div>
                    </div>
                  </div>
                ))
              ) : filteredMessages.length === 0 ? (
                <div className="muted">
                  {msgQuery ? 'Không tìm thấy thông báo phù hợp.' : 'Chưa có thông báo nào.'}
                </div>
              ) : (() => {
                const displayMsgs = msgQuery.trim()
                  ? filteredMessages
                  : filteredMessages.slice(0, visibleMsgCount);
                const now = new Date();
                const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
                const startOfWeek = startOfToday - 6 * 24 * 60 * 60 * 1000;
                const getGroupLabel = (iso: string) => {
                  const t = new Date(iso).getTime();
                  if (t >= startOfToday) return 'Hôm nay';
                  if (t >= startOfWeek) return 'Tuần này';
                  return 'Trước đó';
                };
                let lastGroup = '';
                return (
                  <>
                    {displayMsgs.map((m) => {
                      const grp = getGroupLabel(m.createdAt);
                      const showGrp = grp !== lastGroup;
                      lastGroup = grp;
                      return (
                        <div key={m.id}>
                          {showGrp && <div className="group-label">{grp}</div>}
                          <div className="list-item">
                            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                              {m.imageUrl &&
                                (failedImgs[m.imageUrl] ? (
                                  <div className="thumb-fallback" aria-hidden="true">
                                    <Bell size={20} />
                                  </div>
                                ) : (
                                  <img
                                    src={m.imageUrl}
                                    alt={m.title}
                                    className="thumb-img"
                                    loading="lazy"
                                    onClick={() =>
                                      setLightbox({
                                        src: m.imageUrl!,
                                        title: m.title,
                                        subtitle: `${m.body} • ${new Date(
                                          m.createdAt
                                        ).toLocaleString('vi-VN')}`
                                      })
                                    }
                                    onError={() => markImgFailed(m.imageUrl!)}
                                  />
                                ))}
                              <div>
                                <div style={{ fontWeight: 600, fontSize: 14 }}>{m.title}</div>
                                <div className="muted">{m.body}</div>
                                <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                                  {m.sender} • {new Date(m.createdAt).toLocaleString('vi-VN')}
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    {!msgQuery.trim() && visibleMsgCount < filteredMessages.length && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-full"
                        style={{ marginTop: 12 }}
                        onClick={() => setVisibleMsgCount((c) => c + 10)}
                      >
                        Xem thêm ({filteredMessages.length - visibleMsgCount} thông báo cũ hơn)
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          {tab === 'profile' && (() => {
            const hasSecondProfileCard = Boolean(
              (user?.faceImages && user.faceImages.length > 0) ||
                localStorage.getItem('fpoly_auth_method') === 'email'
            );
            return (
            <div
              className={hasSecondProfileCard ? 'grid-desktop-2' : undefined}
              style={
                hasSecondProfileCard
                  ? undefined
                  : { display: 'flex', flexDirection: 'column', gap: 14 }
              }
            >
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
                        border: '2px solid var(--brand)'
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
                  <div className="face-grid">
                    {user.faceImages.slice(0, 6).map((img) => (
                      <img
                        key={img.id}
                        src={img.url}
                        alt={img.timeget}
                        title={img.timeget}
                        loading="lazy"
                        onClick={() =>
                          setLightbox({
                            src: img.url,
                            title: 'Ảnh khuôn mặt BiFace',
                            subtitle: img.timeget
                          })
                        }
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

              <div
                className="mobile-only"
                style={hasSecondProfileCard ? { gridColumn: '1 / -1', marginTop: 4 } : { marginTop: 4 }}
              >
                <button className="btn btn-outline btn-full" onClick={handleLogout}>
                  <LogOut size={16} /> Đăng xuất
                </button>
              </div>
            </div>
            );
          })()}
        </main>
      </div>

      {/* Mobile Bottom Nav (< 900px) */}
      <nav className="bottom-nav">
        {navItems.map((item) => (
          <button
            key={item.id}
            className={`nav-btn ${tab === item.id ? 'active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </nav>

      {/* Lightbox Modal */}
      {lightbox && (
        <div className="lightbox-backdrop" onClick={() => setLightbox(null)}>
          <div
            className="lightbox-content"
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => {
              touchStartYRef.current = e.touches[0]?.clientY ?? null;
            }}
            onTouchEnd={(e) => {
              const startY = touchStartYRef.current;
              const endY = e.changedTouches[0]?.clientY ?? null;
              touchStartYRef.current = null;
              if (startY !== null && endY !== null && endY - startY > 65) {
                setLightbox(null);
              }
            }}
          >
            <button
              type="button"
              className="icon-btn"
              onClick={() => setLightbox(null)}
              aria-label="Đóng ảnh"
              style={{ position: 'absolute', top: 10, right: 10, background: 'rgba(15,23,42,0.7)' }}
            >
              <X size={18} />
            </button>
            <img src={lightbox.src} alt={lightbox.title} />
            <div className="lightbox-footer">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{lightbox.title}</div>
                {lightbox.subtitle && (
                  <div style={{ fontSize: 12, opacity: 0.8, marginTop: 2 }}>{lightbox.subtitle}</div>
                )}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                style={{ padding: '8px 12px', fontSize: 13, flexShrink: 0 }}
                onClick={handleSaveLightboxImage}
                disabled={savingPhoto}
              >
                <Download size={15} />
                {savingPhoto ? 'Đang lưu...' : 'Lưu ảnh'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Toast */}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
export default App;
