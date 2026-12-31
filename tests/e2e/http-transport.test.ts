import jwt from 'jsonwebtoken';
import request from 'supertest';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';

/**
 * The app, authentication, the MCP server and the SDK transport are all real.
 * Only the upstream API and the logger are faked.
 */

jest.mock('../../src/cv-api', () => ({
  getCarbonVoiceAPI: () => ({
    // Answers as the user of the forwarded token.
    getWhoAmI: async ({ headers }: { headers: { Authorization: string } }) => ({
      id: jwt.decode(headers.Authorization.replace('Bearer ', ''))!.sub,
    }),
  }),
  getCarbonVoiceApiStatus: jest.fn(),
}));

const mockLogger = {
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
};

jest.mock('../../src/utils/logger', () => ({
  logger: mockLogger,
}));

import app from '../../src/transports/http/streamable-stateless';
import { env } from '../../src/config';
import { TOOL_NAMES } from '../../src/docs';
import { REQUIRED_SCOPES } from '../../src/transports/http/constants';

const bearer = (claims: object = {}) =>
  `Bearer ${jwt.sign(
    {
      sub: 'test-user-id',
      client_id: 'test-client-id',
      scope: REQUIRED_SCOPES.join(' '),
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...claims,
    },
    'test-secret',
  )}`;

const VALID_INITIALIZE_REQUEST = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: 'test-client',
      version: '1.0.0',
    },
  },
};

const VALID_LIST_TOOLS_REQUEST = {
  jsonrpc: '2.0',
  id: 3,
  method: 'tools/list',
};

const toolCall = (id: number, name: string) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: {} },
});

describe('HTTP Transport E2E - Real Implementation', () => {
  // The rate limiter allows 60 requests a minute per client, so each test gets
  // its own address.
  let api: ReturnType<typeof request.agent>;
  let clientCount = 0;

  beforeEach(() => {
    clientCount += 1;
    api = request.agent(app).set('X-Forwarded-For', `203.0.113.${clientCount}`);
  });

  const post = (body: object | string, authorization = bearer()) =>
    api
      .post('/')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .set('Authorization', authorization)
      .send(body);

  describe('Health Endpoint', () => {
    it('should return 200 for health check when API is healthy', async () => {
      const response = await api.get('/health').expect(200);

      expect(response.body).toMatchObject({
        status: 'healthy',
        timestamp: expect.any(String),
        uptime: expect.any(String),
        dependencies: {
          carbonVoiceApi: {
            status: 'healthy',
            lastChecked: expect.any(String),
          },
        },
      });
    });

    it('should return health status based on Carbon Voice API', async () => {
      // Test with healthy API (default mock behavior)
      const response = await api.get('/health').expect(200);
      expect(response.body.status).toBe('healthy');
      expect(response.body.dependencies.carbonVoiceApi.status).toBe('healthy');
    });
  });

  describe('Info Endpoint', () => {
    it('should return server information', async () => {
      const response = await api.get('/info').expect(200);
      expect(response.text).toBe('OK');
    });
  });

  describe('OAuth Endpoints', () => {
    it('should serve oauth-protected-resource', async () => {
      const response = await api
        .get('/.well-known/oauth-protected-resource')
        .expect(200);

      // The actual endpoint should return OAuth metadata
      expect(response.body).toBeDefined();

      expect(response.body).toEqual({
        resource: expect.any(String),
        authorization_servers: [env.CARBON_VOICE_BASE_URL],
        scopes_supported: REQUIRED_SCOPES,
        bearer_methods_supported: ['header'],
        resource_name: 'Carbon Voice MCP Server',
      });
    });

    it('should serve oauth-authorization-server', async () => {
      const response = await api
        .get('/.well-known/oauth-authorization-server')
        .expect(200);

      // The actual endpoint should return OAuth server metadata
      expect(response.body).toBeDefined();
      const issuer = env.CARBON_VOICE_BASE_URL;
      const metadata = {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        userinfo_endpoint: `${issuer}/oauth/userinfo`,
        response_types_supported: ['code', 'token'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: REQUIRED_SCOPES,
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'],
        code_challenge_methods_supported: ['S256'], // PKCE support
      };

      expect(response.body).toEqual(metadata);
    });
  });

  describe('Request ID Middleware', () => {
    it('should generate request ID for each request', async () => {
      const response = await api.get('/info').expect(200);

      // The middleware generates a new trace ID for each request
      expect(response.headers['x-request-id']).toBeDefined();
      expect(typeof response.headers['x-request-id']).toBe('string');
      expect(response.headers['x-trace-id']).toBeDefined();
      expect(response.headers['x-trace-id']).toBe(
        response.headers['x-request-id'],
      );
    });

    it('should generate unique request IDs for different requests', async () => {
      const response1 = await api.get('/info').expect(200);
      const response2 = await api.get('/health').expect(200);

      expect(response1.headers['x-request-id']).toBeDefined();
      expect(response2.headers['x-request-id']).toBeDefined();
      expect(response1.headers['x-request-id']).not.toBe(
        response2.headers['x-request-id'],
      );
    });
  });

  describe('Error Handling', () => {
    it('should handle 404 for unknown routes', async () => {
      await api.get('/unknown-route').expect(404);
    });

    it('should handle malformed JSON', async () => {
      await api
        .post('/api/test')
        .set('Content-Type', 'application/json')
        .send('invalid json')
        .expect(400);
    });
  });

  describe('CORS Headers', () => {
    it('should include CORS headers for OAuth endpoints', async () => {
      const response = await api
        .get('/.well-known/oauth-protected-resource')
        .expect(200);

      expect(response.headers['access-control-allow-origin']).toBe('*');
      expect(response.headers['access-control-allow-headers']).toBe(
        'Content-Type, Authorization',
      );
      expect(response.headers['access-control-allow-methods']).toBe(
        'GET, POST, PUT, DELETE, OPTIONS',
      );
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['access-control-expose-headers']).toBe(
        'WWW-Authenticate',
      );
      expect(response.headers['content-type']).toContain('application/json');
    });

    it('should handle OPTIONS requests for CORS preflight', async () => {
      const response = await api
        .options('/.well-known/oauth-protected-resource')
        .expect(204); // OPTIONS requests return 204 No Content

      expect(response.headers['access-control-allow-origin']).toBe('*');
    });
  });

  describe('Middleware Integration', () => {
    it('should apply request ID middleware to all routes', async () => {
      const response = await api.get('/health');
      expect(response.headers).toHaveProperty('x-request-id');
      expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]+$/);
    });

    it('should apply request ID middleware to POST requests', async () => {
      const response = await post(VALID_LIST_TOOLS_REQUEST).expect(200);

      expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]+$/);
      expect(response.headers['x-trace-id']).toBe(
        response.headers['x-request-id'],
      );
    });
  });

  describe('LogRequest Middleware', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should log requests for HEAD / endpoint', async () => {
      // HEAD / endpoint should use logRequest middleware
      await api.head('/').set('Authorization', bearer()).expect(200);

      // Verify the request was logged
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP HEAD \/ 200/),
        expect.objectContaining({
          method: 'HEAD',
          url: '/',
          statusCode: 200,
          duration: expect.any(Number),
          clientInfo: expect.any(Object),
        }),
      );
    });

    it('should log requests for POST / endpoint', async () => {
      await post(VALID_INITIALIZE_REQUEST).expect(200);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP POST \/ 200/),
        expect.objectContaining({
          method: 'POST',
          url: '/',
          statusCode: 200,
          duration: expect.any(Number),
          clientInfo: expect.any(Object),
        }),
      );
    });

    it('should log one trace id and the user for a tool call', async () => {
      const response = await post(toolCall(2, 'get_current_user')).expect(200);

      for (const event of [
        'MCP_REQUEST_START',
        'MCP_RESPONSE_WRITE_START',
        'TOOL_CALL_HTTP_COMPLETE',
      ]) {
        expect(mockLogger.info).toHaveBeenCalledWith(
          event,
          expect.objectContaining({
            event,
            toolName: 'get_current_user',
            jsonRpcId: 2,
            userId: 'test-user-id',
            traceId: response.headers['x-request-id'],
          }),
        );
      }
    });

    it('should redact bearer tokens in the auth error log', async () => {
      const token = bearer({ scope: 'mcp:read' });
      await post(VALID_LIST_TOOLS_REQUEST, token).expect(403);

      expect(mockLogger.error).toHaveBeenCalledWith(
        'Authentication error',
        expect.objectContaining({ method: 'POST', statusCode: 403 }),
      );
      expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(
        token.replace('Bearer ', ''),
      );
    });

    it('should log requests for GET /info endpoint', async () => {
      // GET /info endpoint should use logRequest middleware
      const response = await api.get('/info').expect(200);

      // Verify the request was logged
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP GET \/info 200/),
        expect.objectContaining({
          method: 'GET',
          url: '/info',
          statusCode: 200,
          duration: expect.any(Number),
          clientInfo: expect.any(Object),
        }),
      );
    });

    it('should NOT log requests for /health endpoint (ignored path)', async () => {
      // /health endpoint should NOT be logged (it's in ignorePaths)
      const response = await api.get('/health').expect(200);

      // Verify the request was NOT logged by logRequest middleware
      expect(mockLogger.info).not.toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP GET \/health/),
        expect.objectContaining({
          method: 'GET',
          url: '/health',
        }),
      );
    });

    it('should include request body in log for POST requests with logRequest', async () => {
      // Test that logRequest middleware logs request body when used
      await post(VALID_INITIALIZE_REQUEST).expect(200);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.objectContaining({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
          }),
        }),
      );
    });

    it('should log client information in logRequest middleware', async () => {
      await api
        .head('/')
        .set('Authorization', bearer())
        .set('User-Agent', 'TestClient/1.0')
        .set('X-Forwarded-For', '192.168.1.1')
        .expect(200);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          clientInfo: expect.objectContaining({
            userAgent: 'TestClient/1.0',
            ip: expect.any(String),
          }),
        }),
      );
    });

    it('should log request duration in human-readable format', async () => {
      await api.head('/').set('Authorization', bearer()).expect(200);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP HEAD \/ 200 /), // May or may not include duration
        expect.objectContaining({
          duration: expect.any(Number),
        }),
      );
    });

    it('should handle different HTTP methods in logRequest middleware', async () => {
      // Test that logRequest middleware handles different methods
      await api.head('/').set('Authorization', bearer()).expect(200);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP HEAD \/ 200/),
        expect.objectContaining({
          method: 'HEAD',
        }),
      );
    });

    it('should verify logRequest middleware is applied globally', async () => {
      // This test specifically verifies that logRequest middleware is being used
      // globally across multiple endpoints
      await api.head('/').set('Authorization', bearer()).expect(200);

      await api.get('/info').expect(200);

      // Verify both requests were logged by the global middleware
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP HEAD \/ 200 /),
        expect.objectContaining({
          method: 'HEAD',
          url: '/',
          statusCode: 200,
          duration: expect.any(Number),
          clientInfo: expect.any(Object),
          body: undefined,
        }),
      );

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/^HTTP GET \/info 200/),
        expect.objectContaining({
          method: 'GET',
          url: '/info',
          statusCode: 200,
          duration: expect.any(Number),
          clientInfo: expect.any(Object),
        }),
      );
    });
  });

  describe('Content Type Handling', () => {
    it('should handle JSON requests properly', async () => {
      // Test with a POST request to an endpoint that accepts JSON
      await api
        .post('/api/test')
        .set('Content-Type', 'application/json')
        .send({ test: 'data' })
        .expect(404); // This endpoint doesn't exist, but it should handle JSON parsing
    });

    it('should reject oversized JSON payloads', async () => {
      const largePayload = { data: 'x'.repeat(2 * 1024 * 1024) }; // 2MB

      await api
        .post('/api/test')
        .set('Content-Type', 'application/json')
        .send(largePayload)
        .expect(413); // Payload Too Large
    });
  });

  describe('Security Headers', () => {
    it('should include security headers from helmet', async () => {
      const response = await api.get('/health').expect(200);

      // Check for common security headers that helmet adds
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(response.headers['x-xss-protection']).toBe('0');
    });
  });

  describe('Rate Limiting', () => {
    it('should apply rate limit middleware globally)', async () => {
      // Test that rate limiting is applied to different endpoints
      // Only test endpoints that don't require authentication
      const endpoints = ['/health', '/info'];

      for (const endpoint of endpoints) {
        const response = await api.get(endpoint).expect(200);

        // With standardHeaders: false, headers should NOT be present
        expect(response.headers['x-ratelimit-limit']).toBeDefined();
        expect(response.headers['x-ratelimit-remaining']).toBeDefined();
        expect(response.headers['x-ratelimit-reset']).toBeDefined();
      }
    });

    it('should demonstrate rate limiting is active', async () => {
      // Make a reasonable number of requests to demonstrate rate limiting
      const requests = Array.from({ length: 10 }, () =>
        request(app).get('/health'),
      );

      const responses = await Promise.all(requests);

      // All requests should succeed (we're not hitting the limit)
      const successfulResponses = responses.filter((r) => r.status === 200);
      expect(successfulResponses.length).toBe(10);

      // Verify no rate limit headers are present
      for (const response of successfulResponses) {
        expect(response.headers['x-ratelimit-limit']).toBeDefined();
        expect(response.headers['x-ratelimit-remaining']).toBeDefined();
        expect(response.headers['x-ratelimit-reset']).toBeDefined();
      }
    });
  });

  describe('HEAD Requests', () => {
    it('should handle HEAD requests to root without auth', async () => {
      const response = await api.head('/').expect(200);

      expect(response.headers['content-type']).toBe(
        'application/json; charset=utf-8',
      );
      expect(response.headers['mcp-protocol-version']).toBe(
        LATEST_PROTOCOL_VERSION,
      );
      expect(response.body).toEqual({});
    });

    it('should handle HEAD requests with custom MCP protocol version', async () => {
      const customVersion = '2024-11-05';
      const response = await api
        .head('/')
        .set('MCP-Protocol-Version', customVersion)
        .expect(200);

      expect(response.headers['mcp-protocol-version']).toBe(customVersion);
    });
  });

  describe('Authentication & Authorization', () => {
    it('should return 401 for POST / without bearer token', async () => {
      const response = await api
        .post('/')
        .send(VALID_INITIALIZE_REQUEST)
        .expect(401);

      expect(response.headers['www-authenticate']).toMatch(
        /resource_metadata="https?:\/\/[^"]+\/\.well-known\/oauth-protected-resource"/,
      );
    });

    it('should return 401 for GET / without bearer token', async () => {
      await api.get('/').expect(401);
    });

    it('should return 401 for DELETE / without bearer token', async () => {
      await api.delete('/').expect(401);
    });

    it('should return 401 for an expired token', async () => {
      const exp = Math.floor(Date.now() / 1000) - 60;

      const response = await post(
        VALID_INITIALIZE_REQUEST,
        bearer({ exp }),
      ).expect(401);

      expect(response.body.error).toBe('invalid_token');
    });

    it('should return 401 for a token that is not a JWT', async () => {
      await post(VALID_INITIALIZE_REQUEST, 'Bearer not-a-jwt').expect(401);
    });

    it('should return 403 for a token without the required scopes', async () => {
      const response = await post(
        VALID_INITIALIZE_REQUEST,
        bearer({ scope: 'mcp:read' }),
      ).expect(403);

      expect(response.body.error).toBe('insufficient_scope');
    });
  });

  describe('MCP requests', () => {
    it('should answer initialize without issuing a session', async () => {
      const response = await post(VALID_INITIALIZE_REQUEST).expect(200);

      expect(response.body).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: LATEST_PROTOCOL_VERSION },
      });
      expect(response.headers).not.toHaveProperty('mcp-session-id');
    });

    it('should list tools without a prior initialize', async () => {
      const response = await post(VALID_LIST_TOOLS_REQUEST).expect(200);

      expect(response.body.id).toBe(3);
      expect(response.body.result.tools).toHaveLength(TOOL_NAMES.length);
    });

    it('should ignore an mcp-session-id header', async () => {
      const response = await post(VALID_LIST_TOOLS_REQUEST)
        .set('mcp-session-id', 'mcp_unknown')
        .expect(200);

      expect(response.body.result.tools).toHaveLength(TOOL_NAMES.length);
      expect(response.headers).not.toHaveProperty('mcp-session-id');
    });

    it('should run a tool call as the user of the token', async () => {
      const response = await post(toolCall(2, 'get_current_user')).expect(200);

      expect(response.body.id).toBe(2);
      expect(JSON.parse(response.body.result.content[0].text)).toEqual({
        id: 'test-user-id',
      });
    });

    it('should accept notifications with 202', async () => {
      await post({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }).expect(202);
    });

    it.each([
      ['an invalid JSON-RPC message', { invalid: 'request' }],
      ['a request without a method', { jsonrpc: '2.0', id: 1 }],
    ])('should answer 400 to %s', async (_label, body) => {
      const response = await post(body).expect(400);

      expect(response.headers).toHaveProperty('x-request-id');
    });

    it('should answer 400 to malformed JSON', async () => {
      await post('{"jsonrpc": ').expect(400);
    });

    it('should answer 500 when the transport fails', async () => {
      jest
        .spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest')
        .mockRejectedValueOnce(new Error('transport failure'));

      const response = await post(VALID_LIST_TOOLS_REQUEST).expect(500);

      expect(response.body).toEqual({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: 3,
      });
    });

    it.each(['get', 'delete'] as const)(
      'should answer 405 to an authenticated %s',
      async (method) => {
        const response = await api[method]('/')
          .set('Authorization', bearer())
          .expect(405);

        expect(response.body.error.message).toContain('stateless');
        expect(response.headers).toHaveProperty('x-request-id');
      },
    );
  });
});
