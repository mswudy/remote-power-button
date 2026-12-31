# MQTT 服务、ACL 与通信协议

## 服务要求

固件和浏览器都主动外连，所以家里无需端口映射。MQTT 服务可以是支持下列能力的托管服务或自建 Mosquitto：

- 设备侧 `mqtts://`（TLS，通常端口 8883）；浏览器侧 `wss://`（MQTT over WebSocket + TLS）。不要为这些账号开放明文 MQTT。
- MQTT 3.1.1，QoS 1，保留消息，遗嘱消息（LWT）。
- 用户名/密码认证，以及按主题的发布/订阅权限。
- 有由受信任根证书签发的服务器证书。设备固件会校验证书链和主机名，没有 `setInsecure` 回退。

## 账号与权限

为每个设备创建独立设备 ID（例如 `desk-power-01`，1–32 位字母、数字、`-`、`_`）和两套独立账号。设备账号只给设备自己发状态；操作员账号只允许发命令和改参。

| 账号 | 允许发布 | 允许订阅 |
|---|---|---|
| `desk-device` | `<prefix>/state`、`<prefix>/config`、`<prefix>/event` | `<prefix>/cmd`、`<prefix>/config/set` |
| `desk-operator` | `<prefix>/cmd`、`<prefix>/config/set` | `<prefix>/state`、`<prefix>/config`、`<prefix>/event` |

其中 `<prefix> = rpb/v1/<device-id>`。设备账号必须能发布 `state`，因为遗嘱消息也要向该主题发布；操作员账号绝不能发布 `state/config/event`。

Mosquitto ACL 示例（账号名、设备 ID 按实际替换）：

```text
user desk-device
topic read  rpb/v1/desk-power-01/cmd
topic read  rpb/v1/desk-power-01/config/set
topic write rpb/v1/desk-power-01/state
topic write rpb/v1/desk-power-01/config
topic write rpb/v1/desk-power-01/event

user desk-operator
topic write rpb/v1/desk-power-01/cmd
topic write rpb/v1/desk-power-01/config/set
topic read  rpb/v1/desk-power-01/state
topic read  rpb/v1/desk-power-01/config
topic read  rpb/v1/desk-power-01/event
```

配置 Broker 时至少做到：关闭匿名；设备监听和 WebSocket 监听都启用 TLS；使用相应的 CA 签发服务器证书；用 ACL 强制表中的主题权限；若服务商支持，限制单连接速率。强制每个主题只允许以上账号，避免操作员把自己的客户端 ID 当作设备再用。

命令主题 `cmd`、`config/set` 必须始终以非保留方式发布。控制页和固件从不 retain 命令，固件也会拒绝在订阅或重连时收到的 `retain=1` 副本。但按 MQTT 3.1.1，Broker 转发给**当前在线订阅者**的保留发布，其 RETAIN 位会被清为 0，设备无法单凭收到的报文识别发布端是否设置了保留。标准 Mosquitto ACL 通常不能按主题禁止 retain，因此这需要由操作端实现和谨慎的 Broker 策略保证；不要用保留消息给命令主题发送任何内容。

设备固件中使用 Broker 的**根 CA 证书**填写 `RPB_MQTT_CA_CERT`，不是服务器站点证书，也不要填私钥。浏览器控制页连接的是同一个 Broker 的 WSS 地址，根证书由浏览器系统信任链校验。若服务商采用 Let's Encrypt 等公开证书，设备端填相应根证书；自签名证书则必须给设备、浏览器分别配置好信任。

## 主题与载荷

| 主题 | 方向 | QoS / 保留 | 载荷 |
|---|---|---|---|
| `<prefix>/cmd` | 操作员→设备 | QoS 1，不保留 | 动作命令 |
| `<prefix>/config/set` | 操作员→设备 | QoS 1，不保留 | 参数更新 |
| `<prefix>/state` | 设备→操作员 | QoS 1，保留；遗嘱为离线 | 在线/就绪状态 |
| `<prefix>/config` | 设备→操作员 | QoS 1，保留 | 当前生效参数及版本 |
| `<prefix>/event` | 设备→操作员 | QoS 1，不保留 | 对某个命令 ID 的应答 |

动作命令：

```json
{"v":1,"id":"12345678-1234-4123-8123-123456789abc","action":"tap","exp":1800000030}
```

- `id` 为 16–40 位字母、数字、`-`、`_`，控制页使用 UUID v4。
- `action` 只能是 `tap`（可选 `force_off`，仅当固件编译开启强制关机）。
- `exp` 是 Unix 秒；设备要求 `now < exp <= now + 120`。控制页默认给 30 秒。

参数更新：

```json
{"v":1,"id":"12345678-1234-4123-8123-123456789abc","exp":1800000030,"base_rev":3,"rest_deg":35.0,"press_deg":55.0,"tap_hold_ms":200}
```

- `rest_deg`、`press_deg`：0–180°，0.5° 步进，两角度至少差 1°。
- `tap_hold_ms`：50–2000 ms。
- `long_hold_ms`：可选，4000–10000 ms；仅当固件启用强制长按关机时允许出现。面板开启该功能时会带上。
- `base_rev` 必须等于设备当前配置版本。过期页面的写入会被拒绝，页面需重新读取 `config`。成功后版本加一并重新发布 `config`。

状态：

```json
{"v":1,"online":true,"ready":true,"calibrated":true,"force_off_enabled":false,"fw":"0.1.1"}
```

离线/遗嘱载荷是 `{"v":1,"online":false,"ready":false}`。设备连上 TLS MQTT 后会先发布 `online:true, ready:false`，并请求订阅 `cmd` 和 `config/set`；只有**两次 SUBACK 都确认成功**后才会重新发布 `ready:true`。如果 Broker 拒绝其中任一个订阅，`ready` 保持 `false`，设备会隔一段时间重新订阅。`ready` 还要求已校准、无本地未保存草稿、动作与冷却完成、串口输出可用、Wi-Fi 和 SNTP 都就绪。控制页应只在 `ready:true` 时允许发送动作或改参。

配置状态：

```json
{"v":1,"rev":4,"rest_deg":35.0,"press_deg":55.0,"tap_hold_ms":200}
```

启用强制长按关机的固件还会包含 `long_hold_ms`。

应答事件：

```json
{"v":1,"id":"12345678-1234-4123-8123-123456789abc","stage":"rejected","reason":"busy"}
```

`stage`：`accepted`、`done`、`rejected`、`unknown`。`reason` 只在拒绝时出现，常见值有 `busy`、`cooldown`、`uncalibrated`、`not_ready`、`local_edit_pending`、`expired`、`time_invalid`、`stale_revision`、`unsupported_action`、`unsupported_field`、`invalid_settings`、`invalid_request`、`capacity`、`storage_error`、`retained`。

## 安全语义

- **先记 ID，再动作。** 新命令的 ID 和 `started` 状态先写入 NVS，成功后才可能驱动舵机；NVS 写失败返回拒绝且不动作。完成后写 `done`；动作中掉电的 `started` 在下次启动时变为 `unknown`，不会自动重放。
- **重试必须复用同一 ID 和同一份载荷。** 已知 ID 先于其他检查查日志，仍返回原结果或 `unknown`，不会再次移动；不要刷新 `exp`。在记录保留期内，即使用同一 ID 刷新了 `exp` 也只会得到旧结果。被忙、冷却、参数错误拒绝的 ID 也会记住，换新 ID 才是一次新的授权。
- **离线不排队。** 客户端固定、clean session，命令不保留，所以设备离线期间的命令不会被 Broker 排队后迟到执行。设备拒绝收到的带 retained 标记的命令，但操作端和 Broker 仍必须遵守上面的非保留发布要求。
- **参数会即时改变后续动作。** 修改静止角会让舵机立刻转到新静止位；按压角和时长在下次点按生效。忙、冷却或串口有未保存草稿时拒绝改参。保存后的参数掉电保留。
- **按键动作不是状态查询。** `done` 只表示机械动作完成，不代表电脑已开机或已关机。控制页在断线、超时、`unknown` 时不会自动重试，必须人工确认。

去重日志最多保存 24 条记录。每条记录除了在命令 `exp` 之前保留，还会从最后一次状态更新起至少保留 **300 秒**作为墓碑，不依赖新的 `exp`。因此 30 秒命令过期后，用同一 ID 刷新 `exp` 的重发在 300 秒墓碑期内仍只返回旧结果。满了以后先清已经超过 `exp` 且超过墓碑期的记录，仍满则新命令以 `capacity` 拒绝，不会挤掉仍可能重放的旧 ID。控制页本身不会重用已结束的 ID，正常操作不受这个容量影响。

**保留期是有限的。** 墓碑过期后，同一 ID 即使刷新 `exp` 也会被当作全新命令；客户端必须始终生成新的 UUID，重试只能使用仍在等待的同一 ID 和原载荷。日志损坏时设备拒绝远程命令，需通过 USB 串口 `journal clear` 维护后恢复；执行维护会丢掉全部去重历史。

设备时钟必须先通过 SNTP 校准；如果 SNTP 被网络阻断，设备不会进入 `ready`。固件在**同一次启动期间**把见过的最晚时间作为时间下限，SNTP 回拨不会让已过期的旧命令重新有效；这个下限不跨重启保存，明确执行串口 `journal clear` 时也会重置为当前时间。控制页所在手机也必须使用自动时间：控制页用手机时钟生成 `exp`，手机时间偏差过大会导致命令被 `expired` 或 `time_invalid` 拒绝。不要在不可信的 NTP/网络环境使用远程控制。

固件运行时由独立的 MQTT 工作队列/任务执行 `enqueue` 和订阅请求；主循环只写 FreeRTOS 本地队列。即使 TCP 已半开、MQTT 任务在等待网络超时，正在按压的舵机仍按本地状态机按时回位。
