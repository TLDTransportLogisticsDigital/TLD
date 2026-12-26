import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigrations, applySqlFixture, createDatabase, queryRows } from './helpers/pglite.js';

/**
 * Suite #39 — Migration #39: the outbox RPCs are backend-only.
 *
 * #30 granted the four outbox functions to `authenticated` for the worker,
 * but the worker runs on the service-role client. A signed-in user could
 * therefore claim other users' rows, mark them sent, or enqueue arbitrary
 * notifications. #39 revokes EXECUTE from `authenticated` (and `anon`), and
 * makes sure `service_role` keeps it on hosts without Supabase's default
 * privileges.
 *
 * The suite runs on PGlite with the auth stub plus a `service_role` role,
 * mirroring the Supabase and self-hosted bootstrap.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M30 = '20261214190000_notifications_outbox.sql';
const M35 = '20261217100000_load_dispatch.sql';
const M39 = '20261223000000_outbox_backend_only.sql';

const M30_HASH = '4681f87abb3e8c38f11b39a4f59a5dd8d1facd6eea195ca41e0bbf9696903443';

const BACKEND_ONLY = [
  'public.tld_outbox_enqueue(text, uuid, jsonb, text)',
  'public.tld_outbox_claim(integer)',
  'public.tld_outbox_mark_sent(uuid)',
  'public.tld_outbox_mark_failed(uuid, text)',
  'public.tld_load_dispatch(uuid)',
] as const;

const SHIPPER = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';
const OPS = '44444444-4444-4444-8444-444444444444';
const VEHICLE = '99999999-9999-4999-8999-999999999999';

let db: PGlite;
let seq = 0;

function uuid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return queryRows<T>(db, sql, params);
}

async function scalar(sql: string, params: unknown[] = []): Promise<string | null> {
  const rows = await query<{ v: string | null }>(`SELECT (${sql})::text AS v`, params);
  return rows[0]?.v ?? null;
}

/** Runs `body` inside BEGIN ... ROLLBACK with the caller switched to `role`. */
async function asRole(role: string, body: () => Promise<void>): Promise<{ code?: string; message?: string }> {
  await db.exec('BEGIN');
  await db.exec(`SET LOCAL ROLE ${role}`);
  try {
    await body();
    await db.exec('ROLLBACK');
    return {};
  } catch (caught) {
    const err = caught as { code?: string; message?: string };
    try {
      await db.exec('ROLLBACK');
    } catch {
      // transaction already aborted
    }
    return { code: err.code, message: err.message };
  }
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await db.exec(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
     END $$;`,
  );
  await applyMigrations(db);

  await db.exec(`
    GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_outbox TO service_role;
    GRANT SELECT, INSERT ON TABLE public.notifications TO service_role;
  `);

  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES
      ('${SHIPPER}', 'shipper39@example.test'),
      ('${DRIVER}', 'driver39@example.test'),
      ('${OPS}', 'ops39@example.test');
    INSERT INTO public.users (id, phone, role, role_status) VALUES
      ('${SHIPPER}', '09120003901', 'individual_shipper', 'active'),
      ('${DRIVER}',  '09120003902', 'driver', 'active'),
      ('${OPS}',     '09120003903', 'ops_admin', 'active');
    INSERT INTO public.vehicles (id, owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized, plate_type, plate_background_color, vehicle_documents_verified, capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
      VALUES ('${VEHICLE}', '${DRIVER}', 'truck_10w', 'approved', '39ع00001', '39ع00001', 'public', 'yellow', true, 25000, 'flatbed', true, '${OPS}', now());
  `);
});

after(async () => {
  await db.close();
});

/* ------------------------------------------------------------------------- */
/* structure                                                                  */
/* ------------------------------------------------------------------------- */

test('1: #39 comes after #30 and #35 and applies twice unchanged', async () => {
  const names = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(names.includes(M39), 'migration #39 is missing');
  // Not `names.at(-1)`: #40 lands on top of #39, and a last-file guard would
  // fail the moment another migration lands (CONVENTIONS.md). The ordering
  // against the migrations #39 depends on is still pinned.
  assert.ok(names.indexOf(M39) > names.indexOf(M30));
  assert.ok(names.indexOf(M39) > names.indexOf(M35));

  const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, M30))).digest('hex');
  assert.equal(actual, M30_HASH, '#30 is hash-frozen and must not change');

  const sql = readFileSync(join(MIGRATIONS_DIR, M39), 'utf8');
  await db.exec(sql);
});

test('2: no client role can execute any of the five backend-only functions', async () => {
  for (const signature of BACKEND_ONLY) {
    for (const role of ['authenticated', 'anon']) {
      const allowed = await scalar(`SELECT has_function_privilege('${role}', '${signature}', 'EXECUTE')`);
      assert.equal(allowed, 'false', `${role} must not execute ${signature}`);
    }
  }
});

test('3: service_role can execute them all', async () => {
  for (const signature of BACKEND_ONLY) {
    const allowed = await scalar(`SELECT has_function_privilege('service_role', '${signature}', 'EXECUTE')`);
    assert.equal(allowed, 'true', `service_role must execute ${signature}`);
  }
});

test('4: PUBLIC holds no grant, and every function is definer-owned with a pinned search_path', async () => {
  for (const signature of BACKEND_ONLY) {
    const rows = await query<{ pub: boolean; definer: boolean; path: string | null }>(
      `SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS pub,
              p.prosecdef AS definer,
              array_to_string(p.proconfig, ',') AS path
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
      [signature],
    );
    assert.equal(rows[0]!.pub, false, `PUBLIC must not execute ${signature}`);
    assert.equal(rows[0]!.definer, true, `${signature} must stay SECURITY DEFINER`);
    assert.match(rows[0]!.path ?? '', /search_path=public/u, `${signature} must pin search_path`);
  }
});

/* ------------------------------------------------------------------------- */
/* client roles are refused                                                   */
/* ------------------------------------------------------------------------- */

test('5: a signed-in user cannot claim the queue', async () => {
  const out = await asRole('authenticated', async () => {
    await query(`SELECT * FROM public.tld_outbox_claim(10)`);
  });
  assert.equal(out.code, '42501', `claim raised ${out.code} ${out.message}`);
});

test('6: a signed-in user cannot enqueue a notification for someone else', async () => {
  const out = await asRole('authenticated', async () => {
    await query(
      `SELECT public.tld_outbox_enqueue('notification', '${DRIVER}'::uuid, '{"body":"x"}'::jsonb, 'forged-key')`,
    );
  });
  assert.equal(out.code, '42501', `enqueue raised ${out.code} ${out.message}`);
  assert.equal(await scalar(`SELECT count(*) FROM public.notification_outbox WHERE idempotency_key = 'forged-key'`), '0');
});

test('7: a signed-in user cannot mark a row sent or failed', async () => {
  const id = uuid();
  await query(
    `INSERT INTO public.notification_outbox (id, idempotency_key, kind, recipient_id, payload, status, attempts, claimed_at)
     VALUES ($1::uuid, $2, 'notification', $3::uuid, '{"body":"x"}'::jsonb, 'processing', 1, now())`,
    [id, `mark-${id}`, DRIVER],
  );

  for (const call of [
    `SELECT public.tld_outbox_mark_sent('${id}'::uuid)`,
    `SELECT public.tld_outbox_mark_failed('${id}'::uuid, 'forged')`,
  ]) {
    const out = await asRole('authenticated', async () => {
      await query(call);
    });
    assert.equal(out.code, '42501', `${call} raised ${out.code} ${out.message}`);
  }

  const row = await query<{ status: string }>(`SELECT status FROM public.notification_outbox WHERE id = $1::uuid`, [id]);
  assert.equal(row[0]!.status, 'processing', 'a client cannot move a processing row');
});

test('8: a signed-in user cannot re-dispatch a posted load', async () => {
  const loadId = uuid();
  await query(
    `INSERT INTO public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, posted_at, weight_kg)
     VALUES ($1::uuid, $2::uuid, 'posted', 'Steel coils', 'Tehran', 'Tehran', 'Isfahan', 'Isfahan', 5000000, now(), 20000)`,
    [loadId, SHIPPER],
  );
  // A posted load would in normal flow be published by its shipper; the load
  // here is a backend fixture, so it is inserted directly. The dispatch RPC
  // itself is what this case tries as a client role.
  const out = await asRole('authenticated', async () => {
    await query(`SELECT public.tld_load_dispatch('${loadId}'::uuid)`);
  });
  assert.equal(out.code, '42501', `dispatch raised ${out.code} ${out.message}`);
});

test('9: the service role runs the whole worker path', async () => {
  const key = `svc-${uuid()}`;
  await db.exec('BEGIN');
  await db.exec('SET LOCAL ROLE service_role');
  try {
    const enqueued = await query<{ id: string }>(
      `SELECT public.tld_outbox_enqueue('notification', $1::uuid, '{"body":"hello"}'::jsonb, $2) AS id`,
      [DRIVER, key],
    );
    const id = enqueued[0]!.id;
    assert.ok(id, 'enqueue returns the row id');

    const claimed = await query<{ id: string; status: string }>(
      `SELECT id, status FROM public.tld_outbox_claim(100) WHERE id = $1::uuid`,
      [id],
    );
    assert.equal(claimed[0]?.status, 'processing');

    await query(`SELECT public.tld_outbox_mark_sent($1::uuid)`, [id]);
    assert.equal(await scalar(`SELECT status FROM public.notification_outbox WHERE id = $1::uuid`, [id]), 'sent');

    await query(
      `SELECT public.tld_outbox_enqueue('notification', $1::uuid, '{"body":"again"}'::jsonb, $2)`,
      [DRIVER, `svc2-${uuid()}`],
    );
    const second = await query<{ id: string }>(
      `SELECT id FROM public.tld_outbox_claim(100) WHERE recipient_id = $1::uuid AND status = 'processing'`,
      [DRIVER],
    );
    assert.equal(second.length, 1, 'the service role claims the second row too');
    await query(`SELECT public.tld_outbox_mark_failed($1::uuid, 'provider blip')`, [second[0]!.id]);
    assert.equal(await scalar(`SELECT status FROM public.notification_outbox WHERE id = $1::uuid`, [second[0]!.id]), 'pending');
  } finally {
    await db.exec('ROLLBACK');
  }
});

test('10: the publish trigger still dispatches load_match to a matching driver', async () => {
  const loadId = uuid();
  await db.exec('BEGIN');
  try {
    await query(
      `INSERT INTO public.loads (id, shipper_id, load_status, cargo_title, pickup_province, pickup_city, delivery_province, delivery_city, amount_irr, weight_kg)
       VALUES ($1::uuid, $2::uuid, 'draft', 'Steel coils', 'Tehran', 'Tehran', 'Isfahan', 'Isfahan', 5000000, 20000)`,
      [loadId, SHIPPER],
    );
    await query(`UPDATE public.loads SET load_status = 'posted', posted_at = now() WHERE id = $1::uuid`, [loadId]);

    const rows = await query<{ kind: string; recipient_id: string }>(
      `SELECT kind, recipient_id FROM public.notification_outbox WHERE idempotency_key = $1`,
      [`load_match:${loadId}:${DRIVER}`],
    );
    assert.equal(rows.length, 1, 'the transition into posted enqueues one load_match row');
    assert.equal(rows[0]!.kind, 'load_match');
    assert.equal(rows[0]!.recipient_id, DRIVER);
  } finally {
    await db.exec('ROLLBACK');
  }
});
