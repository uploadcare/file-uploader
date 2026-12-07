// Type-checks the packed package the way a customer's browser project would:
// only declared dependencies reachable, skipLibCheck off, no @types/node.
// Usage: tsx scripts/smoke-types.ts [package-dir] [export-subpath...]   (default subpath: ".")
// Run after build; needs pnpm.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [dir = '.', ...entries] = process.argv.slice(2);
const pkgDir = resolve(dir);
const { name } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { name: string };
const tsc = createRequire(join(pkgDir, 'package.json')).resolve('typescript/bin/tsc');
const tmp = mkdtempSync(join(tmpdir(), 'smoke-types-'));

try {
  const tarball = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', tmp], {
    cwd: pkgDir,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .at(-1) as string;

  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  // hoist=false: a package sees only what it declares, like Yarn PnP.
  execFileSync('pnpm', ['add', '--silent', '--ignore-scripts', '--config.hoist=false', `./${tarball}`], {
    cwd: tmp,
    stdio: 'inherit',
  });

  const imports = (entries.length > 0 ? entries : ['.']).map((entry) => `import '${name}${entry.slice(1)}';`);
  writeFileSync(join(tmp, 'index.ts'), `${imports.join('\n')}\n`);
  writeFileSync(
    join(tmp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        // Without this an unresolved `import 'pkg/subpath'` is silently ignored.
        noUncheckedSideEffectImports: true,
        skipLibCheck: false,
        types: [],
        target: 'es2022',
        lib: ['es2022', 'dom', 'dom.iterable'],
        module: 'esnext',
        moduleResolution: 'bundler',
        customConditions: ['browser'],
      },
      files: ['index.ts'],
    }),
  );

  execFileSync(process.execPath, [tsc, '-p', '.'], { cwd: tmp, stdio: 'inherit' });
  console.log(`smoke-types: OK (${name})`);
} catch (error) {
  // A child that ran and exited non-zero already printed its diagnostics.
  // Anything else (e.g. pnpm missing: status is null) is worth showing.
  if (typeof (error as { status?: unknown } | null)?.status !== 'number') console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
