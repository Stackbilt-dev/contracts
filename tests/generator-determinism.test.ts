/**
 * Generator outputs are deterministic and pinned.
 *
 * For every shipped contract and every generator:
 *   1. two runs produce byte-identical output (no clocks, randomness or
 *      unstable ordering), and
 *   2. the output matches the committed snapshot, so any change to generated
 *      code is visible in review. An intentional change is accepted with
 *      `pnpm vitest run -u` and the snapshot diff is committed with it.
 *
 * In CI (`CI=true`) Vitest never writes snapshots: a missing or changed
 * snapshot fails the run.
 */
import { describe, expect, it } from 'vitest';
import type { ContractDefinition } from '../src/core/define.js';
import {
  generateADF,
  generateApiTypes,
  generateMigration,
  generateOpenAPI,
  generateRoutes,
  generateSDK,
  generateSQL,
  generateTests,
} from '../src/generators/index.js';
import { RecipeContract } from '../src/examples/recipe.contract.js';
import {
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
} from '../src/index.js';

const contracts: ContractDefinition[] = [
  RecipeContract,
  UserContract,
  EntitlementContract,
  MediaAssetContract,
  CognitiveActContract,
  CcTaskContract,
];

const generators: Record<string, (c: ContractDefinition) => string> = {
  sql: (c) => generateSQL(c),
  migration: (c) => generateMigration(c, { existingColumns: ['id'] }),
  routes: (c) => generateRoutes(c),
  sdk: (c) => generateSDK(c),
  apiTypes: (c) => generateApiTypes(c),
  tests: (c) => generateTests(c),
  openapi: (c) => JSON.stringify(generateOpenAPI(c), null, 2),
  adf: (c) => generateADF(c).content,
};

describe('generator outputs are deterministic and pinned', () => {
  for (const contract of contracts) {
    describe(contract.name, () => {
      for (const [name, generate] of Object.entries(generators)) {
        it(`${name} is stable across runs and matches its snapshot`, () => {
          const first = generate(contract);
          const second = generate(contract);
          expect(second).toBe(first);
          expect(first).toMatchSnapshot();
        });
      }
    });
  }
});
