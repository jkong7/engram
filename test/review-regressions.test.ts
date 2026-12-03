import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import { closeAll, openDb, type DB } from '../src/db.ts';
import { claim, complete, defer, enqueue, fail, listJobs, type Job } from '../src/jobs.ts';

// Keep the embedding await, with no model download or provider dependency.
const embed = 'export async function embedOne() { return null; } export function embedModelName() { return "review"; }';
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './embed.ts') {
      return { url: 'data:text/javascript,' + encodeURIComponent(embed), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { forgetMemories, getMemory, listMemories, updateMemory, writeMemory } = await import('../src/store.ts');
const { parseTimeHint, vectorIndex } = await import('../src/search.ts');
hook.deregister();

afterEach(closeAll);

const expire = (db: DB, job: Job) => {
  db.prepare("update jobs set lease_until = '2000-01-01T00:00:00.000Z' where id = ?").run(job.id);
};

for (const [name, settle] of Object.entries({
  complete,
  fail: (db: DB, job: Job) => fail(db, job, 'stale failure'),
  defer: (db: DB, job: Job) => defer(db, job, 60_000),
})) {
  test(`stale ${name} leaves a reclaimed lease running`, () => {
    const db = openDb(':memory:');
    enqueue(db, 'extract', 'session');
    const first = claim(db)!;
    expire(db, first);
    const second = claim(db)!;
    assert.equal(second.id, first.id);
    settle(db, first);
    assert.equal(listJobs(db)[0].status, 'running');
    complete(db, second);
    assert.equal(listJobs(db)[0].status, 'done');
  });
}

test('defer can reuse an attempt number without reusing the lease', () => {
  const db = openDb(':memory:');
  enqueue(db, 'extract', 'session');
  const first = claim(db)!;
  defer(db, first, 0);
  const second = claim(db)!;
  assert.equal(second.attempts, first.attempts);
  complete(db, first);
  assert.equal(listJobs(db)[0].status, 'running');
});

test('a terminal failure preserves work enqueued during the lease', () => {
  const db = openDb(':memory:');
  enqueue(db, 'extract', 'session', { revision: 1 });
  const first = claim(db)!;
  enqueue(db, 'extract', 'session', { revision: 2 });
  const scheduled = listJobs(db)[0].run_after;
  fail(db, first, 'terminal failure', 1);
  assert.equal(listJobs(db)[0].run_after, scheduled);
  const next = claim(db);
  assert.ok(next);
  assert.deepEqual(next.payload, { revision: 2 });
  assert.equal(next.attempts, 1);
});

test('reclaim consumes the pending payload once', () => {
  const db = openDb(':memory:');
  enqueue(db, 'extract', 'session', { revision: 1 });
  const first = claim(db)!;
  enqueue(db, 'extract', 'session', { revision: 2 });
  expire(db, first);
  const next = claim(db)!;
  assert.deepEqual(next.payload, { revision: 2 });
  complete(db, next);
  assert.equal(claim(db), null);
});

test('reclaim waits until the newer payload is due', () => {
  const db = openDb(':memory:');
  enqueue(db, 'extract', 'session', { revision: 1 });
  const first = claim(db)!;
  enqueue(db, 'extract', 'session', { revision: 2 }, 60_000);
  expire(db, first);
  assert.equal(claim(db), null);
});

test('concurrent exact writes create one row', async () => {
  const db = openDb(':memory:');
  const input = { body: 'The build queue uses SQLite.', dedupe: false };
  const [first, second] = await Promise.all([writeMemory(db, input), writeMemory(db, input)]);
  assert.deepEqual([first.status, second.status].sort(), ['created', 'duplicate']);
  assert.equal(first.id, second.id);
  assert.equal(listMemories(db).length, 1);
});

test('only one concurrent update can use the same expected version', async () => {
  const db = openDb(':memory:');
  const { id } = await writeMemory(db, { body: 'The meeting is on Tuesday.' });
  assert.ok(id);
  const [first, second] = await Promise.all([
    updateMemory(db, id, { body: 'The meeting is on Wednesday.', expectedVersion: 1 }),
    updateMemory(db, id, { body: 'The meeting is on Thursday.', expectedVersion: 1 }),
  ]);
  assert.deepEqual([first.ok, second.ok], [true, false]);
  assert.match(second.message, /version conflict/i);
  assert.equal(getMemory(db, id)?.body, 'The meeting is on Wednesday.');
  assert.equal(getMemory(db, id)?.version, 2);
});

test('an update suspended for embedding cannot resurrect a forgotten memory', async () => {
  const db = openDb(':memory:');
  const { id } = await writeMemory(db, { body: 'The meeting is on Tuesday.' });
  assert.ok(id);
  const update = updateMemory(db, id, { body: 'The meeting is on Wednesday.' });
  forgetMemories(db, [id], 'obsolete');
  assert.equal((await update).ok, false);
  assert.equal(getMemory(db, id)?.status, 'deleted');
});

test('invalid calendar dates are left to ordinary search', () => {
  assert.deepEqual(parseTimeHint('notes from 2026-13-01'), {});
  assert.deepEqual(parseTimeHint('notes from 2026-02-30'), {});
});

test('a fresh in-memory database builds its own vector index', () => {
  for (const id of ['first', 'second']) {
    const db = openDb(':memory:');
    db.prepare(`insert into memories (id, kind, title, body, created_at, updated_at, hash, embedding, embed_model)
                values (?, 'fact', 'title', 'body', '2026-01-01', '2026-01-01', ?, ?, 'review')`)
      .run(id, id, new Uint8Array(new Float32Array([1]).buffer));
    assert.deepEqual(vectorIndex(db).map((entry) => entry.id), [id]);
    closeAll();
  }
});
