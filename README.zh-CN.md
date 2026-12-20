# Sidelane

**让 AI Agent 使用你真实的、已登录的浏览器：在它自己的窗口里操作，不抢你的鼠标和键盘。**

[English](README.md) · [设计说明](docs/design.zh-CN.md)

Computer-use 类 Agent 通常只能在两种不理想的方案里选一种：

| 方案 | 你的焦点 | 你的登录态 |
| --- | --- | --- |
| 直接操作真实桌面（`SendInput`、`xdotool` …） | ❌ 被抢：光标乱跳，按键打进错误的窗口 | ✅ |
| 在独立虚拟机或云浏览器里跑 | ✅ | ❌ 等于新设备：要重新登录、过二次验证、触发风控、互相踢下线 |

Sidelane 在合适的那一层把问题拆开：**隔离"视图和输入"，共享"客户端和凭据"。**

- Agent 有一个**属于自己、不抢焦点的浏览器窗口**（标签组 "Sidelane"）。这个窗口就在**你自己的浏览器配置**里，所以 Cookie 和会话都是同一份，网站也不会看到新设备。
- 点击和输入通过 DevTools 协议直接注入页面渲染进程，**系统光标不动，键盘焦点不变**。你可以继续用别的应用，或者在别的标签页里干活。
- 凭据不会被复制到任何地方。复制出来的会话本来就会失效，原因包括应用绑定加密、设备绑定会话、Refresh Token 轮换、单会话互踢；复制本身也是安全隐患。

## 多个 Agent 同时使用

每个 Agent 会话的 MCP 服务，都连到同一个共享的 **Sidelane 服务**。

- 这个服务每个用户、每块桌面只有一个。第一次使用时启动，并脱离 Agent 所在的终端；最后一个会话离开 1 分钟后，它自行退出。
- 浏览器扩展的连接和桌面辅助程序都归它管，所以多个 Agent 可以同时用浏览器和桌面。

具体规则：

- **每个 Agent 会话有自己的 Agent 窗口**，标签组名如「Sidelane · Claude Code」「Sidelane · Codex」。
  - 它们各有独立的控制域、接管开关、确认请求和接管请求。
  - 服务会在每个请求上标明是哪个会话发的。Agent 看不到也碰不到别的 Agent 的标签页，就算指名道姓也不行。
- **同一个网站，同一个登录状态。**
  - 所有 Agent 用的都是你自己的浏览器配置，两个 Agent 在同一网站上就会共用登录状态、购物车和令牌。
  - 如果另一个 Agent 最近 15 秒内在同一个网站上操作过，这个 Agent 会收到提醒。
  - 这只是提醒，不会暂停：两个 Agent 如果互相等待，会卡死。
- **会话结束时**（退出、崩溃或被强制结束），它的窗口立刻不再受控：
  - 断开调试器，撤回还没回答的询问；
  - 窗口里只有空白页就直接关掉；否则留给你，标签组标成「已结束」。
- **桌面窗口**：同一时间只租给一个会话（见「桌面应用」）。

## 控制域与一键接管

每个 Agent 会话的**控制域**由两部分组成：

- Agent 窗口本身；
- 从 Agent 窗口里打开的所有标签页和弹窗，比如 `target=_blank` 链接、`window.open` 打开的 OAuth 授权或支付弹窗。判断依据是来源标签页加时间窗口；`noopener` 类型的弹窗没有来源标签页，只按时间判断。

这些都会**自动纳入 Agent 管控**。此外还有三条规则：

- 如果浏览器把 Agent 打开的标签页放进了**你的**窗口，Sidelane 会把它挪回 Agent 窗口，并把你那个窗口切回你原来所在的标签页。
- 不是 Agent 打开、却出现在 Agent 窗口里的标签页，会被送回你的窗口。比如你在别的应用里点了个链接，浏览器把它塞进了「最近使用的窗口」，而那恰好是 Agent 窗口。你手动拖进 Agent 窗口的标签页也一样会被送回。
- Agent 页面要打开系统的「选择文件」对话框时，会被拦截，不会在你面前弹出系统对话框。Agent 会收到通知，可以请你来接管。

新开的标签页归哪个 Agent：

- 有来源标签页的，归来源标签页所属的 Agent，前提是这个 Agent 在 5 秒内操作过；
- 没有来源的弹窗，只有在 2 秒内恰好只有一个 Agent 操作过时，才归它；否则谁都不归，绝不瞎猜；
- Agent A 打开的标签页如果落进了 Agent B 的窗口，会被挪到 A 的窗口。

每个 Agent 的**整个控制域**在两种状态之间切换：

| | Agent 控制 | 你控制 |
| --- | --- | --- |
| Agent 的操作 | 允许 | 全部阻止，Agent 等待（`browser_wait_for_control`） |
| 控制域的窗口 | 留在后台 | 全部切到前台 |
| 选择文件对话框 | 拦截 | 正常弹出 |
| 标签组 / 扩展角标 | 紫色「Sidelane」/ ON | 橙色「Sidelane · 你在操作」/ YOU |

切换方式有三种：

- 点工具栏弹窗里的**接管 / 交还给 Agent**。弹窗里每个 Agent 会话占一行，交还时可以给对应的 Agent 留言；
- 按快捷键 **Alt+Shift+S**，可在 `chrome://extensions/shortcuts` 里设为全局快捷键。它切换你当前所在的 Agent 窗口；不在任何 Agent 窗口里时，切换最近操作过的那个 Agent；
- Agent 调用 `browser_request_handoff` 时会弹出通知，点通知上的「接管」按钮。适用于验证码、上传文件这类情况。

交还之后，Agent 会收到你的留言，以及这段时间里发生的变化：开了或关了哪些标签页、哪些网址变了。

**不在控制域内的东西：**

- 网页拉起的本地 App（`weixin://`、`alipays://`、`mailto:` 等）；
- 用系统打开的下载文件；
- 通过系统中间方激活的服务。

这些都跨出了浏览器的进程边界。新进程是由中间方（explorer、dbus-daemon、Android 的 system_server）代为启动的，不是网页的子进程，任何操作系统都不允许浏览器扩展跟踪到它们。好在 Chrome 会先弹出自己的「打开应用？」提示，这个提示 Agent 点不了，所以这类启动一定要经过你。不要对 Agent 会使用的网站勾选「始终允许」。

另外，同源网页会通过 BroadcastChannel、storage 事件等方式在标签页之间互相通信，这是共享同一个会话的必然结果。处理这一点靠的是「冲突时暂停」，而不是把你的标签页也纳入控制域。

## 从 Windows 操作 Linux，在本机确认（可选）

两端更新 Sidelane，Windows 同时更新 `sidelane-windows`。先用 Windows OpenSSH 核实 Linux 主机密钥，确认 SSH 别名支持免交互登录。在 Windows **新增一个独立的 stdio MCP 服务**，例如：

```json
{ "command": "sidelane", "args": ["remote", "my-linux", "/opt/sidelane/dist/cli.js"] }
```

最后一项是 Linux 上的绝对路径（不含空格）；若远端 PATH 已有 `sidelane` 可省略。从源码运行则把 command 改成 `node`，在 args 最前面加 Windows 端 dist/cli.js 的绝对路径。它把**整套 MCP 工具**连接到该 Linux 账户，包括浏览器工具；只有桌面应用的授权提示改在 Windows 显示。仅用于你信任的两台电脑和账户，不是对拥有同账户 Shell 权限的程序的安全隔离。

- SSH 使用已验证的主机密钥，不开监听端口。只传 MCP 数据和授权请求/答复，不传桌面视频。普通启动的会话仍在原桌面确认。
- Windows 右下角显示本机选择的 SSH 目标、程序路径、窗口及 Agent 声明的用途。**允许适用于这次会话中该程序的所有窗口**，不限制在某个聊天或操作；关闭该 MCP 会话即失效。不会记住远程授权，也不会沿用 Linux 的永久允许或免询问设置；永久拒绝仍然生效。
- 提示缺失、拒绝、超时（默认 120 秒）或连接中断都不放行，不回退到 Linux 通知。客户端工具超时建议大于提示时限。授权不会解除前台冲突、输入保护或提交限制。

### SSH 后台输入前的空闲切窗（可选，默认关闭）

Windows 的 Pi 可在 `~/.pi/agent/mcp.json` 的 `mcpServers` 中保留本机 `sidelane`，另加 `sidelane_wsz05` 等独立名字，值用上面的配置，再加 `"timeout": 180`（秒）。重载后按服务名选电脑。保存的是连接方式，不是授权。

Linux 端把 `"remoteIdleSwitch": ["/opt/QQ/qq"]` **合并**进 `~/.sidelane/config.json` 的 `desktop`，使用完整可执行文件路径，清空列表并重启会话即可关闭。需要 KDE Plasma 6 / Wayland、PyGObject、支持 ext-idle-notify v2 的 pywayland、已通过下文 Xwayland 启动器运行的应用，以及已有的唯一可用 Konsole。先确认终端内容适合出现在远端屏幕上。

1. 只有确需后台输入时才在**新绑定**的 `desktop_bind` 里加 `prepareBackground: true`。普通绑定、只读快照和执行中的操作都不切窗。仍需本人授权。
2. 若目标正处于前台，确认连续空闲 10 秒、未锁屏、窗口身份未变后才尝试在同桌面同显示器切到 Konsole。**这一步会改变远端前台**，不创建终端、不输入命令、不切回。检测失败就停止，不要模拟键鼠绕过。
3. 重新 `desktop_snapshot`，核对会话和内容，只选标有 `[internally focused]` 的目标编辑器，不选嵌套占位符。该标记不代表草稿为空，写入时仍会重新核验。输入后检查读回；不自动发送。

隔离验证：构建后运行 `bash native/linux/lab/idle_lab.sh`，使用私有 D-Bus、虚拟 KWin、临时 Chromium 和 Konsole。

## 桌面应用（实验性）

`desktop_*` 工具在后台操作**一个绑定的原生窗口**：读取界面、点击元素、填写文字。默认使用**辅助功能接口**。下文可选的 Linux 输入方式只向指定窗口发事件。两种方式都不使用全局键盘队列、不移动鼠标、不碰剪贴板。核心代码与平台无关（`src/native/protocol.ts`），各操作系统由各自的「宿主」负责：

| 系统 | 宿主 | 现状 |
| --- | --- | --- |
| Linux | AT-SPI 2，内置（`native/linux/sidelane_atspi.py`，需要 python-gobject 和 at-spi2-core） | GTK、Qt 应用：读取、输入、点击都可以。Chromium/Electron 应用：可以读取和点击，但应用不提供可写文本接口时，**不能通过 AT-SPI 输入文字**，网页请改用 `browser_*` 工具。已在 KDE Plasma（Wayland）上测试 |
| Windows | MSAA，放在独立的 [`sidelane-windows`](https://github.com/imBlanker/sidelane-windows) 包里（`npm i -g sidelane-windows`） | 微信小程序（WeChatAppEx）、Electron、Win32 程序：读取、输入、点击、截图都可以。已在真实的「粤就业」小程序上验证 |

**操作方式是实测出来的，不是照文档选的。** 每个系统都有一套「焦点实验」：把目标应用放在隔离环境里运行，逐个方法测试会不会激活窗口。Windows 的隔离环境是一个隐藏桌面；Linux 的隔离环境是一个私有 D-Bus 会话，里面跑着一个嵌套的 `kwin_wayland --virtual`。结果如下：

| 方法 | 会不会激活窗口 |
| --- | --- |
| Windows：MSAA 默认动作、写值 | 不会（采用） |
| Windows：UIA 的 Invoke、SetValue、滚动、SetFocus，以及发送鼠标消息 | **会**：Chromium 在每次鼠标按下时都会把窗口切到前台 |
| Linux：AT-SPI 的 `Action.do_action`（press、click、clickAncestor）和 `EditableText.set_text_contents` | 不会（采用） |
| Linux：AT-SPI 的 `Component.grab_focus`，以及各工具包的「SetFocus」类动作 | **会**（GTK 实测）：绝不使用 |

Linux 上的实验命令：`native/linux/lab/focus_lab.sh` 逐项探测；`native/linux/lab/lab_env.sh npx vitest run --config vitest.e2e.config.ts test/e2e/linux-desktop.test.ts` 做端到端测试。需要 KDE 的 `kwin_wayland` 和 Chromium。

**中文输入法实验（不是桌面工具）。** 窗口没失焦，不代表正在拼的字没被打断。运行 `bash native/linux/lab/ime_lab.sh baseline`，再把最后一个参数分别换成 `shared` 和 `isolated`。每轮都使用独立的 KWin、D-Bus、Fcitx5/Rime 和两个临时 Chromium 配置。前台打出 `ni`，等后台输入，再打 `hao` 并按空格。共用 Fcitx 时实测得到「ni好」（实验以非零状态退出）；后台使用独立 GTK 输入上下文时，前台得到「你好」，后台得到「sidelane测试」。需要 Xwayland、python-xlib、Fcitx5 及其 GTK 模块、带拼音方案的 Rime。实验不改用户的输入法，也不代表已支持给任意 Electron 应用打字。

**可选的 XWayland 输入（实验性）。** 对没有 AT-SPI 写入接口的 Chromium/Electron 编辑器，`desktop_type` 可以改用窗口内的定向事件。默认关闭。请在辅助程序的 Python 环境中安装 python-xlib，完全退出目标应用后，由**用户本人**在与 Sidelane 相同的图形桌面会话里启动，Agent 不得代为启动：

```sh
sidelane xwayland linuxqq --force-renderer-accessibility
# 使用已构建的源码目录：node dist/cli.js xwayland linuxqq --force-renderer-accessibility
```

- 使用应用原有数据，仅为这次启动设置 `GTK_IM_MODULE=gtk-im-context-simple`。请保留启动终端。仅直接子进程可用；不能接管已有实例，不支持原生 Wayland、启动后另起进程的程序或无法核实进程身份的沙箱。原有桌面授权仍然生效。
- 需要 GTK 3、支持 X-Resource 进程校验的 XWayland、唯一可识别的可见目标窗口和可识别的前台应用。先在应用里选中空白的纯文本输入框，再切到其他应用，不要最小化目标。输入框必须保留应用内部焦点。仅接受单行 1–64 个可打印字符，不支持首尾或连续空格，不覆盖草稿，不输入密码、回车，也不会自动发送。
- 每输入一个字符就回读核对。中断时可能留下部分草稿，请人工检查，不要盲目重试。成功后也必须重新获取快照才能继续。运行 `npm run build`，再执行 `bash native/linux/lab/ime_lab.sh backend` 测试实际启动和输入流程；参数换成 `takeover` 测试中途切换窗口（需 xmessage）。

**Linux QQ 3.2.36 实测（早期独立脚本，未经集成版启动器验证）。** 开启辅助功能，仅为本次 QQ 启动设置 `GTK_IM_MODULE=gtk-im-context-simple`。实验脚本在后台输入中英文，从编辑器的文本子节点核对草稿后，通过 AT-SPI 点击发送。聊天记录出现一条我方消息，未观察到桌面焦点切换。实测时前台使用美式键盘，正在拼音输入的情况只在上述隔离实验中验证过。这种启动方式可能使 QQ 无法正常使用 Fcitx，正常重启 QQ 即可恢复，请勿全局设置。

**Linux 上的注意事项：**

- **必须开启辅助功能。** Qt/KDE 和 Chromium/Electron 应用只有在桌面辅助功能开启（`org.a11y.Status.IsEnabled`）时才会公开界面；未开启时，`desktop_windows` 会提示 Agent。开启方法二选一，开启后要重启需要操作的应用：
  - KDE「系统设置 → 无障碍」；
  - 命令：`busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true`。
- **Wayland 的限制。** 应用看不到其他窗口的位置，也不能截取其他窗口，所以：
- 被遮挡、最小化的窗口不需要特殊处理：实验表明，AT-SPI 操作对最小化或被完全挡住的 GTK、Chromium 窗口约 50 毫秒内就生效，而且不会激活它们；
  - `desktop_screenshot` 不可用。

**使用流程：**

```text
desktop_windows（列出窗口） → desktop_bind（绑定一个或一组窗口） → desktop_snapshot（读取界面）
→ desktop_click / desktop_type（点击、输入） → desktop_snapshot（确认结果）
```

**规则：**

- **哪些应用可以操作，由你决定。** Agent 会话第一次绑定某个应用的窗口时，会在你自己的屏幕上问你，绝不通过聊天来问：Windows 上是屏幕右下角的小提示框，Linux 上是桌面通知，两者都不会抢你的焦点。
  - 选「允许」只对这一次 Agent 会话有效；勾选「记住我的选择」才会长期有效。选「拒绝」同理。
  - 2 分钟内没有回应就等于拒绝，而且什么都不保存。
  - 记住的选择按程序的完整路径区分，别的程序不会沾光。用 `sidelane consent` 查看，用 `sidelane consent revoke <程序>` 撤销。
  - 改成「始终拒绝」后，下一次操作就生效，已经绑定的窗口也一样。
  - Agent 无法替你回答：辅助程序自己的窗口永远不会被列出，也不能被绑定。
  - 微信小程序都运行在 `WeChatAppEx.exe` 里，所以允许一个，就等于允许了所有小程序。
- **一个窗口同一时间只给一个 Agent。** 同一桌面上的所有 Agent 会话共用一个**桌面服务**。它在第一次使用时启动，并脱离 Agent 所在的终端，所以关掉终端也不会把它关掉。
  - 一个窗口同一时间只分给一个会话，其他会话看到的是「正被另一个 Agent 会话使用」。
  - 辅助程序只有一个，隐身保活、预览窗口和输入监测都只有一个管理者。
  - 某个会话退出、崩溃或被强制结束时，它占用的窗口会立刻还原并释放；最后一个会话离开约 1 分钟后，服务自行退出。
- **你或别的程序动过窗口。** Windows 辅助程序会监测键盘和鼠标的底层输入，只统计按键、鼠标按键和滚轮，不统计单纯的指针移动。它能分清输入是来自实体设备（也就是你），还是别的程序注入的；DeepSeek Harness 电脑操控的输入带有标记，能被认出来。如果窗口在 Agent 上次读取之后收到过这类输入，下一次操作会被拒绝，这个窗口的元素编号也会作废，Agent 必须先重新读取。
- **不操作管理员权限的窗口**：这类窗口会被标出来，并拒绝绑定。
- **实时预览。** 窗口处于隐身保活状态时，屏幕右下角会有一个小预览，实时显示它的画面。点「显示」，窗口立刻交还给你，Agent 随之暂停；点「×」关掉预览。预览窗口不抢焦点，也不会出现在截图和录屏里。要关闭这个功能，在配置里写 `"desktop": {"preview": false}`。
- **只操作绑定的窗口**：可以是一个，也可以是一组（`desktop_bind {add:true}`，编号 A、B……）。按一个在窗口存在期间不会被重用的标识（Windows 用窗口句柄，Linux 用 AT-SPI 对象路径）加上进程来识别；窗口关闭后必须重新绑定。窗口自带的关闭、最小化等按钮永远不对 Agent 开放。
- **窗口被遮挡、最小化、被全屏应用挡住都可以操作，也不需要焦点。** Windows 上的 Chromium 系应用会停止渲染这类窗口、给计时器降速，点击会延迟甚至丢失。所以 Windows 宿主在 Agent 操作期间，会让绑定的窗口进入**隐身保活**状态，具体做法是：透明度 1/255 且鼠标穿透（你看不见，也点不到它）；不激活地放到最上层；原来最小化的，就不激活地恢复出来。最后一次操作 20 秒后、解除绑定时或服务退出时，窗口会精确还原成原来的样式、层级和最小化状态。你自己从任务栏或 Alt+Tab 把它调出来时，它会立刻变回可见，Agent 随之暂停。隐身状态会写进文件，万一辅助程序崩溃，下一次启动的程序也会把窗口还原。实测：最小化时 0 帧、页面状态为 hidden；隐身保活时 60 帧、页面状态为 visible，点击生效。
- **冲突时暂停**：你正在使用这个窗口时，Agent 会等你离开再操作。
- **每次操作都附带焦点检查结果**：一旦检测到焦点被抢，立即停止后续所有操作；能还原的平台会先把焦点还原。
- **表单规则**：
  - 填字段、点各部分的「保存」「确定」，不需要你确认；
  - **整份表单的最终提交**（「投递简历」「提交申请」「确认报名」等）**由你在对话中决定**，Sidelane 不替你做决定：只有你在对话里明确让 Agent 提交时，它才能点，而且必须把你的原话作为 `userInstruction` 传进来，结果里会回显这句原话；你没明说时，工具会停下来，要求 Agent 先问清楚你、等你答复，不能自行判断，也不能凭以前的任务或「持续模式」推断。想让 Agent 一律不提交，可以把 `policy.reserved.mode` 设为 `"refuse"`。付款、下单仍然保留原来的弹窗确认。
  - 选择类字段是只读的，要点旁边的「选择」打开选择器；
  - 文本框只能用 `desktop_type` 输入，不能点。
- **小程序的已知问题**：打开或关闭选择器会让页面重新渲染，可能清掉还没保存的输入。建议先保存一部分，再去开其他字段的选择器。

**桌面窗口的滚动和滚轮选择器。** 后台窗口无法用真实的鼠标滚轮或触控板来操作：只有窗口确实位于指针下方时，Chromium 才会接收滚轮消息（`RerouteMouseWheel`）。被挡住、最小化或处于隐身保活状态的窗口，永远不满足这个条件。所以 `desktop_scroll` 和 `desktop_pick` 改为通过辅助功能接口滚动：Windows 上用 IAccessible2 的 `scrollTo` / `scrollToPoint`，Linux 上用 AT-SPI 的 `Component.scroll_to` / `scroll_to_point`。由应用自己滚动它的内容，不移动指针，也不改变焦点。实测结果（`sidelane-windows/native/win/lab/WheelLab.cs`）：

| 方法（Chromium 窗口） | 能否滚动 | 是否激活窗口 |
| --- | --- | --- |
| IAccessible2 `scrollTo` / `scrollToPoint`、UIA `ScrollItemPattern` | 能 | 不激活（采用） |
| UIA `ScrollPattern.Scroll` | 能 | **会激活** |
| 投递 `WM_MOUSEWHEEL` / `WM_MOUSEHWHEEL`（含触控板式的小幅滚动、按住 Ctrl 的缩放） | 被丢弃 | - |

- `desktop_pick` 会把选项移到所在列中间的选中行。它会再执行一遍来核对，因为 Chromium 更新外层容器位置有延迟。如果直接点选项，选项只会被滚到边缘，而不会停在选中行。
- 双指缩放没有对应的辅助功能接口，所以桌面窗口不支持；浏览器里可以用 `browser_pinch`。
- 浏览器页面还支持：滚轮、触控板式平滑滚动、手指滑动（触摸事件）、横向滚动、在指定元素处滚动、双指缩放、悬停和拖动。拖动验证码滑块会被拒绝，需要交给你处理。
**在 Windows 上加载宿主：** `sidelane-windows` 全局安装后，核心会自动加载它；也可以在 `~/.sidelane/config.json` 里把 `"nativeHost"` 设成它的 `dist/index.js` 路径（或者用环境变量 `SIDELANE_NATIVE_HOST`）。开启了「智能应用控制」(Smart App Control) 的 Windows 会拒绝运行在本机编译的辅助程序，这时桌面工具会直接说明原因。

### 与其他电脑操控工具并存

DeepSeek Harness 0.3 自带电脑操控功能（`cua`，默认开启）。它所谓的「第 4 级、完全不打扰」走的是 UI Automation 接口，以及投递给窗口的鼠标、键盘消息。Sidelane 的 A/B 实验（[`sidelane-windows/native/win/lab/ab`](https://github.com/imBlanker/sidelane-windows/tree/main/native/win/lab/ab)）在一个看不见的独立桌面上，用两边的工具操作同一个 Chromium 页面，统计目标窗口被激活了几次：

| 操作（Chromium 页面） | Sidelane | DeepSeek Harness cua 0.3.0-rc.3 |
| --- | --- | --- |
| 按 `<button>` | 生效，未激活 | `invoke`：生效，**激活**；`click`：生效，**激活** |
| 按带 `onclick` 的 `<div>` | 生效，未激活 | `invoke`：生效，**激活**；`click`：生效，**激活** |
| 填 `<input>` | 生效，未激活 | `setValue`：生效，**激活**；`click` + `typeText`：生效，**激活** |

这几种情况下，DeepSeek Harness 自己返回的结果都是 `foregroundChanged: null`。

另外，它在 Windows 上：

- 滚动是用系统鼠标实现的，会移动你的指针；
- 粘贴要经过你的剪贴板；
- 不处理被完全挡住或最小化的 Chromium 窗口，这类窗口会停止渲染。

它也没有 Linux 版。

如果一个 Agent 同时有这两套工具，同一个窗口只交给其中一套。Sidelane 给 Agent 的说明里写了这条规则；如果别的程序向已绑定的窗口注入了输入，输入监测也会报告出来。

## 安全模型

- **只能操作 Agent 窗口。**
  - 扩展会拒绝对 Agent 窗口以外任何标签页的 DevTools 调用，Agent 看不到也碰不到你的其他标签页。
  - 为了做冲突检测，它只能知道你当前标签页的**主机名**。
- **不导出凭据。**
  - DevTools 方法采用白名单。导出 Cookie 或存储的方法（`Network.getAllCookies`、`Storage.*`），以及 `Target.*`、`Browser.*`、文件上传，全部禁止。
  - 只允许打开 `http(s)` 网址。
- **"提交类"操作需要你确认。** 以下操作会弹出系统通知，扩展图标上同时显示红色角标，等**你**批准：
  - 点击"提交订单""立即支付""Pay""Place order"、转账等按钮；
  - 往密码框里输入；
  - 在支付或收银台页面上做任何操作。

  在你回应之前，工具调用一直阻塞；拒绝或超时，都不会执行任何操作。这只是启发式规则（见 [`policy.ts`](src/policy/policy.ts)），不是硬性边界。真正的硬边界是支付平台自身的认证（支付密码、生物识别），这一步 Agent 永远不会替你做。
- **冲突时暂停。** 下面两种情况下，Agent 会暂停（最多等 15 秒，之后返回 "Paused" 失败）：
  - 你在另一个窗口里正在使用**同一个站点**，因为你们共享同一个会话（购物车、CSRF token 等）；
  - 你点进了 **Agent 窗口**。这也是接管的方式：点进去自己操作，点出来 Agent 继续。
- **急停开关。** 点弹窗里的"暂停 Agent"，或点浏览器顶部"正在调试此浏览器"提示条上的*取消*，都会立即断开调试器，禁止一切控制。

## 安装（从源码）

需要 Node ≥ 20，以及 Chrome 或 Edge ≥ 116（Windows、Linux、macOS 均可）。

```bash
git clone https://github.com/imBlanker/sidelane.git && cd sidelane
npm install
npm run build
node dist/cli.js token      # 打印端口和配对令牌（首次运行会创建 ~/.sidelane/config.json）
```

1. **加载扩展：** 打开 `chrome://extensions`（或 `edge://extensions`），开启*开发者模式*，点*加载已解压的扩展程序*，选择 `extension/` 目录。
2. **配对：** 点击 Sidelane 图标，粘贴端口和令牌，点*保存*。
3. **把 MCP 服务配置给你的 Agent：**

```json
{
  "mcpServers": {
    "sidelane": { "command": "node", "args": ["/绝对路径/sidelane/dist/cli.js"] }
  }
}
```

Sidelane 服务启动并连上之后，扩展角标会显示 **ON**；有多个 Agent 会话开着窗口时，显示 **ON2**、**ON3**……

**从 Sidelane 0.2 升级时**：需要在 `chrome://extensions` 里重新加载一次扩展。在此之前角标会显示 **!**：新服务会拒绝旧扩展，因为旧扩展会把多个 Agent 的窗口混在一起。

## 工具

工具列表见 [README.md](README.md#tools)。

## 平台说明

浏览器这一层在 Windows、Linux（X11 和 Wayland）和 macOS 上用的是同一份实现。

- **保持 Agent 窗口可见。**
  - 可以放在后台，也可以被部分遮挡；但不要最小化，不要放到别的工作区，也不要被完全挡住。浏览器会停止绘制不可见的窗口，`browser_screenshot` 就会失败（snapshot 和各种操作不受影响）。
  - 如果确实想把它完全藏起来，可以用 `--disable-backgrounding-occluded-windows` 参数启动浏览器。
- **Linux/Wayland：**
  - 被完全遮挡的窗口可能收不到合成器的帧回调，放到副屏或屏幕角落最稳妥。
  - Linux 上的行为还没有在真机上验证过。CI 会在 Ubuntu 上以 headless 方式跑端到端测试。
- **弹出窗口：** 网站用 `window.open` 打开的弹窗是普通浏览器窗口，可能会抢焦点。`target=_blank` 链接则会作为标签页在 Agent 窗口里打开。
- **跨域 iframe：** 嵌入式支付组件、部分登录框这类跨域 iframe 不会出现在 snapshot 里。实际使用中，它们正好就是交还给用户处理的节点。

## 开发

```bash
npm test            # 单元测试
npm run test:e2e    # 真实 Chromium + 真实扩展（首次需要运行 npx playwright install chromium）
npm run typecheck
```

E2E 测试以 headless 方式运行，**无法**验证系统焦点相关的行为。需要手动检查：让 Agent 执行一个较长的任务，同时你在别的应用里打字，确认焦点和光标都没有跳动。

## 路线图

1. 浏览器：已完成，支持 Chromium 系浏览器。
2. 桌面应用原地操作：Linux（AT-SPI）和 Windows（MSAA，在 `sidelane-windows` 包里）都已完成。
3. 下一步：
   - 给桌面窗口加上一键接管；
   - Wayland 上经用户同意后，通过 KWin 或门户截图；
   - （桌面窗口被遮挡、最小化时的操作：已完成。）
4. Android（ADB）：使用虚拟显示屏（`scrcpy --new-display`），登录态共享，主屏不受影响。
5. Linux 同用户虚拟显示（headless Wayland 合成器）；以上都不行时，最后的手段是临时接管前台。

## 社区

[LINUX DO](https://linux.do/) · 真诚、友善、团结、专业，共建你我引以为荣之社区。

## 许可证

MIT
