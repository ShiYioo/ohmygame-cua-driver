# Cua Driver — Non-Intrusive Background Agent Plugin for OhMyGame

将 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 封装为遵守 [OhMyGame 插件契约](https://github.com/WhiteTowerAI/ohmygame/blob/main/docs/plugins.md) 的本地插件，核心目标是：**让 AI 在后台完成「发现 → 观察 → 操作 → 批量执行 → 校验」的完整自主闭环，同时绝不打扰用户的前台操作**（不抢焦点、不动你的真实鼠标、不改写剪贴板、不弹窗）。

## 设计取舍：为什么是这组能力？

### 必须保留的自主闭环能力（Agent 可见的 14 个工具）

| 阶段 | CLI 命令 | 对应 Cua Driver MCP 工具 | 为什么必不可少 |
| --- | --- | --- | --- |
| 检查与发现 | `omg cua-driver status` | CLI `--version` / `status` | 检查驱动与守护进程状态，确认后台护栏生效 |
| 检查与发现 | `omg cua-driver windows` | `list_windows` | 零打扰获取精确目标 `{ pid, window_id }`，无需先切窗口 |
| 后台观察 | `omg cua-driver observe` | `get_window_state` | 不拉起窗口即可获取后台截图（项目内自动 `host.save`）与紧凑无障碍树 `element_token`，支持 `query` 与 `since: "latest"` 增量 diff |
| 后台观察 | `omg cua-driver zoom` | `zoom` | 对窗口截图局部高清放大，配合 `click --from-zoom` 精准点中小按钮/游戏 HUD |
| 后台鼠标 | `omg cua-driver click` | `click` | 强制 `delivery_mode="background"`，支持 `element_token` 或窗口内 `(x, y)`，同时驱动悬浮 Agent 光标 |
| 后台鼠标 | `omg cua-driver drag` | `drag` | 强制后台拖拽（滑块、画布、拖拽交互），不动真实鼠标 |
| 后台鼠标 | `omg cua-driver scroll` | `scroll` | 强制后台滚轮滚动，不抢焦点 |
| 后台键盘/写值 | `omg cua-driver type` | `type_text` | 强制后台输入文本，不抢键盘焦点 |
| 后台键盘/写值 | `omg cua-driver set-value` | `set_value` | 通过 AX/UIA 原子写入控件值，是后台输入最稳定且零键事件泄漏的路径 |
| 后台键盘/写值 | `omg cua-driver key` | `press_key` | 强制后台按键（回车、ESC、空格、方向键、WASD 等） |
| 后台键盘/写值 | `omg cua-driver hotkey` | `hotkey` | 强制后台组合键，并拦截 `cmd+tab`、`cmd+space`、`cmd+l`、`cmd+q`、`cmd+1..9` 等会抢焦点/切标签的快捷键 |
| 高效闭环 | `omg cua-driver batch` | `run_steps` | 一次调用执行多步后台操作并附带一次增量观察，强制 `delivery_mode="background"` 且 `foreground_fallback=false`，逐条校验步骤 |
| 高效闭环 | `omg cua-driver verify` | `verify_state` | 确定性等待并校验 UI 后置条件，避免死循环反复截图轮询 |
| 会话管理 | `omg cua-driver session start/end` | `start_session` / `end_session` | 保持跨调用的快照 token、diff 与悬浮 Agent 光标，任务结束后自动清理光标 |

### 仅面向人类面板的配置项（`agents: false`，不占用 Agent 上下文）
- `cursor_state`、`cursor_configure`：用于 OhMyGame 右侧「后台 Agent」面板切换悬浮光标开关、轨迹风格、主题和会话标签；不暴露给 LLM，避免 Agent 浪费回合折腾光标装饰。

### 刻意移除/禁止的高打扰或非必要能力
- **前台投递与整屏接管**（`delivery_mode="foreground"`、`foreground_fallback=true`、`get_desktop_state`、`scope="desktop"`、`bring_to_front`）：会抢焦点、移动真实鼠标或暴露用户整屏隐私，在插件边界硬拦截。
- **独立 `move_cursor`**：`click`/`drag`/`scroll` 本身就会平滑驱动悬浮 Agent 光标，省去独立 move 反而避免 LLM 产生无意义的「先 move 再 click」。
- **启动/移动窗口与菜单栏激活**（`launch_app`、`set_window_frame`、`invoke_menu`）：会弹窗、挪动用户窗口或触发系统自动化授权弹窗。
- **剪贴板读写**（`clipboard_read` / `clipboard_write`）：避免覆盖或窥探用户正在使用的剪贴板内容。
- **任意脚本与浏览器配置接管**（`run_script`、`browser_*`、`recording`、`history_*`、`parse_visual_regions`）：`batch` 已在严格护栏下覆盖多步执行；OhMyGame 自身已内置网页试玩能力。

## 开箱即用（无需手动安装 Cua Driver）

安装本插件后**无需任何命令行前置操作**：
- 在 OhMyGame 右侧 **后台 Agent** 面板点 **「一键准备 Cua Driver」**，或直接让对话 Agent 调用任意命令（首次使用时自动触发）。
- 插件会通过 OhMyGame 的网络代理自动下载对应平台（macOS arm64/x64、Linux x64/arm64、Windows x64/arm64）的官方 Cua Driver `0.76.7` 运行时到插件私有目录，严格校验 SHA-256 哈希，并在 macOS 上自动托管后台守护进程（不污染 `/Applications` 或系统 `PATH`）。
- 如果你本机此前已自行安装过 `cua-driver`，插件会自动直接复用，不会重复下载。
- macOS 首次使用时按系统弹窗授予辅助功能（Accessibility）和录屏（Screen Recording）权限即可。

## 在 OhMyGame 中安装

- **在线安装**：在 OhMyGame 的 **Plugins › Add plugin** 输入 `ShiYioo/ohmygame-cua-driver`（官方市场索引收录后也可直接在 **Discover** 搜索安装）。
- **本地开发链接**：
  ```bash
  omg plugin check .
  omg plugin dev . --yes
  ```

## 运行本地测试

```bash
node --test test/cua-driver.test.mjs
```
