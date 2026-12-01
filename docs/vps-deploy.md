# Triển khai VNCFPOLYID trên VPS Linux + Cloudflare Tunnel

Tài liệu hướng dẫn chạy **VNCFPOLYID** 24/7 trên VPS Linux qua **Cloudflare Tunnel (`cloudflared`)** cho domain `beface.vnc.io.vn`, tích hợp hệ thống thông báo 2 lớp:
- **Lớp 1 — Instant Push (< 1 giây):** Webhook `POST /api/push/instant` nhận sự kiện từ điện thoại Android đang cài app gốc (MacroDroid / Tasker).
- **Lớp 2 — Fallback Poller (4 giây/lần):** Tự động chạy nền trong khung giờ học (`06:30–22:00` giờ VN), tự động làm mới token khi hết hạn 7 ngày và chống trùng thông báo (`dedup`) với Lớp 1.

---

## 1. Cài đặt trên VPS Linux (Ubuntu / Debian)

```bash
# Cài Node.js 20+ (nếu chưa có)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Clone repo
git clone https://github.com/hieujunior/VNCFPOLYID.git
cd VNCFPOLYID
```

### Cấu hình Frontend (`web/.env`)
```bash
cd web
cp .env.example .env
# Điền VITE_GOOGLE_CLIENT_ID=... vào web/.env
npm install
npm run build
```

### Cấu hình Backend (`server/.env`)
```bash
cd ../server
cp .env.example .env
nano .env
```

Điền các biến sau vào `server/.env`:
```env
PORT=4000
UPSTREAM_MODE=proxy
UPSTREAM_API_URL=https://cloud.poly.edu.vn
UPSTREAM_APP_URL=https://biface.poly.edu.vn
EMAIL_AES_KEY=<khóa AES>
EMAIL_AES_IV=<IV AES>
VAPID_SUBJECT=mailto:admin@vnc.io.vn

POLLER_ENABLED=true
POLL_INTERVAL_MS=4000
POLL_START_HOUR=6.5
POLL_END_HOUR=22
POLL_24_7=false
INSTANT_WEBHOOK_SECRET=<tạo chuỗi ngẫu nhiên dài, ví dụ: openssl rand -hex 24>
```

Cài dependencies và chạy bằng **PM2** (hoặc `systemd`):
```bash
npm install
sudo npm install -g pm2
pm2 start src/index.js --name vncfpolyid
pm2 save
pm2 startup
```

---

## 2. Trỏ Cloudflare Tunnel (`beface.vnc.io.vn` → `http://localhost:4000`)

1. Nếu trước đó bạn từng gắn Custom Domain `beface.vnc.io.vn` vào **Cloudflare Workers**, vào **Cloudflare Dashboard → Workers & Pages → `fpolyid-beface` → Settings → Domains & Routes** và **gỡ** route `beface.vnc.io.vn` ra trước.
2. Trong **Cloudflare Zero Trust → Networks → Tunnels → chọn Tunnel trên VPS của bạn → Public Hostname**:
   - **Subdomain**: `beface`
   - **Domain**: `vnc.io.vn`
   - **Service Type**: `HTTP`
   - **URL**: `localhost:4000`
3. Trong **Cloudflare Dashboard → `vnc.io.vn` → SSL/TLS → Edge Certificates**:
   - Bật **Always Use HTTPS: On**
   - Chọn **Minimum TLS Version: TLS 1.3**

Kiểm tra:
```bash
curl https://beface.vnc.io.vn/api/health
```

---

## 3. Cấu hình Android Instant Bridge (< 1 giây) bằng MacroDroid

Để vừa quét mặt ở trường xong là iPhone & máy tính nhận Web Push **ngay lập tức (< 1 giây)** (không cần đợi 4 giây của Fallback Poller):

1. Cài **MacroDroid** (hoặc **Tasker**) trên 1 máy Android có cài app `FPOLYID` (`vn.edu.poly.fpolyid1`).
2. Tạo Macro mới:
   - **Trigger**: *Notification Received* → chọn ứng dụng `FPOLYID` (`vn.edu.poly.fpolyid1`).
   - **Action**: *HTTP Request* (`POST`):
     - **URL**: `https://beface.vnc.io.vn/api/push/instant`
     - **Headers**:
       - `Content-Type`: `application/json`
       - `x-webhook-secret`: `<đúng giá trị INSTANT_WEBHOOK_SECRET trong server/.env>`
     - **Body (JSON)**:
       ```json
       {
         "userId": "hieunnph59427",
         "title": "{not_title}",
         "body": "{not_text}"
       }
       ```
3. Nếu máy Android mất mạng hoặc app gốc không nổ, **Fallback Poller 4 giây/lần** trên VPS sẽ tự động bắt lượt quét mới và gửi Push thay thế. Nếu cả 2 cùng kích hoạt, server tự chống trùng (`deduplicated: true`) nên điện thoại chỉ rung **1 lần duy nhất**.
