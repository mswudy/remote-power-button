# 远程电源键控制页（panel）

中文、手机优先、无需构建的静态 H5 页面，通过 MQTT over WebSocket（生产用 WSS/TLS）直连 Broker，给远程设备发送“点按电源键 / 强制关机”指令，并读写设备参数。

界面参考 Apple/iOS 的人机界面语言重做：系统字体、浅色/深色自动适配、iOS 分组卡片、固定半透明底部三标签（**控制 / 校准 / 连接**）、大号点按主按钮、校准滑块与 −/+ 微调；不包含任何 Apple 商标、logo 或受版权素材。

页面支持在浏览器里完成**首次角度校准**与后续调参：未校准设备在线且空闲时即可编辑并保存 `config/set`，首次保存成功后设备启用舵机进入就绪，随后才允许点按测试。具体门控与安全提示见“网页端初始校准”。

> **安全边界**：本页只是让设备上的机械结构替你**按一下（或长按）电脑电源键**。它**不是电脑状态开关**，不显示、也不保证电脑当前是开机还是关机；实际效果取决于电脑当前的电源状态和系统设置。设备状态（在线/就绪/已校准/固件）是设备自己的上报，同样不代表电脑的开关机状态。

---

## 目录

```
panel/
├── index.html              页面结构（zh-CN，mobile-first）
├── styles.css              响应式样式（无外部字体/图片/样式）
├── core.js                 协议/校验/持久化纯函数（可在 Node 中单测）
├── app.js                  界面、MQTT 连接与安全状态机
├── vendor/
│   ├── mqtt.min.js         MQTT.js 5.18.1（固定版本，本地加载）
│   ├── mqtt.LICENSE.md     MQTT.js 的 MIT 许可证
│   └── README.md           版本、来源与 SHA-256
├── tests/
│   ├── unit.test.mjs       core.js 单元测试（node:test）
│   ├── static.test.mjs     静态文件/资源/安全约束检查（node:test）
│   ├── mini-broker.mjs     测试/演示用极简 MQTT 3.1.1 over WebSocket Broker
│   ├── serve.mjs           本地静态预览服务器（只服务上面的静态文件）
│   ├── demo.mjs            本地模拟演示（静态页 + 测试 Broker + 模拟设备）
│   ├── browser.mjs         无依赖的无头 Chrome/Edge CDP 驱动
│   ├── e2e.mjs             端到端浏览器测试（本地 ws:// 测试）
│   └── screenshots.mjs     390×844 浅色/深色视觉与布局自查脚本
├── .gitignore              忽略 tests/.tmp 等测试临时产物
└── README.md
```

没有 CDN、外部脚本、外部字体或构建步骤；浏览器只请求本目录下的静态文件，并连接你配置的 MQTT Broker。

---

## 本地预览

环境：Node.js ≥ 22（开发验证使用 Node v24.22.3）；本机安装 Chrome 或 Edge。生产静态页本身不需要 Node。

```powershell
# 在 panel/ 目录下
node tests/serve.mjs
# 打开 http://127.0.0.1:4173/
# 自定义端口：node tests/serve.mjs --port 5000
```

`tests/serve.mjs` 只监听 `127.0.0.1`，且只服务 `index.html`、`styles.css`、`core.js`、`app.js` 和 `vendor/` 下的两个文件。

### 一键本地模拟演示（无需真实硬件）

```powershell
node tests/demo.mjs
# 或：node tests/demo.mjs --port 4173 --device my-device
```

脚本会：

1. 启动本地静态服务器；
2. 启动只用于演示的 MQTT/WS Broker（`ws://127.0.0.1:<随机端口>/mqtt`）；
3. 启动一个内存中的**模拟设备**（不会操作真实电脑）；
4. 在控制台打印页面 URL、Broker URL、本次随机生成的操作员用户名/密码和设备 ID。

把打印出的四项填入页面即可体验。演示密码每次启动随机生成，不写死在页面或脚本中。

> 本地演示使用 `ws://`，仅允许回环地址（`localhost`、`127.0.0.1`、`[::1]`）。这是为本地测试保留的例外；任何非回环地址都必须使用 `wss://`。

### 关于“安全上下文”

发送操作要求 `crypto.randomUUID()` 可用。浏览器只在安全上下文（HTTPS 或 `http://localhost` / `http://127.0.0.1`）暴露它，因此：

- 本机 `http://127.0.0.1:4173` 可以正常操作；
- 通过局域网 IP 的纯 `http://` 打开时，页面会显示警告并**禁用所有发送操作**（不会退化为弱随机 ID）；
- 生产环境请使用 HTTPS。

页面打开时**不会自动连接**，也不会自动重发上次操作；需要点击“连接并订阅”。

---

## 界面与导航（iOS 风格）

页面按任务流分为三个底部标签，固定半透明底栏（`backdrop-filter` + `safe-area-inset-bottom`），每个标签为图标 + 文字、最小 56px 高（满足 44px 触摸目标），带 `role="tablist"/"tab"/"tabpanel"`、`aria-selected`、`aria-controls` 与 roving tabindex；键盘可用 `←` / `→` / `Home` / `End` 切换。页面始终通过真实 DOM 结构暴露状态，仍保留 `prefers-reduced-motion`、`:focus-visible` 和 `aria-live`。

### 打开/连接后的落点

- 没有保存的连接设置：进入**连接**页。
- 有保存的设置但未连接：进入**控制**页，并显示“尚未连接设备”空状态与“去连接”按钮（不会自动连接）。
- 首次成功连接并收到设备状态：`state.calibrated === false` → 自动进入**校准**页；设备已校准（包括已就绪）→ 进入**控制**页。
- 未决/结果未知时：全局未决卡片在任何标签都突出显示；进入未决时会回到**控制**页并锁定操作。
- “清除本机配置”后回到**连接**页。
- 标签切换不会触发重连、不会重发，也不会改变任何 pending/安全状态。

### 控制页

- 顶部“设备状态”卡片一眼显示 Broker 连接状态（顶栏胶囊）与设备在线/就绪/已校准（带颜色圆点的状态胶囊），另列强制关机能力与固件版本；设备可能未开启强制关机时不会出现强制关机按钮。
- 大号蓝色“点按电源键”主按钮明确写着“真实触发一次短按 · 不会切换开关机状态”；上方安全说明再次强调这只是模拟按电源键，不是电脑状态开关。
- 未连接/连接失败/设备离线/未校准/未就绪时，主按钮禁用并显示带图标的空状态卡片：未连接或错误时给“去连接”，未校准时给“开始校准”；未就绪/离线时说明原因。
- “强制关机”仅在 `state.force_off_enabled === true` 时以红色危险样式出现，仍需二次确认；未校准/未就绪时即使可见也禁用。
- 未决/结果未知卡片与 pending 卡片在页面顶部全局显示（任意标签可见），结果未知时使用固定文案“结果未知，请先检查电脑”并需人工确认。最近结果卡片放在标签外，任何标签操作后都能立刻看到。

### 校准页

- 顶部“校准进度”卡片：`初始校准` / `已校准` 徽标、`静止位 → 按压位 → 测试一次` 三步进度（当前步骤高亮、完成步骤打勾）、状态说明与实时摘要（静止/按压/行程差/点按保持），让关键数值在一屏内可读。
- 未校准时显示“网页校准步骤”提示与安全警告：首次保存会启用舵机并转到新静止位；点按会真实触发电脑电源键；校准前让舵机脱开电脑或使用假按钮，机械安全自行判断。已校准时显示已校准说明。
- “角度”卡片：静止角度、按压角度各有**滑块 + 数字输入 + −/+ 微调按钮**（范围 0–180°，步进 0.5°；步进按钮 ±0.5°），下方实时显示**行程差**（`|按压 − 静止|`）与“合格 / 需 ≥ 1.0°”状态；“保持时间”卡片：点按保持（滑块 + 数字 + ±10 ms 微调，50–2000 ms，步进 1）与可选的强制关机长按（仅在 `force_off_enabled` 且设备 config 含 `long_hold_ms` 时显示；±100 ms 微调，4000–10000 ms）。
- 滑块、数字输入与草稿双向同步：拖动滑块更新数字与草稿；输入数字更新滑块（超范围时滑块钳制到边界而数字保留原值并显示校验错误）；步进按钮在输入为空/无效时从设备当前值或最小值起步。
- 保存按钮在未校准时为“保存并完成初始校准”，已校准时为“保存并应用”（全宽胶囊）；修改静止角度仍需二次确认，未校准确认框会额外提醒启用舵机与脱离电脑/假按钮。草稿冲突、rejected 恢复草稿、accepted→新 config→done、pending 锁定、未校准首次保存不带 `long_hold_ms` 等原有逻辑保持不变。
- 页面底部“测试一次点按”入口：与主点按完全相同的 `ready + calibrated + 在线 + 无 pending` 门控，只发送既有 `tap` 动作，每次生成新的操作 ID，并在 pending 期间与主按钮一起禁用以防重复；“去控制页”可随时回到控制页。校准成功且设备就绪后，测试入口与主点按按钮会同时启用。
- 所有工程字段名（`rest_deg`、`press_deg`、`tap_hold_ms`、`long_hold_ms`）仅作为小标签放在对应控件旁，不抢主流程。

### 连接页

- iOS 分组表单：Broker 组（WSS 地址、操作员用户名、密码）与设备组（设备 ID），密码框为 `type="password"` 且不会在页面/日志/调试快照中回显；主按钮为全宽蓝色胶囊“连接并订阅 / 重新连接”。
- 连接成功后输入框锁定、连接按钮隐藏，“断开连接”与“清除本机配置”可见；断开仍需说明确认，清除配置仍需二次确认，并保留未决记录（提示用户先确认）。本机保存位置说明、错误提示和“诊断与日志”折叠区都在连接页内；日志不含密码。
- 修改 CSS 变量即可切换浅/深色：浅色 `#F2F2F7` 背景、白卡片、SF 蓝 `#007AFF`、绿 `#34C759`、橙 `#FF9500`、红 `#FF3B30`；深色 `#000` 背景、`#1C1C1E` 卡片、`#0A84FF` 蓝。所有样式仅使用系统字体栈（`-apple-system`、`SF Pro`、`PingFang SC` 等），无外部字体或图片。

---

## 生产部署（HTTPS 静态托管）

把以下文件原样上传到任意 HTTPS 静态托管（Nginx、Caddy、对象存储/CDN、GitHub Pages 等）即可，无需构建：

```
index.html
styles.css
core.js
app.js
vendor/mqtt.min.js
vendor/mqtt.LICENSE.md
```

**不要**把 `tests/` 部署到公网。建议在托管层额外加安全响应头（页面内已用 CSP `<meta>` 做了基础限制）：

```
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Content-Security-Policy: default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self'; img-src 'self' data:; connect-src wss:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
```

页面内的 CSP 为允许本地测试保留了 `connect-src ws: wss:`；若只做生产部署，可在响应头里收紧为 `connect-src wss:`。

要求：

- 通过 **HTTPS** 提供页面（安全上下文、避免中间人篡改静态脚本）；
- 浏览器直接连接 **WSS**（`wss://` + 有效证书）。本页没有“跳过证书校验”的开关，证书链/域名/系统时间有问题时会明确报错；
- 静态页不代理 MQTT，也不保存任何服务端状态；页面通过 `localStorage` 保存连接信息、未决操作记录与最近结果；
- 建议设置较严的缓存策略或对 `index.html` 使用 `no-cache`，避免更新后旧脚本与新脚本混用（本页没有 service worker）。

---

## Broker 要求

- 支持 **MQTT 3.1.1** 与 **WebSocket（`mqtt` 子协议）**；页面固定使用 MQTT 3.1.1（`protocolVersion: 4`）。
- **WSS 监听器**（TLS 1.2+），证书需被浏览器信任。WebSocket path 按你的 Broker 配置填写，例如 `wss://mqtt.example.com:8084/mqtt`（这是文档示例，不是代码里的默认值）。
- 认证：为操作员使用独立账号（建议“一设备一账号/一只读角色”），不要使用管理员账号；页面把密码保存在本机 `localStorage`。
- 权限最小化（ACL）：操作员账号只需且只能对**本设备的固定主题**做下列操作：

| 权限 | 主题（`<prefix>` = `rpb/v1/<deviceId>`） |
| --- | --- |
| 订阅（QoS 1） | `<prefix>/state`、`<prefix>/config`、`<prefix>/event` |
| 发布（QoS 1，不保留） | `<prefix>/cmd`、`<prefix>/config/set` |

- 操作员**不应**能订阅/发布其它设备的主题、`$SYS/#` 或通配主题。
- 设备端（固件）需要能发布（保留）`state`、`config`，发布 `event`（不保留），订阅 `cmd`、`config/set`。
- Broker 需要支持保留消息（`state`、`config` 为 retained；页面订阅后会立即收到保留值）。`event` 不应保留；若 Broker 错误地保留了旧事件，页面会因 `id` 不匹配而忽略。
- 建议限制客户端 ID、消息大小（固件命令负载上限约 384 字节）与连接速率。

### Mosquitto 示例（仅示意，请按环境调整）

`mosquitto.conf` 片段：

```conf
per_listener_settings true

listener 8883
cafile   /etc/mosquitto/certs/ca.pem
certfile /etc/mosquitto/certs/server.pem
keyfile  /etc/mosquitto/certs/server.key
allow_anonymous false
password_file /etc/mosquitto/passwd
acl_file /etc/mosquitto/acl

listener 8084
protocol websockets
cafile   /etc/mosquitto/certs/ca.pem
certfile /etc/mosquitto/certs/server.pem
keyfile  /etc/mosquitto/certs/server.key
allow_anonymous false
password_file /etc/mosquitto/passwd
acl_file /etc/mosquitto/acl
```

`acl` 片段（`dev123` 替换为实际设备 ID）：

```conf
user operator
topic read rpb/v1/dev123/state
topic read rpb/v1/dev123/config
topic read rpb/v1/dev123/event
topic write rpb/v1/dev123/cmd
topic write rpb/v1/dev123/config/set

user device-dev123
topic write rpb/v1/dev123/state
topic write rpb/v1/dev123/config
topic write rpb/v1/dev123/event
topic read rpb/v1/dev123/cmd
topic read rpb/v1/dev123/config/set
```

> 提示：Mosquitto 的 `per_listener_settings`、认证/ACL 与 WebSocket path 的行为随版本和反向代理配置而变；请用实际 Broker 验证订阅与发布权限。本仓库的自动化测试只用了自带的最小测试 Broker（本地 `ws://`），**没有**对真实 Mosquitto/EMQX/云 IoT 平台或 WSS/TLS 做集成验证。

---

## 本地保存的内容

均在当前浏览器的 `localStorage` 中（键名带版本后缀，便于以后迁移）：

| 键 | 内容 |
| --- | --- |
| `rpb.panel.settings.v1` | `{wsUrl, username, password, deviceId}`（**密码按需求保存在本机**） |
| `rpb.panel.pending.v1` | 当前/未决操作记录（`id`、`kind`、`action`、`payload`、`stage`、截止时间、配置草稿等；不含密码） |
| `rpb.panel.lastResult.v1` | 最近一次结果（`done` / `rejected` / `unknown` / `acknowledged`；不含密码） |

- **连接信息不会写死在源码里**：Broker 地址、用户名、密码、设备 ID 只来自用户在页面上的输入，并保存在本机 `localStorage`；`index.html`/`app.js`/`core.js` 中没有默认 Broker、默认账号、默认设备 ID 或默认密码。`tests/demo.mjs` 的演示账号在运行时随机生成。
- **密码**：输入框为 `type=password`；页面文本、HTML、日志与调试快照都不包含密码（日志/错误消息还有额外的脱敏兜底）。请注意 `localStorage` 本身是明文存储——这是任务要求的行为，因此请使用权限受限的专用操作员账号，并在共用设备上点击“清除本机配置”；页面没有“记住密码”复选框，连接信息在点击“连接并订阅”时保存。
- “断开连接”不会删除连接信息；“清除本机配置”会删除连接信息并断开，但**不会**删除未决操作记录与最近结果（见下）。
- 浏览器禁用 `localStorage` 时，页面会警告并禁用发送操作（因为无法可靠持久化未决记录）；仍可查看页面，但不能安全执行操作。

---

## 固定协议实现

主题前缀：`rpb/v1/<deviceId>`。`deviceId` 必须与固件 `RPB_DEVICE_ID` 完全一致：只允许 ASCII 字母、数字、短横线 `-` 和下划线 `_`，长度 1–32；页面不做 URL 编码。

| 方向 | 主题 | QoS / retain | 负载 |
| --- | --- | --- | --- |
| 页面订阅 | `<prefix>/state`、`<prefix>/config`、`<prefix>/event` | QoS 1 | — |
| 页面发布 | `<prefix>/cmd` | QoS 1，**不保留** | `{v:1, id:UUID, action:"tap"|"force_off", exp:Unix秒}` |
| 页面发布 | `<prefix>/config/set` | QoS 1，**不保留** | `{v:1, id:UUID, exp, base_rev, rest_deg, press_deg, tap_hold_ms[, long_hold_ms]}` |
| 设备保留 | `<prefix>/state` | 保留；LWT 离线 `online:false, ready:false` | `{v:1, online, ready, calibrated, force_off_enabled, fw}` |
| 设备保留 | `<prefix>/config` | 保留 | `{v:1, rev, rest_deg, press_deg, tap_hold_ms[, long_hold_ms]}` |
| 设备发布 | `<prefix>/event` | 不保留 | `{v:1, id, stage:"accepted"|"done"|"rejected"|"unknown", reason?}` |

- **每个操作**（点按、强制关机、保存并应用参数）都会新生成 `crypto.randomUUID()`，并设置 `exp = 当前 Unix 秒 + 30`（在真正发送时计算 / 生成）。
- 页面只接受 `v:1` 的 JSON 对象；无效/过大的消息会被忽略并记入日志。`event` 只匹配当前未决操作的 `id`，其它 `id` 一律忽略。
- `state` / `config` 缺字段或类型不符时按**安全方向**处理：状态布尔值缺失视为 `false`；`config` 的数值必须为 JSON 数字且通过范围校验，否则整条 `config` 消息被忽略并保留上一份有效配置。
- 参数范围与校验（页面与固件 `validateSettings`/`validateUpdate` 对齐）：
  - `rest_deg`、`press_deg`：`0–180°`，步进 `0.5°`；且两者**至少相差 1.0°**（固件的额外约束，页面在发送前就提示，避免设备端 `angle_separation` 拒绝）；
  - `tap_hold_ms`：`50–2000` 的整数（ms）；
  - `long_hold_ms`：`4000–10000` 的整数（ms）。
- **长按参数的显示与发送条件**：
  - 显示条件保持不变：仅当 `state.force_off_enabled === true` **且**设备当前 `config` 含 `long_hold_ms` 时，才显示“长按保持时间”输入框；
  - 发送条件还要求 `state.calibrated === true`。**未校准设备的首次 `config/set` 只包含 `rest_deg`、`press_deg`、`tap_hold_ms`，绝不带 `long_hold_ms`**；此阶段长按字段即使因显示条件成立而出现，也保持只读（不可编辑、不发送）。未启用强制关机时该字段隐藏且不发送（固件会拒绝未启用时的该字段）。设备仍上报的 `long_hold_ms` 会显示在“设备当前配置”摘要中。
- 未校准设备的 `config` 保留消息可能为 `rev=0`；页面始终使用最新设备 `config.rev` 作为 `base_rev`（`0` 是合法值）。
- `config/set` 的 `base_rev` 取草稿开始编辑时的设备 `rev`；保存时若设备配置已先行变化，页面不会静默用旧版本覆盖（见下）。

---

## 安全行为与状态机

### 网页端初始校准（不改变 MQTT 主题与 payload）

“设备参数与校准”面板在**设备在线且本地没有未决操作**时可以编辑并发送 `config/set`，即使设备尚未校准或尚未就绪：

- 允许编辑/保存的条件：已连接并完成订阅、`state.online === true`、已收到 `config`、没有 active/unresolved pending、不在“等待设备同步配置”状态。离线（`state.online === false`）或断线时仍然禁止编辑与保存。
- 未校准（`state.calibrated === false`）时，参数区明显显示“初始校准”提示与“网页校准步骤”：先调静止角度与按压角度并保存（设备会启用舵机并转到静止位）；确认机械安全后再调按压角和点按保持时间、点按一次测试；不满意可继续调。
- 未校准或 `ready=false` 时，**“点按电源键”和“强制关机”按钮仍然禁用**；强制关机按钮的可见性仍只由 `state.force_off_enabled === true` 决定。
- 保存按钮文案：`state.calibrated === false` 时为 **“保存并完成初始校准”**，已校准为 **“保存并应用”**。修改静止角度的二次确认保留；未校准时确认框额外提醒“首次保存会启用舵机并转到新的静止位”。
- 首次保存（固件行为）：将 `rest_deg`/`press_deg` 写入 NVS、`calibrated=true`、启用舵机并转到新静止位；随后设备发布 `state.online=true, calibrated=true, ready=true` 和新的 `config`。页面按收到的 `state`/`config` 更新：显示已校准/就绪、隐藏初始校准提示、按钮文案变为“保存并应用”，并启用点按按钮。**只有收到设备状态并且没有 pending 后才会启用点按**；即使 `calibrated/ready` 事件先到、`done` 未到，仍保持锁定。
- 设备忙、冷却、日志故障、本地草稿等拒绝由固件返回 `rejected`（如 `busy`、`cooldown`、`storage_error`）；页面按既有 rejected 流程明确结束、显示原因并恢复参数草稿，不进入未决锁定，也不会自动重试。
- 未校准首次保存不带 `long_hold_ms`；校准完成且 `force_off_enabled === true`、config 含该字段后，后续保存才会包含 `long_hold_ms`。
- **机械安全由用户自行判断**：页面会明确提醒“点按会真实触发电脑电源键”，校准前应让舵机脱开电脑或使用假按钮/空位测试，并目视检查静止位是否碰键、活动范围是否顺畅；页面不检测机械是否安全，也不代替用户确认。

### 正常流程

1. 页面发布 `cmd` 或 `config/set` 前，先生成操作 `id` 与 `exp`，把 pending 记录（含负载）写入 `localStorage`，**然后**才发布；发布使用 QoS 1、`retain:false`。
2. 等待 Broker 的 QoS 1 PUBACK（“已发布”）；再等待设备 `accepted`；再等待终态 `done` / `rejected` / `unknown`。
3. 只要 pending 存在（包括发布中、等待接受、已接受等待结果），**动作按钮与参数编辑/保存全部禁用**。
4. 终态：
   - `done`：结束 pending，更新最近结果；参数保存成功后等待设备同步新 `config`；
   - `rejected`：明确结束 pending，显示设备原因（如 `设备忙（busy）`）；这是明确的失败，不进入“结果未知”锁定；被拒绝的参数保存会把提交的草稿恢复为可编辑草稿，便于修正后用**新 ID** 重试；
   - `unknown`：进入未决锁定（见下）。

### 结果未知（关键安全语义）

以下任一情况都会把 pending 转为 **unresolved**（引擎里立即停止连接、保留本地记录、锁定所有操作）：

- 发布失败（`publish` 回调报错）或等待 PUBACK 超时（8 s）；
- Broker 确认发布后，等待 `accepted` 超时（10 s）；
- 收到 `accepted` 后，等待终态超时（20 s）；
- 连接在操作进行中断开（网络中断、Broker 关闭、手动断开）；
- 收到该操作 `stage:"unknown"` 的事件；
- 页面在操作进行中被刷新/重新打开（重新载入时，任何保存的 pending 都恢复为 unresolved）；
- 本地 pending 记录损坏（页面会按未决锁定处理，而不是悄悄丢弃）。

进入未决锁定后：

- 页面显示固定文案 **“结果未知，请先检查电脑”**，并说明原因、操作类型、操作 ID 与目标设备；最近结果同步显示该文案。
- **不会自动重发**，不会换新 ID 自动重试；**不会自动重连**（`reconnectPeriod: 0`）。
- 页面会主动结束当前 MQTT 客户端连接。这样即使 MQTT.js 内部还有未确认的 QoS 1 发布，也不会因为重连而被自动 flush；手动“重新连接”总是新建客户端（新 clientId、`clean:true`），不携带旧队列。
- 未决记录写入 `localStorage`；刷新/关闭再打开后仍然要求确认。
- 只有用户点击“我已检查电脑，确认结束未决操作”并在确认对话框中再次确认后，才会清除 pending、解锁操作。确认本身不发送任何 MQTT 消息，不重发旧操作；之后的新操作使用新的 UUID。
- 重连后如果收到该未决操作的迟到事件（例如 `done`），页面会记录并展示，但**不会自动解除锁定**，仍需人工确认。
- 在未决期间仍可手动重新连接，仅用于查看 `state`/`config`；动作和改参保持禁用。
- 如果在等待结果时点击“断开连接”或“清除本机配置”，页面会先说明后果/要求确认；断开/清除会使该操作变为“结果未知”，未决记录保留。

### 超时值

| 阶段 | 默认值 |
| --- | --- |
| 连接超时 | 12 s（另受 MQTT.js `connectTimeout` 约束） |
| 订阅超时 | 10 s |
| 等待发布 PUBACK | 8 s |
| 等待 `accepted` | 10 s |
| 等待终态（`done`/`rejected`/`unknown`） | 20 s |

这些值定义在 `core.js` 的 `TIMEOUTS` 中；E2E 测试通过预注入 `window.RPB_TEST_TIMEOUTS` 缩短它们以加快测试（只影响等待时长，不改变任何锁定/不重发逻辑）。生产页面没有修改超时的界面或 URL 参数。

### 认证失败 / 连接失败

- 认证失败会映射为“认证失败：用户名或密码不正确/无权连接（请检查 Broker ACL）”等可读提示，显示在连接表单下方并写入日志；不会自动重试，也不会保存错误的 pending。
- 连接失败/断开不会影响本地未决记录；若当时没有 pending，仅显示断开错误并允许手动重连。

### 参数草稿与冲突

- 输入框修改只存在于内存草稿；**只有点击保存按钮**（已校准：“保存并应用”；未校准：“保存并完成初始校准”）才校验并发送 `config/set`。
- 校验失败（范围、步进、角度间距、整数、长按范围等）在对应字段下方和表单摘要中说明，不发送。
- 修改**静止角度**时，在真正发送前弹出确认对话框（显示旧值 → 新值）；取消不发送、草稿保留。确认时会重新检查状态、草稿冲突与 `base_rev`，若期间状态已变化则不发送。
- 未校准/未就绪时的编辑与保存同样受 `state.online`、pending 锁定、草稿冲突与 `base_rev` 约束；输入框可用不代表设备一定接受，若设备以 `busy`/`cooldown`/`storage_error` 等拒绝，页面明确结束并恢复草稿，可修正后用新 ID 重试。
- 收到新设备 `config` 时：
  - 没有未保存草稿：输入框更新为设备最新值；
  - 有未保存草稿且设备配置已变化（`rev` 或内容）：**输入框中的草稿原样保留**，显示冲突提示；此时保存被禁用，必须显式选择“载入设备最新配置”（放弃草稿，带确认）或“保留草稿并覆盖新配置”（带确认，之后以最新 `rev` 为 `base_rev`）；不会静默覆盖，也不会静默丢弃草稿。
- 参数保存成功后，页面通常会在 `accepted`/`done` 前后收到设备发布的新 `config`；收到后更新当前配置与输入框。如果 `done` 先到而新 `config` 尚未到，页面会显示“等待设备同步最新配置”并暂时禁止继续编辑，直到收到设备配置。
- `force_off` 按钮仅在 `state.force_off_enabled === true` 时显示（否则 `hidden`），并且点击后必须二次确认（确认框会显示预计长按秒数，若设备上报了 `long_hold_ms`）。取消、状态变化或设备不再启用时不会发送。

### 连接生命周期

- 每次手动连接都新建 MQTT 客户端：`clientId` 随机、`clean:true`、`protocolVersion:4`、`keepalive:30`、`reconnectPeriod:0`、`resubscribe:false`、`queueQoSZero:false`、`rejectUnauthorized:true`。
- 订阅 `state`、`config`、`event` 均为 QoS 1，并核对 SUBACK：被拒绝（128）或未确认的订阅会报错并断开，不允许操作。
- 页面不启用 MQTT.js 的自动重连；断线后由用户点击“重新连接/连接并订阅”。认证失败也不重试。
- “断开连接”在连接中显示为“取消连接”；操作进行中需确认；正常断开后保留本机连接信息，重新连接时读取表单/本机配置。

---

## 测试

环境：Node.js ≥ 22（本机使用 v24.22.3）、Chrome 或 Edge。测试不依赖 npm 包；浏览器驱动使用 Node 内置 `fetch`/`WebSocket` 与 CDP。

```powershell
# 在 panel/ 目录下
node --test tests/unit.test.mjs      # core.js 单元测试
node --test tests/static.test.mjs    # 静态源码/资源/许可证完整性检查
node tests/e2e.mjs                   # 浏览器 E2E（启动/关闭自带测试 Broker、静态服务器、无头浏览器）
node tests/e2e.mjs --keep-artifacts  # 额外保留截图到 tests/.tmp/artifacts（已 .gitignore）
node tests/screenshots.mjs           # 390×844 浅色/深色截图与布局自查（截图存 tests/.tmp，默认结束删除）
node tests/screenshots.mjs --keep    # 保留截图到 tests/.tmp/screenshots 供人工检查
# 浏览器不在默认位置时：
$env:RPB_BROWSER = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

### 已验证内容（本次交付环境）

- **单元测试**：`node --test tests/unit.test.mjs`，**29 通过 / 0 失败**（保留原有 28 项并新增 1 项）。覆盖主题构造、deviceId/URL/凭据校验、参数范围/步进/角度间距/整数校验、cmd 与 config payload 的字段/键顺序/`exp=now+30`/`base_rev`/可选 `long_hold_ms`、`includeLongHoldInPayload` 的“已校准才发送长按参数”规则（含 `base_rev=0` 的初始三字段 payload）、state/config/event 解析的失败关闭、pending 恢复（包括损坏记录）、最近结果与超时配置等。
- **静态检查**：`node --test tests/static.test.mjs`，**10 通过 / 0 失败**（原有 9 项保留并新增 1 项 iOS 风格重设计结构/样式/脚本检查）。校验：页面无内联脚本/样式/外部 URL；Broker 地址、用户名、密码、设备 ID 无硬编码默认值（非滑块输入框无默认 `value`）；无 `alert/confirm/prompt`、无 `innerHTML` 渲染；安全关键连接参数（`reconnectPeriod: 0`、QoS 1、`retain:false`、协议版本、证书校验等）存在；初始校准文案/提示元素、未校准可改参但动作仍要求 ready+calibrated、首次保存不带 `long_hold_ms` 等规则存在；三标签 `tablist/tab/tabpanel`、`aria-selected`/`aria-controls`、底部固定半透明导航、滑块范围/步进/无障碍标签、−/+ 微调按钮、测试入口、浅/深色变量与系统字体栈存在；`core.js` 与 DOM/存储解耦；vendor MQTT.js 大小/SHA-256/许可证；README/.gitignore 覆盖部署与临时产物；交付时 `tests/.tmp/` 为空、无 `package.json`/构建依赖、演示密码运行时随机生成。与单元测试合计 **39 通过 / 0 失败**。
- **浏览器 E2E**：`node tests/e2e.mjs`，**23 个步骤全部通过**（保留原有安全/校准流程并扩展到新 UI；Chrome 159 无头、390×844 移动视口、`ws://127.0.0.1` 本地测试 Broker）。覆盖：
  - 无外部脚本/样式/字体、CSP、初始禁用态、边界说明；初始无设置进入连接页、底部三标签 role/aria/高度、空状态“去连接”、`←/→/Home/End` 键盘切换；
  - 有保存设置但未连接时刷新进入控制页并显示“去连接”（无 pending 时）；首次连接已就绪设备自动进入控制页、未校准设备自动进入校准页；未校准设备控制页“开始校准”跳转；
  - 表单校验、认证失败提示且不自动重试、修正后连接并核对三个 QoS 1 订阅；
  - 点按：UUID v4、`exp`、QoS 1/不保留、pending 持久化、accepted 后仍锁定、done 后解锁且不重发；
  - rejected 明确结束、原因显示、新操作新 ID；
  - 强制关机：显示条件、二次确认、取消不发送、force_off 负载；
  - `unknown`：锁定、停止连接、不自动重连/重发、重连/迟到 `done` 不自动解锁、人工确认后恢复；
  - 草稿冲突：不静默覆盖、载入设备配置、保留草稿显式确认、丢弃草稿；
  - 全部参数校验错误提示且不发送；
  - 修改静止角度的二次确认、完整 `config/set` 负载、`accepted → 新 config → done` 流程；
  - `config/set` rejected 后恢复草稿、不进入未知锁定、不自动重试；
  - 发布阶段断线、等待 accepted 超时、等待最终结果超时：均进入“结果未知”，持久化，人工确认后重连不补发；
  - 刷新页面：恢复未决锁定、不自动连接/重发、重连与迟到 done 仍不自动解锁、确认后新操作使用新 UUID；
  - 设备状态门控：未就绪/未校准仍禁用动作但允许改参，离线禁用改参；`force_off` 按钮与长按字段的显示条件、未启用强制关机时 `config/set` 不带 `long_hold_ms`；
  - 等待中手动断开的确认流程与 `user_disconnect` 未知锁定；
  - 断开不删本机配置、不自动重连；清除配置需确认、清空表单并删除 localStorage 配置；
  - 全程：密码不出现在页面/HTML/日志/调试快照；ID 唯一；无外部请求；无未预期控制台 error/未捕获异常/alert/confirm/prompt；结束无残留 pending/settings。
  - **网页初始校准（新增）**：未校准设备（`online:true, ready:false, calibrated:false`、`config.rev=0`、`force_off_enabled:true` 且 config 含 `long_hold_ms`）显示“初始校准/网页校准步骤”与点按真实触发警告；在线可编辑/保存、离线仍禁止；点按与强制关机按钮禁用；长按字段显示条件不变但未校准时只读且首次 `config/set` 不含 `long_hold_ms`、`base_rev=0`；静止角度二次确认采用初始校准文案，取消不发送；`accepted → 新 config → state calibrated/ready → done` 后隐藏提示、按钮变为“保存并应用”、启用点按并可成功点按；随后调参按最新 `rev=1` 保存且包含 `long_hold_ms`（`rev=2`）；最后清除本机配置并复查密码/ID/外部请求/控制台/残留。
  - **新 UI 交互（更新）**：校准页滑块→数字、数字→滑块、角度 −/+ 0.5°、点按 −/+ 10 ms、长按 −/+ 100 ms、实时摘要/行程差与校验联动、丢弃草稿后复位；校准进度第 3 步在测试后标记完成；测试入口与主点按共用门控、pending 期间同时禁用且只发送既有 `tap`；控制页未连接/未校准/未就绪/离线空状态与 `开始校准`/`去连接` 跳转；force_off 条件显示/禁用。

E2E 使用 `tests/.tmp/` 存放临时浏览器 profile 与截图；该目录已被 `.gitignore` 忽略，测试正常结束时会删除（`--keep-artifacts` 时才保留截图）。测试结束应无遗留的浏览器/服务器进程；如果测试被强制中断，请手动结束对应 Chrome/Edge 与 Node 进程，并删除 `tests/.tmp/`。

### 视觉 / 布局自查

`node tests/screenshots.mjs` 使用无头 Chrome 390×844（2x DPR）在**浅色**与**深色**下各截取：连接页、未校准校准页、已就绪控制页（共 6 张必需视口截图 + 浅色整页截图，均只写入 `tests/.tmp/screenshots`，默认结束删除；`--keep` 保留供人工查看）。脚本同时断言：

- 每个状态下 `document.documentElement.scrollWidth <= window.innerWidth`（无横向溢出）；
- 底部导航固定在视口底部，3 个标签高度均 ≥ 44px（实测 56px），可见面板与选中标签一致；
- 浅色页面背景为 `rgb(242, 242, 247)`，深色页面背景为 `rgb(0, 0, 0)`；
- 三个 tab 的 `role`/`aria-controls` 与三个 panel 对应；三个滑块 `type=range` 及 min/max/step（0–180/0.5、50–2000/1）正确；主按钮、保存、测试、步进按钮、输入框与滑块高度 ≥ 44px。

本次交付已查看截图确认：390×844 下连接页分组表单、未校准校准页进度/向导/实时摘要与滑块、已就绪控制页状态胶囊/大主按钮/底部导航在浅色与深色下均无遮挡、无横向溢出，禁用态与主操作层级清晰。

### 验证范围与限制

- 所有自动化连接测试均通过**本机 `ws://` + 自带最小测试 Broker + 脚本模拟设备**完成；**未**在真实 WSS/TLS Broker（Mosquitto/EMQX/云 IoT 等）、真实固件或真实电脑电源键上验证。
- 网页端初始校准依赖配套固件接受“未校准、在线且空闲”的 `config/set`；若设备仍运行旧固件（拒绝未校准 `config/set`），页面会按 `rejected` 处理、恢复草稿，不会误标已校准。本仓库的自动化仅验证页面在模拟 `state/config/event` 下的行为，**未**在真实新固件/开发板上验证首次保存与舵机动作。
- 机械安全（静止位/按压位是否碰到真实电源键、活动范围是否顺畅、舵机动作是否可靠）页面无法检测；必须由用户按页面提示让舵机脱开电脑或使用假按钮测试并自行判断。页面只根据设备上报的 `calibrated`/`ready` 启用点按。
- 真实环境需要你自行确认：Broker 的 WSS/TLS 证书与 WebSocket path、操作员账号的 ACL、保留消息/LWT 配置、固件发布 `state`/`config`/`event` 的时机与字段、电脑对短按/长按电源键的实际反应。
- 视觉与布局自查只在无头 Chrome 159 的 390×844 视口中完成（浅/深色通过 `prefers-color-scheme` 模拟）；**未**在真实 iPhone/iPad Safari、触屏手势、刘海/安全区、浏览器缩放或桌面大屏上实测。系统字体栈在 Apple 设备上使用 SF Pro/PingFang，在 Windows 上回退到 Segoe UI/微软雅黑等，字形与行高会略有差异；`backdrop-filter` 与原生 range 滑块的外观也随浏览器不同。
- 界面参考 Apple/iOS 的人机界面风格，但这是独立实现，**不包含** Apple 商标、logo、SF 字体文件或受版权素材；未在 App Store 分发。标签页状态只保存在内存中，刷新后按上述落点规则重新决定；没有深色模式手动开关，完全跟随系统 `prefers-color-scheme`。
- 超时时间（8/10/20 s）基于协议与固件交互预期设定；若实际设备执行/上报显著更慢，可调整 `core.js` 的 `TIMEOUTS` 并重新测试，但任何超时仍会保守地进入“结果未知”。
- `exp` 使用浏览器本地时钟计算；电脑/浏览器时钟严重偏差时，设备可能以 `expired` / `time_invalid` 拒绝命令，页面不会自行校准时间。
- 强制关机的语义由固件/电脑决定（长按电源键可能触发硬关机或其它系统行为）；页面只负责发送并等待结果，不能保证电脑状态。
- 页面不支持多标签页互斥：**同一设备请只打开一个控制页标签**。`localStorage` 未做跨标签锁；另一个标签可能在当前标签未决期间单独发起操作（每个标签各自遵守自己的 pending 规则）。
- `state.online/ready` 来自设备保留消息与 LWT；若设备或 Broker 未正确更新，页面无法独立探测真实在线状态，只能以收到的消息为准并做保守禁用。
- `event` 非保留；若在未决锁定并重新连接后收到迟到事件，只记录不自动解除（见上）。
- 页面无离线缓存/Service Worker、无推送通知；关闭页面后仅保存在 `localStorage` 的未决记录会在下次打开时恢复。
- 浏览器对 `localStorage` 的可用性有限制（隐私模式/策略）；不可用时页面禁用发送操作。
- 密码按需求保存在本机 `localStorage`；XSS、恶意同源脚本或可访问该浏览器配置的人可能读取它。页面通过无外部脚本、严格 CSP、不使用 `innerHTML` 渲染设备数据等措施降低风险，但请使用受限操作员账号并注意终端安全。

---

## 与固件/协议的额外对齐说明

- 协议本身只规定了角度范围和 0.5° 步进；本页还校验**静止角度与按压角度至少相差 1.0°**，与仓库固件的 `validateSettings`/`validateUpdate` 一致，避免将必然被设备拒绝的参数发出去。
- 固件 `validateUpdate` 仅在 `forceOffEnabled` 为真时接受 `long_hold_ms`；本页据此在 `force_off_enabled` 为真且配置含该字段时显示它，并在 `state.calibrated === true` 时才将其纳入 `config/set`（未校准首次保存不含 `long_hold_ms`）。
- 网页初始校准/首次保存语义（未校准在线空闲可 `config/set`，首次成功后 `calibrated=true`、`ready=true`）由配套固件改动提供；本页只使用既有 `state`/`config` 字段与 `config/set`，不新增主题、动作或 payload 字段。
- 操作 ID 使用 `crypto.randomUUID()`（36 字符、v4），满足固件 `isValidCommandId` 的 16–40 字符、`[A-Za-z0-9_-]` 约束；`exp = now + 30` 在固件允许的 `now < exp ≤ now + 120` 范围内。
- 本页不实现固件的命令日志/去重逻辑；它通过“不自动重发 + 未决锁定 + 新操作新 ID”避免重复操作，设备端仍应保留其 journal/幂等保护作为第二道防线。
- `/event`、`/state`、`/config`、`/cmd`、`/config/set` 的确切主题与字段来自共享任务描述；若后续固件/文档变更主题或字段，需要同步更新 `core.js` 与本 README，并重新运行测试。

---

## 许可证与第三方

- 本页自身代码由项目交付；MQTT.js 5.18.1 以 MIT 许可证随项目分发，见 `vendor/mqtt.LICENSE.md` 与 `vendor/README.md`。
- 不使用任何 CDN、外部字体或外部脚本；`vendor/mqtt.min.js` 是唯一的第三方运行时文件，且不进行网络加载校验和更新。
