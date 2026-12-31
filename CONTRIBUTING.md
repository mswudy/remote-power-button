# 参与贡献

欢迎提交 Issue 和 Pull Request。

## 开发流程

1. Fork 仓库并从 `main` 创建分支。
2. 保持改动聚焦，一个 PR 解决一个问题；涉及界面或协议变化时同步更新相关 README。
3. 不要提交任何真实凭据、令牌、私钥、证书、个人域名、公网 IP、局域网拓扑或设备日志。
4. 在本地运行受影响的测试：

```bash
# 固件逻辑与 ESP32-C3 编译
cd firmware
pio test -e native
pio run -e esp32c3

# 静态控制页
cd ../panel
node --test tests/unit.test.mjs tests/static.test.mjs

# 自托管后端
cd ..
python -m unittest discover -s quick/tests -v
```

5. 提交 PR 时说明改动动机、测试结果，以及是否需要真实硬件验证。

## 安全相关改动

涉及认证、Cookie、命令重放保护、舵机动作门控或密钥处理的改动，请在 PR 中明确说明攻击面变化和对应测试。发现漏洞时请按 [SECURITY.md](SECURITY.md) 私下报告，不要先开公开 Issue。

## 提交信息

使用清晰、简洁的说明即可，例如 `fix: reject duplicate pending tap` 或 `docs: 补充 quick 令牌撤销步骤`。
