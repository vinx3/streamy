import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from 'jest';

// One Jest project per workspace package that has a package.json. Tests live in
// `src/**/*.test.ts` or `test/**/*.test.ts`. Jest runs ESM: see the root `test` script
// (`node --experimental-vm-modules`). `.js` import specifiers resolve to the `.ts` sources.
function projectFor(dir: string): Config | undefined {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return undefined;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name: string; jest?: Config };
  // A package may override the defaults below with a `jest` field (the editor uses jsdom).
  const own = pkg.jest ?? {};
  return {
    displayName: pkg.name,
    rootDir: dir,
    testEnvironment: 'node',
    testMatch: ['<rootDir>/src/**/*.test.ts', '<rootDir>/test/**/*.test.ts'],
    extensionsToTreatAsEsm: ['.ts', '.tsx'],
    moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1', ...own.moduleNameMapper },
    transform: {
      '^.+\\.tsx?$': [
        '@swc/jest',
        {
          jsc: { target: 'es2023', parser: { syntax: 'typescript', tsx: true } },
          module: { type: 'es6' },
        },
      ],
    },
    ...(own.testEnvironment ? { testEnvironment: own.testEnvironment } : {}),
    ...(own.testMatch ? { testMatch: own.testMatch } : {}),
    ...(own.setupFiles ? { setupFiles: own.setupFiles } : {}),
    ...(own.transform ? { transform: own.transform } : {}),
  };
}

const root = dirname(fileURLToPath(import.meta.url));
const projects: Config[] = [];
for (const group of ['packages', 'apps']) {
  const base = join(root, group);
  if (!existsSync(base)) continue;
  for (const name of readdirSync(base).sort()) {
    const project = projectFor(join(base, name));
    if (project) projects.push(project);
  }
}

const config: Config = { projects };
export default config;
