# Viniper 桌面运行资源

`desktop/main.js` 启动 Electron 窗口和本地 Python 宿主。`server.py` 提供桌面 HTTP 接口，`harness_application_port.py` 连接 Viniper Harness。桌面只运行 Viniper Agent。Claude Code 使用独立终端，已有的 CLI 会话继续保留原归属。

界面资源在 `static/`。Windows Stable、Preview 和 macOS 沿用各自的安装与数据目录约定，配置标识见 [profiles.json](profiles.json)。打包时从 `desktop/package.json` 选取所需资源，版本及修订分别记录在 [VERSION](VERSION) 和 [RELEASE_REVISION](RELEASE_REVISION)。
