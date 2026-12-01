# VNCFPOLYID — Web App (PWA) & Web Push Notifications

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live-beface.vnc.io.vn-blue)](https://beface.vnc.io.vn)

> **Dùng thử ngay không cần tự host:** **[https://beface.vnc.io.vn](https://beface.vnc.io.vn)**

**VNCFPOLYID** là phiên bản Web App (Progressive Web App) hỗ trợ **Web Push (Service Worker + Push API + VAPID)** trên cả **Android Chrome** và **iPhone Safari (iOS 16.4+ PWA)**, chạy hoàn toàn trên trình duyệt hoặc deploy serverless lên **Cloudflare Workers + KV**.

---

## Tính năng chính

- **Đăng nhập Google (Google Identity Services)**: Chọn trực tiếp tài khoản Google có sẵn, duy trì phiên dài hạn (90 ngày trên KV + `HttpOnly` cookie, tự động làm mới token phiên).
- **Thông báo Web Push nền (Service Worker + Push API)**:
  - Nhận thông báo đẩy ngay cả khi **đóng trình duyệt / không mở trang**.
  - **Android Chrome**: Bật thông báo trực tiếp 1 chạm.
  - **iPhone (iOS 16.4+)**: Tự động nhận diện chế độ Safari thường và hiển thị hướng dẫn từng bước **Chia sẻ (Share) → Thêm vào Màn hình chính (Add to Home Screen)** trước khi đăng ký Push API.
  - **Poller tự động trên VPS Linux (`4 giây/lần`)**: Chạy nền trong khung giờ học (`06:30–22:00` VN, xử lý batch `POLL_CONCURRENCY=10`), tự làm mới token và bắn Web Push về mọi thiết bị khi phát hiện lượt điểm danh mới (kèm endpoint webhook `POST /api/push/instant` nếu muốn đẩy tức thì từ hệ thống ngoài).
  - **Cron Trigger 1 phút/lần (`* * * * *`)** trên Cloudflare Workers (nếu deploy serverless).
- **Tối ưu tốc độ (0 ms SWR + Cache)**:
  - Stale-While-Revalidate trên `localStorage` giúp mở PWA hiển thị dữ liệu tức thì (0 ms) và cập nhật nền.
  - Cache tĩnh `/assets/*` 30 ngày (`immutable`), cache API TTL trên RAM kèm gộp request trùng (`inFlight`), và hàng đợi 4 luồng + cache buffer ảnh 24h cho `/api/media/*`.
- **Lịch sử điểm danh & Thông báo kèm ảnh**:
  - Sắp xếp mới nhất lên đầu, tải ảnh lười (`loading="lazy"`), có fallback khi ảnh cũ không còn tồn tại.
  - Proxy ảnh qua `/api/media/*` và giữ toàn bộ upstream token ở phía server/Worker, không lộ API gốc ra trình duyệt.
- **Hồ sơ & Bộ sưu tập ảnh cá nhân**: Hiển thị avatar, thông tin lớp/đơn vị, mã số, ngày sinh và ảnh khuôn mặt đã đăng ký.

---

## Kiến trúc dự án

```text
FPOLYID/
├── web/                  # Frontend React + Vite + TypeScript (PWA + public/sw.js)
├── server/               # Backend BFF & Web Push (Node.js + Express + web-push) cho local/VPS
├── worker/               # Cloudflare Workers + KV + Web Crypto VAPID + Cron Trigger
├── LICENSE               # Giấy phép MIT
└── README.md
```

---

## Hướng dẫn sử dụng

1. Mở **[https://beface.vnc.io.vn](https://beface.vnc.io.vn)** trên điện thoại hoặc máy tính.
2. **Trên iPhone (iOS 16.4+)**:
   - Mở bằng **Safari** → nhấn biểu tượng **Chia sẻ (Share)** → chọn **Thêm vào Màn hình chính (Add to Home Screen)** (tên mặc định `VNCFPOLYID`).
   - Mở icon **VNCFPOLYID** từ Màn hình chính → đăng nhập Google → nhấn **Bật thông báo Web Push**.
3. **Trên Android Chrome / Desktop**:
   - Đăng nhập Google → nhấn **Bật thông báo Web Push** → nhấn **Gửi thử** để kiểm tra thông báo.

---

## Tự host (Self-Host)

### 1. Chạy Local (Node.js + Express)

**Yêu cầu:** Node.js `>= 20`, npm `>= 10`.

```powershell
# 1. Cài đặt & cấu hình Server
cd server
npm install
copy .env.example .env
# Chỉnh server/.env: chọn UPSTREAM_MODE=mock (chạy độc lập) hoặc proxy

# 2. Cài đặt & cấu hình Frontend
cd ..\web
npm install
copy .env.example .env
# Điền VITE_GOOGLE_CLIENT_ID từ Google Cloud Console vào web/.env

# 3. Build frontend & chạy server tại http://localhost:4000
npm run build
cd ..\server
npm start
```

### 2. Deploy VPS Linux + Cloudflare Tunnel (Khuyên dùng — Push tự động 4 giây/lần)

```bash
# 1. Cài Node.js 22+ & clone repo
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
git clone https://github.com/hieujunior/VNCFPOLYID.git
cd VNCFPOLYID

# 2. Build Frontend
cd web
cp .env.example .env
# Điền VITE_GOOGLE_CLIENT_ID=... vào web/.env
npm install && npm run build

# 3. Cấu hình & cài đặt Backend
cd ../server
cp .env.example .env
# Chỉnh server/.env:
#   PORT=4000 (hoặc đổi sang cổng trống khác, ví dụ 4100)
#   UPSTREAM_MODE=proxy (hoặc mock để chạy độc lập)
#   EMAIL_AES_KEY, EMAIL_AES_IV, POLL_INTERVAL_MS=4000, POLL_CONCURRENCY=10
npm install
```

Chạy nền bằng **systemd** (thay `<user>` bằng tên user Linux của bạn, ví dụ `ubuntu` hoặc `hieu`):
```bash
sudo tee /etc/systemd/system/vncfpolyid.service > /dev/null << EOF
[Unit]
Description=VNCFPOLYID PWA & Web Push Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(whoami)
WorkingDirectory=$(pwd)
ExecStart=$(which node) $(pwd)/src/index.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now vncfpolyid
```

Trỏ **Cloudflare Tunnel (`cloudflared`)**:
1. Trong **Cloudflare Zero Trust → Networks → Tunnels → Public Hostname**:
   - **Subdomain**: `<subdomain>`
   - **Domain**: `<domain-của-bạn>`
   - **Service**: `HTTP` → `http://localhost:<PORT>` *(trùng với `PORT` trong `server/.env`)*
   - *Ví dụ:* Subdomain `beface`, Domain `vnc.io.vn` → `http://localhost:4100`.
2. Trong **Cloudflare Dashboard → `<domain-của-bạn>` (ví dụ `vnc.io.vn`) → SSL/TLS → Edge Certificates**:
   - Bật **Always Use HTTPS: On** và **Minimum TLS Version: TLS 1.3**.

### 3. Deploy lên Cloudflare Workers (Serverless miễn phí)

```powershell
# 1. Build frontend
cd web
npm install
npm run build

# 2. Tạo KV Namespace & deploy Worker
cd ..\worker
npm install
npx wrangler kv namespace create FPOLY_KV
# Dán KV id vào worker/wrangler.toml

# 3. Nạp secrets (không lưu trong git)
npx wrangler secret put EMAIL_AES_KEY
npx wrangler secret put EMAIL_AES_IV

# 4. Deploy
npx wrangler deploy
```

> **Lưu ý Google OAuth & TLS 1.3:**
> - Thêm URL domain của bạn (ví dụ `https://beface.vnc.io.vn`) vào **Authorized JavaScript origins** trên Google Cloud Console.
> - Trong Cloudflare Dashboard → **SSL/TLS → Edge Certificates**, bật **Always Use HTTPS** và **Minimum TLS Version: TLS 1.3**.

---

## Tác giả (Author)

- **Nguyễn Ngọc Hiếu** ([@hieujunior](https://github.com/hieujunior))

## Giấy phép (License)

Dự án được phát hành theo giấy phép [MIT License](LICENSE).
