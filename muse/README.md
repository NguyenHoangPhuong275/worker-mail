# Muse × Worker Mail

Công cụ tạo, kích hoạt tài khoản `muse.ai` và lấy OTP tự động qua API cục bộ của `worker-mail`.

## Cấu trúc

- `muse/mail-client.mjs`: Đọc cấu hình từ `.env`, cache + gộp kiểm tra DNS MX danh sách domain từ `/api/console`, sinh địa chỉ bằng `public/assets/address-generator.js` và nhận OTP 6–8 chữ số tức thời qua WebSocket `/api/mail/live` (kèm polling dự phòng `/api/mail/messages`).
- `muse/cookie-jar.mjs`: Quản lý cookie RFC 6265 trong bộ nhớ, tự lọc cookie hết hạn và đọc/ghi nguyên tử tệp định dạng Netscape.
- `muse/http-client.mjs`: Kết nối Node `https` keep-alive qua HTTP `CONNECT` proxy (`127.0.0.1:60000`), giải nén `br`/`gzip`/`deflate`, hỗ trợ `AbortSignal` xuyên suốt CONNECT + request và retry tự động.
- `muse/muse-flow.mjs`: Tách rõ từng giai đoạn đăng ký, xác thực OTP, chấp nhận điều khoản, cấp/wake VM song song, nhập mã mời, kích hoạt mã mời riêng và hỗ trợ chạy nhiều luồng (`--concurrency`).
- `muse/runner.mjs`: Quản lý vòng đời chạy 1 tài khoản dùng chung giữa CLI và Web UI (giữ cookie trong bộ nhớ khi tắt lưu tệp, không tạo file rác).
- `muse/store.mjs`: Đọc/cập nhật nguyên tử JSONL, bộ nhớ đệm kiểm chứng theo stat cho server, tổng hợp KPI và xuất CSV/JSONL danh sách tài khoản trong `muse/output/accounts.jsonl`.
- `muse/cli.mjs`: Điểm chạy CLI hỗ trợ hủy an toàn qua `SIGINT`.
- `muse/server.mjs` & `muse/ui/`: Giao diện web trực quan (`http://127.0.0.1:8788`) theo dõi console SSE, kiểm tra proxy, lọc domain MX, chế độ tối/sáng, chạy nhiều luồng, hủy tức thì, nhập/tạo mã mời và xuất danh sách.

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
