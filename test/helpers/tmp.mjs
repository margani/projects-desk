// Temp folders for tests, removed when the test file's process ends, pass or
// fail. Without this every run left about 200 folders in /tmp, and they filled
// claude's disk (#89). `node --test` runs each file in its own process.
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const made = [];

// Some tests leave read-only directories (a fake Go cache), which rmSync cannot empty.
function writable(dir) {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(dir, e.name));
}

process.on('exit', () => {
  for (const d of made) {
    try { writable(d); rmSync(d, { recursive: true, force: true }); }
    catch (err) { if (err.code !== 'ENOENT') console.error(`could not remove ${d}: ${err.message}`); }
  }
});

// `prefix` is a name such as 'rc-test-', created under the system temp folder.
export function tempDirSync(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
