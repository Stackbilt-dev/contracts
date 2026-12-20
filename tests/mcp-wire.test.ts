import { describe, expect, it } from 'vitest';
import {
  JSON_RPC_VERSION, JSON_RPC_PARSE_ERROR, JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND, JSON_RPC_INVALID_PARAMS, JSON_RPC_INTERNAL_ERROR,
  MCP_PROTOCOL_VERSION, MCP_SESSION_HEADER,
  JsonRpcIdSchema, JsonRpcErrorSchema, JsonRpcResponseSchema,
  McpClientInfoSchema, InitializeParamsSchema, InitializeRequestSchema,
  InitializeSessionMetadataSchema, InitializeResultSchema,
  ToolsListRequestSchema, ToolDescriptorSchema, ToolsListResultSchema,
  ToolsCallParamsSchema, ToolsCallRequestSchema, ToolContentBlockSchema, ToolsCallResultSchema,
  type JsonRpcId, type JsonRpcError, type JsonRpcResponse,
  type InitializeParams, type InitializeRequest, type InitializeResult,
  type ToolsListRequest, type ToolDescriptor, type ToolsListResult,
  type ToolsCallParams, type ToolsCallRequest, type ToolsCallResult,
} from '../src/index.js';

const envelope = { jsonrpc: '2.0', id: 0 } as const;

describe('JSON-RPC and MCP constants', () => {
  it('exports the wire versions, session header and standard error codes', () => {
    expect(JSON_RPC_VERSION).toBe('2.0');
    expect(MCP_PROTOCOL_VERSION).toBe('2025-03-26');
    expect(MCP_SESSION_HEADER).toBe('MCP-Session-Id');
    expect(JSON_RPC_PARSE_ERROR).toBe(-32700);
    expect(JSON_RPC_INVALID_REQUEST).toBe(-32600);
    expect(JSON_RPC_METHOD_NOT_FOUND).toBe(-32601);
    expect(JSON_RPC_INVALID_PARAMS).toBe(-32602);
    expect(JSON_RPC_INTERNAL_ERROR).toBe(-32603);
  });
});

describe('JSON-RPC responses', () => {
  const error: JsonRpcError = { code: -32602, message: 'Invalid params', data: { field: 'name' } };

  it('preserves the ID type and rejects booleans and objects', () => {
    for (const id of ['0', 0, null] satisfies JsonRpcId[]) {
      expect(JsonRpcIdSchema.parse(id)).toBe(id);
    }
    expect(JsonRpcIdSchema.safeParse(false).success).toBe(false);
    expect(JsonRpcIdSchema.safeParse({ id: 1 }).success).toBe(false);
  });

  it('preserves error details and requires an integer code and string message', () => {
    expect(JsonRpcErrorSchema.parse(error)).toStrictEqual(error);
    expect(JsonRpcErrorSchema.safeParse({ ...error, code: -1.5 }).success).toBe(false);
    expect(JsonRpcErrorSchema.safeParse({ ...error, message: 42 }).success).toBe(false);
    expect(JsonRpcErrorSchema.safeParse({ ...error, data: [] }).success).toBe(false);
  });

  it('accepts null as a result and null as the ID of an error', () => {
    const success: JsonRpcResponse = { ...envelope, result: null };
    const failure: JsonRpcResponse = { ...envelope, id: null, error };
    expect(JsonRpcResponseSchema.parse(success)).toStrictEqual(success);
    expect(JsonRpcResponseSchema.parse(failure)).toStrictEqual(failure);
  });

  it('leaves result/error exclusivity to the caller for compatibility', () => {
    const both = { ...envelope, result: null, error };
    expect(JsonRpcResponseSchema.parse(both)).toStrictEqual(both);
    expect(JsonRpcResponseSchema.parse(envelope)).toStrictEqual(envelope);
  });

  it('rejects an incorrect version, missing ID or malformed nested error', () => {
    expect(JsonRpcResponseSchema.safeParse({ ...envelope, jsonrpc: '1.0', result: 1 }).success).toBe(false);
    expect(JsonRpcResponseSchema.safeParse({ jsonrpc: '2.0', error }).success).toBe(false);
    expect(JsonRpcResponseSchema.safeParse({ ...envelope, error: { code: -1 } }).success).toBe(false);
  });
});

describe('initialize', () => {
  const clientInfo = { name: 'example-client', version: '1.0' };
  const params: InitializeParams = {
    protocolVersion: '2025-03-26', clientInfo, capabilities: { roots: { listChanged: true } },
  };
  const session = { tier: 'basic', scopes: ['read'], ttlSeconds: 60 };

  it('parses client information and optional capabilities', () => {
    expect(McpClientInfoSchema.parse(clientInfo)).toStrictEqual(clientInfo);
    expect(McpClientInfoSchema.safeParse({ version: '1.0' }).success).toBe(false);
    expect(InitializeParamsSchema.parse(params)).toStrictEqual(params);
    expect(InitializeParamsSchema.parse({})).toStrictEqual({});
    expect(InitializeParamsSchema.safeParse({ ...params, capabilities: [] }).success).toBe(false);
  });

  it('allows omitted params but checks the exact method and nested client', () => {
    const request: InitializeRequest = { ...envelope, method: 'initialize' };
    expect(InitializeRequestSchema.parse(request)).toStrictEqual(request);
    expect(InitializeRequestSchema.parse({ ...request, params })).toStrictEqual({ ...request, params });
    expect(InitializeRequestSchema.safeParse({ ...request, method: 'initialized' }).success).toBe(false);
    const invalid = { ...request, params: { clientInfo: { name: 1 } } };
    expect(InitializeRequestSchema.safeParse(invalid).success).toBe(false);
  });

  it('requires a positive integer session lifetime and string scopes', () => {
    expect(InitializeSessionMetadataSchema.parse(session)).toStrictEqual(session);
    for (const ttlSeconds of [0, -1, 0.5]) {
      expect(InitializeSessionMetadataSchema.safeParse({ ...session, ttlSeconds }).success).toBe(false);
    }
    expect(InitializeSessionMetadataSchema.safeParse({ ...session, scopes: [1] }).success).toBe(false);
  });

  it('keeps session metadata and validates the tool capability flag', () => {
    const result: InitializeResult = {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'example-server', version: '1.0', metadata: { session } },
    };
    expect(InitializeResultSchema.parse(result)).toStrictEqual(result);
    const invalid = { ...result, capabilities: { tools: { listChanged: 'false' } } };
    expect(InitializeResultSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('tools/list', () => {
  const tool: ToolDescriptor = {
    name: 'lookup',
    title: 'Lookup',
    description: 'Find a record',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };

  it('checks the method and JSON-RPC version', () => {
    const request: ToolsListRequest = { ...envelope, method: 'tools/list' };
    expect(ToolsListRequestSchema.parse(request)).toStrictEqual(request);
    expect(ToolsListRequestSchema.safeParse({ ...request, method: 'tools/listAll' }).success).toBe(false);
    expect(ToolsListRequestSchema.safeParse({ ...request, jsonrpc: 2 }).success).toBe(false);
  });

  it('retains the input schema and checks annotation types', () => {
    expect(ToolDescriptorSchema.parse(tool)).toStrictEqual(tool);
    expect(ToolDescriptorSchema.safeParse({ ...tool, inputSchema: [] }).success).toBe(false);
    const invalid = { ...tool, annotations: { readOnlyHint: 'true' } };
    expect(ToolDescriptorSchema.safeParse(invalid).success).toBe(false);
  });

  it('validates every descriptor, including those after a valid first entry', () => {
    const result: ToolsListResult = { tools: [tool, { name: 'ping' }] };
    expect(ToolsListResultSchema.parse(result)).toStrictEqual(result);
    expect(ToolsListResultSchema.safeParse({ tools: [tool, { title: 'Ping' }] }).success).toBe(false);
  });
});

describe('tools/call', () => {
  const params: ToolsCallParams = { name: 'lookup', arguments: { key: 'example', limit: 2 } };
  const block = { type: 'text', text: 'No such record' };

  it('requires a tool name and permits an optional argument map', () => {
    expect(ToolsCallParamsSchema.parse(params)).toStrictEqual(params);
    expect(ToolsCallParamsSchema.parse({ name: 'ping' })).toStrictEqual({ name: 'ping' });
    expect(ToolsCallParamsSchema.safeParse({ tool: 'lookup' }).success).toBe(false);
    expect(ToolsCallParamsSchema.safeParse({ ...params, arguments: [] }).success).toBe(false);
  });

  it('requires params on the exact tools/call method', () => {
    const request: ToolsCallRequest = { ...envelope, method: 'tools/call', params };
    expect(ToolsCallRequestSchema.parse(request)).toStrictEqual(request);
    expect(ToolsCallRequestSchema.safeParse({ ...envelope, method: 'tools/call' }).success).toBe(false);
    expect(ToolsCallRequestSchema.safeParse({ ...request, method: 'tools/invoke' }).success).toBe(false);
  });

  it('checks the content block type and text', () => {
    expect(ToolContentBlockSchema.parse(block)).toStrictEqual(block);
    expect(ToolContentBlockSchema.safeParse({ text: 'example' }).success).toBe(false);
    expect(ToolContentBlockSchema.safeParse({ ...block, text: 0 }).success).toBe(false);
  });

  it('preserves tool failures inside a JSON-RPC result and rejects malformed results', () => {
    const result: ToolsCallResult = { content: [block], isError: true };
    const response = JsonRpcResponseSchema.parse({ ...envelope, result });
    expect(ToolsCallResultSchema.parse(response.result)).toStrictEqual(result);
    expect(ToolsCallResultSchema.parse({ content: [] })).toStrictEqual({ content: [] });
    expect(ToolsCallResultSchema.safeParse({ ...result, isError: 'true' }).success).toBe(false);
    expect(ToolsCallResultSchema.safeParse({ content: [block, { type: 'text' }] }).success).toBe(false);
  });
});
