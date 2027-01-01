// Tests must not leave folders in /tmp (#89): one run left about 200 of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

test('a temp folder is removed when the process ends, also with read-only folders in it and after an error', () => {
  const code = `
    import { tempDirSync } from './test/helpers/tmp.mjs';
    import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
    const d = tempDirSync('helper-test-');
    mkdirSync(d + '/ro'); writeFileSync(d + '/ro/f', 'x'); chmodSync(d + '/ro', 0o500);
    console.log(d);
    throw new Error('boom');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.match(r.stderr, /boom/);
  const dir = r.stdout.trim();
  assert.match(dir, /helper-test-/);
  assert.equal(existsSync(dir), false);
});

test('no test creates a temp folder that nothing removes', () => {
  const files = readdirSync('test').filter((f) => f.endsWith('.test.mjs') && f !== 'tmp-helper.test.mjs');
  assert.ok(files.length > 10);
  assert.deepEqual(files.filter((f) => /\bmkdtemp(Sync)?\b/.test(readFileSync(`test/${f}`, 'utf8'))), []);
});
