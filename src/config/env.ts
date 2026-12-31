import { z } from 'zod';

import { CV_API_BASE_URL, LOG_DIR } from '../constants';

const validLogTransports = ['console', 'file', 'cloudwatch'] as const;
type LogTransport = (typeof validLogTransports)[number];

const parseLogTransports = (value: string): LogTransport[] => {
  const parsedTransports = value
    .split(',')
    .map((transport) => transport.trim())
    .filter(Boolean);

  if (parsedTransports.length === 0) {
    throw new Error(
      `LOG_TRANSPORT must include at least one value: ${validLogTransports.join(', ')}`,
    );
  }

  const invalidTransports = parsedTransports.filter(
    (transport) => !validLogTransports.includes(transport as LogTransport),
  );

  if (invalidTransports.length > 0) {
    throw new Error(
      `Invalid LOG_TRANSPORT value(s): ${invalidTransports.join(', ')}. ` +
        `Allowed values: ${validLogTransports.join(', ')}`,
    );
  }

  return [...new Set(parsedTransports as LogTransport[])];
};

const getRunningEnvironment = (): 'prod' | 'dev' => {
  // App Runner provides service name in environment
  const serviceName = process.env.AWS_APPRUNNER_SERVICE_NAME || '';

  if (serviceName.includes('prod')) {
    return 'prod';
  }
  return 'dev';
};

const Environment = z.object({
  CARBON_VOICE_BASE_URL: z
    .string()
    .url()
    .nullable()
    .optional()
    .transform((val) => val || CV_API_BASE_URL),
  CARBON_VOICE_API_KEY: z.string().optional(),
  /**
   * Personal Access Token for the stdio transport, as an alternative to
   * CARBON_VOICE_API_KEY. Sent as `Authorization: Bearer <pat>`, which is what
   * cv-api's PatTokenStrategy reads; it recognises PATs by their `cv_pat_`
   * prefix.
   *
   * Preferred over an API key where available because it expires, is
   * revocable, and is self-service via `POST /pats`. NOT because it is
   * narrower: cv-api enforces a PAT's cv:read / cv:write scopes only on the
   * app subscribe/unsubscribe endpoints, so a cv:read PAT writes like any
   * other credential. Treat either as full access you can revoke.
   *
   * Takes precedence over CARBON_VOICE_API_KEY when both are set.
   */
  CARBON_VOICE_PAT: z.string().optional(),
  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error'])
    .optional()
    .default('info'),
  LOG_DIR: z
    .string()
    .optional()
    .transform((val) => val || LOG_DIR),
  PORT: z.string().optional().default('3005'),
  MCP_RESOURCE_METADATA_URL: z
    .string()
    .url()
    .or(z.string().regex(/^\/.*/, 'Must be an absolute path or URL'))
    .optional()
    .transform((val) => val || '/.well-known/oauth-protected-resource'),
  LOG_TRANSPORT: z
    .string()
    .optional()
    .default('file')
    .transform((val, ctx) => {
      try {
        return parseLogTransports(val);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            error instanceof Error
              ? error.message
              : 'Invalid LOG_TRANSPORT value',
        });

        return z.NEVER;
      }
    }),
  ENVIRONMENT: z
    .enum(['dev', 'prod'])
    .optional()
    .default(getRunningEnvironment()),
  /**
   * Max size (bytes) of an audio file fetched by `create_voicememo_message`
   * from `audio_url`. Caps memory per request and limits the blast radius of
   * pointing the server at an enormous file.
   */
  AUDIO_FETCH_MAX_BYTES: z
    .string()
    .optional()
    .default(String(25 * 1024 * 1024))
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error('AUDIO_FETCH_MAX_BYTES must be a positive integer');
      }
      return n;
    }),
  /**
   * How many `audio_url` fetches may be in flight across the WHOLE process.
   *
   * AUDIO_FETCH_MAX_BYTES caps one fetch; nothing capped their sum. The
   * tool-call queue serializes per SESSION (`queueBySessionId`), so one caller
   * with several sessions gets that many concurrent fetches, each holding its
   * chunks, the concatenated buffer, and the resulting File alive through the
   * upstream upload. At the 60 requests/minute the HTTP limiter allows, that
   * is gigabytes of transient memory and an out-of-memory kill.
   *
   * 4 x 25 MiB, roughly doubled by the concat, bounds it near 200 MiB.
   */
  AUDIO_FETCH_MAX_CONCURRENT: z
    .string()
    .optional()
    .default('4')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error(
          'AUDIO_FETCH_MAX_CONCURRENT must be a positive integer',
        );
      }
      return n;
    }),
  /** Timeout (ms) for fetching an audio file from `audio_url`. */
  AUDIO_FETCH_TIMEOUT_MS: z
    .string()
    .optional()
    .default('30000')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error('AUDIO_FETCH_TIMEOUT_MS must be a positive number');
      }
      return n;
    }),
  /**
   * Optional comma-separated hostname allowlist for `audio_url`. When set,
   * only these hosts (and their subdomains) may be fetched — the strongest
   * available control against using this server as an SSRF proxy. When unset,
   * any public host is allowed but private/loopback/link-local address space
   * is still blocked. Set this in production.
   */
  AUDIO_FETCH_ALLOWED_HOSTS: z
    .string()
    .optional()
    .default('')
    .transform((val) =>
      val
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    ),
  /** Idle TTL (ms): session is destroyed after this long without activity; refreshed on each interaction. */
  MCP_SESSION_TTL_MS: z
    .string()
    .optional()
    .default(String(1000 * 60 * 60))
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error('MCP_SESSION_TTL_MS must be a positive number');
      }
      return n;
    }),
  MCP_SESSION_MAX_SESSIONS: z
    .string()
    .optional()
    .default('2000')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error('MCP_SESSION_MAX_SESSIONS must be a positive integer');
      }
      return n;
    }),
  MCP_SESSION_CLEANUP_INTERVAL_MS: z
    .string()
    .optional()
    .default(String(1000 * 60 * 5))
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(
          'MCP_SESSION_CLEANUP_INTERVAL_MS must be a positive number',
        );
      }
      return n;
    }),
  /**
   * Optional absolute max session lifetime (ms) from createdAt.
   * 0 = disabled (sliding idle only). When set, idle extension cannot push expiresAt past createdAt + max age.
   */
  MCP_SESSION_MAX_AGE_MS: z
    .string()
    .optional()
    .default('0')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        throw new Error(
          'MCP_SESSION_MAX_AGE_MS must be a non-negative integer (0 disables)',
        );
      }
      return n;
    }),
  /**
   * When false, suppresses all session-lifecycle log events
   * (SESSION_CREATED, SESSION_DESTROYED, SESSION_METRICS, SESSION_REQUEST_QUEUE_ACQUIRED, etc.).
   * Set to false when running the stateless transport so CloudWatch and local
   * logs stay free of session noise.  Defaults to true for the session transport.
   */
  MCP_SESSION_LOGS_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((value) => value.toLowerCase() === 'true'),
  /**
   * TEMPORARY incident diagnostics toggle for MCP transport send path.
   * Keep disabled by default and enable only during active production investigation.
   */
  MCP_TRANSPORT_DIAGNOSTICS_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((value) => value.toLowerCase() === 'true'),
  /**
   * Phase 1 mitigation: max time (ms) a tools/call request can wait in the per-session queue.
   * Requests exceeding this wait fail fast with a deterministic JSON-RPC timeout error.
   * A slot is held until the previous tool call has its response, so keep this at
   * or above MCP_TRANSPORT_EXECUTION_TIMEOUT_MS or calls behind a slow one fail.
   */
  MCP_TOOL_CALL_QUEUE_TIMEOUT_MS: z
    .string()
    .optional()
    .default('120000')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error(
          'MCP_TOOL_CALL_QUEUE_TIMEOUT_MS must be a positive integer',
        );
      }
      return n;
    }),
  /**
   * Max time (ms) any session-bound POST request can wait in the per-session queue.
   * Defaults to MCP_TOOL_CALL_QUEUE_TIMEOUT_MS behavior for backward compatibility.
   */
  MCP_SESSION_REQUEST_QUEUE_TIMEOUT_MS: z
    .string()
    .optional()
    .default(process.env.MCP_TOOL_CALL_QUEUE_TIMEOUT_MS || '120000')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error(
          'MCP_SESSION_REQUEST_QUEUE_TIMEOUT_MS must be a positive integer',
        );
      }
      return n;
    }),
  /**
   * Safety timeout for transport execution after a queue slot is acquired.
   * Prevents indefinite hangs inside transport.handleRequest for a reused session.
   * handleRequest resolves once the response is ready, so this bounds the whole
   * tool call: keep it at or above the ~120 s HTTP timeout MCP clients use.
   */
  MCP_TRANSPORT_EXECUTION_TIMEOUT_MS: z
    .string()
    .optional()
    .default('120000')
    .transform((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
        throw new Error(
          'MCP_TRANSPORT_EXECUTION_TIMEOUT_MS must be a positive integer',
        );
      }
      return n;
    }),
});

const getEnvironment = (): z.infer<typeof Environment> => {
  try {
    return Environment.parse(process.env);
  } catch (error) {
    console.error('Error getting environment variables', error);
    process.exit(1);
  }
};

export const isTestEnvironment = () => {
  const nodeEnv = process.env.NODE_ENV?.toLowerCase();

  return nodeEnv === 'test';
};

export const env = getEnvironment();
