import { TAGS, type Endpoint, type Field, type FieldType } from './shared';
export * from './shared';
import { GENERAL_ENDPOINTS } from './general';
import { OPS_ENDPOINTS } from './ops';
import { CHECKS_ENDPOINTS } from './checks';
import { ALERTS_ENDPOINTS } from './alerts';
import { AGENTS_ENDPOINTS } from './agents';
import { CONFIG_ENDPOINTS } from './config';
import { TESTS_ENDPOINTS } from './tests';
import { AUDIT_ENDPOINTS } from './audit';

export const ENDPOINTS: Endpoint[] = [
  ...GENERAL_ENDPOINTS,
  ...OPS_ENDPOINTS,
  ...CHECKS_ENDPOINTS,
  ...ALERTS_ENDPOINTS,
  ...AGENTS_ENDPOINTS,
  ...CONFIG_ENDPOINTS,
  ...TESTS_ENDPOINTS,
  ...AUDIT_ENDPOINTS,
];

const key = (m: string, p: string) => `${m} ${p.replace(/\{(\w+)\}/g, ':$1')}`;
/** "GET /api/v1/org/checks/:id" for every described endpoint, to compare with what the server really serves. */
export const documentedRoutes = (): string[] =>
  ENDPOINTS.map((e) => key(e.method, `/api/v1/org${e.path}`));

const SCHEMA: Record<FieldType, Record<string, unknown>> = {
  string: { type: 'string' },
  integer: { type: 'integer' },
  number: { type: 'number' },
  boolean: { type: 'boolean' },
  object: { type: 'object' },
  array: { type: 'array', items: {} },
  uuid: { type: 'string', format: 'uuid' },
  datetime: { type: 'string', format: 'date-time' },
};
const schemaOf = (x: Field) => ({
  ...SCHEMA[x.type],
  description: x.desc,
  ...(x.values ? { enum: x.values } : {}),
});

/** The OpenAPI 3.0 document, made from the same list. */
export function openApiFrom(version: string, publicUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of ENDPOINTS) {
    const key = `/api/v1/org${e.path}`;
    paths[key] ??= {};
    const p = paths[key];
    const parameters = [
      ...(e.params ?? []).map((x) => ({
        name: x.name,
        in: 'path',
        required: true,
        description: x.desc,
        schema: SCHEMA[x.type],
      })),
      ...(e.query ?? []).map((x) => ({
        name: x.name,
        in: 'query',
        required: !!x.required,
        description: x.desc,
        schema: schemaOf(x),
      })),
    ];
    const ok = e.status ?? 200;
    p[e.method.toLowerCase()] = {
      tags: [TAGS.find((t) => t.id === e.tag)?.name ?? e.tag],
      summary: e.summary,
      ...(e.desc ? { description: e.desc } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(e.body
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: e.body.filter((x) => x.required).map((x) => x.name),
                    properties: Object.fromEntries(e.body.map((x) => [x.name, schemaOf(x)])),
                  },
                },
              },
            },
          }
        : {}),
      responses: {
        [String(ok)]: {
          description: ok === 204 ? 'Done' : 'OK',
          ...(e.example !== undefined
            ? { content: { 'application/json': { example: e.example } } }
            : e.text
              ? { content: { 'text/plain': { example: e.text } } }
              : {}),
        },
        '400': { description: 'The request was not valid; the body says why' },
        '401': { description: 'Missing or invalid token' },
        ...(e.method !== 'GET' || e.admin
          ? { '403': { description: 'The token is read-only' } }
          : {}),
        '404': { description: 'Not found in this team' },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'VantageProbe team API',
      version,
      description:
        'Every call is scoped to the team that owns the token. Create tokens in Settings. A viewer token may only use GET; an admin token may do everything below. Send `Authorization: Bearer cs_…`.',
    },
    servers: [{ url: publicUrl || '/' }],
    tags: TAGS.map((t) => ({ name: t.name, description: t.desc })),
    components: {
      securitySchemes: {
        token: { type: 'http', scheme: 'bearer', description: 'A team API token (cs_…)' },
      },
    },
    security: [{ token: [] }],
    paths,
  };
}
