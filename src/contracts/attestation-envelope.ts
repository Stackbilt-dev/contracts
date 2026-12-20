import { z } from 'zod';

/**
 * AttestationEnvelope — result + provenance binding sealed for later verification.
 *
 * `toAuditChainWriteOptions()` places the envelope in the payload of an
 * audit-chain record. The caller manages the chain and its storage.
 */

export const AttestationEnvelopeSchema = z.object({
  envelopeId: z.string().uuid(),
  /** Distributed trace identifier — links to the originating request chain. */
  traceId: z.string().min(1),
  /** Tenant or org context — prevents cross-tenant inference collisions. */
  tenantId: z.string().min(1),
  /** Originating work item, e.g. 'example:task-42'. */
  ticketRef: z.string().optional(),
  agentId: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  /** The sealed payload — opaque at this layer. */
  result: z.unknown(),
  sealedAt: z.string().datetime(),
  /** HMAC-SHA256 hex over canonical fields, if locally signed. */
  hmac: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type AttestationEnvelope = z.infer<typeof AttestationEnvelopeSchema>;

/** Fields included in the HMAC-SHA256 canonical payload (deterministic ordering). */
export function canonicalPayload(e: AttestationEnvelope): string {
  return JSON.stringify({
    envelopeId: e.envelopeId,
    traceId: e.traceId,
    tenantId: e.tenantId,
    ticketRef: e.ticketRef ?? null,
    agentId: e.agentId ?? null,
    model: e.model ?? null,
    provider: e.provider ?? null,
    costUsd: e.costUsd ?? null,
    sealedAt: e.sealedAt,
  });
}

/**
 * Mirrors the second parameter of `writeRecord()` in `@stackbilt/audit-chain`
 * 0.1.3, omitting the caller's `chainHead`.
 */
export interface AuditChainWriteOptions {
  namespace: string;
  event_type: string;
  actor: string;
  payload: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** Only own properties of the options object override the defaults. */
export interface ToAuditChainOptions {
  /** audit-chain namespace for this envelope's chain. Defaults to `tenant:{tenantId}`. */
  namespace?: string;
  /** audit-chain event_type. Defaults to `'attestation.sealed'`. */
  eventType?: string;
  /** Defaults to the envelope's own `agentId`, falling back to `'system'`. */
  actor?: string;
}

/**
 * Prepare a shallow copy of an envelope as the audit record's payload.
 * Callers are responsible for validating input and verifying any signature.
 * Pass the result to `writeRecord(bindings, { ...options, chainHead })`.
 */
export function toAuditChainWriteOptions(
  envelope: AttestationEnvelope,
  options: ToAuditChainOptions = {},
): AuditChainWriteOptions {
  const override = (key: keyof ToAuditChainOptions) =>
    Object.hasOwn(options, key) ? options[key] : undefined;
  const agentId = Object.hasOwn(envelope, 'agentId') ? envelope.agentId : undefined;
  return {
    namespace: override('namespace') ?? `tenant:${envelope.tenantId}`,
    event_type: override('eventType') ?? 'attestation.sealed',
    actor: override('actor') ?? agentId ?? 'system',
    payload: { ...envelope },
  };
}
