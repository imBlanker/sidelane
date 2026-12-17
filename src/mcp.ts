import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ActionResult, BrowserSession } from './browser/session.js';
import type { DesktopSession } from './native/desktop.js';
import { SUPPORTED_KEYS } from './browser/keys.js';

const REF = z.string().describe('Element ref from browser_snapshot, e.g. "e123".');
const REASON = z
  .string()
  .optional()
  .describe('Why you are doing this. Shown to the user if the action needs their confirmation.');

function text(t: string): CallToolResult {
  return { content: [{ type: 'text', text: t }] };
}

function action(r: ActionResult): CallToolResult {
  return text([...r.warnings, r.text].join('\n'));
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
  }
}

const INSTRUCTIONS = `Sidelane lets you operate the user's own browser (same profile, same logins) inside a separate,
unfocused "agent window" so the user can keep working. Workflow: browser_navigate -> browser_snapshot ->
act with refs (browser_click / browser_type / ...) -> browser_snapshot again to observe.
- Refs ("e123") come from the latest snapshot; take a new snapshot after the page changes.
- Sensitive actions (pay, place order, transfer, typing passwords, any action on payment pages) pop up a
  confirmation for the user; the call blocks until they answer. If they decline, do not retry.
- If the user is active on the same site, actions pause and may fail with "Paused"; wait and retry later.
- Control domain: tabs and popup windows that pages in the agent window open (target=_blank, OAuth/payment
  popups) are adopted automatically and reported in tool results; use browser_tabs to switch to them.
  You cannot see or touch the user's other tabs. Native apps launched by a page are outside your control.
- The user can take over the whole domain with one click and hand it back later. While they hold control,
  every action fails with "taken over": call browser_wait_for_control, then take a fresh snapshot.
- For captchas, logins needing the user's secrets, file uploads, or anything you should not do yourself,
  call browser_request_handoff with a clear reason, then browser_wait_for_control.
- Forms: filling fields and per-section save/confirm buttons are fine without asking. The FINAL submission
  of a whole form/application (e.g. 投递简历, 提交申请) is reserved for the user personally: never click it;
  when everything is ready, tell the user. Tools refuse such buttons.

Desktop apps (Windows, Linux; e.g. WeChat mini-programs such as 粤就业): desktop_windows -> desktop_bind
-> desktop_snapshot -> desktop_click / desktop_type with refs ("w12") -> desktop_snapshot again.
- Actions use accessibility actions only and never take the user's focus; each result says so (verified).
- Windows may be covered, minimized or fullscreen-hidden: they are kept working invisibly while you act and
  restored afterwards. Do not ask the user to rearrange windows. If the user is using a window, actions pause.
- A group: desktop_bind {add:true} binds more windows (slots A, B, ...); desktop_snapshot {window} picks one;
  refs stay valid per window until that window's next snapshot.
- In mini-programs, opening/closing a picker can re-render the page and drop UNSAVED input: save a section
  before opening pickers of other fields, and re-check values with a snapshot/screenshot.`;

export function createMcpServer(session: BrowserSession, version: string, desktop?: DesktopSession): McpServer {
  const server = new McpServer({ name: 'sidelane', version }, { instructions: INSTRUCTIONS });
  if (desktop) registerDesktopTools(server, desktop);

  server.registerTool(
    'browser_status',
    {
      title: 'Status',
      description: 'Show whether the browser extension is connected, and list the agent window tabs.',
      annotations: { readOnlyHint: true },
    },
    () => guarded(async () => text(await session.status())),
  );

  server.registerTool(
    'browser_navigate',
    {
      title: 'Navigate',
      description:
        "Open a URL in the agent window (created on first use, unfocused, inside the user's own browser profile so existing logins apply).",
      inputSchema: {
        url: z.string().describe('URL to open; "https://" is added if missing.'),
        newTab: z.boolean().optional().describe('Open in a new tab of the agent window.'),
      },
    },
    ({ url, newTab }) => guarded(async () => action(await session.navigate(url, { newTab }))),
  );

  server.registerTool(
    'browser_back',
    { title: 'Back', description: 'Go back one page in the current agent tab.' },
    () => guarded(async () => action(await session.back())),
  );

  server.registerTool(
    'browser_snapshot',
    {
      title: 'Snapshot',
      description:
        'Read the current page as an accessibility tree with element refs. Long pages are paginated: use offset, or query to find specific text.',
      inputSchema: {
        mode: z
          .enum(['full', 'interactive'])
          .optional()
          .describe('full (default): elements + text; interactive: only actionable elements and headings.'),
        query: z.string().optional().describe('Only return lines containing this text (case-insensitive).'),
        offset: z.number().int().min(0).optional().describe('Line offset for pagination.'),
        maxChars: z.number().int().min(1000).max(60000).optional().describe('Max output size (default 15000).'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guarded(async () => text(await session.snapshot(args))),
  );

  server.registerTool(
    'browser_click',
    {
      title: 'Click',
      description:
        'Click an element by ref. Fails if the element is covered by an overlay unless force=true. Sensitive clicks require user confirmation.',
      inputSchema: { ref: REF, reason: REASON, force: z.boolean().optional() },
    },
    ({ ref, reason, force }, extra) => guarded(async () => action(await session.click(ref, { reason, force }, extra.signal))),
  );

  server.registerTool(
    'browser_type',
    {
      title: 'Type',
      description:
        'Type text into an input/textarea/contenteditable by ref (replaces existing text unless clear=false). Works with any language, no IME involved.',
      inputSchema: {
        ref: REF,
        text: z.string(),
        clear: z.boolean().optional().describe('Replace existing content (default true).'),
        submit: z.boolean().optional().describe('Press Enter afterwards.'),
        reason: REASON,
      },
    },
    ({ ref, text: t, clear, submit, reason }, extra) =>
      guarded(async () => action(await session.type(ref, t, { clear, submit, reason }, extra.signal))),
  );

  server.registerTool(
    'browser_select_option',
    {
      title: 'Select option',
      description: 'Choose an option of a native <select> element (by value or visible text).',
      inputSchema: { ref: REF, option: z.string(), reason: REASON },
    },
    ({ ref, option, reason }, extra) => guarded(async () => action(await session.selectOption(ref, option, { reason }, extra.signal))),
  );

  server.registerTool(
    'browser_press_key',
    {
      title: 'Press key',
      description: `Press a key in the page (focused element). Supported: ${SUPPORTED_KEYS.join(', ')}.`,
      inputSchema: { key: z.string(), reason: REASON },
    },
    ({ key, reason }, extra) => guarded(async () => action(await session.pressKey(key, { reason }, extra.signal))),
  );

  server.registerTool(
    'browser_scroll',
    {
      title: 'Scroll',
      description: 'Scroll the page (mouse wheel at the viewport center), or scroll an element into view by ref.',
      inputSchema: {
        direction: z.enum(['up', 'down']).optional(),
        amount: z.number().int().min(50).max(5000).optional().describe('Pixels (default 600).'),
        ref: REF.optional(),
      },
    },
    ({ direction, amount, ref }) => guarded(async () => action(await session.scroll(direction ?? 'down', amount, ref))),
  );

  server.registerTool(
    'browser_wait_for',
    {
      title: 'Wait',
      description: 'Wait for text to appear or disappear on the page, or just wait some milliseconds.',
      inputSchema: {
        text: z.string().optional(),
        textGone: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(120000).optional(),
        ms: z.number().int().min(0).max(60000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guarded(async () => text(await session.waitFor(args))),
  );

  server.registerTool(
    'browser_screenshot',
    {
      title: 'Screenshot',
      description: 'JPEG screenshot of the agent tab viewport. Prefer browser_snapshot for acting; use this to check visual layout.',
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const s = await session.screenshot();
        return { content: [{ type: 'image', data: s.data, mimeType: s.mimeType }] };
      }),
  );

  server.registerTool(
    'browser_handle_dialog',
    {
      title: 'Handle dialog',
      description: 'Accept or dismiss a JavaScript alert/confirm/prompt dialog in the agent tab.',
      inputSchema: { accept: z.boolean(), promptText: z.string().optional() },
    },
    ({ accept, promptText }) => guarded(async () => text(await session.handleDialog(accept, promptText))),
  );

  server.registerTool(
    'browser_tabs',
    {
      title: 'Tabs',
      description: 'List, open, select or close tabs of the agent window. The marked (*) tab is the one you act on.',
      inputSchema: {
        action: z.enum(['list', 'new', 'select', 'close']),
        tabId: z.number().int().optional(),
        url: z.string().optional().describe('For action=new.'),
      },
    },
    ({ action: a, tabId, url }) => guarded(async () => text(await session.tabsAction(a, { tabId, url }))),
  );

  server.registerTool(
    'browser_request_handoff',
    {
      title: 'Ask the user to take over',
      description:
        'Ask the user to take over the agent window (notification with a "Take over" button). Use for captchas, ' +
        'file uploads, logins that need their secrets, or decisions that are theirs. Then call browser_wait_for_control.',
      inputSchema: { reason: z.string().describe('What you need the user to do, in their language.') },
    },
    ({ reason }) => guarded(async () => text(await session.requestHandoff(reason))),
  );

  server.registerTool(
    'browser_wait_for_control',
    {
      title: 'Wait for control',
      description:
        'Block until the user hands control of the agent window back (or the timeout passes). Returns their note ' +
        'and what changed (tabs opened/closed, URLs) while they had control.',
      inputSchema: {
        timeoutMs: z.number().int().min(1000).max(1_800_000).optional().describe('Default 300000 (5 min).'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ timeoutMs }, extra) => guarded(async () => text(await session.waitForControl(timeoutMs, extra.signal))),
  );

  server.registerTool(
    'browser_close',
    { title: 'Close agent window', description: 'Close the agent window when the task is done.' },
    () => guarded(async () => text(await session.closeWindow())),
  );

  return server;
}

const WREF = z.string().describe('Element ref from desktop_snapshot, e.g. "w12".');

function registerDesktopTools(server: McpServer, desktop: DesktopSession): void {
  server.registerTool(
    'desktop_windows',
    {
      title: 'List windows',
      description: 'List top-level windows (incl. minimized; optionally filtered by title) to find the ones to bind.',
      inputSchema: { query: z.string().optional().describe('Part of the window title, e.g. "粤就业".') },
      annotations: { readOnlyHint: true },
    },
    ({ query }) => guarded(async () => text(await desktop.listWindows(query))),
  );

  server.registerTool(
    'desktop_bind',
    {
      title: 'Bind a window',
      description:
        'Bind a native window (e.g. a WeChat mini-program); only bound windows are ever touched. Replaces the group, or ' +
        'joins it with add=true. Use the exact title; add exe/app (e.g. "WeChatAppEx.exe") to be strict. The window may ' +
        'be covered or minimized.',
      inputSchema: {
        title: z.string(),
        exe: z.string().optional().describe('Executable (Windows) or application name (Linux).'),
        add: z.boolean().optional().describe('Add to the bound group instead of replacing it.'),
      },
    },
    ({ title, exe, add }) => guarded(async () => text(await desktop.bind(title, exe, { add }))),
  );

  server.registerTool(
    'desktop_snapshot',
    {
      title: 'Read window',
      description:
        'Read a bound window as text with refs (w1, w2, ...). Text fields show the label before them and their value. ' +
        "Refs of a window are valid until that window's next snapshot.",
      inputSchema: {
        window: z.string().optional().describe('Slot letter (A, B, ...) or title of a bound window; default: the current one.'),
        query: z.string().optional(),
        offset: z.number().int().min(0).optional(),
        maxChars: z.number().int().min(1000).max(60000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    (args) => guarded(async () => text(await desktop.snapshot(args))),
  );

  server.registerTool(
    'desktop_click',
    {
      title: 'Tap',
      description:
        'Tap an element of the bound window by ref, in the background (no focus, no mouse). Per-section save/confirm is ' +
        'allowed; the final submission of a whole form is refused (reserved for the user).',
      inputSchema: { ref: WREF, reason: z.string().optional() },
    },
    ({ ref, reason }) => guarded(async () => text(await desktop.click(ref, { reason }))),
  );

  server.registerTool(
    'desktop_type',
    {
      title: 'Type',
      description: 'Set the text of an input field of the bound window by ref (replaces its content; any language).',
      inputSchema: { ref: WREF, text: z.string() },
    },
    ({ ref, text: t }) => guarded(async () => text(await desktop.type(ref, t))),
  );

  server.registerTool(
    'desktop_screenshot',
    {
      title: 'Screenshot window',
      description: 'PNG of a bound window, captured in the background (also while covered or minimized). Windows only.',
      inputSchema: { window: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ window }) =>
      guarded(async () => {
        const s = await desktop.screenshot(window);
        const content: CallToolResult['content'] = [{ type: 'image', data: s.png, mimeType: 'image/png' }];
        if (s.note) content.push({ type: 'text', text: s.note });
        return { content };
      }),
  );

  server.registerTool(
    'desktop_unbind',
    {
      title: 'Release window(s)',
      description: 'Release one bound window (slot or title) or all of them when done; windows get back their previous state.',
      inputSchema: { window: z.string().optional() },
    },
    ({ window }) => guarded(async () => text(await desktop.unbind(window))),
  );
}
