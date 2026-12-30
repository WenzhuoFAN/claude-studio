# Starweave Studio 账号服务器

独立 Node.js 服务，负责邮箱验证码、Google OpenID Connect 登录、账号配置同步、项目基本信息和在线交接。SQLite 资料用 AES-256-GCM 加密，会话数据库仅保存随机会话 Token 的 SHA-256 摘要。会话在最后一次使用后 90 天失效，用户可以查看并退出其他设备，也可以自行删除账号。邮箱验证码有有效期、尝试次数和发送频率限制。每次更新配置需要当前版本号，防止多端无声覆盖。

## 部署

需要 Node.js 22.13 或更新的版本，生产环境配置文件与数据库必须位于应用源码目录之外。部署时将 `icon.png`、`handoffs.mjs` 与 `server.mjs` 放在同一目录。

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

## 设备配置与升级

先备份 SQLite 数据库和加密密钥，再更新并重启账号服务，最后更新各台电脑的桌面应用。服务启动时自动创建 `device_profiles` 表，保留原有 `profiles` 表和 `/v1/profile` 接口供旧客户端使用。新版客户端连接旧服务时会提示更新账号服务，并保留本机缓存。

每个账号与设备标识的组合都有独立的版本号、更新时间、加密名称和加密配置。每个账号最多保存 64 台设备，每份配置最多 12 MiB。跨设备同步的列表只包含标识、名称、版本和更新时间。已登录的设备由原有的会话接口单独管理。退出登录会保留配置，删除账号会清除该账号下所有设备的配置。

成功读取已有配置或保存本机配置后，服务会在加密的会话信息中记录对应的 `profileId`。已有 v2.5.3 客户端下次同步时自动建立关联，无需重新登录。设备行上的同步按钮只使用这个关联，不按设备名、列表顺序或客户端请求头推断。

| 接口 | 行为 |
| --- | --- |
| `GET /v1/devices` | 列出当前账号的有效登录会话。每行的 `id` 标识本次登录，已关联设置时另有 `profileId`。 |
| `POST /v1/devices/open` | 首次升级已有会话或首次恢复只有旧版配置的账号时，复制旧配置并沿用版本号。此后读取本机配置和设备列表，版本未变时省略配置正文。 |
| `PUT /v1/devices/profile` | 按本机版本保存，首次写入使用版本 0。 |
| `PUT /v1/devices/name` | 改设备名称，不改变设置版本。 |
| `POST /v1/devices/copy` | 在同一事务内核对来源和目标的版本，按目标设备和新版本重新加密。设备行操作另传 `peerSessionId`，服务核对当前会话与对方会话是否仍有效且对应这两份设置。版本或关联变化返回 409。未传时仍可在已保存的配置间复制，配置不存在返回 404。 |

## 在线交接协议

2.8.0 客户端使用 `/v1/handoffs/`。原登录、设备设置、升级和手动交接包接口保持兼容。服务启动时增建 `shared_projects` 和 `handoffs` 表。设备的登录会话和持久标识都要匹配，不能只靠设备名称。项目名和交接摘要使用服务端密钥加密，项目内容的临时私钥留在桌面端。服务在内存中保留少量加密分块，重启后依靠持久化的确认位置继续传输。请使用同一服务进程处理两端的请求，反向代理需允许至少 2 MiB 加 28 字节的二进制请求体，并禁用缓存。

| 操作 | 目的 |
| --- | --- |
| `POST state` | 报告在线及 Git 可用性，查询账号项目、登录设备、与本次登录相关的最近 20 条交接记录。最近 45 秒有心跳的新版设备可接收。 |
| `POST share`、`POST forget` | 主动加入、更新或移除项目基本信息。每账号最多 500 条。当前设备才能更新本版项目，转移期间锁定交接版本。 |
| `POST offer`、`POST accept` | 检查对端系统和架构，交换一次性公钥与清单摘要。每台设备同一时间只参与一次交接，每账号每天最多发起 100 次。 |
| `POST next`、`PUT push`、`POST pull` | 发送端按需上传，接收端验证并落盘后请求下一块。每次交接最多缓存 3 个分块，全局最多 48 个，另允许 8 个并发上传。 |
| `POST install`、`POST finish` | 导入前和登记前复核授权。接收端提交本机项目后回执，服务在同一事务内切换工作设备并递增版本，重复回执不再递增。 |
| `POST cancel`、`POST fail` | 接收前拒绝或传输中取消。进入导入阶段后由接收端完成或报告失败。 |

临时交接使用 X25519、HKDF-SHA256 和 AES-256-GCM。通信双方通过同一账号服务确认会话与公钥，信任该服务分发正确的公钥。服务不持有交接私钥。工作室账号的设置复制和项目交接各自独立。无进展 24 小时或会话失效会终止交接，结束的记录约 7 天后清理，删除项目索引和删除账号均会连带清除相关记录。

## 测试

```bash
npm test --prefix apps/accounts
npm run test:handoff --prefix apps/desktop
npm run test:accounts --prefix apps/desktop
```

`test:handoff` 在 Windows 或 macOS 用两个客户端验证项目交接。`test:accounts` 在 macOS 使用隔离的应用数据目录和本地测试服务器，验证原配置迁移、设备独立保存、双向手动复制、离线冲突处理、退出及重新登录。测试专用密钥与本机实际配置分开。

数据库建议每天使用 SQLite 在线备份功能生成限制访问权限的备份，配置文件中的加密主密钥需要独立妥善保管。
