# quick — 自托管一键控制与调试页

`quick` 是一个轻量、自托管的后端与移动端页面：浏览器只访问同源 HTTP API，服务端通过 MQTT over TLS 与 ESP32 电源键设备通信。它提供一键点按、状态显示、校准参数修改、连接诊断和历史事件查看，适合希望把 MQTT 凭据留在服务器上的部署方式。

## 特性

- 浏览器不会接触 MQTT 账号、密码、Broker 地址或设备 ID。
- 每台设备使用独立绑定令牌；首次打开专属链接后写入长期 `rpb_device` Cookie，之后直接访问首页即可。
- 无有效 Cookie 时返回 `403` 且不返回 `WWW-Authenticate`，因此不会弹出浏览器账号密码框。
- 同一时间只允许一个未决操作；超时、发布失败、MQTT 断线、设备 `unknown` 或服务重启都会进入“结果未知”，不会自动重发，必须人工确认。
- 待处理操作写入 `pending_file`，服务重启后仍保持保守的未决状态。
- 后端把 CSS、JS 和当前状态快照内嵌到同一个 HTML 响应中，减少高延迟链路上的额外往返（页面仍会按需轮询 `/api/status`）。
- 移动优先样式，支持浅色/深色模式。

## 结构

```text
quick/
├── server.py             Python 后端：HTTP 服务 + MQTT 客户端 + 状态机 + 设备令牌认证
├── config.example.json   示例配置（不包含任何真实凭据）
├── requirements.txt      Python 依赖
├── tests/
│   └── test_server.py    无真实 Broker/设备的单元测试与 HTTP 认证测试
└── static/
    ├── index.html        控制/调试两个页签
    ├── app.js            轮询、点按、参数校验、确认弹窗、未决确认
    ├── style.css         移动优先样式
    └── favicon.svg
```

## 部署架构

```text
手机 / 电脑浏览器
  → HTTPS 反向代理（TLS 终止）
  → quick 后端 http://127.0.0.1:8090
  → MQTT over TLS（8883，操作员账号）
  → ESP32-C3 → 舵机 → 电脑电源键
```

`quick` 只应监听回环地址，并由 HTTPS 反向代理对外提供服务。浏览器不需要也不应该直接连接 Broker。Cookie 带 `Secure`，因此请通过 HTTPS 访问；纯 HTTP 访问无法完成绑定（仅本机开发时可使用浏览器允许的 localhost 例外）。

## 运行要求

- Python ≥ 3.10
- `paho-mqtt`（见 [requirements.txt](requirements.txt)）
- 支持 TLS、QoS 1、保留消息、遗嘱消息和逐主题 ACL 的 MQTT Broker（见 [MQTT 服务、ACL 与通信协议](../docs/broker.md)）
- 一个已烧录并连接同一 Broker 的 ESP32 设备
- 一个能终止 TLS 的反向代理，例如 Caddy、Nginx、Traefik

## 快速开始

在仓库根目录执行：

```bash
python3 -m venv .venv
# Linux/macOS:
source .venv/bin/activate
# Windows PowerShell: .\.venv\Scripts\Activate.ps1

pip install -r quick/requirements.txt
python -m unittest discover -s quick/tests -v
```

测试使用进程内的 MQTT 替身，不会连接真实 Broker，也不会触发真实舵机动作。

运行服务：

```bash
python quick/server.py --config /etc/rpb-quick/config.json
```

也可以不传 `--config`，默认读取 `/etc/rpb-quick/config.json`。

## 配置

复制 `config.example.json` 并修改所有占位值。不要把真实配置提交到 Git；建议权限设为 `0600`，或按运行用户设为 `0640`。

| 字段 | 必填 | 说明 |
|---|---|---|
| `broker_host` | 是 | MQTT Broker 主机名或 IP |
| `broker_port` | 是 | MQTTS 端口，通常为 `8883`；后端始终使用 TLS 并校验证书 |
| `ca_cert` | 是 | 签发 Broker 证书的根 CA 文件路径（PEM） |
| `username` / `password` | 是 | 操作员账号；需要 cmd 写权限与 state/config/event 读权限 |
| `device_id` | 是 | 设备 ID，与固件 `RPB_DEVICE_ID` 和 MQTT 主题一致 |
| `client_id` | 否 | MQTT 客户端 ID，默认 `rpb-quick` |
| `listen_host` | 否 | HTTP 监听地址，默认 `127.0.0.1`；不要直接暴露到公网 |
| `listen_port` | 否 | HTTP 监听端口，默认 `8090` |
| `pending_file` | 否 | 未决操作持久化路径，默认 `/var/lib/rpb-quick/pending.json` |
| `device_tokens` | 强烈建议 | 设备绑定令牌数组，每项 `{ "name": "...", "token": "..." }` |

### 设备令牌

`device_tokens` 的行为：

- **字段存在且非空**：启用令牌认证，只接受与某项 `token` 完全匹配的 Cookie。
- **字段存在但为空数组**：启用令牌认证并拒绝所有访问（fail-closed）。
- **字段缺失**：旧兼容模式，后端不做应用层认证，由外层代理负责鉴权。**不推荐**用此模式暴露新部署；如果使用，必须保证外层代理确实有认证。

为每台设备生成不同的随机令牌：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

把输出分别填入 `device_tokens`，例如：

```json
{
  "device_tokens": [
    { "name": "phone", "token": "PASTE_THE_GENERATED_TOKEN_HERE" },
    { "name": "laptop", "token": "PASTE_ANOTHER_GENERATED_TOKEN_HERE" }
  ]
}
```

`name` 在列表内唯一，长度不超过 64；`token` 至少 32 个字符且不含空白。令牌是访问凭证，不要发到公开渠道、提交到仓库或写进日志。

## HTTPS 反向代理

后端只应监听 `127.0.0.1:8090`。让反向代理终止 TLS 并把请求转发到该地址即可。以 Caddy 为例：

```caddyfile
power.example.com {
    reverse_proxy 127.0.0.1:8090
}
```

将 `power.example.com` 换成你自己的域名，并确保域名解析、证书申请和防火墙规则只开放所需的 443 端口。不要为控制页后端另外配置 Basic Auth；设备令牌认证已经由 `quick` 自己完成。如果你保留额外的代理认证，需要自行确认绑定链接和 API 调用能够通过。

## 首次绑定、撤销与恢复

1. 在可信设备上打开 `https://<你的域名>/unlock/<设备令牌>`。该链接应只通过可信渠道发送，不要发布到公开页面或群聊。
2. 令牌有效时，服务返回 `303` 跳转到 `/`，并设置：

   ```text
   rpb_device=<token>; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax
   ```

   随后控制页即可正常加载；浏览器会记住该设备，无需再次输入账号密码。
3. 之后直接访问并收藏 `https://<你的域名>/`。不需要在页面里填写 Broker 地址、MQTT 账号或设备 ID。
4. 令牌无效或已撤销时，绑定链接返回 `403`；没有有效 Cookie 访问页面或 API 也返回 `403`，且不弹登录框。
5. 撤销某台设备：从 `device_tokens` 删除对应条目（或替换为新的令牌），重启 `quick`。其他设备的令牌不受影响。清除浏览器站点数据/ Cookie 后，需要重新打开对应绑定链接。

> 绑定链接和 Cookie 都是 bearer 凭证：拿到其中任意一个的人都可以访问控制页并触发真实点按。请像保护密码一样保护它们。

## HTTP API

除绑定跳转外，页面和所有 API 都受设备令牌 Cookie 保护。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/unlock/<device-token>` | 完成首次绑定，设置 Cookie 并跳转到 `/` |
| GET | `/` | 控制页（无 Cookie 返回 `403`） |
| GET | `/api/status` | 服务、设备、配置、事件与最近结果快照 |
| GET | `/app.js`、`/style.css`、`/favicon.svg` | 静态资源（同样受认证保护） |
| POST | `/api/tap` | 发送一次 `tap`，需要 `X-RPB-Action: 1` 和 JSON Content-Type |
| POST | `/api/config` | 发送 `config/set`，更新 `rest_deg`、`press_deg`、`tap_hold_ms` |
| POST | `/api/ack` | 人工确认结束未决操作 |

所有 POST 都要求自定义请求头 `X-RPB-Action: 1` 且 `Content-Type: application/json`；服务不返回 CORS 头。缺失或错误的 `X-RPB-Action` 返回 `403`，非 JSON 的 `Content-Type` 返回 `415`。请求体上限为 1 KiB。

## 状态机与安全语义

- 每次点按或保存参数都会生成新的 UUID，并设置 `exp = now + 30s`；同一时间最多一个 pending。
- 等待设备 `accepted` 后，最长 20 秒等待终态（`done` / `rejected` / `unknown`）；未决期间不接受新操作。
- 超时、发布失败、MQTT 断线、设备 `unknown`、服务重启后恢复的未完成记录，都会进入“结果未知”，不会自动重试；需要人工确认。
- 参数在后端校验范围、步进和角度间距，浏览器端也会提前校验；保存需要二次确认。
- 调试页的“测试点按一次”和保存参数都会真实作用于设备；修改静止角度可能立即转动舵机。请先确认机械安全。

## 测试

```bash
python -m unittest discover -s quick/tests -v
```

测试覆盖：

- 令牌配置校验、无 Cookie 时的 `403`/不弹认证框行为、绑定跳转与 Cookie 属性、带 Cookie 的页面/API 访问、POST 自定义头与未授权保护；
- 点按状态机、超时、断线、发布失败、重启恢复、人工确认；
- 参数校验、配置保存、拒绝、未知结果等流程。

测试中的 MQTT 客户端是本地替身；真实 Broker、CA 证书链和 ESP32 舵机动作需要在部署环境中按验收步骤单独验证。

## 许可

本项目代码以 MIT 许可证开源，见仓库根目录 [LICENSE](../LICENSE)。
