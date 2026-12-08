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
import { defineContract, generateADF } from '../src/index.js';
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

      it('lists one FIELDS item per schema column', () => {
        const columns = extractColumns(contract.schema).map((c) => c.name);
        const fields = items(doc, 'FIELDS');
        expect(fields).toHaveLength(columns.length);
        fields.forEach((line, i) => expect(line.startsWith(`${columns[i]} `)).toBe(true));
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
  it('names the file in kebab case and triggers on name, table and base path', () => {
    const mod = generateADF(RecipeContract);
    expect(mod.filename).toBe('recipe.adf');
    expect(mod.triggers).toEqual(['Recipe', 'recipes', '/api/recipes']);
    expect(mod.manifestEntry).toBe('recipe.adf (Triggers on: Recipe, recipes, /api/recipes)');
    expect(generateADF(CcTaskContract).filename).toBe('cc-task.adf');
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
    ['missing version', { version: undefined }, /version must be semver/],
    ['non-semver version', { version: 'v1' }, /version must be semver/],
    ['empty description', { description: '   ' }, /description must be a non-empty string/],
    ['schema with no fields', { schema: z.object({}) }, /schema must be a Zod object with at least one field/],
    ['missing schema', { schema: undefined }, /schema must be a Zod object/],
    ['authority for an unknown name', { authority: { nuke: { requires: 'public' } } }, /authority names "nuke"/],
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
      'base path that would break the trigger list',
      { surfaces: { api: { basePath: '/api/a,b', routes: {} } } },
      /surfaces.api.basePath must start with "\/"/,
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
      generateADF(broken({ version: 'x', description: '' }));
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toMatch(/^generateADF\(Widget\): invalid contract:/);
    expect(error?.message).toMatch(/version must be semver/);
    expect(error?.message).toMatch(/description must be a non-empty string/);
  });

  it('rejects a non-object argument', () => {
    expect(() => generateADF(null as unknown as ContractDefinition)).toThrow(/expected a contract object/);
  });
});
