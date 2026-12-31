import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

/**
 * Regression test: concurrent users must only ever receive their own results.
 *
 * The session transport used to connect every session to one shared McpServer.
 * The SDK sends results through the transport connected LAST, matched only by
 * JSON-RPC id, so one user's result reached another user whose request had the
 * same id, or was lost. The app, the server and the SDK transport are all real
 * here (`tests/e2e` mocks them, which is why it could not see this); only the
 * upstream API is faked.
 */

const mockGetWhoAmI = jest.fn();

jest.mock('../../src/cv-api', () => ({
  getCarbonVoiceAPI: () => ({ getWhoAmI: mockGetWhoAmI }),
  getCarbonVoiceApiStatus: jest.fn(),
}));

const RESPONSE_TIMEOUT_MS = 2000;

const tokenFor = (user: string) =>
  jwt.sign(
    { sub: user, client_id: 'client', scope: 'mcp:read mcp:write' },
    'test-secret',
    { expiresIn: '1h' },
  );

const post = (app: Express, user: string, body: object, sessionId?: string) => {
  const req = request(app)
    .post('/')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${tokenFor(user)}`)
    .timeout(RESPONSE_TIMEOUT_MS);
  return sessionId
    ? req.set('mcp-session-id', sessionId).send(body)
    : req.send(body);
};

const initialize = async (app: Express, user: string) => {
  const res = await post(app, user, {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: user, version: '1.0.0' },
    },
  });
  expect(res.status).toBe(200);
  return res.headers['mcp-session-id'] as string | undefined;
};

const whoAmI = async (
  app: Express,
  user: string,
  id: number,
  sessionId?: string,
) => {
  const res = await post(
    app,
    user,
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'get_current_user', arguments: {} },
    },
    sessionId,
  );
  return {
    id: res.body.id,
    user: JSON.parse(res.body.result.content[0].text).id,
  };
};

describe.each([
  ['session', '../../src/transports/http/streamable'],
  ['stateless', '../../src/transports/http/streamable-stateless'],
])('%s HTTP transport isolates concurrent users', (_mode, modulePath) => {
  let app: Express;

  beforeAll(() => {
    // Required after the mocks are registered, as in mcp-protocol.test.ts.

    app = require(modulePath).default;
  });

  afterAll(() => {
    // Sessions hold idle timers that would keep Jest alive.

    require('../../src/transports/http/session').sessionService.clearAllSessions();
  });

  it.each([
    ['the same JSON-RPC id', 1, 1],
    ['different JSON-RPC ids', 1, 7],
  ])('when requests use %s', async (_label, aliceId, bobId) => {
    // Hold both upstream calls until both are in flight, then answer Alice
    // first. Bob's session is the newest, so a shared server would hand
    // Alice's result to Bob.
    const pending = new Map<string, () => void>();
    mockGetWhoAmI.mockImplementation(
      ({ headers }: { headers: { Authorization: string } }) =>
        new Promise((resolve) => {
          const { sub } = jwt.decode(
            headers.Authorization.replace('Bearer ', ''),
          ) as { sub: string };
          pending.set(sub, () => resolve({ id: sub }));
          if (pending.size === 2) {
            pending.get('alice')!();
            setTimeout(() => pending.get('bob')!(), 50);
          }
        }),
    );

    const aliceSession = await initialize(app, 'alice');
    const bobSession = await initialize(app, 'bob');

    const [alice, bob] = await Promise.allSettled([
      whoAmI(app, 'alice', aliceId, aliceSession),
      whoAmI(app, 'bob', bobId, bobSession),
    ]);

    expect({ alice, bob }).toEqual({
      alice: { status: 'fulfilled', value: { id: aliceId, user: 'alice' } },
      bob: { status: 'fulfilled', value: { id: bobId, user: 'bob' } },
    });
  });
});

describe('session HTTP transport binds a session to its user', () => {
  let app: Express;

  beforeAll(() => {
     
    app = require('../../src/transports/http/streamable').default;
  });

  afterAll(() => {
     
    require('../../src/transports/http/session').sessionService.clearAllSessions();
  });

  it('rejects another user and leaves the session usable by its owner', async () => {
    mockGetWhoAmI.mockResolvedValue({ id: 'alice' });
    const sessionId = (await initialize(app, 'alice'))!;

    const toolCall = await post(
      app,
      'bob',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_current_user', arguments: {} },
      },
      sessionId,
    );
    const asBob = (method: 'get' | 'delete') =>
      request(app)
        [method]('/')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', `Bearer ${tokenFor('bob')}`)
        .set('mcp-session-id', sessionId)
        .timeout(RESPONSE_TIMEOUT_MS);

    expect(toolCall.status).toBe(404);
    expect((await asBob('get')).status).toBe(404);
    expect((await asBob('delete')).status).toBe(404);
    expect(mockGetWhoAmI).not.toHaveBeenCalled();

    expect(await whoAmI(app, 'alice', 1, sessionId)).toEqual({
      id: 1,
      user: 'alice',
    });
  });
});
