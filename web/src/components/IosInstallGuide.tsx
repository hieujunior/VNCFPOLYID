import { Share, PlusSquare, Smartphone } from 'lucide-react';

export function IosInstallGuide() {
  return (
    <div className="card ios-guide">
      <div className="card-title">
        <Smartphone size={18} color="#ea580c" />
        Cài đặt trên iPhone để bật Web Push
      </div>
      <div className="muted" style={{ color: '#9a3412' }}>
        Trên iOS (16.4+), Safari yêu cầu thêm trang vào Màn hình chính trước khi cho phép nhận
        thông báo đẩy khi đóng trình duyệt.
      </div>
      <ol className="ios-steps">
        <li>
          Nhấn biểu tượng <strong>Chia sẻ (Share)</strong> <Share size={13} style={{ verticalAlign: 'middle' }} /> ở thanh dưới cùng Safari.
        </li>
        <li>
          Cuộn xuống và chọn <strong>Thêm vào Màn hình chính (Add to Home Screen)</strong>{' '}
          <PlusSquare size={13} style={{ verticalAlign: 'middle' }} />.
        </li>
        <li>
          Mở ứng dụng <strong>VNCFPOLYID</strong> từ Màn hình chính rồi nhấn <strong>Bật thông báo Web Push</strong>.
        </li>
      </ol>
    </div>
  );
}
