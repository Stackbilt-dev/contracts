/**
 * The provider-specific transport and auth exports in mcp-tool-invocation.ts are
 * deprecated in 0.15.0 and removed in 1.0. Until then the additive-only policy
 * requires them to keep working exactly as before; these tests pin that.
 */
import { describe, expect, it } from 'vitest';
import {
  McpTransportRequirementsSchema,
  InternalServiceBindingAuthSchema,
  buildInternalAuthHeaders,
} from '../src/index.js';

describe('deprecated MCP transport and auth exports', () => {
  describe('McpTransportRequirementsSchema', () => {
    const valid = {
      method: 'POST',
      path: '/api/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
    };

    it('still accepts the shape it accepted before deprecation', () => {
      expect(McpTransportRequirementsSchema.safeParse(valid).success).toBe(true);
    });

    it('still accepts its optional headers', () => {
      const result = McpTransportRequirementsSchema.safeParse({
        ...valid,
        headers: {
          ...valid.headers,
          Accept: 'application/json',
          'MCP-Session-Id': 'session-1',
          'X-Internal-User': 'caller-1',
        },
      });
      expect(result.success).toBe(true);
    });

    it('still rejects a non-Bearer Authorization header', () => {
      const result = McpTransportRequirementsSchema.safeParse({
        ...valid,
        headers: { ...valid.headers, Authorization: 'Basic abc' },
      });
      expect(result.success).toBe(false);
    });

    it('still pins method, path and Content-Type to their literals', () => {
      expect(McpTransportRequirementsSchema.safeParse({ ...valid, method: 'GET' }).success).toBe(false);
      expect(McpTransportRequirementsSchema.safeParse({ ...valid, path: '/' }).success).toBe(false);
      expect(
        McpTransportRequirementsSchema.safeParse({
          ...valid,
          headers: { ...valid.headers, 'Content-Type': 'text/plain' },
        }).success,
      ).toBe(false);
    });
  });

  describe('InternalServiceBindingAuthSchema', () => {
    it('requires a Bearer authorization header', () => {
      expect(InternalServiceBindingAuthSchema.safeParse({ authorizationHeader: 'Bearer x' }).success).toBe(true);
      expect(InternalServiceBindingAuthSchema.safeParse({ authorizationHeader: 'x' }).success).toBe(false);
    });

    it('rejects an empty caller id', () => {
      const result = InternalServiceBindingAuthSchema.safeParse({
        authorizationHeader: 'Bearer x',
        internalUserHeader: '',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('buildInternalAuthHeaders', () => {
    it('sets only Authorization when no caller id is given', () => {
      expect(buildInternalAuthHeaders({ authorizationHeader: 'Bearer x' })).toEqual({
        Authorization: 'Bearer x',
      });
    });

    it('adds the caller id header when one is given', () => {
      expect(
        buildInternalAuthHeaders({ authorizationHeader: 'Bearer x', internalUserHeader: 'caller-1' }),
      ).toEqual({
        Authorization: 'Bearer x',
        'X-Internal-User': 'caller-1',
      });
    });
  });
});
