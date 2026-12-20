#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.js';
import { BrowserSession } from './browser/session.js';
import { configDir, loadConfig } from './config.js';
import { join } from 'node:path';
import { ConsentStore } from './native/consent.js';
import { prepareIdleDesktop } from './native/idle-switch.js';
import { DesktopSession } from './native/desktop.js';
import { linuxChannel, windowsProxy } from './native/remote-consent.js';
import { createNativeHost, remotePrompter, spawnDetached } from './native/hosts.js';
import type { NativeHost } from './native/protocol.js';
import { RemoteBridge, RemoteHost, ServiceClient, SidelaneService, serviceAddress } from './native/service.js';
import { createMcpServer } from './mcp.js';
import { WS_PATH } from './protocol.js';

// stdout belongs to the MCP protocol: log to stderr only.
const log = (msg: string) => process.stderr.write(`[sidelane] ${msg}\n`);

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const HELP = `sidelane ${version()} — let an AI agent use your real browser session without stealing focus

Usage:
  sidelane            Start the MCP server (stdio). This is what you put in your agent's MCP config.
  sidelane serve      Same as above.
  sidelane remote <ssh-host> [/absolute/path/to/dist/cli.js]   Windows: Linux MCP over SSH; ask here.
  sidelane token      Print the port and pairing token to paste into the browser extension.
  sidelane consent    List the apps you allowed / denied for desktop control.
  sidelane consent allow|deny <exe path>   Remember a decision without being asked.
  sidelane consent revoke <exe path, file name or app name>   Forget a decision (you will be asked again).
  sidelane xwayland <app> [args...]   Linux: launch one app for experimental background typing (isolated GTK IME).
  sidelane --version

Config: ~/.sidelane/config.json (override dir with SIDELANE_HOME; SIDELANE_PORT, SIDELANE_TOKEN also work).
`;

async function serve(remote = false): Promise<void> {
  const { config, path, created } = loadConfig();
  if (created) log(`created ${path} with a new pairing token — run \`sidelane token\` to pair the extension`);

  // Everything that needs one owner per desktop (the browser extension's connection, the native helper)
  // lives in the shared Sidelane service, started on first use and shared by all agent sessions.
  const home = configDir();
  const binDir = join(home, 'bin');
  const client = new ServiceClient({
    address: serviceAddress(home, version()),
    token: config.token,
    sessionId: randomUUID(),
    label: `agent, pid ${process.pid}`,
    spawn: () => spawnDetached({ binDir, module: config.nativeHost }, process.execPath, [CLI, 'service']),
  });
  // Connect now, so the extension can open this session's agent window as soon as the agent asks.
  client.ensure().catch((e) => log(`Sidelane service: ${(e as Error).message} (retrying)`));
  const session = new BrowserSession(new RemoteBridge(client), config.policy);

  // Native desktop control: AT-SPI on Linux (built in), MSAA on Windows (sidelane-windows plugin).
  let host: Promise<NativeHost> | null = null;
  const getHost = (): Promise<NativeHost> => {
    host ??= RemoteHost.create(client).catch((e) => {
      host = null;
      throw e;
    });
    return host;
  };
  const wire = remote ? linuxChannel(() => void shutdown()) : undefined;
  const desktop = new DesktopSession(getHost, config.policy, {
    remotePrompt: wire?.ask,
    idleSwitch: wire && config.desktop.remoteIdleSwitch.length
      ? { apps: config.desktop.remoteIdleSwitch, prepare: prepareIdleDesktop } : undefined,
    consent: { mode: config.desktop.consent, timeoutMs: config.desktop.consentTimeoutMs, store: new ConsentStore(join(home, 'consent.json')) },
  });

  const server = createMcpServer(session, version(), desktop);
  server.server.oninitialized = () => {
    const name = server.server.getClientVersion()?.name;
    if (name) client.setLabel(`${name}, pid ${process.pid}`);
  };
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    // Give every bound window back its previous state; the service releases this session's browser
    // domain when the connection closes (it does that too if this process is killed).
    await desktop.close();
    client.close();
    process.exit(0);
  }
  await server.connect(new StdioServerTransport(wire?.input, wire?.output));
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const CLI = fileURLToPath(import.meta.url);

/** The shared Sidelane service (started detached by the first agent session). */
async function sidelaneService(): Promise<void> {
  const { config } = loadConfig();
  const home = configDir();
  const logFile = join(home, 'service.log');
  const log = (msg: string) => {
    try {
      if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) renameSync(logFile, `${logFile}.old`);
      appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${msg}\n`);
    } catch {
      /* logging is best effort */
    }
  };
  const bridge = new Bridge({
    port: config.port,
    token: config.token,
    extensionIds: config.extensionIds,
    serverVersion: version(),
    log,
  });
  let bridgeTimer: NodeJS.Timeout | null = null;
  const service = new SidelaneService({
    address: serviceAddress(home, version()),
    token: config.token,
    bridge,
    preview: config.desktop.preview,
    createHost: () => createNativeHost({ binDir: join(home, 'bin'), module: config.nativeHost }),
    log,
    onExit: () => {
      log('idle: exiting');
      if (bridgeTimer) clearInterval(bridgeTimer);
      void bridge.stop().finally(() => process.exit(0));
    },
  });
  try {
    await service.listen();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') process.exit(0); // another one serves this desktop
    throw e;
  }
  log(`service ${version()} listening`);
  // The extension port may still be held (e.g. by an older Sidelane until its sessions end): keep trying.
  const startBridge = async () => {
    try {
      await bridge.start();
      bridge.listenError = undefined;
      if (bridgeTimer) clearInterval(bridgeTimer);
      bridgeTimer = null;
    } catch (e) {
      log(`cannot listen on 127.0.0.1:${config.port} (${(e as Error).message}); retrying`);
      bridgeTimer ??= setInterval(() => void startBridge(), 5_000);
    }
  };
  await startBridge();
  const stop = () => void service.stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function consentCommand(args: string[]): void {
  const store = new ConsentStore(join(configDir(), 'consent.json'));
  const [action, target] = args;
  if (!action || action === 'list') {
    const all = store.list();
    if (!all.length) process.stdout.write('No remembered decisions: agents must ask you before operating any app.\n');
    for (const [, r] of all) process.stdout.write(`${r.decision === 'allow' ? 'ALLOW' : 'DENY '}  ${r.app}  ${r.exePath}  (${r.savedAt})\n`);
    return;
  }
  if (!target) throw new Error(`usage: sidelane consent ${action} <exe path | file name | app name>`);
  if (action === 'revoke') {
    const gone = store.remove(target);
    process.stdout.write(gone.length ? `Forgot ${gone.length} decision(s); agents will ask you again.\n` : `No decision matches ${target}.\n`);
    return;
  }
  if (action !== 'allow' && action !== 'deny') throw new Error(`unknown consent action: ${action}`);
  const exePath = target;
  const app = exePath.split(/[\\/]/).pop() ?? exePath;
  store.set(ConsentStore.appId({ exePath, app }), { decision: action, app, exePath });
  process.stdout.write(`${action === 'allow' ? 'Allowed' : 'Denied'} ${exePath} for all agent sessions.\n`);
}

function printToken(): void {
  const { config, path } = loadConfig();
  process.stdout.write(
    `Paste these into the Sidelane extension popup:\n\n  Port:  ${config.port}\n  Token: ${config.token}\n\n` +
      `(WebSocket: ws://127.0.0.1:${config.port}${WS_PATH}, config: ${path})\n`,
  );
}

const cmd = process.argv[2] ?? 'serve';
switch (cmd) {
  case 'remote': {
    const [, , , destination, cli] = process.argv;
    if (!destination || process.argv.length > 5) throw new Error('Usage: sidelane remote <ssh-host> [/absolute/path/to/dist/cli.js]');
    const ask = await remotePrompter(loadConfig().config.nativeHost);
    const binDir = join(configDir(), 'bin');
    await windowsProxy(destination, cli, (req, signal) => ask({ binDir, destination, signal }, req));
    break;
  }
  case 'serve-ssh':
  case 'serve':
    serve(cmd === 'serve-ssh').catch((e) => {
      log(`fatal: ${(e as Error).stack ?? e}`);
      process.exit(1);
    });
    break;
  case 'token':
  case 'pair':
    printToken();
    break;
  case 'service':
  case 'desktop-service':
    sidelaneService().catch((e) => {
      process.stderr.write(`[sidelane] service: ${(e as Error).stack ?? e}\n`);
      process.exit(1);
    });
    break;
  case 'xwayland': {
    if (process.platform !== 'linux' || !process.argv[3] || process.argv[3].startsWith('-')) {
      process.stderr.write('Linux only. Usage: sidelane xwayland <app> [args...]\n');
      process.exit(2);
    }
    const launcher = fileURLToPath(new URL('../native/linux/sidelane_xwayland.py', import.meta.url));
    const child = spawnSync(process.env.SIDELANE_PYTHON || 'python3', [launcher, ...process.argv.slice(3)], { stdio: 'inherit' });
    if (child.error) log(child.error.message);
    process.exitCode = child.status ?? 1;
    break;
  }
  case 'consent':
    try {
      consentCommand(process.argv.slice(3));
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      process.exit(2);
    }
    break;
  case '-v':
  case '--version':
    process.stdout.write(version() + '\n');
    break;
  case '-h':
  case '--help':
  case 'help':
    process.stdout.write(HELP);
    break;
  default:
    process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
    process.exit(2);
}
