# @stackbilt/contracts

Pragmatic [Ontology-Driven Design](https://en.wikipedia.org/wiki/Ontology-based_data_management) for TypeScript. Define your domain once, generate everything.

**TypeScript + Zod instead of RDF/OWL/SHACL.** Same goals: centralized knowledge, grounded reasoning, zero inference. One contract definition produces D1 migrations, Hono route handlers, typed SDK clients, OpenAPI specs, and test fixtures.

## Install

```bash
npm install @stackbilt/contracts zod
```

## Quick Start

Define a contract:

```typescript
import { z } from 'zod';
import { defineContract } from '@stackbilt/contracts';

const TaskContract = defineContract({
  name: 'Task',
  version: '1.0.0',
  description: 'A work item with lifecycle management',

  schema: z.object({
    id: z.string().uuid(),
    userId: z.string(),
    title: z.string().min(1).max(200),
    status: z.enum(['open', 'in_progress', 'done']),
    createdAt: z.string().datetime(),
  }),

  operations: {
    create: {
      input: z.object({
        userId: z.string(),
        title: z.string().min(1).max(200),
      }),
      output: 'self',
      emits: ['task.created'],
    },
    complete: {
      input: z.object({ id: z.string().uuid() }),
      output: 'self',
      transition: { from: 'in_progress', to: 'done' },
      emits: ['task.completed'],
    },
  },

  states: {
    field: 'status',
    initial: 'open',
    transitions: {
      open:        { start: 'in_progress' },
      in_progress: { complete: 'done' },
      done:        {},
    },
  },

  surfaces: {
    api: {
      basePath: '/api/tasks',
      routes: {
        create:   { method: 'POST', path: '/' },
        list:     { method: 'GET',  path: '/' },
        get:      { method: 'GET',  path: '/:id' },
        complete: { method: 'POST', path: '/:id/complete' },
      },
    },
    db: {
      table: 'tasks',
      indexes: ['idx_task_user(user_id, status)'],
    },
  },

  authority: {
    create:   { requires: 'authenticated' },
    list:     { requires: 'public' },
    get:      { requires: 'public' },
    complete: { requires: 'owner', ownerField: 'userId' },
  },
});
```

Generate everything from that single definition:

```typescript
import {
  generateSQL,
  generateRoutes,
  generateSDK,
  generateOpenAPI,
  generateTests,
} from '@stackbilt/contracts/generators';

const sql     = generateSQL(TaskContract);       // CREATE TABLE DDL
const routes  = generateRoutes(TaskContract);    // Hono handler bodies
const sdk     = generateSDK(TaskContract);       // Typed fetch client
const openapi = generateOpenAPI(TaskContract);   // OpenAPI 3.1 spec
const tests   = generateTests(TaskContract);     // Vitest fixtures
```

## What a Contract Defines

A contract is a single source of truth for a domain entity:

| Field | Purpose |
|-------|---------|
| `schema` | Entity shape (Zod schema) |
| `operations` | Valid actions with typed input/output |
| `states` | State machine transitions (optional) |
| `surfaces` | API routes + DB table mapping |
| `authority` | Per-operation access control |
| `invariants` | Runtime business rules (optional) |
| `version` | Semver for schema evolution |

## Core API

### `defineContract(definition)`

Pure declaration factory. No side effects. Returns the definition with full type inference.

```typescript
import { defineContract } from '@stackbilt/contracts';

const MyContract = defineContract({
  name: 'MyEntity',
  version: '1.0.0',
  description: '...',
  schema: z.object({ ... }),
  operations: { ... },
  surfaces: { ... },
  authority: { ... },
});
```

### `ref(contract, field)`

Cross-contract foreign key reference. Generators use the metadata for JOIN clauses and referential integrity.

```typescript
import { ref } from '@stackbilt/contracts';

schema: z.object({
  userId: ref(UserContract, 'id'),  // FK to users.id
})
```

### `extend(base, extension)`

Contract inheritance. Creates a new contract with merged fields. Base contract remains untouched.

```typescript
import { extend } from '@stackbilt/contracts';

const AdminTaskContract = extend(TaskContract, {
  name: 'AdminTask',
  operations: {
    forceClose: {
      input: z.object({ id: z.string().uuid(), reason: z.string() }),
      output: 'self',
      transition: { from: ['open', 'in_progress'], to: 'done' },
    },
  },
  authority: {
    forceClose: { requires: 'role', roles: ['admin'] },
  },
});
```

## Generators

All generators take a `ContractDefinition` and return a string (or object for OpenAPI).

### `generateSQL(contract, options?)`

Emits `CREATE TABLE` DDL for D1 (SQLite).

**Options:**
- `dropFirst` — prepend `DROP TABLE IF EXISTS`
- `ifNotExists` — add `IF NOT EXISTS` (default: `true`)
- `tableName` — override table name

**Output includes:**
- Column types mapped from Zod (string -> TEXT, number.int -> INTEGER, number -> REAL, boolean -> INTEGER, enum -> TEXT with CHECK, array/object -> TEXT as JSON)
- NOT NULL for non-optional fields
- PRIMARY KEY detection
- CHECK constraints for enum fields
- UNIQUE constraints from `surfaces.db.uniqueColumns`
- DEFAULT values from `surfaces.db.columnOverrides`
- Foreign key comments from `ref()` calls
- Index definitions from `surfaces.db.indexes`

### `generateRoutes(contract, options?)`

Emits Hono HTTP handler bodies with D1 operations.

**Options:**
- `contractImport` — import path for the contract
- `appVar` — Hono app variable name
- `includeAuthImports` — include auth middleware imports
- `includeEventImports` — include event helper imports when operations declare `emits`
- `eventImport` — import path for `emitContractEvent`
- `eventSinkExpression` — generated handler expression that resolves the caller-provided event sink

**Output includes:**
- Per-route handlers with try/catch error handling
- Input validation via `safeParse()`
- CRUD operations (INSERT, SELECT, UPDATE, DELETE)
- `ref()`-aware `LEFT JOIN` clauses for generated get/list SELECTs
- State transition guards (checks current state before allowing transition, returns 409 on invalid state)
- Authority middleware (`requireAuth`, `requireOwner`, `requireRole`)
- Optional `emitContractEvent()` calls after successful operations that declare `emits`
- Proper HTTP status codes (201, 400, 404, 409, 500)
- Response envelope: `{ data }` or `{ error: { code, message } }`

### `generateSDK(contract, options?)`

Emits a typed fetch client class.

**Options:**
- `contractImport` — import path
- `className` — class name override

**Output includes:**
- Client class with `baseUrl` + `headers` constructor
- Per-operation methods with typed input/output
- Path parameter interpolation
- Error handling with descriptive messages

### `generateOpenAPI(contract, options?)`

Returns an OpenAPI 3.1.0 specification object.

**Options:**
- `title` — API title override
- `version` — API version override
- `serverUrl` — server URL

**Output includes:**
- Paths from `surfaces.api.routes` (`:id` -> `{id}` conversion)
- Request/response schemas from operations
- Security schemes for authenticated routes
- Component schemas for entity + operation inputs

### `generateTests(contract, options?)`

Emits Vitest test fixtures and state machine validation tests.

**Options:**
- `contractImport` — import path
- `routeImport` — import path for generated routes
- `routeExportName` — exported generated route object name
- `includeRouteIntegrationTests` — include handler-level integration tests when an API surface exists

**Output includes:**
- Valid fixture generation with sensible defaults per type
- Enum validation tests (pass/fail for each value)
- State transition tests (allowed and blocked transitions)
- Handler-level integration harness for generated Hono routes

### `generateADF(contract)`

Renders the contract as a [Charter](https://github.com/Stackbilt-dev/charter) ADF on-demand context module, so an AI agent loads an entity's fields, routes, operations, states, authority rules and invariants only when a task mentions it.

Returns an `ADFModule`:
- `filename` — suggested file name under `.ai/` (`cc-task.adf` for `CcTask`)
- `content` — the module text (ADF 0.1)
- `triggers` — trigger keywords from the contract name, table and API base path, letters and digits only because Charter strips other characters from a task's words (`cc_tasks` → `cctasks`, `/api/recipes` → `apirecipes`)
- `manifestEntry` — the `ON_DEMAND` line for `.ai/manifest.adf`

```typescript
import { writeFileSync } from 'node:fs';
import { generateADF } from '@stackbilt/contracts';

const mod = generateADF(RecipeContract);
writeFileSync(`.ai/${mod.filename}`, mod.content);
// then add to .ai/manifest.adf under 📂 ON_DEMAND:
//   - recipe.adf (Triggers on: Recipe, recipes, apirecipes)
console.log(mod.manifestEntry);
```

**Output includes:**
- Fields exactly as `generateSQL` defines them (type, `PRIMARY KEY`, `NOT NULL`, `UNIQUE`, defaults including `columnOverrides`), their `CHECK` constraints, and references, marked informational because `generateSQL` emits no `FOREIGN KEY`
- API routes with full paths (also when `basePath` is empty)
- Operations with transitions, guarded writes and emitted events
- The state machine, including terminal states. Generated routes follow each operation's `transition`, not `states.transitions`, so every place the two disagree, including map edges for operations with no from/to transition, is listed as a `mismatch:` line
- Authority rules, marked load-bearing. `toHonoRouter` and `generateRoutes` apply rules by route name only, so the module calls out a route with no rule (mounted without an auth check) and a rule whose name is not a route (declared only, not enforced by this package).
- Invariants as load-bearing constraints, each noting that the generated routes do not check it, so the handler must

Throws an `Error` that lists every problem when the contract's metadata is missing or inconsistent. Examples: a `name` that is not an identifier (the other generators use it in TypeScript names), an empty `version` or `description`, a schema with no fields, a malformed authority rule (unknown kind, `owner` without `ownerField`, `role` without roles), a state machine whose field, initial state, transitions or targets don't match the schema, its states and its operations (when the state field is an enum, its values are the states, so a terminal state may be left out of `states.transitions`; otherwise the states are exactly the keys of `states.transitions`), and invariants without `appliesTo` or naming unknown operations.

Triggers cover task text. Charter releases after 2.1.0 can also route by changed file paths (`--files`); a contract file name such as `cc-task.contract.ts` does not produce these triggers, so name the entity in the task or add path triggers to the manifest entry by hand.

## Introspection

The Zod schema walker extracts metadata for code generation. Works with both Zod v3 and v4.

```typescript
import { extractColumns, extractEnums, toSnakeCase } from '@stackbilt/contracts/introspect';

const columns = extractColumns(MyContract.schema);
// [{ name: 'id', sqlType: 'TEXT', nullable: false, isPrimaryKey: true, ... }, ...]

const enums = extractEnums(MyContract.schema);
// { status: ['open', 'in_progress', 'done'] }

toSnakeCase('createdAt'); // 'created_at'
```

## Benchmark Report Primitives

This package includes generic graded-run and benchmark/eval report schemas for private product eval suites that need shared validation without leaking product evidence. `GradedRunReportSchema` is the package-level canonical shape for measured case runs; benchmark reports compose the same aggregate count and latency primitives.

```typescript
import {
  GradedRunReportSchema,
  BenchmarkReportSchema,
  PublicBenchmarkSummarySchema,
} from '@stackbilt/contracts';

const gradedRun = GradedRunReportSchema.parse({
  schemaVersion: 'graded-run-report.v1',
  run: {
    runId: '123e4567-e89b-12d3-a456-426614174000',
    runName: 'classifier-eval',
    runner: 'eval-runner@1.0.0',
    dataset: 'fixtures/classifier.jsonl',
    generatedAt: '2026-05-29T10:00:00.000Z',
    environment: 'ci',
  },
  counts: {
    total: 4,
    passed: 3,
    failed: 1,
    errored: 0,
    skipped: 0,
  },
  passRate: 0.75,
  latency: {
    unit: 'ms',
    min: 8,
    max: 80,
    mean: 31,
    p50: 24,
    p90: 48,
    p95: 62,
  },
});

const report = BenchmarkReportSchema.parse({
  schemaVersion: 'benchmark-report.v1',
  run: {
    runId: '123e4567-e89b-12d3-a456-426614174000',
    benchmarkName: 'synthetic-routing-benchmark',
    benchmarkVersion: '1.0.0',
    generatedAt: '2026-05-29T10:00:00.000Z',
    environment: 'ci',
  },
  counts: {
    total: 4,
    passed: 3,
    failed: 1,
    errored: 0,
    skipped: 0,
  },
  latency: {
    unit: 'ms',
    min: 8,
    max: 80,
    mean: 31,
    p50: 24,
    p95: 62,
    p99: 77,
  },
});

const publicSummary = PublicBenchmarkSummarySchema.parse({
  schemaVersion: 'public-benchmark-summary.v1',
  benchmarkName: report.run.benchmarkName,
  benchmarkVersion: report.run.benchmarkVersion,
  generatedAt: report.run.generatedAt,
  counts: report.counts,
  latency: report.latency,
});
```

Product-specific eval evidence belongs in private repos. Do not place golden cases, scorer weights, private thresholds, endpoint configuration, raw prompts, raw outputs, competitor transcripts, or product-specific corpus rows in this package. Public summaries should contain aggregate metrics and opaque artifact digests only.

### `ColumnDef`

```typescript
interface ColumnDef {
  name: string;           // snake_case column name
  sqlType: string;        // TEXT | INTEGER | REAL
  nullable: boolean;
  defaultValue: string | null;
  checkConstraint: string | null;  // SQL CHECK for enums
  isPrimaryKey: boolean;
  isRef: boolean;         // foreign key via ref()
  refTable: string | null;
  refField: string | null;
}
```

## State Machines

Contracts can declare state machines that enforce valid transitions:

```typescript
states: {
  field: 'status',        // which schema field holds state
  initial: 'draft',       // state for new entities
  transitions: {
    draft:     { publish: 'published', archive: 'archived', delete: null },
    published: { archive: 'archived' },
    archived:  {},         // terminal state
  },
}
```

- `null` as a target means deletion (terminal)
- Empty `{}` means no valid transitions (terminal state)
- Route generator emits guards that check current state and return 409 on invalid transitions

## Authority

Four authorization levels per operation:

```typescript
authority: {
  list:    { requires: 'public' },                        // no auth
  create:  { requires: 'authenticated' },                 // any logged-in user
  update:  { requires: 'owner', ownerField: 'userId' },  // entity owner only
  admin:   { requires: 'role', roles: ['admin'] },        // specific roles
}
```

Route generator emits the corresponding middleware calls.

## Invariants

Runtime business rules that guard operations:

```typescript
invariants: [
  {
    name: 'min_ingredients',
    description: 'Published recipes need at least one ingredient',
    check: (entity) => {
      const e = entity as { status: string; ingredients: string[] };
      if (e.status === 'published' && e.ingredients.length === 0) {
        return 'Published recipes need at least one ingredient';
      }
      return true;
    },
    appliesTo: ['publish'],
  },
]
```

- Return `true` to pass, or a string error message to reject
- `appliesTo` lists which operations trigger the check
- Enforcement is delegated to your application code

## Examples

See [`src/examples/recipe.contract.ts`](src/examples/recipe.contract.ts) for a complete contract demonstrating schema, operations, state machine, surfaces, authority, and invariants.

```typescript
import { RecipeContract } from '@stackbilt/contracts/examples';
import { generateSQL, generateRoutes } from '@stackbilt/contracts/generators';

console.log(generateSQL(RecipeContract));
console.log(generateRoutes(RecipeContract));
```

## Design Principles

1. **Contracts are the source of truth.** Schema, API, database, auth, and business rules in one place.
2. **Generate, don't handwrite.** CRUD handlers, SQL migrations, SDKs, and tests derived from contracts.
3. **Zod over RDF.** Same ontological rigor, developer-friendly, no external tooling required.
4. **Extend over modify.** `extend()` creates new contracts from existing ones without mutation.
5. **Surfaces decouple shape from deployment.** Same contract serves different API frameworks and databases.
6. **Authority is declarative.** Per-operation access rules, generated as middleware.
7. **State machines are optional but powerful.** Transitions enforce valid lifecycle changes at the route level.

## License

Apache-2.0
