<p align="center">
  <img src="assets/app-icon.png" width="88" alt="" />
</p>

<h1 align="center">Computer Use</h1>

<p align="center">
  <strong>让你正在用的 AI 助手帮你操作电脑</strong><br />
  让它查看你授权的应用窗口，帮你点按钮、填表格。默认在后台操作。
</p>

<p align="center">
  <strong><a href="https://github.com/starroyhq/computer-use/releases/latest">下载最新版</a></strong> ·
  <a href="README.en.md">English</a>
</p>

## 三步上手

1. **下载并打开 Computer Use。** 在下载页的 **Assets** 里，Apple 芯片 Mac（macOS 14+）选 `macos-arm64.dmg` 结尾的文件，将 App 拖到「应用程序」。Windows 选 `setup.exe` 结尾的安装包，Intel 或 AMD 电脑选 x64，Windows on ARM 选 ARM64。从 v1.2.0 起，Windows 安装器和卸载器使用 Certum 签名。安装仍可能出现[系统提示](docs/WINDOWS.md#安装与卸载)。
2. **连接你正在用的 AI 助手。** macOS 首次需要授予辅助功能和屏幕录制权限。在 App 的「接入」页点击「复制安装提示词」，粘贴给你的 AI 助手，由它安装接入所需的 Skill。首次在 App 里确认范围。默认授权包括当前和未来的桌面应用与窗口，同一个助手换对话也能继续用。若初次只授权了指定应用，任务需要扩大范围时会弹出确认。
3. **先试一次只读操作。** 打开记事本或 Mac 上的「文本编辑」，写一行测试文字，然后对 AI 助手说：「请用 Computer Use 读取我刚打开的测试窗口，告诉我里面写了什么。」

<p align="center">
  <img src="docs/assets/window-reading-demo.webp" width="800" alt="AI 助手读取已授权的测试窗口并回答窗口里的内容" /><br />
  <sub>只读任务演示 · 真实测试窗口与示例回复</sub>
</p>

你可以在 App 里随时暂停、撤销授权或紧急停止。

安装包已带齐运行组件。接入流程已在 Codex 上测试过。

## 更多帮助

[使用与排错](docs/USAGE.md) · [高级接入（Skill、MCP、CLI）](docs/USAGE.md#app--skill-双向接入--bidirectional-onboarding) · [npm / pnpm](docs/NPM.md) · [开发与构建](scripts/README.md) · [平台验证](docs/validation-results.md)

项目采用 [MIT 许可](LICENSE)，桌面能力基于 [Cua Driver](https://github.com/trycua/cua)。[第三方许可](THIRD_PARTY_NOTICES.md)
