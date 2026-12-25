# Starweave Studio 账号服务器

独立 Node.js 服务，负责邮箱验证码、Google OpenID Connect 登录和账号配置同步。SQLite 资料用 AES-256-GCM 加密，会话数据库仅保存随机会话 Token 的 SHA-256 摘要。会话在最后一次使用后 90 天失效，用户可以查看并退出其他设备，也可以自行删除账号。邮箱验证码有有效期、尝试次数和发送频率限制。每次更新配置需要当前版本号，防止多端无声覆盖。

## 部署

需要 Node.js 22.13 或更新的版本，生产环境配置文件与数据库必须位于应用源码目录之外。部署时将 `icon.png` 与 `server.mjs` 放在同一目录。

```bash
npm ci --prefix apps/accounts --omit=dev
node apps/accounts/server.mjs /absolute/private/config.json
```

私有配置文件（示例中的值均为占位符）：

```json
{
  "origin": "https://studio.example.com",
  "port": 18766,
  "database": "/absolute/private/accounts.sqlite",
  "encryptionKey": "REPLACE_WITH_64_HEX_DIGITS",
  "googleClientId": "REPLACE_WITH_GOOGLE_WEB_CLIENT_ID",
  "googleClientSecret": "REPLACE_WITH_GOOGLE_WEB_CLIENT_SECRET",
  "resendKey": "REPLACE_WITH_DOMAIN_SCOPED_SENDING_KEY",
  "mailFrom": "Starweave Studio <login@mail.example.com>",
  "supportEmail": "support@example.com"
}
```

生成加密密钥时使用安全随机数，例如 `openssl rand -hex 32`，保存在权限为 600 的配置文件中。保留此密钥与数据库的安全备份。更换加密密钥会导致当前资料无法解密。

Google Auth Platform 使用 Web 应用客户端，授权回调为 `<origin>/auth/google/callback`。应用只请求 `openid email profile`。验证完成后，浏览器会跳转到发起登录的电脑（`http://127.0.0.1:<随机端口>/google`）交付一次性凭证，此本地地址无需在 Google 登记。未提供端口的旧版桌面应用会收到 426，需先更新或改用邮箱验证码。在发信服务验证独立域名后，创建仅具有该域名发送权限的 Resend API Key。服务器仅监听 127.0.0.1，由独立 Cloudflare Tunnel 或受控反向代理提供公开 HTTPS。请保持域名与桌面应用的账户服务地址一致。

在 macOS 上可使用两个独立 LaunchAgent，分别运行本服务和 Cloudflare Tunnel，配置 RunAtLoad、KeepAlive，并将日志保存在权限受限的目录。本机需处于联网运行状态。正式服务地址为 https://studio.usesynthos.com，`/health` 返回运行状态以及两种登录方式是否已配置。

## 测试

```bash
npm test --prefix apps/accounts
npm run test:accounts --prefix apps/desktop
```

后者在 macOS 使用隔离的应用数据目录和本地测试服务器，验证原配置迁移、跨设备恢复、退出及登录持久化。测试专用密钥与本机实际配置分开。

数据库建议每天使用 SQLite 在线备份功能生成限制访问权限的备份，配置文件中的加密主密钥需要独立妥善保管。
