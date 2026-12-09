# wg-captive-portal

## Quản lý Captive từ app

Portal giữ danh sách node và token trong file cấu hình hiện có, tải trạng thái node khi khởi động và cập nhật nền mỗi 30 phút. Nếu thao tác quản lý tác động tới một node, portal tải lại riêng node đó. Lỗi tải giữ dữ liệu gần nhất và đánh dấu node gặp lỗi. Có thể đặt khoảng cập nhật bằng `CONTROL_REFRESH_INTERVAL_MS`.

Trang `/admin` có tab Captive và Servers, dùng kết nối WebSocket bảo mật `wss://<domain>/admin/control/stream` để nhận danh sách đang lưu trên portal và gửi lệnh quản lý. Kết nối yêu cầu phiên admin, HTTPS qua reverse proxy và Origin trùng domain. Sau khi mất kết nối, app tự kết nối lại và nhận lại danh sách hiện tại. Lệnh đang gửi khi mất kết nối có kết quả chưa xác định, không tự phát lại.

Trong app Android, nhập địa chỉ HTTPS của portal và đăng nhập admin. Các node được thêm trong tab Servers; dữ liệu user được lưu tạm trong bộ nhớ portal. Sau khi portal khởi động lại, danh sách user được tải lại từ các node.

Portal dùng gói npm `ws`. Khi chạy trực tiếp từ mã nguồn, chạy `npm ci --omit=dev` trước khi khởi động. Script cài đặt và cập nhật cài dependency và cấu hình Nginx WebSocket.

## Backup tu node qua portal den Telegram

Portal nhan file tu node qua HTTPS, luu vao hang doi tren dia, sau do gui Telegram.
Node khong can truy cap Telegram va khong can doi routing VPN/captive.

Trong `/admin`, tab **Backup** cho phép cấu hình bot token và Chat ID của portal, chỉnh lịch tự động và nơi gửi cho từng node, chạy backup ngay, xem hàng đợi và lịch sử gửi. Token đã lưu được giữ khi để trống ô token. Portal lưu cấu hình Telegram do giao diện tạo trong `wg-captive-portal-telegram.json` cùng thư mục với node store, quyền 0600. Nếu file này tồn tại, nó được dùng thay cho các biến Telegram trong file env. Có thể đổi đường dẫn bằng `TELEGRAM_CONFIG_PATH`.

Card **Portal backup** sao lưu tên, URL, API token và thứ tự server vào file gzip JSON. Portal tạo một bản mỗi ngày từ 02:00 theo giờ máy chủ, giữ bản mới nhất của tối đa bảy ngày có backup và gửi qua bot Telegram đã cấu hình. Nếu portal ngừng lúc 02:00, nó tạo bản của ngày đó khi chạy lại sau giờ này. Nút Backup ngay thay bản của ngày hiện tại. Khi Telegram lỗi hoặc chưa cấu hình, bản lưu vẫn ở portal và được gửi lại sau; chỉ bảy ngày mới nhất được giữ. Bản sao nằm tại `PORTAL_BACKUP_DIR` nếu được đặt, mặc định trong `BACKUP_QUEUE_DIR/portal`. Đây là dữ liệu nhạy cảm chứa API token, file được lưu quyền 0600 và gửi tới Telegram, không mã hóa nội dung.

Chọn **Khôi phục** cạnh bản có sẵn hoặc chọn file portal JSON gzip đã tải về từ Telegram. Sau xác nhận, danh sách server hiện tại được thay bằng danh sách trong backup, portal tải lại trạng thái các node. File backup bị lỗi hoặc không đúng định dạng sẽ bị từ chối trước khi thay dữ liệu. Thao tác này khôi phục danh sách node, không khôi phục mật khẩu admin hay cấu hình bot Telegram.

Khi chọn gửi qua portal, node cần đã có Portal URL trong cấu hình agent. Portal cập nhật token gửi backup trên node bằng node API token đã đăng ký. Giờ backup được tính theo giờ của node. Tab Backup có nút tải bản mới nhất của từng server về máy. Portal giữ bản mới nhất của mỗi server sau khi nhận và kiểm tra file thành công, kể cả sau khi đã gửi Telegram. Bản đã gửi cũ hơn được xóa khi có bản mới, còn bản đang chờ Telegram được giữ đến khi gửi xong. Các bản chưa gửi có thể tồn tại đồng thời khi Telegram lỗi hoặc chưa được cấu hình. Biên nhận gửi được hiển thị trong 30 ngày, tối đa 200 mục gần nhất. Lệnh chạy backup đang chờ phản hồi khi mất kết nối có kết quả chưa xác định, kiểm tra hàng đợi hoặc node trước khi chạy lại.

Sau khi cai/update portal va bat HTTPS:

```bash
sudo touch /etc/wg-captive-portal-backup.env
sudo chmod 0600 /etc/wg-captive-portal-backup.env
sudo nano /etc/wg-captive-portal-backup.env
```

Noi dung file:

```dotenv
TELEGRAM_BOT_TOKEN=BOT_TOKEN_CUA_BAN
TELEGRAM_CHAT_ID=CHAT_ID_CUA_BAN
BACKUP_QUEUE_DIR=/var/lib/wg-captive-portal/backups
```

Chay `sudo systemctl restart wg-captive-portal`. Bot phai co quyen gui vao chat dich.
Bot token chi can luu tren portal; file env khong bi installer/update ghi de.

Trong portal `/admin`, dang ky node voi dung Server name va node API token nhu
luong captive hien co. Tren node (agent moi), vao Settings:

- Server name: trung chinh xac ten node da dang ky tren portal.
- Portal URL: domain HTTPS cua portal hien tai.
- Backup delivery: `Via portal server`.
- Portal node API token: token API cua node da luu trong portal, khong phai bot token.
- Bat `Send backup to Telegram`; chon lich auto backup neu can.

Token nay duoc dung hai chieu giua node/portal; khong dung chung mot token cho nhieu
node. Doi token o ca hai noi khi thu hoi. O token de trong khi Save se giu gia tri cu.
Giao dien agent khong tra lai token upload da luu.

API: `POST /api/v1/backups`, Bearer node token, body gzip nhi phan, cac header
`X-Backup-Node`, `X-Backup-Filename`, `X-Backup-Sha256` va `Content-Length`.
Chi chap nhan HTTPS qua reverse proxy loopback; server khong tin header TLS tu
dia chi ngoai. Installer/update/SSL script cai nginx location rieng, gioi han 40 MiB.
Khong public cong backend 8080.

Phan hoi `202 queued` chi co nghia portal da luu file, chua phai Telegram da nhan.
Portal gui tuan tu, toi da mot file moi 5 giay; that bai thi thu lai sau 30, 60,
120 giay... toi da 15 phut giua cac lan, ke ca sau restart. Gioi han hang doi
512 MiB va 500 file pending; day hang doi thi tu choi upload, khong xoa file cu.
Portal giu ban moi nhat cua moi node, xoa file da gui cu hon khi co ban moi, va giu bien nhan 30 ngay.
Khi timeout ngay sau Telegram da nhan hoac portal crash o thoi diem do, van co the
co ban gui trung (at-least-once), khong cam ket exactly-once.

Trang `/admin` hien so file pending/sent; `GET /admin/api/backups` yeu cau dang nhap.
Node van giu backup local neu upload loi; khong tu fallback gui Telegram truc tiep.
Hang doi va file env nam ngoai thu muc ung dung, khong bi update xoa.
Backup chua khoa VPN va thong tin nhay cam: HTTPS chi bao ve duong truyen,
khong ma hoa file luu tren dia hay ma hoa dau cuoi tren Telegram.

Kiem thu local: `npm test` (khong gui Telegram that).

Web HTTP/HTTPS rieng cho captive portal. Dung mot domain duy nhat: trang user o `/`, admin quan ly node o `/admin`.

- `domain.com`: portal cho user het han
- `domain.com/admin`: admin them/sua/xoa node WireGuard
- `domain.com/noti`: trang tinh yeu cau khoi dong lai router; moi query string deu bi bo qua

## Cai moi tu dau

1. Tao ban ghi DNS A tro thang ve IPv4 cua server portal:

```text
domain.com  A  PORTAL_SERVER_IP
```

Dat Cloudflare o che do **DNS only** (may xam), vi agent hien chi resolve va luu mot `PORTAL_IP` khi bam Save Settings. Khong dung Cloudflare proxy, khong dat nhieu A record, va khong tro ban ghi portal ve IP cua node WireGuard. Server portal phai cho phep TCP `80` va `443` tu Internet.

2. Tren Ubuntu 24.04 hoac server da co Node.js 18+, cai portal:

```bash
curl -fsSL https://raw.githubusercontent.com/nguentb/wg-captive-portal/main/scripts/install-remote.sh | sudo bash -s -- --domain domain.com --admin-password 'your-strong-password'
```

3. Kiem tra HTTP va service noi bo truoc khi cap SSL:

```bash
sudo systemctl status wg-captive-portal nginx --no-pager
curl -I http://127.0.0.1:8080/
curl -I http://domain.com/
```

4. Cap SSL Let's Encrypt bang Cloudflare DNS API:

```bash
sudo ssl-install
sudo certbot renew --dry-run
```

5. Vao `https://domain.com/admin`, dang nhap va them tung node. Moi node can:

```text
Server name: trung chinh xac SERVER_NAME tren node
Node API address: https://wg.example.com:51822
API token: token tao trong Settings cua wg-captive-agent
```

6. Tren tung node, vao Settings, dat `Portal URL=https://domain.com`, bam Save de resolve va luu `PORTAL_IP`, sau do thu redirect/captive popup.

7. Kiem tra end-to-end:

```bash
curl -I http://domain.com/
curl -I https://domain.com/
curl -I https://domain.com/noti
curl -I https://domain.com/admin
```

Trang portal phai tra `200`. HTTP khong bi nginx redirect sang HTTPS; phan hoi `302` khoi dau captive do node WireGuard tao.

## Cai dat 1 lenh

Tren Ubuntu server portal, chay:

```bash
curl -fsSL https://raw.githubusercontent.com/nguentb/wg-captive-portal/main/scripts/install-remote.sh | sudo bash -s -- --domain domain.com
```

Neu muon dat mat khau admin san:

```bash
curl -fsSL https://raw.githubusercontent.com/nguentb/wg-captive-portal/main/scripts/install-remote.sh | sudo bash -s -- --domain domain.com --admin-password 'your-strong-password'
```

Script se cai `nginx`, `nodejs`, tai repo ve `/opt/wg-captive-portal`, tao systemd service, cau hinh nginx reverse proxy HTTP, cai san cac lenh `ssl-install`, `portal-update`, `portal-uninstall` va in ra mat khau admin neu duoc tao tu dong.

## Cai SSL thu cong

Sau khi DNS da tro ve server portal, chay tren server:

```bash
sudo ssl-install
```

Lenh nay se hoi lan luot:

```text
Portal domain: domain.com
Let's Encrypt email: admin@domain.com
Cloudflare API token: token co quyen Zone DNS Edit voi zone domain.com
```

`ssl-install` se tu cai cac goi can thiet (`certbot`, `python3-certbot-dns-cloudflare`), ghi Cloudflare credentials vao `/etc/letsencrypt/wg-captive-cloudflare.ini` voi mode `0600`, cap cert cho domain portal, ghi lai nginx HTTPS config, test `nginx -t` va reload nginx. Admin se dung chung domain tai `/admin`. Goi Certbot tao timer gia han tu dong; script cung tao deploy hook de `nginx -t` va reload nginx sau khi cert duoc gia han. Kiem tra bang `systemctl list-timers | grep certbot` va `certbot renew --dry-run`.

Khi ghi nginx config, ca HTTP port 80 va HTTPS port 443 deu reverse proxy truc tiep vao ung dung portal. Nginx khong tao redirect. Node WireGuard la thanh phan duy nhat tra `302` kem `node` va token den URL HTTPS cua portal.

Co the chay khong can hoi tuong tac:

```bash
sudo ssl-install --domain domain.com --email admin@domain.com --cloudflare-token 'your-cloudflare-token'
```

Neu muon test Let's Encrypt staging truoc:

```bash
sudo ssl-install --domain domain.com --email admin@domain.com --cloudflare-token 'your-cloudflare-token' --staging
```

## Update bang CLI

Sau khi da cai portal, update len ban moi nhat bang:

```bash
sudo portal-update
```

Neu muon update tu branch hoac repo khac:

```bash
sudo portal-update --branch main --repo nguentb/wg-captive-portal
```

`portal-update` se tai source moi, cap nhat file app, CLI script, systemd unit va restart service. Script khong ghi de block HTTPS hoac duong dan certificate dang co. Neu phat hien nginx cu con `return 301/302/307/308` tu HTTP sang HTTPS, script tu thay dong redirect bang reverse proxy truc tiep den portal. Neu nginx site bi mat, co the tao lai HTTP config bang:

```bash
sudo portal-update --domain domain.com
```

## Uninstall bang CLI

Go portal khoi server:

```bash
sudo portal-uninstall
```

Mac dinh lenh nay go service, nginx site, file app va cac CLI command, nhung giu lai data node va SSL/cert.

Xoa ca data node:

```bash
sudo portal-uninstall --purge-data
```

Xoa ca SSL/cert va Cloudflare credentials:

```bash
sudo portal-uninstall --purge-ssl --domain domain.com
```

Neu muon chay khong hoi xac nhan:

```bash
sudo portal-uninstall --yes
```

## Cai service Node

```bash
sudo mkdir -p /opt/wg-captive-portal
sudo cp index.html noti.html server.js package.json /opt/wg-captive-portal/
sudo cp scripts/ssl-install.sh /usr/local/sbin/ssl-install
sudo cp scripts/portal-update.sh /usr/local/sbin/portal-update
sudo cp scripts/portal-uninstall.sh /usr/local/sbin/portal-uninstall
sudo chmod +x /usr/local/sbin/ssl-install /usr/local/sbin/portal-update /usr/local/sbin/portal-uninstall
sudo cp systemd/wg-captive-portal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wg-captive-portal
```

Mac dinh systemd trong repo de Node nghe noi bo `127.0.0.1:8080`; nginx se public port 80/443 va proxy vao Node. Nen doi mat khau admin truoc khi public:

```bash
sudo systemctl edit wg-captive-portal
```

Them:

```ini
[Service]
Environment=ADMIN_PASSWORD=your-strong-password
Environment=NODE_STORE=/etc/wg-captive-portal-nodes.json
```

Sau do:

```bash
sudo systemctl daemon-reload
sudo systemctl restart wg-captive-portal
```

## Chay sau nginx

Neu dung nginx/SSL, nen cho Node nghe local port, vi nginx nghe 80/443:

```ini
[Service]
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=ADMIN_PASSWORD=your-strong-password
Environment=NODE_STORE=/etc/wg-captive-portal-nodes.json
```

Copy nginx reverse proxy:

```bash
sudo cp nginx.conf /etc/nginx/sites-available/wg-captive-portal
sudo ln -s /etc/nginx/sites-available/wg-captive-portal /etc/nginx/sites-enabled/wg-captive-portal
sudo nginx -t
sudo systemctl reload nginx
```

DNS tro ve IP portal:

```text
domain.com  A  PORTAL_SERVER_IP
```

## Chay Node truc tiep khong nginx

Neu khong dung nginx, override service de Node nghe public port 80:

```ini
[Service]
Environment=HOST=0.0.0.0
Environment=PORT=80
Environment=ADMIN_PASSWORD=your-strong-password
```

## Admin node

Vao:

```text
https://domain.com/admin
```

Them node gom:

```text
Server name: wg-server-01
Node API address: https://wg.example.com:51822
API token: wgc_xxxxxxxxxxxxxxxxxxxxx
```

Token duoc luu o server portal trong `NODE_STORE` voi mode `0600` va khong hien day du tren trinh duyet.

## Portal user

Khi user bi captive, node tao token tam thoi va redirect den:

```text
https://domain.com/?node=wg-server-01&token=RANDOM_TOKEN
```

Portal dung `node` de chon API address va API token da luu trong admin, sau do goi server-side:

```text
GET https://wg.example.com:51822/api/v1/captive-token/RANDOM_TOKEN
Authorization: Bearer wgc_xxxxxxxxxxxxxxxxxxxxx
```

Neu token con han, portal hien ten Wi-Fi `DaiAn + username`, trang thai va ngay het han. IP WireGuard va server name khong hien tren giao dien user. API token cua node chi nam trong backend portal, khong gui xuong trinh duyet. Neu thieu tham so, token het han hoac node khong ket noi duoc, portal van hien trang thong bao mac dinh.

Nginx chi terminate SSL va proxy request vao Node.js portal; khong tao redirect. Query `node` va `token` duoc giu nguyen. Captive popup bat dau tu phan hoi `302` cua captive agent tren node WireGuard.

## Cau hinh bang env neu khong dung admin

Van co the cau hinh mot node bang env:

```ini
Environment=NODE_NAME=wg-server-01
Environment=NODE_API_BASE=https://wg.example.com:51822
Environment=NODE_API_TOKEN=wgc_xxxxxxxxxxxxxxxxxxxxx
```

Hoac nhieu node bang JSON:

```ini
Environment='NODE_API_CONFIG={"wg-server-01":{"baseUrl":"https://wg1.example.com:51822","token":"wgc_token_1"},"wg-server-02":{"baseUrl":"https://wg2.example.com:51822","token":"wgc_token_2"}}'
```

Node trong admin se uu tien hon env neu trung server name.

## Kiem tra

```bash
curl -I http://domain.com/
curl -I https://domain.com/
curl -I "https://domain.com/?node=wg-server-01&token=RANDOM_TOKEN"
curl -I https://domain.com/admin
```

HTTP va HTTPS cua portal deu duoc proxy thang vao ung dung. Nginx khong duoc tra `301`, `302`, `307` hay `308`. URL co token hop le se hien thong tin user; URL khong co token hoac token khong hop le se hien trang thong bao chung.
