# Muse × Worker Mail

Công cụ tạo, kích hoạt tài khoản `muse.ai` và lấy OTP tự động qua API cục bộ của `worker-mail`.

## Cấu trúc

- `muse/mail-client.mjs`: Đọc cấu hình từ `.env`, lấy domain từ `/api/console`, sinh địa chỉ bằng `public/assets/address-generator.js` và chờ OTP qua `/api/mail/otp` và `/api/mail/messages`.
- `muse/http-client.mjs`: Gửi yêu cầu qua `curl.exe` với proxy HTTP (`127.0.0.1:60000`) và cookie jar tách riêng từng tài khoản.
- `muse/muse-flow.mjs`: Thực hiện đầy đủ quy trình đăng ký, xác thực OTP, chấp nhận điều khoản, cấp VM (`/?activation_view=setup`, `/api/session`, `/api/hatch/vm/wake`, `/api/hatch/token`), nhập mã mời từ người khác và kích hoạt mã mời riêng.
- `muse/store.mjs`: Đọc, cập nhật và xuất CSV/JSONL danh sách tài khoản trong `muse/output/accounts.jsonl`.
- `muse/cli.mjs`: Điểm chạy CLI.
- `muse/server.mjs` & `muse/ui/`: Giao diện web trực quan (`http://127.0.0.1:8788`) theo dõi tiến trình SSE, kiểm tra proxy, chạy hàng loạt, nhập/tạo mã mời và xuất danh sách.

## Cách chạy Web UI

1. Đảm bảo `worker-mail` đang chạy (`npm run dev` tại `http://127.0.0.1:8787`).
2. Khởi chạy giao diện quản lý Muse:

```powershell
npm run muse:ui
```

Mở http://127.0.0.1:8788 để kiểm tra proxy, chạy tạo tài khoản trực tiếp, xem log/stepper theo thời gian thực và quản lý mã mời.

## Cách chạy CLI

1. Đảm bảo `worker-mail` đang chạy (`npm run dev` tại `http://127.0.0.1:8787`) và proxy residential (mặc định `http://127.0.0.1:60000`) đang hoạt động.
2. Chạy 1 tài khoản (có thể kèm mã mời của người khác qua `--invite-code`):

```powershell
node muse/cli.mjs --invite-code 65ORSA
```

Hoặc chạy nhiều tài khoản:

```powershell
node muse/cli.mjs --count 3 --invite-code 65ORSA --proxy http://127.0.0.1:60000
```

Hoặc qua `npm` (hỗ trợ truyền thẳng mã mời không cần cờ trong PowerShell):

```powershell
npm run muse 65ORSA
```

Chạy `node muse/cli.mjs --help` để xem toàn bộ tùy chọn.
