import http from 'node:http';
import { AddressInfo } from 'node:net';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

/**
 * What a client sees on the wire from the stateless HTTP transport, the one
 * production runs. The app, the MCP server and the SDK transport are all real,
 * so a change in SDK behaviour shows up here; only the upstream API is faked.
 */

const mockGetMessagesByIds = jest.fn();

jest.mock('../../src/cv-api', () => ({
  getCarbonVoiceAPI: () => ({ getMessagesByIds: mockGetMessagesByIds }),
  getCarbonVoiceApiStatus: jest.fn(),
}));

const TOKEN = jwt.sign(
  { sub: 'alice', client_id: 'client', scope: 'mcp:read mcp:write' },
  'test-secret',
  { expiresIn: '1h' },
);

const MCP_ACCEPT = 'application/json, text/event-stream';

let app: Express;

beforeAll(() => {
  // Required after the mocks are registered, as in mcp-protocol.test.ts.
  app = require('../../src/transports/http/streamable-stateless').default;
});

const post = (body: object, headers: Record<string, string> = {}) =>
  request(app)
    .post('/')
    .set({
      Accept: MCP_ACCEPT,
      Authorization: `Bearer ${TOKEN}`,
      ...headers,
    })
    .timeout(5_000)
    .send(body);

const initialize = (protocolVersion: string) =>
  post({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  });

const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

describe('protocol version', () => {
  // Written out rather than imported from the SDK: dropping one of these cuts
  // off clients that still send it, which an SDK upgrade must not do silently.
  const SUPPORTED = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

  it.each(SUPPORTED)('initialize agrees to %s', async (version) => {
    const res = await initialize(version);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['mcp-session-id']).toBeUndefined();
    expect(res.body.result.protocolVersion).toBe(version);
  });

  it('initialize offers a supported version to a client that asks for an unknown one', async () => {
    const res = await initialize('2099-01-01');

    expect(res.status).toBe(200);
    expect(SUPPORTED).toContain(res.body.result.protocolVersion);
  });

  it('advertises tools and nothing it does not serve', async () => {
    const res = await initialize('2025-06-18');

    expect(res.body.result.capabilities).toEqual({
      tools: { listChanged: true },
    });
  });

  it.each(SUPPORTED)('serves requests that send the %s header', async (v) => {
    const res = await post(ping(1), { 'mcp-protocol-version': v });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('serves a request without the header, as older clients send it', async () => {
    const res = await post(LIST_TOOLS);

    expect(res.status).toBe(200);
    expect(res.body.result.tools.length).toBeGreaterThan(0);
  });

  it('answers 400 to an unknown version header', async () => {
    const res = await post(ping(1), { 'mcp-protocol-version': '2099-01-01' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Unsupported protocol version/);
  });
});

describe('Accept and Content-Type headers', () => {
  it.each(['application/json', 'text/event-stream', '*/*'])(
    'answers 406 when Accept is only %s',
    async (accept) => {
      const res = await post(ping(1), { Accept: accept });

      expect(res.status).toBe(406);
      expect(res.body.error.message).toMatch(/Not Acceptable/);
    },
  );

  it('accepts a charset on the JSON content type', async () => {
    const res = await post(ping(1), {
      'Content-Type': 'application/json; charset=utf-8',
    });

    expect(res.status).toBe(200);
  });

  it('answers 415 to a body that is not JSON', async () => {
    const res = await request(app)
      .post('/')
      .set({
        Accept: MCP_ACCEPT,
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'text/plain',
      })
      .send(JSON.stringify(ping(1)));

    expect(res.status).toBe(415);
  });
});

describe('batches', () => {
  const batch = (size: number) =>
    Array.from({ length: size }, (_, i) => ping(i));

  it('answers every request of a 100-message batch', async () => {
    const res = await post(batch(100));

    expect(res.status).toBe(200);
    expect(res.body.map((r: { id: number }) => r.id)).toEqual(
      batch(100).map((r) => r.id),
    );
  });

  it('answers 400 to a batch of 101 messages', async () => {
    const res = await post(batch(101));

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/must not exceed 100/);
  });
});

describe('invalid tool arguments', () => {
  it('come back as a tool result with isError, without an upstream call', async () => {
    const res = await post({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'get_messages', arguments: {} },
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 7, result: { isError: true } });
    expect(res.body.result.content[0].text).toContain('message_ids');
    expect(mockGetMessagesByIds).not.toHaveBeenCalled();
  });
});

describe('client disconnect', () => {
  it('closes the transport while the tool call is still running', async () => {
    let finishUpstream!: () => void;
    const upstreamCalled = new Promise<void>((called) => {
      mockGetMessagesByIds.mockImplementation(() => {
        called();
        return new Promise((resolve) => {
          finishUpstream = () => resolve([]);
        });
      });
    });
    const closed = new Promise<void>((resolve) => {
      jest
        .spyOn(StreamableHTTPServerTransport.prototype, 'close')
        .mockImplementation(async () => resolve());
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const client = http.request({
      port: (server.address() as AddressInfo).port,
      host: '127.0.0.1',
      method: 'POST',
      headers: {
        Accept: MCP_ACCEPT,
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
    });
    client.on('error', () => undefined); // The abort below, as intended.
    client.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_messages', arguments: { message_ids: ['m-1'] } },
      }),
    );

    try {
      await upstreamCalled;
      client.destroy();
      const outcome = await Promise.race([
        closed.then(() => 'closed'),
        new Promise((resolve) => setTimeout(resolve, 1_000, 'still open')),
      ]);
      expect(outcome).toBe('closed');
    } finally {
      finishUpstream();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
