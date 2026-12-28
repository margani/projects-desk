// What the computer side and CI assume about the system they run on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activityRoots } from '../scripts/lib/collect.mjs';
import { run } from '../scripts/lib/storage-usage.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(path.join(root, file), 'utf8');

test('activity roots: split like PATH', () => {
  assert.deepEqual(activityRoots('/a:/b', 'H'), ['/a', '/b']);
  assert.deepEqual(activityRoots(undefined, 'home'), [path.join('home', 'projects')]);
});

test('no script builds its own file:// address, which never matches a path with a space and silently skips the script', () => {
  const dirs = ['scripts', 'scripts/lib', 'bin'];
  const files = dirs.flatMap((d) => readdirSync(path.join(root, d)).filter((f) => f.endsWith('.mjs')).map((f) => `${d}/${f}`));
  assert.ok(files.length >= 20, `found ${files.length}`);
  assert.deepEqual(files.filter((f) => read(f).includes('`file://')), []);
});

test('storage run: in its own process group, so a timeout can end its helpers', async () => {
  let seen;
  const execFileImpl = (file, args, options, done) => { seen = { file, options }; setImmediate(done, null, 'ok', ''); return { pid: 1 }; };
  await run('tool', [], { timeout: 1000, execFileImpl });
  assert.equal(seen.options.detached, true);
});

test('CI runs on Linux only, the one system the computer side supports (#85)', () => {
  const yml = read('.github/workflows/checks.yml');
  assert.deepEqual([...yml.matchAll(/runs-on: (.*)/g)].map((m) => m[1]), ['ubuntu-latest']);
  assert.match(yml, /run: npm run ci$/m);
});

test('every checkout keeps LF, so the bash scripts and fixtures stay the same', () => {
  assert.match(read('.gitattributes'), /^\* text=auto eol=lf$/m);
});

test('package.json: Node 22 or newer, as the setup guide says', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines.node, '>=22');
});
