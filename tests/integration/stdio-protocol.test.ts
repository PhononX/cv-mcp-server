import { ChildProcess, spawn } from 'node:child_process';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * The stdio server as an npm user's MCP client runs it: a real child process
 * speaking JSON-RPC over stdin and stdout, with a local fake upstream API.
 *
 * Runs the TypeScript source through ts-node, because CI tests before it
 * builds.
 */

type JsonRpcMessage = {
  id?: number;
  result?: Record<string, never> & {
    protocolVersion?: string;
    capabilities?: unknown;
    tools?: unknown[];
    isError?: boolean;
    content?: Array<{ text: string }>;
  };
};

const ROOT = path.resolve(__dirname, '../..');
const PAT = 'cv_pat_test';
const STARTUP_TIMEOUT_MS = 30_000;

let child: ChildProcess;
let upstream: http.Server;
let stdout = '';
let stderr = '';
const upstreamCalls: Array<{ url?: string; authorization?: string }> = [];
const waiting = new Map<number, (message: JsonRpcMessage) => void>();
let nextId = 0;

const send = (message: object) =>
  child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

const call = (method: string, params: object = {}) =>
  new Promise<JsonRpcMessage>((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, resolve);
    child.once('exit', (code) =>
      reject(new Error(`stdio server exited (code ${code}): ${stderr}`)),
    );
    send({ id, method, params });
  });

let initialized: JsonRpcMessage;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    upstreamCalls.push({
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.setHeader('content-type', 'application/json');
    res.end('[]');
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, '127.0.0.1', resolve),
  );
  const { port } = upstream.address() as AddressInfo;

  child = spawn(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', 'src/transports/stdio/stdio.ts'],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        CARBON_VOICE_BASE_URL: `http://127.0.0.1:${port}`,
        CARBON_VOICE_PAT: PAT,
        // LOG_TRANSPORT stays at its default, as npm users run it.
        LOG_LEVEL: 'debug',
        LOG_DIR: path.join(os.tmpdir(), 'cv-mcp-stdio-test'),
      },
    },
  );
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  let buffered = '';
  child.stdout!.on('data', (chunk) => {
    stdout += chunk;
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop()!;
    for (const line of lines) {
      try {
        const message = JSON.parse(line) as JsonRpcMessage;
        waiting.get(message.id!)?.(message);
      } catch {
        // Not JSON: the stdout test below reports it.
      }
    }
  });

  initialized = await call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  send({ method: 'notifications/initialized' });
}, STARTUP_TIMEOUT_MS);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  await new Promise((resolve) => upstream.close(resolve));
});

describe('stdio server', () => {
  it('answers initialize', () => {
    expect(initialized.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: true } },
    });
  });

  it('lists its tools', async () => {
    const { result } = await call('tools/list');

    expect(result!.tools!.length).toBeGreaterThan(0);
  });

  it('runs a tool call upstream with the configured credential', async () => {
    const { result } = await call('tools/call', {
      name: 'get_messages',
      arguments: { message_ids: ['msg_1'] },
    });

    expect(result!.isError).toBeFalsy();
    expect(JSON.parse(result!.content![0].text)).toEqual({
      results: [],
      missing_ids: ['msg_1'],
    });
    expect(upstreamCalls).toEqual([
      { url: '/v6/messages/by-ids', authorization: `Bearer ${PAT}` },
    ]);
  });

  it('writes nothing but JSON-RPC to stdout with default logging', async () => {
    await call('ping');

    const lines = stdout.split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    }
  });
});
