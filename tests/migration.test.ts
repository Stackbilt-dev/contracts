import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineContract, ref } from '../src/core/define.js';
import { generateMigration, generateSQL } from '../src/generators/sql.js';
import { UserContract } from '../src/contracts/user.contract.js';
import { extractColumns, toCamelCase } from '../src/introspect/zod-walker.js';
import { generateApiTypes } from '../src/generators/api-types.js';

const PantryItemContract = defineContract({
  name: 'PantryItem',
  version: '1.0.0',
  description: 'A pantry item with expiry tracking',
  schema: z.object({
    id: z.string().uuid(),
    userId: z.string(),
    name: z.string(),
    quantity: z.number().default(1),
    unit: z.string().optional(),
    expiryDate: z.string().datetime().optional(),
    notes: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  operations: {
    create: {
      input: z.object({ userId: z.string(), name: z.string(), quantity: z.number().optional() }),
      output: 'self' as const,
    },
    update: {
      input: z.object({ id: z.string(), name: z.string().optional(), quantity: z.number().optional() }),
      output: 'self' as const,
    },
  },
  surfaces: {
    db: {
      table: 'pantry_items',
      columnOverrides: {
        createdAt: { default: 'CURRENT_TIMESTAMP' },
        updatedAt: { default: 'CURRENT_TIMESTAMP' },
      },
    },
  },
  authority: {
    create: { requires: 'authenticated' },
    update: { requires: 'owner', ownerField: 'userId' },
  },
});

describe('generateMigration', () => {
  it('emits ALTER TABLE for columns not in existingColumns', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'created_at', 'updated_at'],
    });

    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN quantity');
    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN expiry_date');
    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN notes');
    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN unit');
  });

  it('does not emit ALTER TABLE ADD COLUMN for existing columns', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'quantity', 'unit', 'expiry_date', 'notes', 'created_at', 'updated_at'],
    });

    expect(sql).not.toContain('ADD COLUMN');
    expect(sql).toContain('No new columns detected');
  });

  it('notes removed columns (prod-only) as comments', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'category', 'created_at', 'updated_at'],
    });

    expect(sql).toContain('category');
    expect(sql).toContain('D1 cannot DROP COLUMN');
  });

  it('respects tableName override', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id'],
      tableName: 'food_items',
    });

    expect(sql).toContain('ALTER TABLE food_items');
  });

  it('adds DEFAULT for NOT NULL columns to satisfy D1 ADD COLUMN constraint', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'unit', 'expiry_date', 'notes', 'created_at', 'updated_at'],
    });

    // quantity has a default of 1, so should be NOT NULL DEFAULT 1
    expect(sql).toMatch(/ADD COLUMN quantity.*DEFAULT 1/);
  });
});

describe('generateMigration rename detection (contracts#18)', () => {
  const NoteContract = defineContract({
    name: 'Note',
    version: '1.0.0',
    description: 'A note',
    schema: z.object({
      id: z.string().uuid(),
      note: z.string().optional(),
    }),
    operations: {},
    surfaces: { db: { table: 'notes_table' } },
    authority: {},
  });

  it('flags a possible rename when a removed column closely matches a new one', () => {
    const sql = generateMigration(NoteContract, { existingColumns: ['id', 'notes'] });

    expect(sql).toContain("ALTER TABLE notes_table ADD COLUMN note TEXT; -- possible rename from 'notes'? review before applying");
    expect(sql).toContain("--   notes — possible rename to 'note'? review before applying");
  });

  it('does not flag unrelated columns as renames', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'category', 'created_at', 'updated_at'],
    });

    expect(sql).toContain('--   category');
    expect(sql).not.toContain('possible rename');
  });
});

describe('generateMigration type-change detection (contracts#18)', () => {
  it('warns when existingColumnTypes reports a type mismatch', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'quantity', 'unit', 'expiry_date', 'notes', 'created_at', 'updated_at'],
      existingColumnTypes: { quantity: 'TEXT' },
    });

    expect(sql).toContain('WARNING: possible type changes');
    expect(sql).toContain('quantity: production is TEXT, contract expects REAL');
  });

  it('does not warn when types match', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'quantity', 'unit', 'expiry_date', 'notes', 'created_at', 'updated_at'],
      existingColumnTypes: { quantity: 'REAL' },
    });

    expect(sql).not.toContain('WARNING: possible type changes');
  });

  it('does not warn about columns absent from existingColumnTypes', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'quantity', 'unit', 'expiry_date', 'notes', 'created_at', 'updated_at'],
      existingColumnTypes: {},
    });

    expect(sql).not.toContain('WARNING: possible type changes');
  });

  it('compares by SQLite type affinity, not raw string equality, to avoid false-positive drift', () => {
    // 'INT' and 'VARCHAR(255)' are real PRAGMA table_info spellings that are
    // equivalent to this generator's INTEGER/TEXT vocabulary under SQLite's
    // own affinity rules — must not warn.
    const NumberIdContract = defineContract({
      name: 'NumberIdContract',
      version: '1.0.0',
      description: 'test',
      schema: z.object({ id: z.string().uuid(), count: z.number().int(), label: z.string() }),
      operations: {},
      surfaces: { db: { table: 'number_ids' } },
      authority: {},
    });

    const sql = generateMigration(NumberIdContract, {
      existingColumns: ['id', 'count', 'label'],
      existingColumnTypes: { count: 'INT', label: 'VARCHAR(255)' },
    });

    expect(sql).not.toContain('WARNING: possible type changes');
  });

  it('still warns when affinities genuinely differ, even with non-canonical PRAGMA spelling', () => {
    const NumberIdContract = defineContract({
      name: 'NumberIdContract',
      version: '1.0.0',
      description: 'test',
      schema: z.object({ id: z.string().uuid(), count: z.number().int() }),
      operations: {},
      surfaces: { db: { table: 'number_ids' } },
      authority: {},
    });

    const sql = generateMigration(NumberIdContract, {
      existingColumns: ['id', 'count'],
      existingColumnTypes: { count: 'VARCHAR(50)' }, // TEXT affinity vs contract's INTEGER
    });

    expect(sql).toContain('WARNING: possible type changes');
    expect(sql).toContain("count: production is VARCHAR(50), contract expects INTEGER");
  });
});

describe('generateSQL columnOverrides', () => {
  it('applies columnOverrides declared with camelCase keys (contracts#25)', () => {
    const sql = generateSQL(PantryItemContract);

    expect(sql).toContain('created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP');
    expect(sql).toContain('updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP');
  });

  it('applies columnOverrides declared with snake_case keys too', () => {
    const contract = defineContract({
      ...PantryItemContract,
      surfaces: {
        db: {
          table: 'pantry_items',
          columnOverrides: {
            created_at: { default: 'CURRENT_TIMESTAMP' },
          },
        },
      },
    });

    const sql = generateSQL(contract);
    expect(sql).toContain('created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP');
  });

  it('applies camelCase columnOverrides in generateMigration output too (as a backfill)', () => {
    const sql = generateMigration(PantryItemContract, {
      existingColumns: ['id', 'user_id', 'name', 'quantity', 'unit', 'expiry_date', 'notes'],
    });

    // CURRENT_TIMESTAMP is a non-constant default, which SQLite rejects in
    // ADD COLUMN on a populated table, so the override is applied as a
    // backfill UPDATE instead of an ADD COLUMN DEFAULT.
    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN created_at TEXT;');
    expect(sql).toContain('UPDATE pantry_items SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL;');
    expect(sql).toContain('UPDATE pantry_items SET updated_at = CURRENT_TIMESTAMP WHERE updated_at IS NULL;');
  });

  it('keeps a constant default inline in ADD COLUMN', () => {
    const sql = generateMigration(PantryItemContract, { existingColumns: ['id'] });
    expect(sql).toContain('ALTER TABLE pantry_items ADD COLUMN quantity REAL NOT NULL DEFAULT 1;');
  });
});

describe('generateSQL boolean defaults (contracts#26)', () => {
  it('emits 0/1 for boolean column defaults instead of true/false', () => {
    const contract = defineContract({
      name: 'Job',
      version: '1.0.0',
      description: 'A job with a retryable flag',
      schema: z.object({
        id: z.string().uuid(),
        retryable: z.boolean().default(false),
        urgent: z.boolean().default(true),
      }),
      operations: {},
      surfaces: { db: { table: 'jobs' } },
      authority: {},
    });

    const sql = generateSQL(contract);

    expect(sql).toContain('retryable INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('urgent INTEGER NOT NULL DEFAULT 1');
    expect(sql).not.toContain('DEFAULT false');
    expect(sql).not.toContain('DEFAULT true');
  });
});

describe('self-referential ref() (contracts#22)', () => {
  it('resolves a thunked self-ref to its own table via generateSQL', () => {
    const GenerationJob = defineContract({
      name: 'GenerationJob',
      version: '1.0.0',
      description: 'A generation job that may chain off a prior job',
      schema: z.object({
        id: z.string().uuid(),
        inputJobId: ref(() => GenerationJob, 'id').optional(),
        status: z.string(),
      }),
      operations: {},
      surfaces: { db: { table: 'generation_jobs' } },
      authority: {},
    });

    const sql = generateSQL(GenerationJob);
    expect(sql).toContain('input_job_id TEXT');
    expect(sql).toContain('-- input_job_id → generation_jobs(id)');
  });

  it('resolves a thunked self-ref via extractColumns without invoking the thunk before assignment', () => {
    const GenerationJob = defineContract({
      name: 'GenerationJob',
      version: '1.0.0',
      description: 'A generation job',
      schema: z.object({
        id: z.string().uuid(),
        inputJobId: ref(() => GenerationJob, 'id').optional(),
      }),
      operations: {},
      surfaces: { db: { table: 'generation_jobs' } },
      authority: {},
    });

    const columns = extractColumns(GenerationJob.schema);
    const col = columns.find(c => c.name === 'input_job_id');
    expect(col?.isRef).toBe(true);
    expect(col?.refTable).toBe('generation_jobs');
    expect(col?.refField).toBe('id');
  });

  it('still resolves an ordinary (non-thunked) cross-contract ref', () => {
    const Author = defineContract({
      name: 'Author',
      version: '1.0.0',
      description: 'An author',
      schema: z.object({ id: z.string().uuid() }),
      operations: {},
      surfaces: { db: { table: 'authors' } },
      authority: {},
    });

    const Book = defineContract({
      name: 'Book',
      version: '1.0.0',
      description: 'A book',
      schema: z.object({ id: z.string().uuid(), authorId: ref(Author, 'id') }),
      operations: {},
      surfaces: { db: { table: 'books' } },
      authority: {},
    });

    const sql = generateSQL(Book);
    expect(sql).toContain('-- author_id → authors(id)');
  });
});

describe('UserContract', () => {
  it('generates valid CREATE TABLE SQL', () => {
    const sql = generateSQL(UserContract);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS users');
    expect(sql).toContain('id TEXT PRIMARY KEY');
    expect(sql).toContain('email TEXT');
    expect(sql).toContain('UNIQUE');
    expect(sql).toContain("CHECK (status IN ('active', 'suspended', 'deleted'))");
    expect(sql).toContain("CHECK (tier IN ('free', 'hobby', 'pro'))");
  });

  it('has expected operations', () => {
    expect(Object.keys(UserContract.operations)).toEqual(
      expect.arrayContaining(['create', 'update', 'suspend', 'reactivate', 'delete']),
    );
  });

  it('state machine covers all transitions', () => {
    expect(UserContract.states?.transitions.active.suspend).toBe('suspended');
    expect(UserContract.states?.transitions.suspended.reactivate).toBe('active');
    expect(UserContract.states?.transitions.active.delete).toBe('deleted');
  });
});

describe('toCamelCase', () => {
  it('converts snake_case to camelCase', () => {
    expect(toCamelCase('expiry_date')).toBe('expiryDate');
    expect(toCamelCase('user_id')).toBe('userId');
    expect(toCamelCase('created_at')).toBe('createdAt');
    expect(toCamelCase('id')).toBe('id');
  });
});

describe('generateApiTypes', () => {
  it('emits a TypeScript interface for the entity', () => {
    const output = generateApiTypes(UserContract);

    expect(output).toContain('export interface User {');
    expect(output).toContain('id: string;');
    expect(output).toContain('email: string;');
    // status and tier have Zod defaults so they are optional in the entity type
    expect(output).toContain('status?:');
    expect(output).toContain("'active' | 'suspended' | 'deleted'");
  });

  it('emits operation input types', () => {
    const output = generateApiTypes(UserContract);

    expect(output).toContain('export interface UserCreateInput');
    expect(output).toContain('export interface UserUpdateInput');
    expect(output).toContain('export type UserCreateOutput = User;');
  });

  it('emits route constants', () => {
    const output = generateApiTypes(UserContract);

    expect(output).toContain('USER_ROUTES');
    expect(output).toContain("basePath: '/api/users'");
    expect(output).toContain("method: 'POST'");
  });
});
