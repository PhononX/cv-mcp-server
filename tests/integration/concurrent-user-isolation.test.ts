import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

/**
 * Regression test: concurrent users must only ever receive their own results.
 *
 * The SDK sends results through the transport connected LAST, matched only by
 * JSON-RPC id. If requests shared one McpServer, one user's result would reach
 * another user whose request had the same id, or be lost. The app, the server
 * and the SDK transport are all real here; only the upstream API is faked.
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

const whoAmI = async (
  app: Express,
  user: string,
  id: number,
  sessionId?: string,
) => {
  const req = request(app)
    .post('/')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${tokenFor(user)}`)
    .timeout(RESPONSE_TIMEOUT_MS);
  if (sessionId) req.set('mcp-session-id', sessionId);
  const res = await req.send({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'get_current_user', arguments: {} },
  });
  return {
    id: res.body.id,
    user: JSON.parse(res.body.result.content[0].text).id,
  };
};

const userOf = ({ headers }: { headers: { Authorization: string } }) =>
  (jwt.decode(headers.Authorization.replace('Bearer ', '')) as { sub: string })
    .sub;

/**
 * Holds every upstream call until all `users` are in flight, then answers them
 * one by one in the given order.
 */
const answerInOrder = (users: string[]) => {
  const pending = new Map<string, () => void>();
  mockGetWhoAmI.mockImplementation(
    (options: { headers: { Authorization: string } }) =>
      new Promise((resolve) => {
        const user = userOf(options);
        pending.set(user, () => resolve({ id: user }));
        if (pending.size === users.length) {
          users.forEach((name, i) => setTimeout(pending.get(name)!, i * 25));
        }
      }),
  );
};

describe('HTTP transport isolates concurrent users', () => {
  let app: Express;

  beforeAll(() => {
    // Required after the mocks are registered, as in mcp-protocol.test.ts.
    app = require('../../src/transports/http/streamable-stateless').default;
  });

  it.each([
    ['the same JSON-RPC id', 1, 1],
    ['different JSON-RPC ids', 1, 7],
  ])('when requests use %s', async (_label, aliceId, bobId) => {
    // Alice is answered first while Bob's request is the newest, so a shared
    // server would hand Alice's result to Bob.
    answerInOrder(['alice', 'bob']);

    const [alice, bob] = await Promise.allSettled([
      whoAmI(app, 'alice', aliceId),
      whoAmI(app, 'bob', bobId),
    ]);

    expect({ alice, bob }).toEqual({
      alice: { status: 'fulfilled', value: { id: aliceId, user: 'alice' } },
      bob: { status: 'fulfilled', value: { id: bobId, user: 'bob' } },
    });
  });

  it('when many users call at once and are answered out of order', async () => {
    const users = Array.from({ length: 8 }, (_, i) => `user-${i}`);
    answerInOrder([...users].reverse());

    const results = await Promise.all(users.map((u) => whoAmI(app, u, 1)));

    expect(results).toEqual(users.map((user) => ({ id: 1, user })));
  });

  it('when both send the same mcp-session-id header', async () => {
    // Clients of the former session transport may still send one; it is ignored.
    answerInOrder(['alice', 'bob']);

    const results = await Promise.all([
      whoAmI(app, 'alice', 1, 'mcp_shared'),
      whoAmI(app, 'bob', 1, 'mcp_shared'),
    ]);

    expect(results).toEqual([
      { id: 1, user: 'alice' },
      { id: 1, user: 'bob' },
    ]);
  });
});
