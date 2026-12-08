# Changelog

## 0.15.0 - 2026-12-07

### New Exports

- **`toAuditChainWriteOptions(envelope, options?)`** (`src/contracts/attestation-envelope.ts`) builds the options for `@stackbilt/audit-chain`'s `writeRecord()` from an `AttestationEnvelope`. The envelope and audit-chain's `AuditRecord` are different layers with different fields, so the function does not merge them: the whole envelope becomes the record's `payload`. `namespace` defaults to `tenant:{tenantId}`, `event_type` to `'attestation.sealed'`, and `actor` to the envelope's `agentId`, or `'system'` when there is none; each can be overridden. The caller still supplies `chainHead` and the bindings. The `AuditChainWriteOptions` and `ToAuditChainOptions` types are exported with it. `AuditChainWriteOptions` copies audit-chain's option shape (checked against `@stackbilt/audit-chain` 0.1.3) instead of importing it, so this package takes no new dependency.

### Fixed

- The `AttestationEnvelope` module comment no longer suggests that the envelope is audit-chain's record shape. It now says the two are separate layers and points to `toAuditChainWriteOptions()` as the bridge.

### Tests

- New `tests/attestation-envelope.test.ts` (8 tests) covers schema validation, `canonicalPayload`, the default and overridden audit-chain fields, the `'system'` actor fallback, that the returned payload is a copy (top level only) that parses back as an envelope, and the returned option keys.

## 0.14.1 - 2026-12-03

### Fixed

- **`generateMigration` — enum `ADD COLUMN` emitted invalid SQL.** The migration path re-wrapped the schema walker's already complete `CHECK (col IN (...))` clause using a greedy regex capture, producing `CHECK (status IN ('a', 'b')))` with one `)` too many. SQLite rejects it with `near ")": syntax error`. Every migration that adds an enum column was affected, including the migration for each of the six shipped contracts. The clause is now appended as is. `generateSQL` (CREATE TABLE) was not affected.
- **`generateMigration` — non-constant `DEFAULT` failed on any table with rows.** A `columnOverrides` default such as `CURRENT_TIMESTAMP` or `(datetime('now'))` was emitted as `ADD COLUMN ... NOT NULL DEFAULT CURRENT_TIMESTAMP`. SQLite accepts that only on an empty table; with one row it fails with `Cannot add a column with non-constant default`. All six shipped contracts hit this. Such a column is now added nullable with no default, and existing rows are backfilled with `UPDATE ... SET col = <default> WHERE col IS NULL`, under a comment explaining the trade-off. **Behaviour change:** after this migration, new rows get no database default for that column. Set it on insert, or rebuild the table to restore `NOT NULL DEFAULT`. Constant defaults (numbers, strings, `NULL`, `TRUE`/`FALSE`, blob literals, and any of these wrapped in parentheses such as `(0)`) stay inline as `NOT NULL DEFAULT`, as before; SQLite accepts them on a populated table.

### Tests

- New `tests/sql-executes.test.ts` executes generated SQL against an in-memory SQLite database (`node:sqlite`) instead of only matching substrings. Migrations always run against a table that already has a row. It covers `generateSQL` and `generateMigration` for every shipped contract, checks that an added enum `CHECK` still rejects an out-of-range value, checks that existing rows are backfilled, and checks that constant defaults (including parenthesized ones such as `(0)`) stay `NOT NULL DEFAULT` for existing and new rows. The execution tests need Node >= 22.13 or >= 23.4; on older Node they skip with a console warning, while the string-level regression checks in the same file always run. Against the 0.14.0 generator, 10 of its 18 tests fail.
- `tests/migration.test.ts`: the `columnOverrides` migration test now expects the backfill form, and a new test pins constant defaults inline.

### Known, not fixed here

- Enum values are not SQL-escaped. A value containing `'` produces invalid SQL in both generators. `generateApiTypes` re-parses `checkConstraint` with a regex that splits on `,` and stops at the first `)`. Both predate this release.

## 0.14.0 - 2026-10-18

### Changed

- **`InitializeSessionMetadataSchema.quota`** also accepts `{ scaffolds, note }` (default monthly `scaffolds` units, `-1` = unlimited), the hint shape stackbilt-mcp-gateway#100 (pending) will send in place of today's `{ credits, note }`. `credits` becomes optional and `scaffolds` is added; at least one must be present, and both must be integers ≥ -1. Without this, a client validating `initialize` against this schema would reject the new gateway's result. No current consumer does: tarotscript's `McpClient` keeps its own loose types and doesn't read `quota`. Type note (breaking under `strictNullChecks`, hence the minor bump on 0.x): `quota.credits` is now `number | undefined`.

## 0.13.0 - 2026-07-04

### New Exports

- **MCP tool-invocation wire contract** (`src/contracts/mcp-tool-invocation.ts`) — zod schemas for the MCP JSON-RPC envelope actually implemented by `stackbilt-mcp-gateway` (`initialize`, `tools/list`, `tools/call`, JSON-RPC error shape), plus `McpTransportRequirementsSchema` documenting HTTP-layer rules the JSON-RPC body can't express (`POST /api/mcp` — not `/`, which routes through the OAuth wrapper and rejects non-OAuth bearer tokens before JSON-RPC handling even runs) and `InternalServiceBindingAuthSchema` / `buildInternalAuthHeaders()` for the `INTERNAL_API_KEY` + `X-Internal-User` bypass path (live in prod since commit 660596e) that Worker-to-Worker service-binding callers must use, since OAuth and per-user API keys are both unavailable to a Service Binding fetch. Derived from the gateway's actual runtime behavior (`src/gateway.ts`), not from spec — the gateway does not yet import these types; tarotscript#438's `McpClient` is the first conformer.

Closes tarotscript#438 (Stackbilt-dev/tarotscript) — `McpClient` spoke a REST facade (`GET /tools`, `POST /invoke`) that never existed on the gateway; every tool-bound agent loop died turn 1 with `mcp_invoke_failed:404`.

## 0.12.0 - 2026-07-04

### New Exports

- **`toHonoRouter(contract, deps)`** (new `@stackbilt/contracts/hono` subpath) — returns a real, importable `Hono` instance instead of `generateRoutes()`'s string codegen, which required manual paste/eval and couldn't be type-checked or composed with typed `AppEnv` generics. Dependency injection (`HonoRouterDeps`: `getDb`, optional `auth.{requireAuth,requireOwner,requireRole}`, optional `eventSink`) replaces the string codegen's hardcoded `c.env.DB` and `'../middleware/auth'` import. Throws at router-build time — not per-request — if a route needs an auth capability `deps.auth` doesn't supply. Covers all 6 handler shapes (create/get/list/update/delete/transition, transition covering both #29 sub-shapes) with behavior identical to `generateRoutes()`'s generated code, verified via real `app.request()` calls rather than string/syntax matching. `hono` is an optional peer dependency — core `@stackbilt/contracts` stays zod-only; only importing from `./hono` pulls it in.
- `generateRoutes()` is now `@deprecated` (JSDoc only, not removed — additive-only policy) pointing at `toHonoRouter`.

Closes contracts#17.

## 0.11.0 - 2026-07-04

### New Exports

- **`ContractOperation.transition.writes`** — additional field writes beyond `states.field`, applied in the same generated `UPDATE`. Value is a literal or a function of the raw persisted row (same shape `guard` receives — snake_case, not request input, not auth context). `from`/`to` are now optional together: an operation can be a pure guarded field-write with no state-machine involvement at all (e.g. `cc_tasks.approve` writes `authority`, gated on `status`, without transitioning `status`) — `generateRoutes()` correctly omits the state-guard check for this shape rather than requiring a same-state `from`/`to` pseudo-transition. `ContractTransition`, `TransitionGuard`, and `TransitionWriteValue` types exported.

Closes contracts#29.

## 0.10.0 - 2026-07-04

### New Exports

- **`toApiShape(contract)`** — runtime camelCase projection of a contract's schema, returned as an actual Zod object (not a TS type string like `generateApiTypes`). Reuses the original field schema instances by reference, so `optional()`/`default()`/`ref()` wrappers are preserved. `z.infer` on the result reports genuinely camelCase keys — the type-level transform mirrors `toCamelCase`'s runtime regex exactly (an underscore not immediately followed by a lowercase letter, e.g. `address_2` or `foo__bar`, is left untouched on both sides, not just split-on-`_`).
- **`toDbShape(contract, apiInput)`** — inverse of `toApiShape`: remaps camelCase API input keys back to the contract's actual DB column names (always snake_case, matching `extractColumns()`), directly usable for a D1 write. Mechanical key rename only, no validation.

Closes contracts#20.

## 0.9.0 - 2026-07-04

### New Exports

- **`MigrationGeneratorOptions.existingColumnTypes`** — optional, keyed by column name, values are raw PRAGMA `table_info` type strings (`INT`, `VARCHAR(255)`, `DATETIME`, etc). `generateMigration()` now emits a `-- WARNING: possible type changes` comment when a shared column's production type and the contract's derived type have different SQLite type affinities. Compared by affinity, not string equality, so equivalent spellings don't false-positive.
- **`generateMigration()` rename detection** — when a removed column name is a close edit-distance match to a newly-added one, both the `ADD COLUMN` statement and the removed-column comment get a `-- possible rename …? review before applying` cross-reference. Heuristic only — never auto-renames; the safe additive `ADD COLUMN` path is unchanged either way.

Closes contracts#18.

## 0.8.0 - 2026-07-04

### New Exports

- **`ref(() => Contract, field)`** — `ref()` now also accepts a thunk, so a contract can express a self-referential FK against itself (e.g. `ref(() => GenerationJob, 'id')` inside `GenerationJob`'s own schema). The thunk is resolved lazily by generators after the module finishes evaluating, once the binding is initialized. Non-thunked `ref(Contract, field)` is unchanged. Closes contracts#22.
- **`ContractOperation.transition.guard`** — an optional `(entity: unknown) => true | string` precondition over sibling fields, checked in addition to the `from` state match. `generateRoutes()` emits a 409 `GUARD_FAILED` response when the guard returns a string; `generateTests()` emits a conformance test against a passing fixture plus an `it.todo` for the untested rejection case (the generator can't synthesize a failing entity from an arbitrary predicate). The guard receives the raw persisted row (snake_case columns), not the camelCase entity shape. Closes contracts#24.

## 0.7.0 - 2026-07-04

### Fixed

- **`generateSQL` / `generateMigration` — `columnOverrides` silently ignored.** Override lookup was keyed by the snake_case `ColumnDef.name`, but override keys are written against the schema's field names (commonly camelCase), so the lookup always missed — DB-level defaults like `CURRENT_TIMESTAMP` were silently dropped. Override keys are now normalized to snake_case before lookup, regardless of casing. Closes contracts#25.
- **`generateSQL` — boolean `DEFAULT` literal.** `z.boolean().default(false)` emitted `DEFAULT false` instead of the codebase-wide `0`/`1` convention for SQLite INTEGER columns. Closes contracts#26.

## 0.6.0 - 2026-06-17

### New Exports

- **`generateMigration(contract, { existingColumns })`** — ALTER TABLE diff mode. Diffs the contract schema against existing production column names and emits `ALTER TABLE ... ADD COLUMN ...` statements for new columns. Notes removed columns (D1 cannot DROP COLUMN) as comments. Returns a no-op comment when schema is already up to date. Unblocks all contracts from being used to evolve existing production tables. Closes contracts#18.
- **`UserContract`** — first-party user ownership primitive. Required by any contract using `ref(UserContract, 'id')` for ownership FK references. Exports `UserContract`, `UserStatus`, `UserTier`, `User`, `UserInput`. Closes contracts#19.
- **`generateApiTypes(contract)`** — emits a TypeScript type definition file with camelCase entity interface, per-operation input/output types, and route path constants. Closes contracts#20.
- **`toCamelCase(str)`** — inverse of `toSnakeCase`. Exported from both `@stackbilt/contracts` (main) and `@stackbilt/contracts/introspect`.

### Changed

- `@stackbilt/contracts/generators` now exports `generateMigration` and `generateApiTypes` alongside existing generators.
- `@stackbilt/contracts/introspect` now exports `toCamelCase` alongside `toSnakeCase`.

## 0.5.2 - 2026-06-13

### Changed

- **`ActTypeSchema`** — adds `cc_task_completion` to the enum. Used by AEGIS daemon to seal cc_task completions and failures into the audit-chain provenance ledger.

## 0.5.1 - 2026-06-12

### New Exports

- **`CognitiveAct`** — canonical act record for the AEGIS Total Provenance Ledger. Exports `ActTypeSchema`, `ActStatusSchema`, `CognitiveActInputSchema`, `CognitiveActRecordSchema`, `EmittedActSchema`, and the full ODD `CognitiveActContract` (use `generateSQL(CognitiveActContract)` to produce the D1 migration). Replaces inline type definitions in `aegis-daemon/provenance-bus.ts`.

## 0.5.0 - 2026-06-12

### New Exports

- **`PostureGate`** — named degradation signals → deterministic autonomy posture (NORMAL/ALT1/ALT2/DIRECT). Includes `PostureSchema`, `PostureSignalSchema`, `PostureGateResultSchema`, `evaluatePosture()`. Codifies a primitive appearing across ≥4 Stackbilt systems with no prior shared implementation.
- **`AttestationEnvelope`** — result + provenance binding (traceId, tenantId, ticketRef, model, cost, hmac) sealed for later verification. Includes `AttestationEnvelopeSchema`, `canonicalPayload()`. Canonical shape for stackd receipts, audit-chain entries, and reading-envelope bindings.
- **`TierSelector`** — generic interface for computing an autonomy posture from named signal detectors. Includes `buildTierSelector()` factory and `TierSignalDetector` / `TierSelectorFn` types. Reference implementation of the colonyOS cognitive-law pattern.

## 0.4.0 - 2026-06-10

### Breaking Changes

- **`GradedRunReportSchema`**: renamed field `failures` → `cases`. The field now accurately describes its semantics — all evaluated cases are included, with `score.passed` distinguishing outcomes. The old name implied pass-only exclusion and prevented unconditional provenance on passing runs.
- **`GradedRunFailureSchema`** renamed to **`GradedRunCaseSchema`** (same shape, corrected name).
- **`GradedRunFailure`** type renamed to **`GradedRunCase`**.
- `schemaVersion` literal `'graded-run-report.v1'` is unchanged — this rename is a pre-adoption correction; no released consumers exist.

### Migration

```ts
// Before
import { GradedRunFailureSchema, GradedRunFailure } from '@stackbilt/contracts';
const report: GradedRunReport = { ..., failures: [...] };

// After
import { GradedRunCaseSchema, GradedRunCase } from '@stackbilt/contracts';
const report: GradedRunReport = { ..., cases: [...] };
```

## 0.3.0 - 2026-05-29

### Added

- Added transport-neutral contract event runtime exports: `ContractEventSchema`, `ContractEventSink`, and `emitContractEvent()`.
- Added route-generator support for operation `emits`; generated handlers can call a caller-provided event sink after successful operations.
- Added canonical graded-run report primitives: `GradedRunReportSchema`, aggregate counts, latency summary, metric summary, score, failure, metadata, and outcome schemas.
- Added `ref()`-aware `LEFT JOIN` query shaping for generated get/list routes.
- Added generated Hono route integration-test scaffolding from `generateTests()`.

### Changed

- Benchmark report primitives now compose the canonical graded-run outcome, aggregate-count, and latency schemas.
- Generated integration tests prefer public API routes and avoid asserting DB statements for auth-only routes.
- Repeated references to the same table now use per-field SQL aliases in generated joins.

### Validation

- `npm run build`
- `npm test -- --run` - 56 tests

## 0.2.1 - 2026-05-05

### Fixed

- Removed stale package bin metadata for a non-existent `dist/cli.js`.

## 0.2.0 - 2026-05-05

### Added

- Added Entitlement and MediaAsset contract exports.
