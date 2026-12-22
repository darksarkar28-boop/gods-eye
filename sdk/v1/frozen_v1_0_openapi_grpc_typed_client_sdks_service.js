import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF16Adapter,
  F16_CONTRACT,
  F16_EVENT_TYPE,
  F16_TABLE,
} from './frozen_v1_0_openapi_grpc_typed_client_sdks_adapter.js';

export { F16_CONTRACT, F16_EVENT_TYPE, F16_TABLE };

const SUPPORTED_LANGUAGES = new Set(['typescript', 'python', 'go']);

function serviceError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

export function buildFrozenOpenApiV1({
  specVersion = '1.0.0',
  endpoints = [],
} = {}) {
  const paths = {};
  for (const ep of endpoints) {
    const route = String(ep.path || '').trim();
    const method = String(ep.method || 'GET').toLowerCase();
    if (!route.startsWith('/')) continue;
    paths[route] = paths[route] || {};
    paths[route][method] = {
      operationId: String(
        ep.operationId || `${method}_${route.replace(/[^a-zA-Z0-9]/g, '_')}`,
      ),
      summary: String(ep.summary || route),
      security: [{ ApiKeyAuth: [] }, { BearerAuth: [] }],
      responses: {
        200: { description: 'OK' },
        401: { description: 'Unauthorized' },
        403: { description: 'Forbidden' },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Gods Eye Control Plane Frozen API',
      version: specVersion,
      'x-contract': F16_CONTRACT,
    },
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        BearerAuth: { type: 'http', scheme: 'bearer' },
      },
    },
    paths,
  };
}

export function buildGrpcProtoV1({
  packageName = 'godseye.v1',
  serviceName = 'GodsEyeControlPlane',
  endpoints = [],
} = {}) {
  const rpcs = endpoints.map((ep, idx) => {
    const op = String(ep.operationId || `Call${idx + 1}`).replace(
      /[^a-zA-Z0-9]/g,
      '',
    );
    const pascal = op.charAt(0).toUpperCase() + op.slice(1);
    return `  rpc ${pascal} (${pascal}Request) returns (${pascal}Response);`;
  });
  const messages = endpoints.map((ep, idx) => {
    const op = String(ep.operationId || `Call${idx + 1}`).replace(
      /[^a-zA-Z0-9]/g,
      '',
    );
    const pascal = op.charAt(0).toUpperCase() + op.slice(1);
    return [
      `message ${pascal}Request { string tenant_id = 1; string payload_json = 2; }`,
      `message ${pascal}Response { int32 status_code = 1; string body_json = 2; }`,
    ].join('\n');
  });
  return [
    'syntax = "proto3";',
    `package ${packageName};`,
    '',
    `service ${serviceName} {`,
    ...(rpcs.length > 0
      ? rpcs
      : ['  rpc HealthCheck (HealthRequest) returns (HealthResponse);']),
    '}',
    '',
    ...(messages.length > 0
      ? messages
      : [
          'message HealthRequest {}',
          'message HealthResponse { string status = 1; }',
        ]),
  ].join('\n');
}

export function generateTypedClientSdk({
  language = 'typescript',
  specVersion = '1.0.0',
  endpoints = [],
} = {}) {
  if (!SUPPORTED_LANGUAGES.has(language)) {
    throw serviceError(
      400,
      'UNSUPPORTED_SDK_LANGUAGE',
      `Unsupported SDK language: ${language}. Allowed: typescript, python, go`,
    );
  }
  const safeEps =
    endpoints.length > 0
      ? endpoints
      : [
          {
            path: '/api/v2/gods_eye/health',
            method: 'GET',
            operationId: 'getHealth',
          },
        ];

  if (language === 'typescript') {
    const methods = safeEps.map((ep) => {
      const op = String(ep.operationId || 'callEndpoint').replace(
        /[^a-zA-Z0-9_]/g,
        '',
      );
      const method = String(ep.method || 'GET').toUpperCase();
      return `  async ${op}(body?: Record<string, unknown>): Promise<unknown> {\n    return this.request('${method}', '${ep.path}', body);\n  }`;
    });
    return [
      `// Generated Gods Eye Typed SDK v${specVersion}`,
      'export class GodsEyeClient {',
      '  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}',
      '  private async request(method: string, path: string, body?: unknown): Promise<unknown> {',
      '    const res = await fetch(`${this.baseUrl}${path}`, {',
      '      method,',
      '      headers: { "content-type": "application/json", "x-api-key": this.apiKey },',
      '      body: body !== undefined ? JSON.stringify(body) : undefined,',
      '    });',
      '    if (!res.ok) throw new Error(`HTTP ${res.status}`);',
      '    return res.json();',
      '  }',
      ...methods,
      '}',
    ].join('\n');
  }

  if (language === 'python') {
    const methods = safeEps.map((ep) => {
      const op = String(ep.operationId || 'call_endpoint').replace(
        /[^a-zA-Z0-9_]/g,
        '',
      );
      const method = String(ep.method || 'GET').toUpperCase();
      return `    def ${op}(self, body=None):\n        return self._request("${method}", "${ep.path}", body)`;
    });
    return [
      `# Generated Gods Eye Python SDK v${specVersion}`,
      'class GodsEyeClient:',
      '    def __init__(self, base_url: str, api_key: str):',
      '        self.base_url = base_url.rstrip("/")',
      '        self.api_key = api_key',
      ...methods,
    ].join('\n');
  }

  const methods = safeEps.map((ep) => {
    const op = String(ep.operationId || 'CallEndpoint').replace(
      /[^a-zA-Z0-9]/g,
      '',
    );
    const pascal = op.charAt(0).toUpperCase() + op.slice(1);
    return `func (c *Client) ${pascal}() string { return "${ep.method || 'GET'} ${ep.path}" }`;
  });
  return [
    `// Generated Gods Eye Go SDK v${specVersion}`,
    'package godseye',
    'type Client struct { BaseURL string; APIKey string }',
    ...methods,
  ].join('\n');
}

export function createF16Service(db, { signingSecret } = {}) {
  if (
    !signingSecret ||
    typeof signingSecret !== 'string' ||
    signingSecret.length < 16
  ) {
    throw serviceError(
      500,
      'SIGNING_SECRET_REQUIRED',
      'F16 service requires signingSecret >= 16 chars',
    );
  }
  const adapter = createF16Adapter(db);
  const failureTimestamps = [];
  let openUntilMs = 0;

  const breaker = {
    isOpen(now = Date.now()) {
      return openUntilMs > now;
    },
    recordFailure(now = Date.now()) {
      const cutoff = now - 30_000;
      while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
        failureTimestamps.shift();
      }
      failureTimestamps.push(now);
      if (failureTimestamps.length >= 5) openUntilMs = now + 30_000;
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openUntilMs = 0;
    },
    snapshot(now = Date.now()) {
      return {
        state: openUntilMs > now ? 'OPEN' : 'CLOSED',
        isOpen: openUntilMs > now,
        failuresInWindow: failureTimestamps.filter((t) => t >= now - 30_000)
          .length,
        failureThreshold: 5,
        windowMs: 30_000,
      };
    },
  };

  function buildCloudEvent(tenantId, subjectId, data) {
    return {
      specversion: '1.0',
      id: `evt_${crypto.randomBytes(8).toString('hex')}`,
      source: `/tenants/${tenantId}/sdk/v1`,
      type: F16_EVENT_TYPE,
      datacontenttype: 'application/json',
      time: new Date().toISOString(),
      subject: subjectId,
      data,
    };
  }

  function generateSdkBundle({
    tenantId,
    actorId,
    specVersion = '1.0.0',
    language = 'typescript',
    endpoints = [],
    simulateFailure = false,
  }) {
    const startMs = performance.now();
    if (simulateFailure) {
      breaker.recordFailure();
      if (breaker.isOpen()) {
        return {
          degradedFallback: true,
          fallbackCode: 'SES-2',
          circuit: breaker.snapshot(),
          latencyMs: Number((performance.now() - startMs).toFixed(4)),
        };
      }
      throw serviceError(
        502,
        'SDK_CODEGEN_FAILED',
        'Simulated codegen failure',
      );
    }
    if (breaker.isOpen()) {
      return {
        degradedFallback: true,
        fallbackCode: 'SES-2',
        circuit: breaker.snapshot(),
        latencyMs: Number((performance.now() - startMs).toFixed(4)),
      };
    }

    const openapi = buildFrozenOpenApiV1({ specVersion, endpoints });
    const grpcProto = buildGrpcProtoV1({ endpoints });
    const generatedSdkCode = generateTypedClientSdk({
      language,
      specVersion,
      endpoints,
    });
    const artifact = adapter.saveArtifact({
      tenantId,
      specVersion,
      language,
      openapi,
      grpcProto,
      generatedSdkCode,
      createdBy: actorId,
    });
    breaker.recordSuccess();
    const latencyMs = Number((performance.now() - startMs).toFixed(4));
    return {
      degradedFallback: false,
      contract: F16_CONTRACT,
      artifact,
      gatewayLatencyMs: latencyMs,
      slaCompliant: latencyMs < 15,
      cloudEvent: buildCloudEvent(tenantId, artifact.id, {
        specVersion,
        language,
        checksum: artifact.checksum,
      }),
    };
  }

  function signGrantToken({ tenantId, grantId, scopes = ['read'] }) {
    const payload = Buffer.from(
      JSON.stringify({ tenantId, grantId, scopes, iat: Date.now() }),
      'utf8',
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', signingSecret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyGrantToken(token, expectedTenantId) {
    const startMs = performance.now();
    const parts = String(token || '').split('.');
    if (parts.length !== 2) {
      throw serviceError(
        401,
        'INVALID_GRANT_TOKEN',
        'Malformed SDK grant token',
      );
    }
    const [payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', signingSecret)
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw serviceError(
        401,
        'INVALID_GRANT_SIGNATURE',
        'Invalid grant signature',
      );
    }
    const claims = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    );
    if (expectedTenantId && claims.tenantId !== expectedTenantId) {
      throw serviceError(
        403,
        'CROSS_TENANT_GRANT',
        'Grant token belongs to another tenant',
      );
    }
    const latencyMs = Number((performance.now() - startMs).toFixed(4));
    return {
      valid: true,
      claims,
      gatewayLatencyMs: latencyMs,
      slaCompliant: latencyMs < 15,
    };
  }

  return {
    contract: F16_CONTRACT,
    eventType: F16_EVENT_TYPE,
    create({ tenantId, actorId, title, status, idempotencyKey, payload }) {
      if (!title || typeof title !== 'string' || !title.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'title is required');
      }
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentHit: true };
      }
      const scopes = Array.isArray(payload?.scopes)
        ? payload.scopes
        : ['sdk:read'];
      const created = adapter.create({
        tenantId,
        actorId,
        title: title.trim(),
        status: status || 'active',
        payload: {
          contract: F16_CONTRACT,
          specVersion: String(payload?.specVersion || '1.0.0'),
          scopes,
        },
      });
      const grantToken = signGrantToken({
        tenantId,
        grantId: created.record.id,
        scopes,
      });
      const response = {
        record: created.record,
        grantToken,
        idempotentHit: false,
        cloudEvent: buildCloudEvent(tenantId, created.record.id, { scopes }),
      };
      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },
    getById: (tenantId, id) => adapter.getById({ tenantId, id }),
    list: (tenantId, opts = {}) => adapter.list({ tenantId, ...opts }).items,
    update: ({
      tenantId,
      actorId,
      id,
      expectedVersion,
      title,
      status,
      payload,
    }) => {
      const res = adapter.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
      });
      return res.record || res;
    },
    remove: (tenantId, id, actorId = 'system') =>
      Boolean(adapter.delete({ tenantId, id, actorId })?.deleted),
    generateSdkBundle,
    listArtifacts: (tenantId, opts) => adapter.listArtifacts(tenantId, opts),
    getArtifactById: (tenantId, id) => adapter.getArtifactById(tenantId, id),
    verifyGrantToken,
    getTelemetry: (tenantId) => ({
      featureId: 'R32-F16',
      contract: F16_CONTRACT,
      circuit: breaker.snapshot(),
      artifactsCount: adapter.listArtifacts(tenantId, { limit: 100 }).length,
    }),
  };
}
