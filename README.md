# 远程物理点按电源键

用 ESP32-C3 SuperMini 驱动 180° 舵机，物理点按电脑电源键；配合 MQTT over TLS 和浏览器控制页，实现远程“按一下电源键”。

当前版本 `0.1.1`。项目默认只提供一次短按，**不是电脑状态开关**：页面不会检测，也不保证电脑当前是开机还是关机。

> **安全边界**
> - 每次点按都会真实驱动舵机。第一次测试请先脱开摇臂，或对准假按钮/安全位置。
> - 目标电脑通常需要把电源按钮行为设为“关机”。一次短按不保证在睡眠、休眠或强制关机场景下效果相同。
> - 远程部署必须使用 HTTPS/WSS 和独立账号。不要把 Broker、后端或设备端口直接暴露在公网；按需通过反向代理或 VPN 访问。

## 功能

- 静止角度、按压角度和点按保持时间可在控制页调整并掉电保存，支持网页首次校准和 USB 串口校准。
- 每条命令带唯一 UUID；设备在 NVS 中记录并去重，命令过期、设备忙、冷却中、未校准、未就绪或保留消息都不会触发动作。
- 动作期间即使网络断开，也会把舵机送回静止位；状态、事件、应答与按压执行解耦。
- 控制页不会自动重发“结果未知”的命令；出现断线、超时或设备 `unknown` 时会进入未决状态，必须人工确认后才能继续。
- 支持可选的“长按强制关机”（默认关闭，需固件编译时开启）。

## 两种控制方式

| 方式 | 工作方式 | 适合 |
|---|---|---|
| [panel](panel/README.md) | 纯静态页面，浏览器通过 MQTT over WebSocket（生产用 WSS）直连 Broker；在页面中填写 Broker 地址、操作员账号、密码和设备 ID | 想用静态托管、无需自建后端 |
| [quick](quick/README.md) | 自托管 Python 后端持有 MQTT 凭据；浏览器只访问同源 HTTP API，用每台设备独立的令牌/Cookie 登录 | 想隐藏 MQTT 凭据、用手机一键操作 |

`panel` 把操作员凭据保存在浏览器 `localStorage` 中；`quick` 把凭据留在服务端配置里。请根据部署环境选择，并阅读各自 README 的安全说明。

## 目录

```text
remote-power-button/
├── firmware/   PlatformIO 固件、可移植协议/设置核心、本机单元测试
├── panel/      手机优先的静态控制页（无需构建或后端）
├── quick/      自托管一键控制/调试后端与页面
├── docs/       接线、Broker/ACL、烧录校准与验收说明
└── .github/    CI 工作流
```

## 开始使用

### 1. 固件

需要 PlatformIO 和 ESP32-C3 工具链；只编译、跑逻辑测试时不需要连接开发板。

```bash
cd firmware
pio test -e native
pio run -e esp32c3
```

缺少 `include/secrets.h` 时固件仍可编译，网络功能处于禁用状态，串口校准可用。连接设备前：

```bash
cp include/secrets.example.h include/secrets.h
# 编辑 secrets.h，填入 Wi-Fi、MQTT Broker、设备账号和 CA 证书
```

`secrets.h` 已被 Git 忽略。不要提交或分享它。烧录和校准步骤见 [烧录、网页/串口校准、部署与验收](docs/commissioning.md)。

### 2. 静态控制页 panel

需要 Node.js ≥ 22，仅用于本地测试与演示；生产静态页本身不需要 Node.js。

```bash
cd panel
node --test tests/unit.test.mjs tests/static.test.mjs
node tests/demo.mjs
```

`tests/demo.mjs` 会启动本地静态页、模拟 Broker 和模拟设备，并打印连接参数，不会操作真实电脑。页面可直接部署到任意 HTTPS 静态托管；首次使用前按 [panel/README.md](panel/README.md) 的说明配置。

### 3. 自托管控制页 quick

需要 Python ≥ 3.10 和一个支持 TLS/设备认证的 MQTT Broker。

```bash
python3 -m venv .venv
# Linux/macOS:
source .venv/bin/activate
# Windows PowerShell: .\.venv\Scripts\Activate.ps1

pip install -r quick/requirements.txt
python -m unittest discover -s quick/tests -v
```

复制 `quick/config.example.json` 为 `/etc/rpb-quick/config.json`（或通过 `--config` 指定路径），填写 Broker、设备信息和 `device_tokens`，再把服务放在 HTTPS 反向代理之后。完整配置、令牌绑定、撤销和 API 说明见 [quick/README.md](quick/README.md)。

## 安全提示

- 不要提交 `firmware/include/secrets.h`、`quick/config.json`、真实 CA/私钥、设备令牌或包含这些内容的截图/日志。仓库的 `.gitignore` 已覆盖常见位置，但它不是万无一失的保护。
- `quick` 的绑定链接和 Cookie 是 bearer 凭证；拿到链接的人可以访问控制页。请通过可信渠道发送绑定链接，丢失设备时移除对应 `device_tokens` 条目并重启服务。
- `panel` 会把填写的操作员密码保存在当前浏览器的 `localStorage`。共用设备上请使用完“清除本机配置”，并始终使用权限受限的操作员账号。
- 不要把 MQTT 的 `8883`、WebSocket、`quick` 的 `8090` 或设备管理端口直接映射到公网；由 TLS 反向代理或私有网络负责入口。
- 发现安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue 中贴出真实令牌、地址或日志。

## 文档

- [接线与机械安装](docs/wiring.md)
- [MQTT 服务、ACL 与通信协议](docs/broker.md)
- [烧录、网页/串口校准、部署与验收](docs/commissioning.md)
- [静态控制页 panel](panel/README.md)
- [自托管一键控制与调试页 quick](quick/README.md)
- [安全策略](SECURITY.md)
- [参与贡献](CONTRIBUTING.md)

## 许可证

本项目代码以 MIT 许可证开源，见 [LICENSE](LICENSE)。`panel/vendor/` 中的 MQTT.js 使用其自身的 MIT 许可证，详见 [vendor/README.md](panel/vendor/README.md) 与 [vendor/mqtt.LICENSE.md](panel/vendor/mqtt.LICENSE.md)。
