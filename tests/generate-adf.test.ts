/**
 * generateADF(): output must be valid Charter ADF and a working on-demand
 * module, and invalid contract metadata must be rejected.
 *
 * Validity is checked with Charter's own parser (@stackbilt/adf, a
 * devDependency only), not by string matching: parseAdf() for the module and
 * parseManifest() + resolveModules() for the manifest entry.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseAdf, parseManifest, resolveModules } from '@stackbilt/adf';
import type { AdfDocument, AdfSection } from '@stackbilt/adf';
import { defineContract, extend, generateADF, generateSQL, ref } from '../src/index.js';
import type { ContractDefinition } from '../src/index.js';
import { extractColumns } from '../src/introspect/zod-walker.js';
import { RecipeContract } from '../src/examples/recipe.contract.js';
import {
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
} from '../src/index.js';

const shipped: ContractDefinition[] = [
  RecipeContract,
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
];

function section(doc: AdfDocument, key: string): AdfSection {
  const found = doc.sections.find((s) => s.key === key);
  if (!found) throw new Error(`no ${key} section; got ${doc.sections.map((s) => s.key).join(', ')}`);
  return found;
}

function items(doc: AdfDocument, key: string): string[] {
  const content = section(doc, key).content;
  if (content.type !== 'list') throw new Error(`${key} is ${content.type}, not a list`);
  return content.items;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Copy of Charter's task tokenizer (`tokenizeTask` in @stackbilt/cli
 * packages/cli/src/flags.ts), which turns a task into the keywords passed to
 * resolveModules. It is not exported from @stackbilt/adf, so it is mirrored
 * here; triggers must survive it.
 */
function tokenizeTask(task: string): string[] {
  const tokens = task
    .split(/[\s,;:()[\]{}]+/)
    .filter((w) => w.length > 1)
    .map((w) => w.replace(/[^a-zA-Z0-9]/g, ''));
  return [...new Set(tokens)];
}

function manifestWith(entry: string) {
  return parseManifest(
    parseAdf(`ADF: 0.1\n\n📦 DEFAULT_LOAD:\n  - core.adf\n\n📂 ON_DEMAND:\n  - ${entry}\n`),
  );
}

describe('generateADF — every shipped contract', () => {
  for (const contract of shipped) {
    describe(contract.name, () => {
      const mod = generateADF(contract);
      const doc = parseAdf(mod.content);

      it('parses as ADF 0.1 with the core sections', () => {
        expect(doc.version).toBe('0.1');
        expect(section(doc, 'TASK').content.type).toBe('text');
        expect(items(doc, 'CONTEXT')).toContain(`entity: ${contract.name}`);
        expect(items(doc, 'CONTEXT')).toContain(`version: ${contract.version}`);
      });

      it('lists every column exactly as generateSQL defines it', () => {
        const columns = extractColumns(contract.schema).map((c) => c.name);
        const fields = items(doc, 'FIELDS');
        const sql = generateSQL(contract);
        expect(fields).toHaveLength(columns.length);
        fields.forEach((line, i) => {
          const definition = line.split('; ')[0];
          expect(definition.startsWith(`${columns[i]} `)).toBe(true);
          // The column line in CREATE TABLE is "  <definition>," (or no comma when last).
          expect(sql).toMatch(new RegExp(`^  ${escapeRe(definition)},?$`, 'm'));
        });
      });

      it('has triggers Charter matches when a task names the entity, table or API path', () => {
        const manifest = manifestWith(mod.manifestEntry);
        const table = contract.surfaces.db?.table ?? '';
        const tasks = [`refactor ${contract.name}`, `add a column to ${table}`];
        if (contract.surfaces.api?.basePath) tasks.push(`fix GET ${contract.surfaces.api.basePath}/:id`);
        for (const task of tasks) {
          expect(resolveModules(manifest, tokenizeTask(task)), task).toContain(mod.filename);
        }
      });

      it('marks AUTHORITY as load-bearing and covers every declared rule', () => {
        expect(section(doc, 'AUTHORITY').weight).toBe('load-bearing');
        const authority = items(doc, 'AUTHORITY');
        for (const name of Object.keys(contract.authority)) {
          expect(authority.some((line) => line.startsWith(`${name}: `))).toBe(true);
        }
      });

      it('renders invariants as load-bearing CONSTRAINTS', () => {
        const invariants = contract.invariants ?? [];
        if (invariants.length === 0) {
          expect(doc.sections.some((s) => s.key === 'CONSTRAINTS')).toBe(false);
          return;
        }
        expect(section(doc, 'CONSTRAINTS').weight).toBe('load-bearing');
        expect(items(doc, 'CONSTRAINTS')).toHaveLength(invariants.length);
      });

      it('produces a manifest entry Charter parses and resolves by trigger', () => {
        const manifest = manifestWith(mod.manifestEntry);
        const onDemand = manifest.onDemand.find((m) => m.path === mod.filename);
        expect(onDemand?.triggers).toEqual(mod.triggers);
        expect(resolveModules(manifest, [contract.name])).toContain(mod.filename);
      });

      it('is deterministic', () => {
        expect(generateADF(contract)).toEqual(mod);
      });
    });
  }
});

describe('generateADF — details', () => {
  it('names the file in kebab case and gives alphanumeric triggers', () => {
    const mod = generateADF(RecipeContract);
    expect(mod.filename).toBe('recipe.adf');
    expect(mod.triggers).toEqual(['Recipe', 'recipes', 'apirecipes']);
    expect(mod.manifestEntry).toBe('recipe.adf (Triggers on: Recipe, recipes, apirecipes)');
    const cc = generateADF(CcTaskContract);
    expect(cc.filename).toBe('cc-task.adf');
    expect(cc.triggers).toEqual(['CcTask', 'cctasks']);
    for (const c of shipped) {
      for (const t of generateADF(c).triggers) expect(t).toMatch(/^[A-Za-z0-9]{2,}$/);
    }
  });

  it('renders UNIQUE, SQL-expression defaults and single-quoted literal defaults like generateSQL', () => {
    expect(items(parseAdf(generateADF(UserContract).content), 'FIELDS')).toContain('email TEXT NOT NULL UNIQUE');
    const cc = items(parseAdf(generateADF(CcTaskContract).content), 'FIELDS');
    expect(cc).toContain("created_at TEXT NOT NULL DEFAULT (datetime('now'))");
    const recipe = items(parseAdf(generateADF(RecipeContract).content), 'FIELDS');
    expect(recipe.find((l) => l.startsWith('status '))).toMatch(/^status TEXT NOT NULL DEFAULT 'draft'; CHECK/);
  });

  it('renders an operation with an empty from as creating the entity', () => {
    const ops = items(parseAdf(generateADF(CcTaskContract).content), 'OPERATIONS');
    expect(ops.find((l) => l.startsWith('create: '))).toMatch(/^create: declares creation in state pending;/);
    for (const line of ops) expect(line).not.toMatch(/moves\s+->/);
  });

  it('warns when a creating operation is mounted as a route, which cannot create', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      operations: {
        create: { input: z.object({}), output: 'self' as const, transition: { from: [], to: 'draft' } },
        launch: base.operations.launch,
      },
      surfaces: { ...base.surfaces, api: { basePath: '/api/widgets', routes: { create: { method: 'POST', path: '/' } } } },
    });
    const ops = items(parseAdf(generateADF(contract).content), 'OPERATIONS');
    expect(ops.find((l) => l.startsWith('create: '))).toBe(
      'create: declares creation in state draft; its route goes to the transition handler, whose state check can never pass with an empty from, so it rejects every request; create through a handler you write; returns the entity',
    );
    const unrouted = items(parseAdf(generateADF(CcTaskContract).content), 'OPERATIONS');
    expect(unrouted.find((l) => l.startsWith('create: '))).not.toMatch(/cannot create/);
  });

  it('never resolves route, operation or state names to Object.prototype members', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      schema: z.object({ id: z.string(), status: z.enum(['draft', 'live', 'constructor']) }),
      operations: {
        ...base.operations,
        name: { input: z.object({}), output: 'self' as const, transition: { from: 'constructor', to: 'live' } },
      },
      states: {
        field: 'status',
        initial: 'draft',
        // No `constructor` key: the lookup must not fall through to Object.prototype.constructor.
        transitions: { draft: { launch: 'live' }, live: {} },
      },
      surfaces: { ...base.surfaces, api: { basePath: '/api/widgets', routes: { toString: { method: 'GET', path: '/' } } } },
    });
    const doc = parseAdf(generateADF(contract).content);
    expect(items(doc, 'STATES').filter((l) => l.startsWith('mismatch: '))).toEqual([
      'mismatch: operation name allows constructor -> live, the state map lists no name from constructor; generated routes follow the operation',
    ]);
    expect(items(doc, 'AUTHORITY')).toContain(
      'toString: no rule declared, so toHonoRouter mounts this route without an auth check',
    );
  });

  it('describes references as informational, not as foreign keys', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      schema: z.object({ id: z.string(), status: z.enum(['draft', 'live']), ownerId: ref(UserContract, 'id') }),
    });
    const fields = items(parseAdf(generateADF(contract).content), 'FIELDS');
    const owner = fields.find((l) => l.startsWith('owner_id '));
    expect(owner).toContain('refers to users(id), informational only (no FOREIGN KEY constraint)');
    expect(owner).not.toContain('REFERENCES');
  });

  it('marks authority rules that toHonoRouter does not enforce', () => {
    const authority = items(parseAdf(generateADF(CcTaskContract).content), 'AUTHORITY');
    expect(authority.length).toBeGreaterThan(0);
    for (const line of authority) {
      if (!line.includes('no rule declared')) {
        expect(line).toMatch(/declared only: no route has this name, so toHonoRouter and generateRoutes do not enforce it/);
      }
    }
  });

  it('accepts an extend()ed contract whose inherited authority names a dropped route', () => {
    const child = extend(RecipeContract, {
      name: 'Draft',
      surfaces: {
        api: { basePath: '/api/drafts', routes: { create: { method: 'POST', path: '/' } } },
      },
    });
    const authority = items(parseAdf(generateADF(child).content), 'AUTHORITY');
    expect(authority).toContain('create: any authenticated caller');
    expect(authority).toContain(
      'list: public (declared only: matches no route or operation, so toHonoRouter and generateRoutes do not enforce it)',
    );
  });

  it('reports where the state map and operation transitions disagree', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      schema: z.object({ id: z.string(), status: z.enum(['draft', 'live', 'done']) }),
      operations: {
        create: { input: z.object({}), output: 'self' as const, transition: { from: [], to: 'live' } },
        launch: { input: z.object({}), output: 'self' as const, transition: { from: 'draft', to: 'live' } },
      },
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'done' }, live: { launch: 'done' } } },
    });
    const states = items(parseAdf(generateADF(contract).content), 'STATES');
    expect(states).toContain(
      'mismatch: operation create declares creation in state live, but states.initial is draft',
    );
    expect(states).toContain(
      'mismatch: state map says draft: launch -> done, operation says live; generated routes follow the operation',
    );
    expect(states).toContain(
      'mismatch: state map lists live: launch, but operation launch does not allow it from live; generated routes follow the operation',
    );
    expect(states).toContain('done: (terminal)');
  });

  it('flags the shipped MediaAsset self-transitions missing from its state map', () => {
    const states = items(parseAdf(generateADF(MediaAssetContract).content), 'STATES');
    expect(states.filter((l) => l.startsWith('mismatch: '))).toHaveLength(3);
  });

  it('reports no mismatches for a consistent contract', () => {
    const states = items(parseAdf(generateADF(CcTaskContract).content), 'STATES');
    expect(states.filter((l) => l.startsWith('mismatch: '))).toEqual([]);
  });

  it('flags map edges whose operation has no from/to transition (routes do not enforce them)', () => {
    const recipe = items(parseAdf(generateADF(RecipeContract).content), 'STATES');
    expect(recipe.filter((l) => l.startsWith('mismatch: '))).toEqual([
      'mismatch: state map lists draft: delete -> (deleted), but operation delete declares no from/to transition, so no generated route enforces this edge',
    ]);
    const base = minimal();
    const contract = defineContract({
      ...base,
      operations: {
        ...base.operations,
        tweak: { input: z.object({}), output: 'self' as const, transition: { writes: { title: 'x' } } },
      },
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live', tweak: 'live' }, live: {} } },
    });
    expect(items(parseAdf(generateADF(contract).content), 'STATES')).toContain(
      'mismatch: state map lists draft: tweak -> live, but operation tweak declares no from/to transition, so no generated route enforces this edge',
    );
  });

  it('flags a map entry that deletes where the operation moves', () => {
    const contract = defineContract({
      ...minimal(),
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: null }, live: {} } },
    });
    expect(items(parseAdf(generateADF(contract).content), 'STATES')).toContain(
      'mismatch: state map says draft: launch -> (deleted), operation says live; generated routes follow the operation',
    );
  });

  it('lists a state reached only through an operation as terminal', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      schema: z.object({ id: z.string(), status: z.enum(['draft', 'live', 'done']) }),
      operations: {
        ...base.operations,
        finish: { input: z.object({}), output: 'self' as const, transition: { from: 'live', to: 'done' } },
      },
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live' }, live: {} } },
    });
    expect(items(parseAdf(generateADF(contract).content), 'STATES')).toContain('done: (terminal)');
  });

  it('reads enum values from the schema, so quotes in a value are handled', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      schema: z.object({ id: z.string(), status: z.enum(['draft', "it's live"]) }),
      operations: {
        create: base.operations.create,
        launch: { input: z.object({}), output: 'self' as const, transition: { from: 'draft', to: "it's live" } },
      },
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: "it's live" } } },
    });
    expect(items(parseAdf(generateADF(contract).content), 'STATES')).toContain("it's live: (terminal)");
  });

  it('accepts a terminal state left out of transitions when the field enum has it', () => {
    const contract = defineContract({
      ...minimal(),
      states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live' } } },
    });
    expect(items(parseAdf(generateADF(contract).content), 'STATES')).toContain('live: (terminal)');
  });

  it('lists routes even when the base path is empty', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      surfaces: {
        ...base.surfaces,
        api: { basePath: '', routes: { create: { method: 'POST', path: '/' }, get: { method: 'GET', path: '/:id' } } },
      },
    });
    expect(items(parseAdf(generateADF(contract).content), 'API')).toEqual(['create: POST /', 'get: GET /:id']);
  });

  it('says invariants are not enforced by the generated routes', () => {
    expect(items(parseAdf(generateADF(RecipeContract).content), 'CONSTRAINTS')).toEqual([
      'requires_ingredients: Published recipes must have at least one ingredient (applies to: publish; not checked by toHonoRouter or generateRoutes, so the handler must enforce it)',
    ]);
  });

  it('renders guarded transitions and writes-only operations', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      operations: {
        ...base.operations,
        launch: {
          input: z.object({}),
          output: 'self' as const,
          transition: { from: 'draft', to: 'live', guard: () => true },
        },
        rename: { input: z.object({}), output: 'self' as const, transition: { writes: { title: 'x' } } },
      },
    });
    const ops = items(parseAdf(generateADF(contract).content), 'OPERATIONS');
    expect(ops).toContain('launch: moves draft -> live; guarded; returns the entity');
    expect(ops).toContain('rename: writes title; returns the entity');
  });

  it('accepts a non-semver version and an empty base path', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      version: '1.0',
      surfaces: { ...base.surfaces, api: { basePath: '', routes: { create: { method: 'POST', path: '/' } } } },
    });
    const mod = generateADF(contract);
    expect(mod.triggers).toEqual(['Widget', 'widgets']);
    expect(() => parseAdf(mod.content)).not.toThrow();
  });

  it('renders states, API routes and authority rules', () => {
    const doc = parseAdf(generateADF(RecipeContract).content);
    expect(items(doc, 'STATES')).toEqual(
      expect.arrayContaining(['field: status', 'initial: draft', 'archived: (terminal)']),
    );
    expect(items(doc, 'API')).toContain('get: GET /api/recipes/:id');
    expect(items(doc, 'AUTHORITY')).toContain('update: owner only (field userId)');
  });

  it('flags a route with no authority rule as mounted without an auth check', () => {
    const base = minimal();
    const contract = defineContract({
      ...base,
      surfaces: {
        ...base.surfaces,
        api: { basePath: '/api/widgets', routes: { list: { method: 'GET', path: '/' } } },
      },
      authority: {},
    });
    const doc = parseAdf(generateADF(contract).content);
    expect(items(doc, 'AUTHORITY')).toContain(
      'list: no rule declared, so toHonoRouter mounts this route without an auth check',
    );
  });

  it('flattens multi-line text so every item stays on one line', () => {
    const contract = defineContract({ ...minimal(), description: 'First line.\n\n  Second   line.' });
    const mod = generateADF(contract);
    expect(mod.content).toContain('🎯 TASK: Widget contract v1.0.0: First line. Second line.');
    expect(() => parseAdf(mod.content)).not.toThrow();
  });
});

// ── Invalid metadata ─────────────────────────────────────────────────────

function minimal(): ContractDefinition {
  return defineContract({
    name: 'Widget',
    version: '1.0.0',
    description: 'A test widget',
    schema: z.object({ id: z.string(), status: z.enum(['draft', 'live']) }),
    operations: {
      create: { input: z.object({}), output: 'self' as const },
      launch: { input: z.object({}), output: 'self' as const, transition: { from: 'draft', to: 'live' } },
    },
    states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live' }, live: {} } },
    surfaces: { db: { table: 'widgets' } },
    authority: { create: { requires: 'authenticated' as const } },
  });
}

function broken(patch: Record<string, unknown>): ContractDefinition {
  return { ...minimal(), ...patch } as unknown as ContractDefinition;
}

describe('generateADF — rejects missing or invalid metadata', () => {
  it('accepts the minimal valid contract used below', () => {
    expect(() => generateADF(minimal())).not.toThrow();
  });

  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['missing name', { name: undefined }, /name must be an identifier/],
    ['name with spaces', { name: 'My Widget' }, /name must be an identifier/],
    ['hyphenated name, which generateRoutes cannot use', { name: 'Cc-Task', surfaces: {} }, /name must be an identifier/],
    [
      'unknown target when the state field is not an enum',
      {
        schema: z.object({ id: z.string(), status: z.string() }),
        states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'liev' }, live: {} } },
      },
      /states.transitions.draft.launch targets unknown state "liev"/,
    ],
    [
      'states.initial outside the state field enum',
      { states: { field: 'status', initial: 'drafft', transitions: { drafft: { launch: 'live' }, live: {} } } },
      /states.initial "drafft" is not a state/,
    ],
    [
      'transition key outside the state field enum',
      { states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live' }, live: {}, gone: {} } } },
      /states.transitions key "gone" is not a value of the status enum/,
    ],
    [
      'target smuggled in through a quote in an enum value',
      {
        schema: z.object({ id: z.string(), status: z.enum(['draft', 'live', "x', 'bogus"]) }),
        states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'live' }, live: { launch: 'bogus' } } },
      },
      /states.transitions.live.launch targets unknown state "bogus"/,
    ],
    ['missing version', { version: undefined }, /version must be a non-empty string/],
    ['version with spaces', { version: '1 0' }, /version must be a non-empty string without spaces/],
    ['empty description', { description: '   ' }, /description must be a non-empty string/],
    ['schema with no fields', { schema: z.object({}) }, /schema must be a Zod object with at least one field/],
    ['missing schema', { schema: undefined }, /schema must be a Zod object/],
    [
      'authority rule of an unknown kind',
      { authority: { create: { requires: 'admin' } } },
      /authority.create must require one of public, authenticated, owner, role/,
    ],
    [
      'owner rule without ownerField',
      { authority: { create: { requires: 'owner' } } },
      /authority.create requires owner but has no ownerField/,
    ],
    ['role rule with no roles', { authority: { create: { requires: 'role', roles: [] } } }, /authority.create requires role but has no roles/],
    [
      'transition to an unknown state',
      { states: { field: 'status', initial: 'draft', transitions: { draft: { launch: 'nowhere' }, live: {} } } },
      /states.transitions.draft.launch targets unknown state "nowhere"/,
    ],
    [
      'operation transition to an unknown state',
      {
        operations: {
          create: { input: z.object({}), output: 'self' },
          launch: { input: z.object({}), output: 'self', transition: { from: 'draft', to: 'gone' } },
        },
      },
      /operations.launch.transition.to "gone" is not a state/,
    ],
    [
      'operation transition from an unknown state',
      {
        operations: {
          create: { input: z.object({}), output: 'self' },
          launch: { input: z.object({}), output: 'self', transition: { from: 'ghost', to: 'live' } },
        },
      },
      /operations.launch.transition.from "ghost" is not a state/,
    ],
    [
      'state field named like an Object.prototype key',
      { states: { field: 'constructor', initial: 'draft', transitions: { draft: {} } } },
      /states.field "constructor" is not a schema field/,
    ],
    [
      'state map entry that is not an object',
      { states: { field: 'status', initial: 'draft', transitions: { draft: null, live: {} } } },
      /states.transitions.draft must be an object of operation -> state/,
    ],
    [
      'invariant without appliesTo',
      { invariants: [{ name: 'x', description: 'd', check: () => true }] },
      /invariants\[0\].appliesTo must be an array of operation names/,
    ],
    [
      'states.field not in the schema',
      { states: { field: 'phase', initial: 'draft', transitions: { draft: {} } } },
      /states.field "phase" is not a schema field/,
    ],
    [
      'states.initial not a state',
      { states: { field: 'status', initial: 'pending', transitions: { draft: {} } } },
      /states.initial "pending" is not a state/,
    ],
    [
      'transition naming an unknown operation',
      { states: { field: 'status', initial: 'draft', transitions: { draft: { explode: 'live' } } } },
      /states.transitions.draft names unknown operation "explode"/,
    ],
    [
      'invariant without a description',
      { invariants: [{ name: 'x', description: '', check: () => true, appliesTo: ['create'] }] },
      /invariants\[0\] needs a description/,
    ],
    [
      'invariant for an unknown operation',
      { invariants: [{ name: 'x', description: 'd', check: () => true, appliesTo: ['explode'] }] },
      /invariants\[0\] applies to unknown operation "explode"/,
    ],
    ['table that is not an identifier', { surfaces: { db: { table: 'my table' } } }, /surfaces.db.table must be an identifier/],
    [
      'base path without a leading slash',
      { surfaces: { api: { basePath: 'api/widgets', routes: {} } } },
      /surfaces.api.basePath must be empty or start with "\/"/,
    ],
  ];

  for (const [label, patch, message] of cases) {
    it(`rejects ${label}`, () => {
      expect(() => generateADF(broken(patch))).toThrow(message);
    });
  }

  it('reports every problem in one error', () => {
    let error: Error | undefined;
    try {
      generateADF(broken({ version: '', description: '' }));
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toMatch(/^generateADF\(Widget\): invalid contract:/);
    expect(error?.message).toMatch(/version must be a non-empty string/);
    expect(error?.message).toMatch(/description must be a non-empty string/);
  });

  it('rejects a non-object argument', () => {
    expect(() => generateADF(null as unknown as ContractDefinition)).toThrow(/expected a contract object/);
  });
});
