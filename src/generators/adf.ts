/**
 * ADF generator — renders a contract as a Charter ADF on-demand context module.
 *
 * ADF (Agent Data Format, https://github.com/Stackbilt-dev/charter) keeps an AI
 * agent's project context in small `.ai/*.adf` modules. An on-demand module
 * loads only when a task mentions one of its trigger keywords. generateADF()
 * turns one contract into such a module — its fields, API routes, operations,
 * state machine, authority rules and invariants — plus the trigger keywords and
 * the ready-to-paste `ON_DEMAND` line for `.ai/manifest.adf`.
 *
 * Pure function: returns strings, writes no files, and depends on nothing
 * from Charter. Output is deterministic for a given contract (declaration
 * order is kept).
 *
 * The contract is validated first. Every problem found is reported in a single
 * thrown Error, so a contract with missing or inconsistent metadata never
 * produces a module that would mislead an agent.
 */

import type {
  AuthRequirement,
  ContractDefinition,
  ContractOperation,
} from '../core/define.js';
import { extractColumns, toSnakeCase } from '../introspect/zod-walker.js';
import type { ColumnDef } from '../introspect/zod-walker.js';

export interface ADFModule {
  /** Suggested file name under `.ai/`, e.g. `cc-task.adf` for `CcTask`. */
  filename: string;
  /** The module text, ADF 0.1, ending with a newline. */
  content: string;
  /** Trigger keywords: the contract name, its table and its API base path. */
  triggers: string[];
  /** The `ON_DEMAND` list item for `.ai/manifest.adf`, without the leading `- `. */
  manifestEntry: string;
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BASE_PATH_RE = /^\/[A-Za-z0-9/_:.-]*$/;

/**
 * Render a contract as a Charter ADF on-demand module.
 *
 * @throws Error listing every validation problem when the contract's metadata
 *   is missing or inconsistent (bad name or version, empty description, a
 *   schema with no columns, authority keys that are neither an operation nor a
 *   route, state transitions or invariants that name unknown
 *   operations, and similar).
 */
export function generateADF(contract: ContractDefinition): ADFModule {
  const columns = validate(contract);

  const table = contract.surfaces.db?.table ?? `${toSnakeCase(contract.name)}s`;
  const basePath = contract.surfaces.api?.basePath;
  const triggers = unique([contract.name, table, ...(basePath ? [basePath] : [])]);
  const filename = `${toSnakeCase(contract.name).replace(/_/g, '-')}.adf`;

  const sections: string[] = [];
  sections.push(`🎯 TASK: ${oneLine(`${contract.name} contract v${contract.version}: ${contract.description}`)}`);

  sections.push(
    list('📋 CONTEXT', [
      `entity: ${contract.name}`,
      `version: ${contract.version}`,
      `table: ${table}`,
      ...(basePath ? [`api base path: ${basePath}`] : []),
      'source of truth: the defineContract() call; change the contract, then regenerate SQL, routes, SDK and this module',
    ]),
  );

  sections.push(list('🧾 FIELDS', columns.map(renderColumn)));

  const routes = contract.surfaces.api?.routes;
  if (basePath && routes && Object.keys(routes).length > 0) {
    sections.push(
      list(
        '🌐 API',
        Object.entries(routes).map(([name, r]) => `${name}: ${r.method.toUpperCase()} ${joinPath(basePath, r.path)}`),
      ),
    );
  }

  const operations = Object.entries(contract.operations);
  if (operations.length > 0) {
    sections.push(list('⚙️ OPERATIONS', operations.map(([name, op]) => renderOperation(name, op))));
  }

  if (contract.states) {
    const { field, initial, transitions } = contract.states;
    sections.push(
      list('🔄 STATES', [
        `field: ${field}`,
        `initial: ${initial}`,
        ...Object.entries(transitions).map(([state, ops]) => {
          const moves = Object.entries(ops).map(([op, to]) => `${op} -> ${to ?? '(deleted)'}`);
          return `${state}: ${moves.length > 0 ? moves.join(', ') : '(terminal)'}`;
        }),
      ]),
    );
  }

  // Authority is keyed by route name (toHonoRouter, generateRoutes) and, where
  // they share names, by operation. A route with no rule is mounted without
  // an auth check, which an agent must not assume away.
  const routeNames = Object.keys(routes ?? {});
  const authorityLines = unique([...routeNames, ...operations.map(([name]) => name)]).map((name) => {
    const rule = contract.authority[name];
    if (rule) return `${name}: ${renderAuth(rule)}`;
    return routeNames.includes(name)
      ? `${name}: no rule declared, so toHonoRouter mounts this route without an auth check`
      : `${name}: no rule declared`;
  });
  if (authorityLines.length > 0) {
    sections.push(list('🔐 AUTHORITY [load-bearing]', authorityLines));
  }

  const invariants = contract.invariants ?? [];
  if (invariants.length > 0) {
    sections.push(
      list(
        '⚠️ CONSTRAINTS [load-bearing]',
        invariants.map((inv) => `${inv.name}: ${inv.description} (applies to: ${inv.appliesTo.join(', ')})`),
      ),
    );
  }

  const content = `ADF: 0.1\n\n${sections.join('\n\n')}\n`;
  const manifestEntry = `${filename} (Triggers on: ${triggers.join(', ')})`;
  return { filename, content, triggers, manifestEntry };
}

// ── Validation ───────────────────────────────────────────────────────────

function validate(contract: ContractDefinition): ColumnDef[] {
  if (!contract || typeof contract !== 'object') {
    throw new Error('generateADF: expected a contract object');
  }
  const label = typeof contract.name === 'string' && contract.name ? contract.name : '(unnamed)';
  const problems: string[] = [];

  if (typeof contract.name !== 'string' || !NAME_RE.test(contract.name)) {
    problems.push('name must be an identifier (letters, digits, underscore; starting with a letter)');
  }
  if (typeof contract.version !== 'string' || !SEMVER_RE.test(contract.version)) {
    problems.push(`version must be semver (x.y.z), got ${JSON.stringify(contract.version)}`);
  }
  if (typeof contract.description !== 'string' || contract.description.trim() === '') {
    problems.push('description must be a non-empty string');
  }

  let columns: ColumnDef[] = [];
  try {
    columns = contract.schema ? extractColumns(contract.schema) : [];
  } catch (err) {
    problems.push(`schema could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (columns.length === 0 && !problems.some((p) => p.startsWith('schema'))) {
    problems.push('schema must be a Zod object with at least one field');
  }

  const operations = contract.operations;
  if (!operations || typeof operations !== 'object') {
    problems.push('operations must be an object');
  }
  const opNames = new Set(Object.keys(operations ?? {}));

  // Authority rules are keyed by route name (see toHonoRouter) or operation name.
  const routeNames = new Set(Object.keys(contract.surfaces?.api?.routes ?? {}));
  const authority = contract.authority;
  if (!authority || typeof authority !== 'object') {
    problems.push('authority must be an object');
  } else {
    for (const name of Object.keys(authority)) {
      if (!opNames.has(name) && !routeNames.has(name)) {
        problems.push(`authority names "${name}", which is neither an operation nor a route`);
      }
    }
  }

  const surfaces = contract.surfaces;
  if (!surfaces || typeof surfaces !== 'object') {
    problems.push('surfaces must be an object');
  } else {
    if (surfaces.db && !TABLE_RE.test(surfaces.db.table ?? '')) {
      problems.push(`surfaces.db.table must be an identifier, got ${JSON.stringify(surfaces.db.table)}`);
    }
    if (surfaces.api && !BASE_PATH_RE.test(surfaces.api.basePath ?? '')) {
      problems.push(`surfaces.api.basePath must start with "/" and use URL path characters, got ${JSON.stringify(surfaces.api.basePath)}`);
    }
  }

  if (contract.states) {
    const { field, initial, transitions } = contract.states;
    const columnNames = new Set(columns.map((c) => c.name));
    if (typeof field !== 'string' || !columnNames.has(toSnakeCase(field))) {
      problems.push(`states.field "${String(field)}" is not a schema field`);
    }
    if (!transitions || typeof transitions !== 'object') {
      problems.push('states.transitions must be an object');
    } else {
      if (typeof initial !== 'string' || !(initial in transitions)) {
        problems.push(`states.initial "${String(initial)}" is not a state in states.transitions`);
      }
      for (const [state, ops] of Object.entries(transitions)) {
        for (const op of Object.keys(ops ?? {})) {
          if (!opNames.has(op)) problems.push(`states.transitions.${state} names unknown operation "${op}"`);
        }
      }
    }
  }

  (contract.invariants ?? []).forEach((inv, i) => {
    if (!inv || typeof inv.name !== 'string' || inv.name.trim() === '') {
      problems.push(`invariants[${i}] needs a name`);
    }
    if (!inv || typeof inv.description !== 'string' || inv.description.trim() === '') {
      problems.push(`invariants[${i}] needs a description`);
    }
    for (const op of inv?.appliesTo ?? []) {
      if (!opNames.has(op)) problems.push(`invariants[${i}] applies to unknown operation "${op}"`);
    }
  });

  if (problems.length > 0) {
    throw new Error(`generateADF(${label}): invalid contract:\n- ${problems.join('\n- ')}`);
  }
  return columns;
}

// ── Rendering helpers ────────────────────────────────────────────────────

/** A list section. Every item is forced onto one line so the module always parses. */
function list(header: string, items: string[]): string {
  return `${header}:\n${items.map((item) => `  - ${oneLine(item)}`).join('\n')}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values.map(oneLine).filter((v) => v !== ''))];
}

function joinPath(basePath: string, path: string): string {
  if (!path || path === '/') return basePath;
  return `${basePath.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

function renderColumn(c: ColumnDef): string {
  const parts = [c.name, c.sqlType];
  if (c.isPrimaryKey) parts.push('PRIMARY KEY');
  if (!c.nullable) parts.push('NOT NULL');
  if (c.defaultValue !== null) parts.push(`DEFAULT ${c.defaultValue}`);
  if (c.checkConstraint) parts.push(c.checkConstraint);
  if (c.isRef && c.refTable) parts.push(`REFERENCES ${c.refTable}(${c.refField ?? 'id'})`);
  return parts.join(' ');
}

function renderOperation(name: string, op: ContractOperation): string {
  const parts: string[] = [];
  const t = op.transition;
  if (t) {
    if (t.to !== undefined) {
      const from = Array.isArray(t.from) ? t.from.join(' | ') : t.from;
      parts.push(`moves ${from} -> ${t.to}`);
    }
    const writes = Object.keys(t.writes ?? {});
    if (writes.length > 0) parts.push(`writes ${writes.join(', ')}`);
    if (t.guard) parts.push('guarded');
  }
  parts.push(op.output === 'self' ? 'returns the entity' : 'returns a custom shape');
  if (op.emits && op.emits.length > 0) parts.push(`emits ${op.emits.join(', ')}`);
  return `${name}: ${parts.join('; ')}`;
}

function renderAuth(rule: AuthRequirement): string {
  switch (rule.requires) {
    case 'public':
      return 'public';
    case 'authenticated':
      return 'any authenticated caller';
    case 'owner':
      return `owner only (field ${rule.ownerField})`;
    case 'role':
      return `role ${rule.roles.join(' or ')}`;
    default:
      return 'unknown rule';
  }
}
