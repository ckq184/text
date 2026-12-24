import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';
import { afterAll, expect, test } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-snapshot-busy-'));
afterAll(() => removeTmpDirRecursive(tmp));

// ISSUE-86: the snapshot must finish while another process keeps committing.
test('snapshot finishes while another process keeps committing', async () => {
  const source = path.join(tmp, 'messages.db');
  const snapshot = path.join(tmp, 'snapshot.db');
  const db = new Database(source);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, body BLOB)');
  const insert = db.prepare('INSERT INTO sample (body) VALUES (?)');
  db.transaction(() => {
    for (let i = 0; i < 8000; i++) insert.run(Buffer.alloc(4000, 1));
  })();
  db.close();

  const writer = spawn(
    process.execPath,
    [
      '-e',
      `const db = require('better-sqlite3')(process.argv[1]);
       const insert = db.prepare('INSERT INTO sample (body) VALUES (x\\'00\\')');
       const clock = new Int32Array(new SharedArrayBuffer(4));
       insert.run();
       console.log('writing');
       const end = Date.now() + 30000;
       while (Date.now() < end) { insert.run(); Atomics.wait(clock, 0, 0, 1); }`,
      source,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    await new Promise((resolve) => writer.stdout.once('data', resolve));
    await promisify(execFile)(
      process.execPath,
      ['scripts/sqlite-snapshot.mjs', source, snapshot],
      { timeout: 10_000 },
    );
  } finally {
    writer.kill();
  }

  const copy = new Database(snapshot, { readonly: true });
  const { n } = copy.prepare('SELECT COUNT(*) AS n FROM sample').get() as {
    n: number;
  };
  expect(n).toBeGreaterThan(8000);
  copy.close();
}, 40_000);
