# Sidelane

**Let an AI agent use your real, logged-in browser — in its own window, without stealing your mouse or keyboard.**

[中文说明](README.zh-CN.md) · [Design notes (中文)](docs/design.zh-CN.md)

Computer-use agents usually pick one of two bad options:

| Approach | Your focus | Your logins |
| --- | --- | --- |
| Drive the real desktop (`SendInput`, `xdotool`, ...) | ❌ stolen: the cursor jumps, keystrokes land in the wrong window | ✅ |
| Run in a separate VM / cloud browser | ✅ | ❌ a new device: log in again, 2FA, risk checks, sessions kicked out |

Sidelane splits the problem at the right layer. **It isolates the view and the input, and shares the client and its credentials.**

- The agent gets its **own unfocused browser window** (tab group "Sidelane"), inside **your own browser profile**, so the same cookies and the same sessions apply. The site sees no new device.
- Clicks and typing are injected through the DevTools protocol straight into the page renderer. **The OS cursor never moves and keyboard focus never changes**, so you keep working in other apps, or in other tabs.
- Credentials are never copied anywhere. Copied sessions break anyway (app-bound cookie encryption, device-bound sessions, refresh-token rotation, single-session sites), and they are a security liability.

```text
 Agent A          Agent B          (Claude Code, Codex, pi, DeepSeek Harness ...)
   │ MCP (stdio)    │ MCP (stdio)
 sidelane          sidelane         one MCP server per agent session
   │ local pipe     │
 ┌─▼───────────────▼─┐   ws://127.0.0.1:47821  (Origin = extension + pairing token)
 │ sidelane service   │◄─────────────────────────────────┐
 │ (one per desktop)  │  + the native desktop helper     │
 └────────────────────┘                                   │
                                         ┌────────────────┴───────────────┐
                                         │ Sidelane extension (your browser)│
                                         │  • one agent window per session │
                                         │  • allowlisted CDP via          │
                                         │    chrome.debugger              │
                                         │  • confirmations, pause switch  │
                                         └────────────────────────────────┘
```

## Several agents at once

The MCP server of each agent session connects to one shared **Sidelane service** (one per user and desktop, started on first use outside the agent's terminal; it exits a minute after the last session). The service owns the extension's connection and the native desktop helper, so any number of agents can use the browser and the desktop at the same time:

- **Each agent session gets its own agent window** (tab group "Sidelane · Claude Code", "Sidelane · Codex" ...), its own control domain, takeover switch, confirmations and handoff requests. The service puts the session's id on every request, so an agent cannot see or touch another agent's tabs, not even by naming them.
- **Same site, same login.** All agents act in your browser profile, so two agents on one site share the login, the cart and the tokens. An agent acting on a site where another one acted in the last 15 s is told so (a warning, not a pause: two agents waiting for each other would deadlock).
- **Session end.** When an agent session ends (exit, crash or kill), its window stops being controllable at once: the debugger detaches, its pending questions are withdrawn, and the window is closed if it holds only blank pages. Otherwise it stays open for you, its group marked "ended".
- **Desktop windows** are leased to one session at a time (see Desktop apps).

## Control domain and one-click takeover

Everything an agent's pages spawn is automatically put under that agent's control. Each agent session's **control domain** is:

- the agent window;
- every tab or popup window opened from it: `target=_blank` links and `window.open` popups such as OAuth or payment windows. Attribution uses the opener tab plus timing; `noopener` popups are attributed by timing.

Three rules keep the domain clean:

- If the browser puts a spawned tab into one of *your* windows, Sidelane pulls it into the agent window and switches your window back to the tab you were on.
- If a tab that the domain did **not** spawn lands in the agent window (for example, a link clicked in another app is routed to the "last active" window), it is evicted back to your window. The same happens to a tab you drag into the agent window.
- Native file pickers opened by agent pages are intercepted, so no OS dialog pops up over your work. The agent is told, and it can ask you to take over.

A spawned tab is attributed to the domain of its opener tab, if that agent acted in the last 5 s. A `noopener` popup is attributed only if exactly one agent acted in the last 2 s; otherwise nobody gets it. A tab spawned from agent A that lands in agent B's window is moved to A's.

Each agent's **whole domain** switches between two states:

| | Agent in control | You in control |
| --- | --- | --- |
| Agent actions | allowed | blocked; the agent waits (`browser_wait_for_control`) |
| Domain windows | stay in the background | brought to the front |
| File pickers | intercepted | work normally |
| Tab group / badge | purple "Sidelane" / ON | orange "Sidelane · you" / YOU |

There are three ways to switch:

- the toolbar popup, which has one row per agent session (**Take over** / **Hand back to agent**, with an optional note for that agent);
- the keyboard shortcut **Alt+Shift+S** (can be made global in `chrome://extensions/shortcuts`). It switches the agent window you are in, or else the agent that acted last;
- the *Take over* button on a notification raised by `browser_request_handoff`, which the agent uses for captchas, uploads and the like.

When you hand back, the agent receives your note and a list of what changed: tabs opened or closed, URL changes.

**What is *not* in the domain.** These cross the browser's process boundary:

- native apps launched from a page (`weixin://`, `alipays://`, `mailto:` ...);
- downloads opened with the OS;
- services activated through OS brokers.

No OS lets a browser extension follow such launches: the new process is started by a broker (explorer, dbus-daemon, the Android system server), not by the page. Chrome shows its own "Open app?" prompt, which the agent cannot click, so these launches always go through you. Do not tick "always allow" for sites the agent uses. Same-origin pages also talk to each other across tabs (BroadcastChannel, storage events), because you share one session. That is the reason for the conflict pause, not for adopting your tabs.

## Windows → Linux with local confirmation (opt-in)

Update both Sidelane installations and the Windows host plugin. Verify the Linux SSH host key and non-interactive login with Windows OpenSSH first. Add a **separate stdio MCP server** on Windows:

```json
{ "command": "sidelane", "args": ["remote", "my-linux", "/opt/sidelane/dist/cli.js"] }
```

Use an absolute Linux CLI path without spaces, or omit it if `sidelane` is on the remote PATH. For a local source checkout, run `node` with the Windows path to dist/cli.js prepended to args. This connects the **full MCP toolset**, including browser tools, to that Linux account. Only desktop app prompts move. Use trusted hosts and accounts: this is not a sandbox against programs with shell access as either user.

- One host-key-checked SSH session carries MCP data and separate consent frames. No listening port or desktop streaming. Ordinary sessions still ask on their own desktop.
- The non-activating Windows prompt shows the locally selected SSH destination, executable, window and agent-stated purpose. **Allow covers all windows of that executable for this MCP session**, not just the stated task. End the session to drop grants. No persistent answers; remote sessions ignore unattended mode and saved allows but honor Linux denials.
- Missing prompts, denial, timeout (default 120 s) and disconnect fail closed without falling back to Linux notifications. Set the client tool timeout above the prompt timeout. Focus, input and submission guards remain in effect.

### Idle handoff before SSH background typing (opt-in, off by default)

In Pi on Windows keep the local `sidelane` under `mcpServers` in `~/.pi/agent/mcp.json` and add a second name such as `sidelane_wsz05` with the example above and `"timeout": 180` (seconds). Reload and choose the host by name. This saves the connection, not the grant.

On Linux **merge** `"remoteIdleSwitch": ["/opt/QQ/qq"]` into `desktop` in `~/.sidelane/config.json`. Use exact executable paths; clear the array and restart the session to disable. Requires Plasma 6 on Wayland, PyGObject, pywayland with ext-idle-notify v2, an app launched via the Xwayland launcher below and one available Konsole. Only use this if showing that terminal on the remote screen is acceptable.

1. Only for requested background input, pass `prepareBackground: true` on a **new** `desktop_bind`. Ordinary binds, snapshots and actions never trigger the handoff. Consent is still required.
2. If the target is active, confirm 10 seconds of idle, unlocked screen and unchanged window identities before switching to an existing Konsole on the same desktop and output. **This changes remote foreground**, without opening a terminal, typing commands or switching back. Stop if checks fail.
3. Take a fresh `desktop_snapshot`. Check the conversation and contents, then target the intended `[internally focused]` editor, not nested text runs. This flag does not mean the field is empty. Live guards still apply; verify readback, never auto-send.

After building, `bash native/linux/lab/idle_lab.sh` exercises this on a private D-Bus session and virtual KWin with disposable Chromium and Konsole windows.

## Desktop apps (experimental)

The `desktop_*` tools drive bound native windows in the background: they read them, tap elements and set text through **accessibility actions** by default. The optional Linux transport below addresses events to one window. Neither path uses the global keyboard queue, moves the pointer or touches the clipboard. The core is platform-neutral (`src/native/protocol.ts`); a *host* talks to the OS:

| OS | Host | Status |
| --- | --- | --- |
| Linux | AT-SPI 2, built in (`native/linux/sidelane_atspi.py`, needs python-gobject + at-spi2-core) | GTK and Qt apps: read, type, press. Chromium/Electron apps: read and tap; **no typing via AT-SPI** when the app exposes no EditableText, so use `browser_*` for web pages. Tested on KDE Plasma (Wayland). |
| Windows | MSAA, in the separate [`sidelane-windows`](https://github.com/imBlanker/sidelane-windows) package (`npm i -g sidelane-windows`) | WeChat mini-programs (WeChatAppEx), Electron, Win32: read, type, tap, screenshot. Verified on a real WeChat mini-program. |

The channels are chosen by experiment, not by documentation. Each OS has a focus **lab** that runs the target apps in isolation (Windows: an invisible desktop; Linux: a private D-Bus session with a nested `kwin_wayland --virtual`) and measures whether each method activates the window:

| Method | Activates the window? |
| --- | --- |
| Windows: MSAA `accDoDefaultAction`, `put_accValue` | no (used) |
| Windows: UIA Invoke / SetValue / Scroll / SetFocus, posted mouse messages | **yes**: Chromium calls `SetForegroundWindow` on every mouse press |
| Linux: AT-SPI `Action.do_action` (press, click, clickAncestor), `EditableText.set_text_contents` | no (used) |
| Linux: AT-SPI `Component.grab_focus`, toolkit "SetFocus" actions | **yes** (GTK): never used |

Run the Linux lab: `native/linux/lab/focus_lab.sh` (probes) and `native/linux/lab/lab_env.sh npx vitest run --config vitest.e2e.config.ts test/e2e/linux-desktop.test.ts` (end to end). It needs KDE's `kwin_wayland` and Chromium.

**Input-method lab (not a desktop tool).** On KDE/Xwayland, a window can keep focus but lose a half-typed Chinese word. Run `bash native/linux/lab/ime_lab.sh baseline`, then `shared` and `isolated` instead of `baseline`. Each run uses a private KWin, D-Bus, Fcitx5/Rime and two disposable Chromium profiles. The foreground types `ni`, pauses while the background types, then completes `hao`. With shared Fcitx the test reproduced `ni好` instead of `你好` (nonzero exit); with a separate GTK input context the foreground kept `你好` and the background got `sidelane测试`. This experiment needs Xwayland, python-xlib, Fcitx5 with its GTK module, and Rime with Pinyin. It does not enable typing in arbitrary Electron apps or change your IME.

**Opt-in Xwayland typing (experimental).** When a Chromium/Electron editor has no AT-SPI write interface, `desktop_type` can use window-local events. This is off by default. Install python-xlib in the helper's Python environment. Fully quit the target, then **the user**, not the agent, launches it from the same graphical session as Sidelane:

```sh
sidelane xwayland linuxqq --force-renderer-accessibility
# From a built checkout: node dist/cli.js xwayland linuxqq --force-renderer-accessibility
```

- This runs the app normally with its own data, but sets `GTK_IM_MODULE=gtk-im-context-simple` for that launch. Keep the launcher open. Only its direct child is eligible; attaching to an existing app, native Wayland, daemonizing launchers and unverifiable sandboxed PIDs are not supported. This does not grant desktop consent.
- Requires GTK 3, Xwayland with X-Resource PID support, one unambiguous visible target window and a known foreground app. Select an empty plain editor in the app and switch to another app without minimizing the target. The editor must retain internal focus. Only 1–64 printable characters on one line; no leading, trailing or consecutive spaces. No replacing drafts, passwords, Enter or automatic Send.
- Each character is checked against the editor. On interruption, a partial draft can remain: inspect it manually, never retry blindly. After success, take a new snapshot before any further action. Run `npm run build`, then `bash native/linux/lab/ime_lab.sh backend` to exercise the actual launcher and typing path; `takeover` tests switching windows mid-write (needs xmessage).

**Linux QQ 3.2.36 (earlier standalone probe, not a test of the integrated launcher).** With accessibility enabled and QQ launched with `GTK_IM_MODULE=gtk-im-context-simple`, a probe typed mixed English and Chinese into the background editor and pressed Send via AT-SPI. The draft was verified in the editor’s text child before sending. One outgoing message appeared, with no observed desktop focus change. The foreground used a US keyboard; only the lab above tested ongoing Pinyin composition. This launch mode can disable normal Fcitx input in QQ until a regular restart. Do not set it globally.

Linux notes:

- **Accessibility must be on.** Qt/KDE and Chromium/Electron apps only publish their UI when desktop accessibility is enabled (`org.a11y.Status.IsEnabled`). `desktop_windows` tells the agent when it is off. Enable it in KDE System Settings > Accessibility, or with `busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true`. Then restart the app.
- **Wayland limits.** Clients cannot capture other windows, so `desktop_screenshot` is unavailable on Linux (use `desktop_snapshot`). Covered and minimized windows need no special handling there: the lab shows AT-SPI actions on minimized or fully covered GTK and Chromium windows take effect within ~50 ms and never activate them.

Workflow: `desktop_windows` → `desktop_bind` (one window or a group) → `desktop_snapshot` → `desktop_click` / `desktop_type` → `desktop_snapshot`.

Rules:

- **You decide which apps.** The first time an agent session binds a window of an app, you are asked on your own screen, never through the chat: a small prompt in the bottom-right corner on Windows, a desktop notification on Linux. Neither takes your focus. Answer *Allow* (this agent session) or *Deny*; tick *Remember my choice* to make it permanent. No answer within 2 minutes means no, and nothing is saved. Remembered choices are keyed by the exact executable path, so no other program inherits them. `sidelane consent` lists them, and `sidelane consent revoke <exe>` forgets one. A revocation to "always deny" applies to the very next action, even on windows already bound. Agents cannot answer these prompts: windows of the helper are never listed or bindable. (A WeChat mini-program runs in `WeChatAppEx.exe`, so allowing one allows all mini-programs.)
- **One window, one agent.** All agent sessions on a desktop share one **desktop service**, started on first use outside the agent's terminal, so closing a terminal cannot kill it. It hands out a window to one session at a time; the others see "in use by another agent session". It owns the single helper, so ghost mode, previews and input monitoring have one owner. When a session goes away (exit, crash, kill) its windows are given back at once, and the service exits a minute after the last session.
- **You or another program touched it.** The Windows helper watches raw keyboard and mouse input (key presses, button presses and wheel only, not mere pointer movement). It tells physical devices (you) apart from software-injected input (another program; DeepSeek Harness computer use is recognized by its tag). If the window got input after the agent's last snapshot, the next action is refused and the window's refs are reset, so the agent must look again first.
- **Admin windows are not operated.** Windows of elevated programs are marked and refused.
- **Live preview.** While a hidden window is being kept working invisibly (below), a small preview in the bottom-right corner shows it live. *Show* gives it back to you at once (the agent pauses); *×* hides the preview. The preview takes no focus and is excluded from screen capture. Turn it off with `"desktop": {"preview": false}`.

- **Window identity.** Only bound windows are touched, either one or a group (`desktop_bind {add:true}`, slots A, B, ...). Each is identified by an id that is never reused while the window lives (HWND / AT-SPI object path) plus the process. Window chrome (close/minimize) is never exposed.
- **Hidden windows work.** A window can be covered, minimized or behind a fullscreen app, and needs no focus. Chromium-based apps on Windows stop rendering such windows and throttle their timers, so taps would lag or get lost. The Windows host therefore keeps a bound window working in **ghost mode** while the agent acts: alpha 1/255 and click-through (invisible, the mouse passes through), topmost without activation, and restored without activation if it was minimized. 20 s after the last action, or on unbind or exit, it gets back its exact previous state: style, z-order, minimized. If you bring it to the front yourself (taskbar, Alt+Tab), it becomes visible immediately and the agent pauses. Ghost state is persisted, so even a crashed helper's successor restores it. Measured in `GhostLab.cs`: minimized 0 fps and `hidden`; ghosted 60 fps and `visible`, taps work.
- **Conflict pause.** Actions wait while you are using that window.
- **Focus check.** Every action reports a verified focus check. If focus were ever taken, it is restored and the binding stops.
- **Final submission: you decide, in the conversation.** Filling fields and per-section save/confirm buttons need no confirmation. For the **final submission of a whole form** (投递简历 / 提交申请 / Apply now ...), Sidelane does not decide. The agent may press it only if you told it to in the conversation, and it must pass your exact words (`userInstruction`), which are echoed in the result. If you did not say so, the tool stops and tells the agent to ask you and wait. It must not infer permission from earlier tasks or a keep-going mode. To make the agent never submit, set `policy.reserved.mode` to `"refuse"`. Payments and orders keep their own confirmation popup either way.

**Scrolling and pickers on desktop windows.** A real mouse wheel or touchpad cannot drive a background window: Chromium accepts a wheel message only if the window really is under the pointer (`RerouteMouseWheel`), which a covered, minimized or ghosted window never is. `desktop_scroll` and `desktop_pick` therefore scroll through accessibility: IAccessible2 `scrollTo` / `scrollToPoint` on Windows, AT-SPI `Component.scroll_to` / `scroll_to_point` on Linux. The app scrolls its own containers, so no pointer moves and no focus changes. Measured in `sidelane-windows/native/win/lab/WheelLab.cs`:

| Method (Chromium window) | Scrolls | Activates the window |
| --- | --- | --- |
| IAccessible2 `scrollTo` / `scrollToPoint`, UIA `ScrollItemPattern` | yes | no (used) |
| UIA `ScrollPattern.Scroll` | yes | **yes** |
| posted `WM_MOUSEWHEEL` / `WM_MOUSEHWHEEL` (also small touchpad deltas, Ctrl = pinch) | no: dropped | - |

`desktop_pick` moves the item onto the middle (selection) row of its column. It runs a second pass, because Chromium refreshes the positions of outer containers lazily. Tapping a picker item instead only scrolls it to an edge. Pinch zoom has no accessibility equivalent, so there is none on desktop windows; in the browser, `browser_pinch` does it.

On Windows, Smart App Control (if turned on) refuses to run the locally compiled helper; the desktop tools then say so.

On Windows the core loads `sidelane-windows` automatically when it is installed globally. Alternatively, point `"nativeHost"` in `~/.sidelane/config.json` (or `SIDELANE_NATIVE_HOST`) to its `dist/index.js`. A host for another platform is any module exporting `createHost()` (see `NativeHostModule`).

### Next to other computer-use tools

DeepSeek Harness 0.3 ships its own computer use (`cua`, on by default). Its "level 4, no interruption" route uses UI Automation patterns and posted mouse and keyboard messages. Sidelane's A/B lab ([`sidelane-windows/native/win/lab/ab`](https://github.com/imBlanker/sidelane-windows/tree/main/native/win/lab/ab)) runs both tools on the same Chromium page on an invisible desktop and counts how often the target window gets activated:

| Action (Chromium page) | Sidelane | DeepSeek Harness cua 0.3.0-rc.3 |
| --- | --- | --- |
| press a `<button>` | works, not activated | `invoke`: works, **activated**; `click`: works, **activated** |
| press an `onclick` `<div>` | works, not activated | `invoke`: works, **activated**; `click`: works, **activated** |
| fill an `<input>` | works, not activated | `setValue`: works, **activated**; `click` + `typeText`: works, **activated** |

DeepSeek Harness's own results reported `foregroundChanged: null` in each of these cases. Its Windows provider also scrolls with the system mouse (moving your pointer), pastes through your clipboard, and has no handling for fully covered or minimized Chromium windows (they stop rendering). It has no Linux provider.

If both tools are available to an agent, keep one window to one tool. Sidelane's instructions say so, and the input monitor reports another program's input on a bound window.

## Safety model

- **Only the agent window.** The extension refuses DevTools commands for any tab outside the agent window. The agent cannot see or touch your other tabs. For conflict detection it learns only the *hostname* of the tab you are looking at.
- **No credential export.** DevTools methods are allowlisted. Cookie and storage export (`Network.getAllCookies`, `Storage.*`), `Target.*`, `Browser.*` and file upload are blocked, and only `http(s)` URLs can be opened.
- **Confirmation for commit actions.** Some actions pop up a notification (and show a red badge on the extension icon) that **you** must approve. The tool call blocks until you answer, and declining or timing out means nothing happens. Actions that need approval:
  - Clicking "Pay", "Place order", "提交订单", "立即支付", transfers, and similar.
  - Typing into password fields.
  - Any action on payment/cashier pages.

  This is a heuristic (see [`policy.ts`](src/policy/policy.ts)), not a hard boundary. The hard boundary is the payment platform's own authentication, which the agent never performs.
- **Conflict pause.** The agent pauses (up to 15 s, then fails with "Paused") in two cases:
  - You are active on the **same site** in another window, because you share one session (cart, CSRF tokens, ...).
  - You click **into the agent window**. That is how you take over: click in, act, click out.
- **Kill switch.** "Pause agent" in the popup, or clicking *Cancel* on the browser's "started debugging this browser" bar, immediately detaches the debugger and blocks all control.

## Install (from source)

Requires Node ≥ 20 and Chrome or Edge ≥ 116 (Windows, Linux or macOS).

```bash
git clone https://github.com/imBlanker/sidelane.git && cd sidelane
npm install
npm run build
node dist/cli.js token      # prints port + pairing token (creates ~/.sidelane/config.json)
```

1. **Load the extension:** open `chrome://extensions` (or `edge://extensions`), enable *Developer mode*, then *Load unpacked* and pick the `extension/` folder.
2. **Pair:** click the Sidelane icon, paste the port and token, then *Save*.
3. **Add the MCP server to your agent**, for example:

```jsonc
// Claude Code: .mcp.json / Claude Desktop: claude_desktop_config.json / most MCP clients
{
  "mcpServers": {
    "sidelane": { "command": "node", "args": ["/absolute/path/to/sidelane/dist/cli.js"] }
  }
}
```

The badge shows **ON** when the Sidelane service is running and connected, or **ON2**, **ON3** ... when several agent sessions have a window open.

**Updating from Sidelane 0.2:** the extension must be reloaded once (`chrome://extensions` → Sidelane → reload). Until then the badge shows **!**: the new service refuses the old extension (protocol 1), which would mix several agents' windows.

## Tools

| Tool | What it does |
| --- | --- |
| `browser_status` | Connection state, agent window tabs |
| `browser_navigate` | Open a URL in the agent window (created on first use, unfocused) |
| `browser_snapshot` | Accessibility-tree text with refs (`e123`); `query` / `offset` for long pages |
| `browser_click` | Click by ref (refuses when covered by an overlay unless `force`) |
| `browser_type` | Type text by ref (any language, no IME); `submit` presses Enter |
| `browser_select_option` | Choose in a native `<select>` |
| `browser_press_key` | Enter, Tab, Escape, arrows, ... |
| `browser_scroll` | Scroll like a mouse wheel, touchpad (smooth) or finger (touch events), vertical or horizontal, at the viewport or `within` an element (inner lists, carousels, maps); or bring a ref into view |
| `browser_pinch` | Two-finger touchpad pinch (pages get ctrl+wheel and zoom their content); never changes the browser's saved zoom |
| `browser_hover`, `browser_drag` | Hover menus and tooltips; drag sliders, sortable lists, resizers (captcha sliders are refused) |
| `browser_wait_for` | Wait for text to appear or disappear |
| `browser_screenshot` | JPEG of the agent tab |
| `browser_handle_dialog` | Accept or dismiss `alert` / `confirm` / `prompt` |
| `browser_tabs` | List / new / select / close agent tabs |
| `browser_back`, `browser_close` | Navigate back, close the agent window (and its popups) |
| `browser_request_handoff` | Ask the user to take over (notification with a *Take over* button) |
| `desktop_windows`, `desktop_bind`, `desktop_unbind` | Find and bind native windows, one or a group (Linux, Windows); the first bind of an app asks you |
| `desktop_snapshot`, `desktop_screenshot` | Read / capture the bound window in the background |
| `desktop_click`, `desktop_type` | Tap / set text in the background (no focus, no mouse) |
| `desktop_scroll`, `desktop_pick` | Scroll an element into view or the window / a list by pages; turn a scroll-wheel picker (date pickers) to an item - in the background, through accessibility |
| `browser_wait_for_control` | Wait until the user hands back; returns their note + what changed |

## Configuration

`~/.sidelane/config.json` (directory overridable with `SIDELANE_HOME`; `SIDELANE_PORT` and `SIDELANE_TOKEN` also work):

```jsonc
{
  "port": 47821,
  "token": "…generated…",
  "extensionIds": [],               // optional: pin the allowed extension ID(s)
  "desktop": {
    "consent": "ask",                // "ask" (default) | "allow": never ask - only for unattended test machines
    "consentTimeoutMs": 120000,      // no answer = refused, nothing saved
    "preview": true                  // live preview of windows kept working invisibly (Windows)
  },
  "policy": {
    "conflict": { "mode": "pause", "waitMs": 15000, "siteGroups": [["taobao.com", "tmall.com"]] },
    "reserved": { "enabled": true, "mode": "ask-user", "patterns": ["投递", "(提交|确认)(简历|申请|报名)"] },  // final submissions: only on your explicit instruction ("refuse": never)
    "confirm": {
      "enabled": true,
      "timeoutMs": 120000,
      "actionPatterns": ["提交订单", "\\bplace (your )?order\\b"],   // replaces the defaults
      "urlPatterns": ["^https?://([^/]*\\.)?(cashier|pay|payment)\\."],
      "confirmPasswordInput": true
    }
  }
}
```

## Platform notes

The browser layer is the same on Windows, Linux (X11 and Wayland) and macOS.

- **Keep the agent window visible.** It can be in the background or partly covered, but not minimized, on another workspace, or fully covered. Browsers stop painting hidden windows, which breaks `browser_screenshot` (snapshots and actions still work). If you want to bury it completely, start the browser with `--disable-backgrounding-occluded-windows`.
- **Linux/Wayland:** a fully covered window may stop receiving frame callbacks from the compositor. A second monitor or a screen corner is the robust choice. (Behaviour on Linux has not been verified on real hardware yet. CI runs the end-to-end tests on Ubuntu headless.)
- **Popup windows** opened by sites via `window.open` are normal browser windows and may take focus. Links with `target=_blank` open as tabs in the agent window.
- **Cross-origin iframes** (embedded payment widgets, some logins) are not in the snapshot. In practice those are hand-over points to the user.

## Development

```bash
npm test            # unit tests (policy, snapshot renderer, bridge auth, session logic with a fake bridge)
npm run test:e2e    # real Chromium + real extension (downloads Playwright Chromium on first use:
                    #   npx playwright install chromium)
npm run typecheck
npm run icons       # regenerate extension icons
```

The E2E suite checks these things:

- Session sharing with an HttpOnly cookie.
- Typing CJK text, selecting and clicking via refs.
- Approve and deny confirmations, and the password-field gate.
- Overlay detection and JS dialogs.
- Screenshots.
- The extension boundary: the CDP allowlist, agent-window-only control and the pause switch.

It runs headless, so it **cannot** verify OS focus behaviour. Check that by hand: start a long agent task, type in another app, and confirm that nothing jumps.

## Roadmap

See the [design notes](docs/design.zh-CN.md) for the overall design.

1. Browser: done (Chromium browsers).
2. Desktop apps in place: done for Linux (AT-SPI) and Windows (MSAA, `sidelane-windows`).
3. Next: one-click takeover for desktop windows; screenshots on Wayland through the KWin/portal screenshot APIs with the user's consent.
4. Android via ADB: virtual displays (`scrcpy --new-display`). Same user and same app data, so logins are shared and the main screen is untouched.
5. Same-user virtual displays on Linux (headless Wayland compositors) for apps that must run off-screen; a "foreground lease" as the last resort.

## Community

[LINUX DO](https://linux.do/) · A community built on sincerity, kindness, solidarity, and professionalism.

## License

MIT
