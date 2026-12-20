# 设计说明：不抢焦点 + 同一会话

## 问题

Agent 需要模拟点击和输入时，会遇到两个相互拉扯的需求：

1. **不打扰用户**：Agent 的操作不能抢走用户的光标和键盘焦点。
2. **共享身份**：Agent 要用用户已经登录的会话（同一个平台的登录态、购物车、风控信任度），而不是在一个"新设备"上重新登录。

常见的方案只能满足其中一个：

- 直接操作真实桌面：满足 2，不满足 1。
- 独立的虚拟机、云电脑、单独的系统账户（例如 Windows Agent Workspace，或 dots 自带的云浏览器）：满足 1，不满足 2。

## 核心判断

**登录态不属于窗口或桌面，它属于客户端的凭据存储**，也就是 Cookie、localStorage、Token 和设备绑定密钥。所以两个需求应该在不同的层解决：

- **隔离视图和输入**：Agent 有自己的窗口、标签页或虚拟屏；输入不经过系统级的输入队列。
- **共享客户端进程和存储**：Agent 不另起一个客户端，而是附着到用户正在用的那个客户端上。

### 为什么不"另起隔离环境再同步会话"

- 同一个浏览器配置目录，同时只能被一个进程打开（配置锁）。
- Cookie 有加密保护：Windows 上的 Chrome 从 127 版起使用 App-Bound Encryption；Linux 上用系统密钥环（libsecret / KWallet）。
- 设备绑定会话（DBSC）会让 Cookie 一离开原客户端就失效。
- Refresh Token 会轮换：两边各拿一份，一边刷新，另一边就掉线。
- 风控：新的设备指纹或 IP 会触发二次验证；部分站点只允许单会话，会互相踢下线。

复制出来的会话不是"同一个会话"，而是两个客户端在抢同一份凭据。

## 架构

**身份锚点**：每个平台只认一个持有凭据的客户端，例如 `taobao.com → Chrome Default 配置`、`手机淘宝 → 设备 X 上的淘宝 App`。Agent 只能附着在这个锚点上。

**能力阶梯**：从上往下，选第一个可用的方式。

| 层级 | 方式 | 抢焦点 | 共享会话 |
| --- | --- | --- | --- |
| 1 | 官方 API / MCP / CLI | 否 | 视平台而定 |
| 2 | 在用户的客户端里做自动化，Agent 用自己的视图 | 否 | **是** |
| 3 | 同一身份下的虚拟显示 | 否 | **是** |
| 4 | 临时接管前台：等用户空闲或申请接管，做完恢复现场 | 短暂 | 是 |
| 5 | 完全隔离的环境 | 否 | **否**，只做不需要用户身份的任务 |

```text
Core（与平台无关）
  身份锚点注册表 · 层级选择器 · 租约管理 · 授权与确认闸门
Adapters（平台适配器）
  BrowserSurface   扩展 + CDP           ← Win / Linux / macOS 共用（本仓库）
  NativeSurface    UIA (Win)            | AT-SPI (Linux)
  VirtualDisplay   HiddenDesktop (Win)  | Xvfb / headless 合成器 (Linux)
  AndroidSurface   ADB + scrcpy         ← 与宿主系统无关
  ForegroundLease  SendInput            | XTest | libei / uinput
```

## 跨平台对照

| 能力 | Windows | Linux · X11 | Linux · Wayland |
| --- | --- | --- | --- |
| 浏览器内自动化（第 2 层） | 扩展 + CDP | 同左 | 同左 |
| 原生应用原地操作（第 2 层） | UI Automation；经典控件用 PostMessage | AT-SPI；XSendEvent | **只有 AT-SPI**（Wayland 禁止跨客户端注入事件） |
| 同身份虚拟显示（第 3 层） | 隐藏桌面 CreateDesktop（GPU 应用常渲染异常，能力较弱） | Xvfb / Xephyr / xpra | 无头合成器：sway `WLR_BACKENDS=headless`、weston headless、`mutter --headless` |
| 前台租约：注入（第 4 层） | SendInput | XTest | RemoteDesktop 门户 / libei（需用户授权），或 uinput |
| 前台租约：空闲检测 | GetLastInputInfo | XScreenSaver（xprintidle） | `ext-idle-notify-v1`；GNOME 用 IdleMonitor D-Bus |
| 前台租约：恢复焦点 | SetForegroundWindow | EWMH `_NET_ACTIVE_WINDOW` | 没有标准接口，只能用各合成器自己的 IPC |
| 凭据存储 | DPAPI / App-Bound | 密钥环 | 密钥环 |

### Linux 要点

- **第 3 层比 Windows 好用。** 在同一个用户下另起一个显示服务器，`$HOME` 相同。只要仍接在同一条会话 D-Bus 上（`/run/user/$UID/bus`），就能读到同一个已解锁的密钥环，登录态自然共享。
  - 如果 D-Bus 没接到同一条总线，密钥环就访问不到，表现为"掉登录"。
  - Chrome 的 `--password-store` 必须与用户平时一致，否则会退回 basic 存储，读不出 Cookie。
- **Wayland 下，第 2 层基本只剩 AT-SPI。** 需要按工具包打开无障碍支持：
  - Chromium / Electron：`ACCESSIBILITY_ENABLED=1` 或 `--force-renderer-accessibility`；
  - Qt：`QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`；
  - GTK4 的可写接口不如 GTK3 完整。
- **系统弹窗会"漏"到真实桌面。** 虚拟显示里的应用如果调用 xdg-desktop-portal（文件选择、权限请求）或发出通知，弹窗会出现在用户的真实桌面上。

## 跨平台的共同约束：一个实例只占一块屏

Windows 隐藏桌面、Linux 虚拟显示、Android 虚拟屏都有同一个问题：应用如果已经在用户的屏幕上运行，再启动一次通常会被转交给已有实例，窗口还是出现在用户的屏幕上。各平台的单实例机制不同：Chrome 用 SingletonLock，GApplication 用 D-Bus 名，Electron 用 single-instance lock，Windows 常用命名互斥体；Android 则是一个 task 只能在一个 display 上。

处理规则：

1. **先检测应用是否已在运行**：D-Bus `NameHasOwner`、SingletonLock、pgrep；Android 上用 `dumpsys activity`。
2. **已在运行**：改用第 2 层（附着），或第 4 层（前台租约）。
3. **未运行**：在 Agent 的显示上冷启动，并持有租约。用户要用时做交接：Agent 那边关闭，用户这边重开，数据在同一份目录里，不会丢。
4. **X11 的额外选项**：通过 xpra 启动的应用，可以在"可见"和"后台"之间来回移动。

## Android

- **虚拟屏**：`scrcpy --new-display=... --start-app=...`，或 `am start --display <id>` 配合 `input -d <id>`。同一用户、同一份 App 数据，登录态共享，主屏不受影响。
- **FLAG_SECURE 页面**（支付、银行）在虚拟屏上截图是黑的，正好可以作为强制人工确认的节点。
- **输入法可能弹到主屏上。** scrcpy 有 `--display-ime-policy` 参数，但在虚拟屏上不一定可靠。`input text` 不支持中文，优先用无障碍服务的 `ACTION_SET_TEXT`；不要借用全局剪贴板。
- **不要用多用户或工作资料**：数据一隔离，会话也就隔离了。

## 控制域：派生物自动归属，一键整体切换

**目标：**

1. 被 Agent 操控的软件所派生的东西（网页、窗口、应用、服务、命令），自动归入 Agent 管控；
2. 用户可以一键接管整个控制域，也可以一键交还。

**关键区分：** 派生物是「直接派生」还是「经中间方派生」？

| 派生方式 | 例子 | 能否沿血缘自动纳入 |
| --- | --- | --- |
| 宿主内派生 | 浏览器里的新标签页、弹窗、文件选择框 | **能**：宿主（浏览器）就是中间方，扩展看得到来源 |
| 子进程 | 被控程序 fork/exec 出来的命令 | **能**：Windows 用 Job Object，Linux 用 cgroup v2，子进程会自动继承 |
| 经中间方激活 | ShellExecute/explorer、xdg-open、D-Bus/COM 激活、Android Intent、自定义协议拉起 App | **不能**：新进程由中间方启动，不在被控程序的进程树里。xdg-open 甚至可能把请求转交给用户已经在运行的实例 |

**策略：**

- 能沿血缘归属的，自动纳入；
- 经中间方跨出边界的，**默认交给人**。浏览器层靠 Chrome 自带的「打开应用？」确认框，Agent 点不了它；
- 实在只能靠「时间相关性」来归属的，要**标记出来**并告知 Agent，不能当作确定的事实。

Android 有一个对 Agent 友好的特性：从虚拟屏上的 Activity 启动的新 Activity，默认也在同一块屏上，所以血缘天然得到保留。但从 Service 或广播里用 NEW_TASK 启动的 Activity，会落到默认屏上，属于「经中间方派生」。

**控制状态只有一个开关，作用于整个控制域：**

- `agent`：Agent 可以操作，控制域留在后台，选择文件对话框被拦截；
- `human`：Agent 的一切操作都被拒绝（在扩展一侧强制执行），控制域切到前台，页面行为完全正常。

交还时，系统会对比接管前后的标签页列表，加上用户的留言，一起交给 Agent；Agent 必须重新读取页面，旧的元素 ref 作废。

**浏览器层的实现细节：**

- 归属依据是「来源标签页（openerTabId）在控制域内，并且距离 Agent 上一次输入不到 5 秒」。
  - 浏览器只允许页面在真实输入后约 5 秒内打开新窗口（瞬时用户激活）。
  - 实测发现，Chrome 对「新建在当前活动标签页旁边」的标签页也会设置 openerTabId，所以单凭 openerTabId 不能作为依据。
- 没有来源标签页的 popup 类窗口，如果在 Agent 输入后 2 秒内出现，就按时间归属。
- 被浏览器放进用户窗口的派生标签页，会被挪回 Agent 窗口，并恢复用户窗口原来的活动标签页。
- 非派生的标签页出现在 Agent 窗口里（不论是被浏览器路由进来的，还是用户拖进来的），会被送回用户的窗口。
- 选择文件对话框通过 `Page.setInterceptFileChooserDialog` 拦截：Agent 控制时开启，用户接管时关闭。

## 本仓库（浏览器层）的实现要点

- **控制通道：** 用 MV3 扩展加 `chrome.debugger`。不用 `--remote-debugging-port`，因为从 Chrome 136 起，它对默认配置目录无效；扩展方式也不需要用户改变浏览器的启动方式。
- **Agent 窗口：** 用 `chrome.windows.create({ focused: false })` 创建，放进标签组 "Sidelane"；每次 attach 后开启 `Emulation.setFocusEmulationEnabled`。
- **输入方式：**
  - 点击用 `Input.dispatchMouseEvent`，坐标取元素 content quad 的中心点；点击前做命中测试，如果目标被遮罩挡住就拒绝点击。
  - 输入文字用 `Input.insertText`，不经过 IME，也不碰剪贴板。
- **页面快照：** 用 `Accessibility.getFullAXTree` 读取无障碍树，ref 直接取 `backendDOMNodeId`。纯文本节点也带 ref，用来点击那些没有 ARIA 角色、只绑了 onclick 的 div。
- **JS 对话框：** `alert()` 会阻塞渲染进程，输入事件因此永远收不到确认。所以输入事件要和 `Page.javascriptDialogOpening` 事件赛跑：一旦对话框出现，就立即停止等待。
- **安全边界在扩展一侧：**
  - 只允许操作 Agent 窗口里的标签页；
  - CDP 方法白名单，禁止导出凭据；
  - 只允许打开 `http(s)` 网址；
  - 提供暂停开关；用户点击调试提示条上的"取消"，就视为撤销授权。

## 实测结论：哪些后台操作方式不会抢焦点

各平台都用隔离环境测量，不直接在你正在用的桌面上试验：

- **Windows**：在隐藏桌面上运行，程序在 `sidelane-windows/native/win/lab`；
- **Linux**：在私有 D-Bus 会话里套一层嵌套的 `kwin_wayland --virtual`，程序在 `native/linux/lab`。

| 平台 / 应用 | 不抢焦点、可以采用 | 会抢焦点 / 不可用 |
| --- | --- | --- |
| Windows / Chromium 系（含微信小程序） | MSAA `accDoDefaultAction`、`put_accValue` | UIA 的 Invoke / SetValue / Scroll / SetFocus；发送鼠标消息（Chromium 每次鼠标按下都会激活窗口，源码可查） |
| Linux / Chromium | AT-SPI `do_action`（press、clickAncestor） | 没有 EditableText 接口，**无法输入文字** |
| Linux / GTK 3 | `set_text_contents`、`do_action`（click） | `Component.grab_focus` 会激活窗口 |
| Linux / Qt（kdialog） | `set_text_contents`、`do_action`（Press） | 「SetFocus」类动作不使用 |

**Linux 的额外条件：**

- Qt 和 Chromium 应用只有在桌面辅助功能开启（`org.a11y.Status.IsEnabled=true`）时才会公开界面；
- Wayland 不能做后台截图。被遮挡、最小化的窗口不影响 AT-SPI 操作：实测 GTK 和 Chromium 都在约 50 毫秒内生效，而且不会被激活（`hidden_lab.py`）。

**微信小程序在 Windows 上的额外实测结论：**

- 窗口被遮挡或最小化时会被降速（实测：最小化时 0 帧、页面状态为 hidden），点击要过很久才生效，截图也是旧画面。解决办法是「隐身保活」：透明度 1/255、鼠标穿透、不激活地放到最上层、不激活地从最小化恢复。实测恢复到 60 帧、页面状态为 visible，点击立即生效；操作结束后精确还原（`GhostLab.cs`）。所以**不要求窗口可见**。
- 打开或关闭选择器会让页面重新渲染，可能清掉还没保存的输入。

## 多 Agent 共用一块桌面：共享服务

同一用户、同一桌面会话里的所有 Agent 会话（各自的 MCP 服务）共用一个 **Sidelane 服务**进程（`sidelane service`），由它独占浏览器扩展的连接（端口 47821）和原生辅助程序。

**浏览器（协议 2）**：每个 Agent 会话是扩展里的一个控制域（自己的 Agent 窗口、弹窗、接管状态、确认与接管请求）。服务在每个请求上写入会话 id（覆盖调用方传的任何值），扩展按它判断标签页归属；扩展的事件带 `domain`，服务只转发给对应会话（`user.revoked` 这类全局事件发给所有人）。会话断开时服务发 `domain.release`：断开调试器、撤回未答的确认，窗口只有空白页就关掉，否则留给用户并标为「已结束」。服务重启后，扩展重连 30 秒时服务发 `domain.retain`，释放没回来的会话的控制域。同一会话重连（同一 sessionId）会接管原有的窗口租约和控制域，不触发释放。新开标签页按来源标签页所属域、且该域 5 秒内有操作来归属；没有来源的弹窗只在 2 秒内恰好一个域操作过时归属。两个 Agent 在同一站点时只提醒不暂停（共用登录、购物车；互相等待会死锁）。旧扩展（协议 1）会被拒绝（4003），旧服务会被新扩展拒绝（4004），避免把多个 Agent 混进一个窗口。

**桌面**：

- **窗口租约**：一个窗口同一时间只租给一个会话；其他会话在 `desktop_windows` 里看到"正被另一个 Agent 会话使用"，绑定会被拒绝。会话退出、崩溃或被强制结束时，连接断开，服务立刻还原并释放它的窗口。
- **单一辅助程序**：隐身保活、预览、输入监测只有一个管理者。以前每个 MCP 服务各起一个辅助程序，且共用 `ghost-state.json`，会出现：新启动的辅助程序把别的会话正在隐身的窗口当作"崩溃残留"还原；或两个会话先后隐身同一窗口，后者把"已隐身"的样式当成原样保存，还原后窗口一直透明。现在：每个辅助程序写自己的 `ghost-state-PID.json`，只还原已死进程的记录；遇到已经是透明 + 鼠标穿透的窗口，若属于另一个存活的辅助程序就拒绝，若属于已死的就先按它的记录还原。
- **脱离终端**：服务由辅助程序的 `--spawn` 模式启动，带 `CREATE_BREAKAWAY_FROM_JOB`（父作业允许时）且父进程立即退出，所以不在任何 Agent 的作业对象和进程树里，关闭终端、`taskkill /T` 都杀不到它。辅助程序本身以"脱离"方式启动（不进 Node 的 kill-on-close 作业），服务死掉时它从 stdin EOF 得知，先还原所有窗口再退出。
- **地址**：Windows 命名管道 / Linux 抽象 Unix 套接字，名字由用户名、Sidelane 目录、版本、D-Bus 会话地址和显示器哈希而来；连接要先出示配置里的令牌。服务在最后一个会话离开 1 分钟后退出。

## 按应用授权（consent）

第一次绑定某个应用的窗口时，在用户屏幕上询问（Windows：不抢焦点、不进截图的右下角提示框，按钮是不可获得焦点的标签；Linux：带动作按钮的桌面通知）。答案：允许（本会话）/ 始终允许 / 拒绝（本次）/ 始终拒绝 / 超时（= 拒绝，不保存）。只有"始终"的答案写入 `~/.sidelane/consent.json`，按可执行文件完整路径区分（Windows 上不区分大小写），不做任何"相似应用"的合并。每次操作前重新读取，"始终拒绝"对已绑定的窗口立即生效。辅助程序自己的窗口不会被列出、不能被绑定，Agent 无法替用户回答。

已知边界：Agent 若能以同一用户身份执行任意命令，理论上可以改写 `consent.json` 或配置文件；这和任何本机工具一样防不住，只能靠规则（工具说明明确禁止）和用户可见的痕迹。

## 用户 / 其他程序的输入

Windows 辅助程序用原始输入（`RIDEV_INPUTSINK`）监测按键、鼠标按键和滚轮：有设备句柄（或笔、触摸签名）的是用户；没有的是软件注入，带 DeepSeek Harness 标记（`dwExtraInfo = "DSHC"`）的会被点名。按键记到前台窗口，鼠标记到指针下的顶层窗口（隐身窗口鼠标穿透，用户点不到它）。窗口在 Agent 上次读取之后有过这类输入，下一个操作就被拒绝，并作废该窗口的元素编号。Sidelane 自己从不注入输入，所以不存在把自己的操作算成用户操作的问题。

## 与 DeepSeek Harness 电脑操控的对比（0.3.0-rc.3）

A/B 实验（`sidelane-windows/native/win/lab/ab`，隐藏桌面、同一 Chromium 页面）：Sidelane 的 MSAA 默认动作和 `put_accValue` 全部生效且 0 次激活；DSH 的第 4 级（UIA `invoke`/`setValue`、投递鼠标的 `click`、`typeText`）全部生效但**每次都激活了目标窗口**，返回值里 `foregroundChanged` 为 `null`。与 DSH 自己测试代码里"UIA 提供者可能在派发后激活窗口"的注释一致。

DSH 的已知问题，Sidelane 的对应做法：

| DSH 的问题 | Sidelane |
| --- | --- |
| 被完全遮挡的 Chromium 窗口截图是旧画面（其研究笔记标为"未解决"），最小化窗口无法截图，只能可见地恢复 | 隐身保活：保持渲染、用户看不见，用完精确还原 |
| 第 4 级操作会激活 Chromium 窗口 | 只用实测不激活的 MSAA 通道，且每次操作验证焦点 |
| 滚动走系统鼠标（移动用户指针、要求前台）；粘贴覆盖用户剪贴板 | 不注入任何输入，不碰剪贴板 |
| 同一窗口可被多个会话同时操作（"不为会话保留桌面"） | 窗口租约 |
| 只区分"有输入"，把其他程序注入的输入也算作用户 | 区分用户 / 其他程序，并点名 DSH |
| 授权依赖 MCP 客户端的 elicitation（Claude Code 打印模式会直接拒绝，只能改用全放行） | 授权提示由 Sidelane 自己在用户桌面上弹出，与客户端无关 |
| 表单提交、付款等只写在给模型的规则里，代码不拦 | 付款在代码里拦截并弹窗确认；整份表单的最终提交在代码里拦住，必须带上用户在对话中的原话（`userInstruction`）才执行，没有原话就要求 Agent 先问用户 |
| 工具说明超过 4096 字符会被 Claude Code 截断 | 指令有长度测试（< 4000 字符） |
| 无 Linux 实现 | AT-SPI 实现 + 隔离实验环境 |
