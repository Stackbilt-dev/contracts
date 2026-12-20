import { describe, expect, it } from 'vitest';
import {
  AttestationEnvelopeSchema,
  canonicalPayload,
  toAuditChainWriteOptions,
  type AuditChainWriteOptions,
  type ToAuditChainOptions,
} from '../src/index.js';

const envelope = {
  envelopeId: '123e4567-e89b-12d3-a456-426614174000',
  traceId: 'trace-abc',
  tenantId: 'tenant-1',
  ticketRef: 'example:task-42',
  agentId: 'agent-7',
  model: 'example-model',
  provider: 'example-provider',
  inputTokens: 100,
  outputTokens: 50,
  costUsd: 0.01,
  result: { ok: true },
  sealedAt: '2026-07-08T00:00:00.000Z',
  hmac: 'a'.repeat(64),
};

describe('AttestationEnvelope', () => {
  it('validates a canonical envelope shape', () => {
    const result = AttestationEnvelopeSchema.safeParse(envelope);
    expect(result.success).toBe(true);
  });

  it('rejects a malformed signature field', () => {
    expect(AttestationEnvelopeSchema.safeParse({ ...envelope, hmac: 'invalid' }).success).toBe(false);
  });

  it('serializes the canonical fields in a fixed order', () => {
    const payload = canonicalPayload(envelope);
    expect(payload).toBe(JSON.stringify({
      envelopeId: envelope.envelopeId,
      traceId: envelope.traceId,
      tenantId: envelope.tenantId,
      ticketRef: envelope.ticketRef,
      agentId: envelope.agentId,
      model: envelope.model,
      provider: envelope.provider,
      costUsd: envelope.costUsd,
      sealedAt: envelope.sealedAt,
    }));
  });

  describe('toAuditChainWriteOptions', () => {
    it('derives audit-chain identity fields from the envelope by default', () => {
      const opts = toAuditChainWriteOptions(envelope);

      expect(opts.namespace).toBe(`tenant:${envelope.tenantId}`);
      expect(opts.event_type).toBe('attestation.sealed');
      expect(opts.actor).toBe(envelope.agentId);
    });

    const tenantCases = [
      ['acme', 'tenant:acme'],
      ['acme/eu', 'tenant:acme%2Feu'],
      ['acme%2Feu', 'tenant:acme%252Feu'],
      ['acme//eu%/%', 'tenant:acme%2F%2Feu%25%2F%25'],
      ['/acme%25/eu/', 'tenant:%2Facme%2525%2Feu%2F'],
    ];

    it.each(tenantCases)('escapes tenant %s only in the default namespace', (tenantId, expected) => {
      const opts = toAuditChainWriteOptions({ ...envelope, tenantId });
      expect(opts.namespace).toBe(expected);
      expect(opts.payload.tenantId).toBe(tenantId);
    });

    it('keeps each tenant out of the others’ audit-chain storage listings', () => {
      const prefixes = tenantCases.map(([tenantId]) => {
        const { namespace } = toAuditChainWriteOptions({ ...envelope, tenantId });
        return `audit/${namespace}/`;
      });
      for (const prefix of prefixes) {
        const matches = prefixes.filter(candidate => candidate.startsWith(prefix));
        expect(matches).toEqual([prefix]);
      }
    });

    it('passes an explicit namespace through unchanged', () => {
      const { namespace } = toAuditChainWriteOptions(envelope, { namespace: 'custom/a%2Fb' });
      expect(namespace).toBe('custom/a%2Fb');
    });

    it('falls back to a system actor when agentId is absent', () => {
      const { agentId: _agentId, ...withoutAgent } = envelope;
      const opts = toAuditChainWriteOptions(withoutAgent);

      expect(opts.actor).toBe('system');
    });

    it('ignores inherited overrides and inherited agent IDs', () => {
      const { agentId: _agentId, ...withoutAgent } = envelope;
      const input = { __proto__: { agentId: 'inherited' }, ...withoutAgent };
      const overrides = {
        __proto__: { namespace: 'other', actor: 'other', eventType: 'other' },
      };
      expect(toAuditChainWriteOptions(input, overrides as ToAuditChainOptions)).toStrictEqual({
        namespace: 'tenant:tenant-1',
        event_type: 'attestation.sealed',
        actor: 'system',
        payload: withoutAgent,
      });
    });

    it('lets the caller override namespace, event_type, and actor', () => {
      const overrides: ToAuditChainOptions = {
        namespace: 'content:draft-9',
        eventType: 'evidence.validation.completed',
        actor: 'example-actor',
      };
      const opts: AuditChainWriteOptions = toAuditChainWriteOptions(envelope, overrides);

      expect(opts.namespace).toBe('content:draft-9');
      expect(opts.event_type).toBe('evidence.validation.completed');
      expect(opts.actor).toBe('example-actor');
    });

    it('copies the full envelope at the top level and preserves nested data and hmac', () => {
      const input = Object.freeze({ ...envelope });
      const { payload } = toAuditChainWriteOptions(input);
      expect(payload).not.toBe(input);
      expect(payload.result).toBe(input.result);
      expect(payload).toStrictEqual(envelope);
      expect(AttestationEnvelopeSchema.parse(payload)).toStrictEqual(envelope);
    });

    it('maps only eventType and keeps unrecognized overrides out of record fields', () => {
      const overrides = {
        eventType: 'example.completed',
        event_type: 'ignored',
        actorId: 'ignored',
        namespacePrefix: 'ignored',
        chainHead: 'ignored',
        payload: { other: true },
      };
      expect(toAuditChainWriteOptions(envelope, overrides)).toStrictEqual({
        namespace: 'tenant:tenant-1',
        event_type: 'example.completed',
        actor: 'agent-7',
        payload: envelope,
      });
      const { eventType: _eventType, ...aliases } = overrides;
      expect(toAuditChainWriteOptions(envelope, aliases as ToAuditChainOptions).event_type)
        .toBe('attestation.sealed');
    });
  });
});
