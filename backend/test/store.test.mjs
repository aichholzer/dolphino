import { readTestPostgresConfig } from './helpers/postgres.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/lib/store.mjs';
const database = readTestPostgresConfig();
test(
  'PostgreSQL immutable ingestion, concurrency, corrections, pending identities and mode isolation',
  { skip: !database },
  async () => {
    const admin = new pg.Pool(database);
    const schema = `test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      ...database,
      options: `-c search_path=${schema}`
    });
    const store = new Store(pool, { mode: 'live' });
    try {
      await store.migrate();
      const obs = {
        provider: 'redbark',
        sourceId: 'one',
        accountId: 'bank',
        currency: 'AUD',
        amountMinor: '-1000',
        status: 'posted',
        date: '2026-09-01',
        description: 'Coffee',
        category: 'Dining',
        kind: 'expense',
        fetchedAt: '2026-09-01T10:00:00Z',
        raw: { provider: 'evidence' }
      };
      await Promise.all(Array.from({ length: 8 }, () => store.ingest(obs)));
      assert.equal((await store.listTransactions()).length, 1);
      assert.equal((await pool.query('SELECT * FROM provider_observations')).rowCount, 1);
      await store.ingest({ ...obs, sourceId: 'two' });
      assert.equal((await store.report({ month: '2026-09' })).expensesMinor, '2000');
      const id = (await store.listTransactions())[0].id;
      await store.correctTransaction(id, {
        category: 'Work',
        note: 'Keep this correction',
        splits: [
          { category: 'Work', amountMinor: '-600' },
          { category: 'Dining', amountMinor: '-400' }
        ]
      });
      const aliases = (await pool.query('SELECT source_id FROM source_aliases WHERE transaction_id=$1', [id])).rows;
      await store.ingest({
        ...obs,
        sourceId: aliases[0].source_id,
        category: 'Other',
        fetchedAt: '2026-09-02T10:00:00Z'
      });
      assert.equal((await store.getTransaction(id)).category, 'Work');
      assert.equal((await store.getTransaction(id)).splits.length, 2);
      await assert.rejects(() => pool.query("UPDATE provider_observations SET payload='{}'"), /immutable/);
      assert.ok((await store.listTransactions({ category: 'Work' })).some((t) => t.id === id));
      assert.ok((await store.listTransactions({ category: 'Dining' })).some((t) => t.id === id));
      await store.ingest({
        ...obs,
        sourceId: aliases[0].source_id,
        amountMinor: '-1100',
        fetchedAt: '2026-09-03T10:00:00Z'
      });
      assert.equal((await store.getTransaction(id)).splits.length, 0);
      assert.match((await store.getTransaction(id)).reviewReason, /splits/);
      assert.ok((await store.audit(id)).some((a) => a.action === 'split-invalidated'));
      await store.correctTransaction(id, { category: 'Work', splits: [] });
      await store.ingest({
        ...obs,
        sourceId: aliases[0].source_id,
        amountMinor: '-1',
        fetchedAt: '2026-09-01T10:00:00Z'
      });
      assert.equal((await store.getTransaction(id)).amountMinor, '-1100');
      await store.updateAccount({
        id: 'bank',
        currency: 'AUD',
        name: 'Bank',
        balanceMinor: '10000',
        fetchedAt: '2026-09-05T00:00:00Z'
      });
      await store.updateAccount({
        id: 'bank',
        currency: 'AUD',
        name: 'Old Bank',
        balanceMinor: '999',
        fetchedAt: '2026-09-04T00:00:00Z'
      });
      assert.equal((await store.listAccounts())[0].balanceMinor, '10000');

      await store.ingest({
        ...obs,
        sourceId: 'p1',
        status: 'pending',
        amountMinor: '-3500'
      });
      const p = (await store.listTransactions({ status: 'pending' }))[0];
      await store.correctTransaction(p.id, { category: 'Travel' });
      await store.ingest({
        ...obs,
        sourceId: 'posted1',
        replacesSourceId: 'p1',
        amountMinor: '-3500',
        fetchedAt: '2026-09-03T10:00:00Z'
      });
      assert.equal((await store.getTransaction(p.id)).status, 'posted');
      assert.equal((await store.getTransaction(p.id)).category, 'Travel');
      await store.ingest({
        ...obs,
        sourceId: 'p1',
        status: 'pending',
        amountMinor: '-3500',
        fetchedAt: '2026-09-04T10:00:00Z'
      });
      assert.equal((await store.getTransaction(p.id)).status, 'posted');
      await store.ingest({
        ...obs,
        sourceId: 'ambiguous-p',
        status: 'pending',
        amountMinor: '-500'
      });
      await store.ingest({
        ...obs,
        sourceId: 'ambiguous-posted',
        amountMinor: '-500'
      });
      let reviews = await store.listReviews();
      assert.equal(reviews.length, 2);
      const posted = reviews.find((t) => t.status === 'posted'),
        pending = reviews.find((t) => t.status === 'pending');
      await store.resolveReview(posted.id, {
        action: 'link',
        pendingId: pending.id
      });
      assert.equal((await store.listReviews()).length, 0);
      assert.equal((await store.listTransactions({ status: 'pending' })).length, 0);
      const count = (await store.listTransactions()).length;
      await assert.rejects(() =>
        store.ingestBatch({
          account: { id: 'atomic', name: 'Atomic', currency: 'AUD' },
          transactions: [
            { ...obs, sourceId: 'valid' },
            { ...obs, sourceId: 'bad', amountMinor: '0.5' }
          ]
        })
      );
      assert.equal((await store.listTransactions()).length, count);
      assert.equal((await pool.query("SELECT * FROM accounts WHERE id='atomic'")).rowCount, 0);
      const demo = new Store(pool, { mode: 'demo' });
      assert.equal((await demo.listTransactions()).length, 0);
      await demo.seedDemo();
      const first = (await demo.listTransactions())[0];
      await demo.correctTransaction(first.id, {
        note: 'Preserve repeated seed'
      });
      await demo.seedDemo();
      assert.equal((await demo.getTransaction(first.id)).note, 'Preserve repeated seed');
      assert.ok((await demo.report({ month: new Date().toISOString().slice(0, 7) })).incomeMinor !== '0');
      assert.equal((await store.listTransactions()).length, count);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  }
);
test('PostgreSQL stores an observation only when it differs from the one before it', { skip: !database }, async () => {
  const admin = new pg.Pool(database);
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({
    ...database,
    options: `-c search_path=${schema}`
  });
  const store = new Store(pool, { mode: 'live' });
  const at = (day) => `2026-09-0${day}T10:00:00Z`;
  const stored = async (sourceId) =>
    (
      await pool.query(
        "SELECT payload->>'amountMinor' amount,payload->>'fetchedAt' fetched FROM provider_observations WHERE source_id=$1 ORDER BY fetched_at,id",
        [sourceId]
      )
    ).rows.map((r) => `${r.amount} ${r.fetched}`);
  try {
    await store.migrate();
    const obs = {
      provider: 'redbark',
      sourceId: 'one',
      accountId: 'bank',
      currency: 'AUD',
      amountMinor: '-1000',
      status: 'posted',
      date: '2026-09-01',
      description: 'Coffee',
      category: 'Dining',
      kind: 'expense',
      raw: { provider: 'evidence', amount: -10 }
    };
    await store.ingest({ ...obs, fetchedAt: at(1) });
    await store.ingest({ ...obs, fetchedAt: at(2) });
    await store.ingest(Object.fromEntries(Object.entries({ ...obs, fetchedAt: at(3) }).reverse()));
    assert.deepEqual(await stored('one'), [`-1000 ${at(1)}`]);
    await store.ingest({ ...obs, amountMinor: '-1100', fetchedAt: at(4) });
    await store.ingest({ ...obs, amountMinor: '-1100', fetchedAt: at(5) });
    assert.deepEqual(await stored('one'), [`-1000 ${at(1)}`, `-1100 ${at(4)}`]);
    // A return to an earlier state is a change, and the latest row must say so.
    await store.ingest({ ...obs, fetchedAt: at(6) });
    await store.ingest({ ...obs, fetchedAt: at(7) });
    assert.deepEqual(await stored('one'), [`-1000 ${at(1)}`, `-1100 ${at(4)}`, `-1000 ${at(6)}`]);
    assert.equal((await store.listTransactions())[0].amountMinor, '-1000');

    // Rows as every poll used to store them: one per fetch, changed or unchanged.
    const transactionId = (await pool.query("SELECT transaction_id FROM source_aliases WHERE source_id='one'")).rows[0]
      .transaction_id;
    const repeat = (sourceId, amount, day, transaction = transactionId) =>
      pool.query(
        "INSERT INTO provider_observations(mode,provider,account_id,source_id,transaction_id,fetched_at,payload,fingerprint) VALUES('live','redbark','bank',$1,$2,$3,$4,$5)",
        [sourceId, transaction, at(day), { amountMinor: amount, fetchedAt: at(day) }, `${sourceId}-${day}`]
      );
    for (const [day, amount] of ['-1', '-1', '-1', '-2', '-2', '-1', '-1'].entries()) {
      await repeat('repeated', amount, day + 1);
    }

    const other = (await store.ingest({ ...obs, sourceId: 'two', fetchedAt: at(1) })).id;
    await repeat('moved', '-1', 1);
    await repeat('moved', '-1', 2);
    await repeat('moved', '-1', 3, other);
    const rows = async () =>
      (await pool.query('SELECT to_jsonb(p) row FROM provider_observations p ORDER BY id')).rows.map((r) => r.row);
    const before = await rows();
    const kept = new Set(['repeated-1', 'repeated-4', 'repeated-6', 'moved-1', 'moved-3']);
    const expected = before.filter((r) => !/^(repeated|moved)-/.test(r.fingerprint) || kept.has(r.fingerprint));
    assert.equal(before.length, 14);
    assert.equal(expected.length, 9);
    await store.migrate();
    assert.deepEqual(await rows(), before);
    await pool.query("DELETE FROM data_migrations WHERE name='018_repeated_observations'");
    await store.migrate();
    assert.deepEqual(await rows(), expected);
    assert.deepEqual(await stored('repeated'), [`-1 ${at(1)}`, `-2 ${at(4)}`, `-1 ${at(6)}`]);
    await assert.rejects(() => pool.query('DELETE FROM provider_observations'), /immutable/);
    await store.ingest({ ...obs, sourceId: 'three', fetchedAt: at(1) });
    assert.equal((await rows()).length, expected.length + 1);

    // The SimpleFIN and PocketSmith response logs are emptied once. A later start leaves them alone.
    const logged = async () =>
      (
        await pool.query(
          'SELECT (SELECT count(*)::int FROM simplefin_fetches) simplefin,(SELECT count(*)::int FROM pocketsmith_fetches) pocketsmith'
        )
      ).rows[0];
    const log = () =>
      pool.query(
        `INSERT INTO simplefin_fetches(source_id,remote_key,coverage,raw) VALUES(gen_random_uuid(),'remote','{}','{}');
         INSERT INTO pocketsmith_fetches(account_id,fetched_at,query,account_evidence,pages) VALUES('account',now(),'{}','{}','[]')`
      );
    await log();
    await store.migrate();
    assert.deepEqual(await logged(), { simplefin: 1, pocketsmith: 1 });
    await pool.query("DELETE FROM data_migrations WHERE name='019_raw_fetch_retention'");
    await store.migrate();
    assert.deepEqual(await logged(), { simplefin: 0, pocketsmith: 0 });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
