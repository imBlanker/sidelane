#!/usr/bin/env node
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.js';
import { BrowserSession } from './browser/session.js';
import { configDir, loadConfig } from './config.js';
import { join } from 'node:path';
import { ConsentStore } from './native/consent.js';
import { DesktopSession } from './native/desktop.js';
import { createNativeHost, spawnDetached } from './native/hosts.js';
import type { NativeHost } from './native/protocol.js';
import { DesktopService, RemoteHost, serviceAddress } from './native/service.js';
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
  sidelane token      Print the port and pairing token to paste into the browser extension.
  sidelane consent    List the apps you allowed / denied for desktop control.
  sidelane consent allow|deny <exe path>   Remember a decision without being asked.
  sidelane consent revoke <exe path, file name or app name>   Forget a decision (you will be asked again).
  sidelane --version

Config: ~/.sidelane/config.json (override dir with SIDELANE_HOME; SIDELANE_PORT, SIDELANE_TOKEN also work).
`;

async function serve(): Promise<void> {
  const { config, path, created } = loadConfig();
  if (created) log(`created ${path} with a new pairing token — run \`sidelane token\` to pair the extension`);

  const bridge = new Bridge({
    port: config.port,
    token: config.token,
    extensionIds: config.extensionIds,
    serverVersion: version(),
    log,
  });
  try {
    await bridge.start();
  } catch (e) {
    // Keep serving MCP so the agent gets a clear error instead of a dead server.
    log(`cannot listen on 127.0.0.1:${config.port} (${(e as Error).message}). Is another Sidelane server running?`);
  }

  const session = new BrowserSession(bridge, config.policy);

  // Native desktop control: AT-SPI on Linux (built in), MSAA on Windows (sidelane-windows plugin), run by
  // the shared desktop service (one per user desktop, shared by all agent sessions; started on first use).
  const home = configDir();
  const binDir = join(home, 'bin');
  let host: Promise<NativeHost> | null = null;
  let clientName = 'agent';
  const getHost = (): Promise<NativeHost> => {
    host ??= RemoteHost.connect({
      address: serviceAddress(home, version()),
      token: config.token,
      label: `${clientName}, pid ${process.pid}`,
      spawn: () => spawnDetached({ binDir, module: config.nativeHost }, process.execPath, [CLI, 'desktop-service']),
    }).catch((e) => {
      host = null;
      throw e;
    });
    return host;
  };
  const desktop = new DesktopSession(getHost, config.policy, {
    consent: { mode: config.desktop.consent, timeoutMs: config.desktop.consentTimeoutMs, store: new ConsentStore(join(home, 'consent.json')) },
  });

  const server = createMcpServer(session, version(), desktop);
  server.server.oninitialized = () => {
    clientName = server.server.getClientVersion()?.name ?? clientName;
  };
  await server.connect(new StdioServerTransport());

  const shutdown = async () => {
    await desktop.close(); // give every bound window back its previous state
    if (host) (await host.catch(() => null))?.close();
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const CLI = fileURLToPath(import.meta.url);

/** The shared desktop service (started detached by the first agent session that uses desktop tools). */
async function desktopService(): Promise<void> {
  const { config } = loadConfig();
  const home = configDir();
  const logFile = join(home, 'desktop-service.log');
  const log = (msg: string) => {
    try {
      if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) renameSync(logFile, `${logFile}.old`);
      appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${msg}\n`);
    } catch {
      /* logging is best effort */
    }
  };
  const service = new DesktopService({
    address: serviceAddress(home, version()),
    token: config.token,
    preview: config.desktop.preview,
    createHost: () => createNativeHost({ binDir: join(home, 'bin'), module: config.nativeHost }),
    log,
    onExit: () => {
      log('idle: exiting');
      process.exit(0);
    },
  });
  try {
    await service.listen();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') process.exit(0); // another one serves this desktop
    throw e;
  }
  log(`desktop service ${version()} listening`);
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
  case 'serve':
    serve().catch((e) => {
      log(`fatal: ${(e as Error).stack ?? e}`);
      process.exit(1);
    });
    break;
  case 'token':
  case 'pair':
    printToken();
    break;
  case 'desktop-service':
    desktopService().catch((e) => {
      process.stderr.write(`[sidelane] desktop service: ${(e as Error).stack ?? e}\n`);
      process.exit(1);
    });
    break;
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
