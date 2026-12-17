#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.js';
import { BrowserSession } from './browser/session.js';
import { configDir, loadConfig } from './config.js';
import { join } from 'node:path';
import { DesktopSession } from './native/desktop.js';
import { createNativeHost } from './native/hosts.js';
import type { NativeHost } from './native/protocol.js';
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

  // Native desktop control: AT-SPI on Linux (built in), MSAA on Windows (sidelane-windows plugin).
  // The host is started lazily on first use.
  let host: Promise<NativeHost> | null = null;
  const getHost = (): Promise<NativeHost> => {
    host ??= createNativeHost({ binDir: join(configDir(), 'bin'), module: config.nativeHost }).catch((e) => {
      host = null;
      throw e;
    });
    return host;
  };
  const desktop = new DesktopSession(getHost, config.policy);

  const server = createMcpServer(session, version(), desktop);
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
