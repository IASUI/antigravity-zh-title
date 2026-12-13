# Antigravity 侧边栏中文标题守护 (`antigravity-zh-title`)

基于 Google Antigravity 官方 **Sidecar（后台守护脚本）** 机制实现，在后台静默监听新增或变更的会话标题，将纯英文侧边栏标题自动翻译为中文并通过官方 `ConversationService/UpdateConversation` 接口写回。

## 特点

- **零 AI 额度消耗**：纯 Node.js 后台脚本运行，不唤醒对话模型、不发送对话上下文。
- **对话界面零痕迹**：不会在聊天窗口产生任何多余消息或工具调用记录。
- **100% 独立、合规**：完全脱离第三方插件，仅使用 Antigravity 官方 Sidecars 与 `ConversationService` 接口，不修改客户端本体或内部数据库。
- **代码标识符保护**：自动保护文件名（如 `MapProtoSys.cs`）、下划线变量、帕斯卡/驼峰类名（如 `MailParamFormatter`、`ArmTypeCfgRow`），防止机翻破坏代码名词。
- **免 API Key 双线路翻译**：主线路 Google 公共翻译接口 + 备用线路 Bing 网页翻译，自动适配环境变量及 Windows 系统代理，零配置开箱即用。
- **跨平台**：支持 Windows（自动复用 Antigravity 内置 Node 运行时，无需额外安装 Node.js）、macOS、Linux（需 **Node.js 18+**）。

---

## 一键安装

### Windows (PowerShell)

```powershell
irm https://github.com/IASUI/antigravity-zh-title/releases/latest/download/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://github.com/IASUI/antigravity-zh-title/releases/latest/download/install.sh | bash
```

> 安装完成后，**重启一次 Antigravity 客户端**即可生效；首次启动会自动扫描当前活跃会话中的英文标题并转为中文，之后监听新会话实时生效。

---

## 一键卸载

### Windows (PowerShell)

```powershell
$env:AGY_ZH_UNINSTALL="1"; irm https://github.com/IASUI/antigravity-zh-title/releases/latest/download/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://github.com/IASUI/antigravity-zh-title/releases/latest/download/install.sh | bash -s -- --uninstall
```

---

## 离线 / 手动安装

1. 前往 [Releases 页面](https://github.com/IASUI/antigravity-zh-title/releases/latest) 下载 `antigravity-zh-title-*.zip` 并解压。
2. 直接运行目录内的安装脚本：
   - Windows：`powershell -ExecutionPolicy Bypass -File .\install.ps1`
   - macOS / Linux：`bash ./install.sh`
3. 安装脚本会自动优先读取本地同目录文件，无需再次联网下载，并安全合并写入 `~/.gemini/config/config.json`（保留你原有的所有配置与插件）。

---

## 验证是否生效与随时停用

- **查看运行日志**：重启 Antigravity 后，检查 `~/.gemini/antigravity/sidecar_data/auto-zh-title/logs/` 目录下的最新日志，出现 `initial scan complete` 即表示守护服务已正常启动并连通接口。
- **临时停用**：打开 `~/.gemini/config/config.json`，将 `sidecars["auto-zh-title"].enabled` 改为 `false` 即可随时关闭。
