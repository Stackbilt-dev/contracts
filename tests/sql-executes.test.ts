/**
 * Generated SQL must execute, not just contain the right substrings.
 *
 * The other SQL tests assert with `toContain`, which never runs the SQL.
 * generateMigration() shipped two bugs that way:
 *  - an enum `ADD COLUMN ... CHECK (...)))` with an unbalanced paren, and
 *  - `ADD COLUMN ... DEFAULT CURRENT_TIMESTAMP`, which SQLite rejects on any
 *    table that already has rows ("Cannot add a column with non-constant
 *    default"). An empty table accepts it, so migrations here always run
 *    against a table holding a row.
 *
 * Execution uses node:sqlite, which runs without a flag on Node >= 22.13 and
 * >= 23.4. On older Node the execution suite is skipped with a warning; the
 * string-level regression checks above it always run.
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineContract } from '../src/core/define.js';
import type { ContractDefinition } from '../src/core/define.js';
import { generateMigration, generateSQL } from '../src/generators/sql.js';
import { extractColumns, toSnakeCase } from '../src/introspect/zod-walker.js';
import { RecipeContract } from '../src/examples/recipe.contract.js';
import {
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
} from '../src/index.js';

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}
type DatabaseCtor = new (path: string) => Db;

// Loaded through createRequire so Vite's resolver never has to know about
// the node:sqlite builtin.
function loadSqlite(): DatabaseCtor | null {
  try {
    return createRequire(import.meta.url)('node:sqlite').DatabaseSync as DatabaseCtor;
  } catch {
    return null;
  }
}

const DatabaseSync = loadSqlite();
if (!DatabaseSync) {
  console.warn(
    `[sql-executes] node:sqlite unavailable on Node ${process.version} ` +
      '(needs >= 22.13 or >= 23.4): generated-SQL execution tests are SKIPPED.',
  );
}

const CONTRACTS: ContractDefinition[] = [
  RecipeContract,
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
];

/** Same fallback generateSQL/generateMigration use. */
function tableOf(contract: ContractDefinition): string {
  return contract.surfaces.db?.table ?? toSnakeCase(contract.name) + 's';
}

const TaskContract = defineContract({
  name: 'Task',
  version: '1.0.0',
  description: 'Enum and timestamp columns added by migration',
  schema: z.object({
    id: z.string().uuid(),
    title: z.string(),
    status: z.enum(['open', 'in_progress', 'done']),
    createdAt: z.string(),
  }),
  operations: {},
  surfaces: {
    db: { table: 'tasks', columnOverrides: { createdAt: { default: 'CURRENT_TIMESTAMP' } } },
  },
  authority: {},
});

// Constant defaults, parenthesized or not, stay NOT NULL DEFAULT inline:
// SQLite accepts them on a populated table.
const ConstantsContract = defineContract({
  name: 'Setting',
  version: '1.0.0',
  description: 'Constant defaults added by migration',
  schema: z.object({
    id: z.string().uuid(),
    zero: z.number(),
    negative: z.number(),
    label: z.string(),
    wrapped: z.string(),
  }),
  operations: {},
  surfaces: {
    db: {
      table: 'settings',
      columnOverrides: {
        zero: { default: '(0)' },
        negative: { default: '-1' },
        label: { default: "'x'" },
        wrapped: { default: "(('it''s'))" },
      },
    },
  },
  authority: {},
});

// String-level checks: no database needed, so these never skip.
describe('generateMigration output shape', () => {
  const migration = generateMigration(TaskContract, { existingColumns: ['id', 'title'] });

  it('appends an enum CHECK clause with balanced parentheses', () => {
    expect(migration).toContain(
      "ALTER TABLE tasks ADD COLUMN status TEXT CHECK (status IN ('open', 'in_progress', 'done'));",
    );
  });

  it('adds a non-constant-default column nullable, then backfills it', () => {
    expect(migration).toContain('ALTER TABLE tasks ADD COLUMN created_at TEXT;');
    expect(migration).toContain('UPDATE tasks SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL;');
    expect(migration).not.toMatch(/ADD COLUMN created_at[^\n;]*DEFAULT/);
  });

  it('keeps constant defaults inline, including parenthesized ones', () => {
    const sql = generateMigration(ConstantsContract, { existingColumns: ['id'] });
    expect(sql).toContain('ALTER TABLE settings ADD COLUMN zero REAL NOT NULL DEFAULT (0);');
    expect(sql).toContain('ALTER TABLE settings ADD COLUMN negative REAL NOT NULL DEFAULT -1;');
    expect(sql).toContain("ALTER TABLE settings ADD COLUMN label TEXT NOT NULL DEFAULT 'x';");
    expect(sql).toContain("ALTER TABLE settings ADD COLUMN wrapped TEXT NOT NULL DEFAULT (('it''s'));");
    expect(sql).not.toContain('UPDATE settings');
  });
});

const describeSqlite = DatabaseSync ? describe : describe.skip;

describeSqlite('generated SQL executes in SQLite', () => {
  function freshDb(): Db {
    if (!DatabaseSync) throw new Error('node:sqlite unavailable');
    return new DatabaseSync(':memory:');
  }

  for (const contract of CONTRACTS) {
    it(`generateSQL(${contract.name}) executes`, () => {
      expect(() => freshDb().exec(generateSQL(contract))).not.toThrow();
    });

    it(`generateMigration(${contract.name}) executes against a table that has a row`, () => {
      const db = freshDb();
      const table = tableOf(contract);
      const pk = extractColumns(contract.schema).find(c => c.isPrimaryKey);
      const pkName = pk?.name ?? 'id';
      db.exec(`CREATE TABLE ${table} (${pkName} ${pk?.sqlType ?? 'TEXT'} PRIMARY KEY);`);
      db.prepare(`INSERT INTO ${table} (${pkName}) VALUES (?)`).run('1');

      expect(() => db.exec(generateMigration(contract, { existingColumns: [pkName] }))).not.toThrow();
    });
  }

  it('an added enum column still rejects out-of-range values', () => {
    const db = freshDb();
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
    db.exec(generateMigration(TaskContract, { existingColumns: ['id', 'title'] }));

    db.prepare("INSERT INTO tasks (id, title, status) VALUES ('a', 't', 'open')").run();
    expect(() =>
      db.prepare("INSERT INTO tasks (id, title, status) VALUES ('b', 't', 'archived')").run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it('existing rows are backfilled for a non-constant-default column', () => {
    const db = freshDb();
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
    db.prepare("INSERT INTO tasks (id, title) VALUES ('old', 't')").run();
    db.exec(generateMigration(TaskContract, { existingColumns: ['id', 'title'] }));

    const row = db.prepare("SELECT created_at FROM tasks WHERE id = 'old'").get();
    expect(row?.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('constant defaults apply NOT NULL DEFAULT to existing and new rows', () => {
    const db = freshDb();
    db.exec('CREATE TABLE settings (id TEXT PRIMARY KEY);');
    db.prepare("INSERT INTO settings (id) VALUES ('old')").run();
    db.exec(generateMigration(ConstantsContract, { existingColumns: ['id'] }));
    db.prepare("INSERT INTO settings (id) VALUES ('new')").run();

    for (const id of ['old', 'new']) {
      expect(db.prepare('SELECT zero, negative, label, wrapped FROM settings WHERE id = ?').get(id)).toEqual({
        zero: 0,
        negative: -1,
        label: 'x',
        wrapped: "it's",
      });
    }
    expect(() => db.prepare("INSERT INTO settings (id, zero) VALUES ('n', NULL)").run()).toThrow(/NOT NULL/);
  });
});
