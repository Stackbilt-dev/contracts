import { z } from 'zod';

/**
 * McpToolInvocation — typed MCP JSON-RPC wire contract for tool-invocation clients.
 *
 * Zod schemas for the JSON-RPC 2.0 envelope and the three MCP methods a tool
 * client needs: `initialize`, `tools/list` and `tools/call`. A client can validate
 * what it sends and what it receives without re-deriving the protocol.
 *
 * Scope: request/response bodies over MCP Streamable HTTP `POST`. SSE (`GET`) and
 * session termination (`DELETE`) are out of scope.
 */

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

export const JSON_RPC_VERSION = '2.0' as const;

/** MCP protocol revision this contract targets. Clients should send it in
 * `initialize`; servers may accept other revisions. */
export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;

export const JsonRpcIdSchema = z.union([z.string(), z.number(), z.null()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

/** Standard JSON-RPC 2.0 error codes. */
export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

/**
 * Generic JSON-RPC response envelope. Both fields are optional in this schema.
 * Callers must check that exactly one of `result` and `error` is present.
 */
export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: JsonRpcIdSchema,
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------

export const McpClientInfoSchema = z.object({
  name: z.string(),
  version: z.string().optional(),
});

export const InitializeParamsSchema = z.object({
  protocolVersion: z.string().optional(),
  clientInfo: McpClientInfoSchema.optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
});
export type InitializeParams = z.infer<typeof InitializeParamsSchema>;

export const InitializeRequestSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: JsonRpcIdSchema,
  method: z.literal('initialize'),
  params: InitializeParamsSchema.optional(),
});
export type InitializeRequest = z.infer<typeof InitializeRequestSchema>;

/** Optional session metadata a server may embed in `serverInfo.metadata`.
 * Informational: a client does not need it to function. */
export const InitializeSessionMetadataSchema = z.object({
  tier: z.string(),
  scopes: z.array(z.string()),
  ttlSeconds: z.number().int().positive(),
  /** Informational quota hint, as `{ credits, note }` or `{ scaffolds, note }`
   * (-1 = unlimited). Either count parses; at least one must be present. */
  quota: z
    .object({
      scaffolds: z.number().int().min(-1).optional(),
      credits: z.number().int().min(-1).optional(),
      note: z.string(),
    })
    .refine((q) => q.scaffolds !== undefined || q.credits !== undefined, {
      message: 'quota needs scaffolds or credits',
    })
    .optional(),
});

export const InitializeResultSchema = z.object({
  protocolVersion: z.string(),
  capabilities: z.object({
    tools: z.object({ listChanged: z.boolean() }),
  }),
  serverInfo: z.object({
    name: z.string(),
    version: z.string(),
    /** Optional server metadata. `products`, `toolSummary`, `riskLevels` and
     * `session` reflect one server's product model rather than the MCP spec;
     * they are kept for compatibility and planned for removal in 1.0. */
    metadata: z
      .object({
        products: z.array(z.object({ name: z.string(), prefix: z.string(), status: z.string() })).optional(),
        toolSummary: z
          .array(z.object({ name: z.string(), riskLevel: z.string(), readOnly: z.boolean() }))
          .optional(),
        session: InitializeSessionMetadataSchema.optional(),
        riskLevels: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  }),
});
export type InitializeResult = z.infer<typeof InitializeResultSchema>;

/** Under MCP Streamable HTTP the server returns the session id as a response
 * HEADER (`MCP-Session-Id`), not in the JSON body. Clients read it off the
 * `initialize` response and send it back on every later request. */
export const MCP_SESSION_HEADER = 'MCP-Session-Id' as const;

// ---------------------------------------------------------------------------
// tools/list
// ---------------------------------------------------------------------------

export const ToolsListRequestSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: JsonRpcIdSchema,
  method: z.literal('tools/list'),
});
export type ToolsListRequest = z.infer<typeof ToolsListRequestSchema>;

export const ToolDescriptorSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
      riskLevel: z.string().optional(),
    })
    .optional(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

export const ToolsListResultSchema = z.object({
  tools: z.array(ToolDescriptorSchema),
});
export type ToolsListResult = z.infer<typeof ToolsListResultSchema>;

// ---------------------------------------------------------------------------
// tools/call
// ---------------------------------------------------------------------------

export const ToolsCallParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});
export type ToolsCallParams = z.infer<typeof ToolsCallParamsSchema>;

export const ToolsCallRequestSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: JsonRpcIdSchema,
  method: z.literal('tools/call'),
  params: ToolsCallParamsSchema,
});
export type ToolsCallRequest = z.infer<typeof ToolsCallRequestSchema>;

export const ToolContentBlockSchema = z.object({
  type: z.string(),
  text: z.string(),
});

/** A tool-level failure, including a per-tool permission refusal, may arrive as
 * a normal result with `isError: true` and details in `content[0].text`, not as
 * a JSON-RPC `error`. Clients that must tell "the tool ran and failed" from "the
 * call was refused" should inspect `isError`, not rely on JSON-RPC `error` alone. */
export const ToolsCallResultSchema = z.object({
  content: z.array(ToolContentBlockSchema),
  isError: z.boolean().optional(),
});
export type ToolsCallResult = z.infer<typeof ToolsCallResultSchema>;

// ---------------------------------------------------------------------------
// Deprecated: provider-specific transport and auth
// ---------------------------------------------------------------------------
//
// The exports below describe one server deployment's HTTP path and headers,
// not the generic MCP wire contract. They are kept so existing imports keep
// compiling (additive-only policy) and will be removed in 1.0.

/**
 * HTTP request shape for one specific server deployment (fixed path and headers).
 *
 * @deprecated Provider-specific, not part of the generic MCP wire contract.
 * Configure the endpoint and headers in your own client, and enforce
 * authentication and authority in server-side middleware. Removed in 1.0.
 */
export const McpTransportRequirementsSchema = z.object({
  method: z.literal('POST'),
  path: z.literal('/api/mcp'),
  headers: z.object({
    'Content-Type': z.literal('application/json'),
    Accept: z.literal('application/json').optional(),
    Authorization: z.string().startsWith('Bearer '),
    'MCP-Session-Id': z.string().optional(),
    'X-Internal-User': z.string().optional(),
  }),
});
/**
 * @deprecated Provider-specific; see {@link McpTransportRequirementsSchema}.
 * Removed in 1.0.
 */
export type McpTransportRequirements = z.infer<typeof McpTransportRequirementsSchema>;

/**
 * Caller credentials for one specific server deployment's internal callers.
 *
 * @deprecated Provider-specific, not part of the generic MCP wire contract.
 * Keep caller credentials in your own service, and enforce authentication and
 * authority in server-side middleware. Removed in 1.0.
 */
export const InternalServiceBindingAuthSchema = z.object({
  authorizationHeader: z.string().startsWith('Bearer '),
  internalUserHeader: z.string().min(1).optional(),
});

/**
 * @deprecated Provider-specific; see {@link InternalServiceBindingAuthSchema}.
 * Removed in 1.0.
 */
export type InternalServiceBindingAuth = z.infer<typeof InternalServiceBindingAuthSchema>;

/**
 * Builds request headers from {@link InternalServiceBindingAuth}.
 *
 * @deprecated Provider-specific, not part of the generic MCP wire contract.
 * Build caller headers in your own service, and enforce authentication and
 * authority in server-side middleware. Removed in 1.0.
 */
export function buildInternalAuthHeaders(auth: InternalServiceBindingAuth): Record<string, string> {
  const headers: Record<string, string> = { Authorization: auth.authorizationHeader };
  if (auth.internalUserHeader) headers['X-Internal-User'] = auth.internalUserHeader;
  return headers;
}
