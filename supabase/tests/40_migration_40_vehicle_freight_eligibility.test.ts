import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigrations, applySqlFixture, createDatabase, queryRows } from './helpers/pglite.js';

/**
 * Suite #40 — Migration #40: the row-level freight eligibility helper must
 * answer NULL for an eligible vehicle.
 *
 * #13 wrapped the plate rule in `coalesce(..., 'vehicle_not_found')`, and since
 * the plate rule returns NULL for an eligible vehicle, the helper reported
 * `vehicle_not_found` for every approved vehicle. GET /api/loads/matching
 * therefore refused every driver with 422 VEHICLE_NOT_ELIGIBLE. Found by the
 * phase 13 E2E run against the real database; suite #13 C5 only pinned the
 * unknown-id answer.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const M13 = '20261208090000_cargo_matching.sql';
const M40 = '20261224100000_fix_vehicle_freight_eligibility.sql';

const M13_HASH = '2c9a8920f61f9279e51a957edf82061d147c4ed02f02c9c8d63b8de1402451de';

const DRIVER = '11111111-1111-4111-8111-111111111111';
const OPS = '44444444-4444-4444-8444-444444444444';

let db: PGlite;
let plateSerial = 0;

async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return queryRows<T>(db, sql, params);
}

async function scalar(sql: string, params: unknown[] = []): Promise<string | null> {
  const rows = await query<{ v: string | null }>(`SELECT (${sql})::text AS v`, params);
  return rows[0]?.v ?? null;
}

async function insertVehicle(overrides: Partial<Record<string, unknown>> = {}): Promise<string> {
  plateSerial += 1;
  const plate = (overrides['plate'] as string | undefined) ?? `11ع${String(plateSerial).padStart(5, '0')}`;
  const rows = await query<{ id: string }>(
    `INSERT INTO public.vehicles
       (owner_id, vehicle_type, vehicle_status, plate_text, plate_normalized,
        plate_type, plate_background_color, vehicle_documents_verified,
        capacity_kg, body_type_code, freight_matching_enabled, reviewed_by, reviewed_at)
     VALUES ($1, 'truck_10w', $2, $3, $4, $5, $6, $7, 25000, 'flatbed', false, $8, $9)
     RETURNING id`,
    [
      DRIVER,
      overrides['status'] ?? 'approved',
      plate,
      plate.toUpperCase(),
      overrides['plateType'] ?? 'public',
      overrides['background'] ?? 'yellow',
      overrides['documentsVerified'] ?? true,
      OPS,
      new Date().toISOString(),
    ],
  );
  return rows[0]!.id;
}

before(async () => {
  db = await createDatabase();
  await applySqlFixture(db, 'auth-stub.sql');
  await db.exec(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
     END $$;`,
  );
  await applyMigrations(db, { through: M40 });

  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES
      ('${DRIVER}', 'driver40@example.test'),
      ('${OPS}', 'ops40@example.test');
    INSERT INTO public.users (id, phone, role, role_status) VALUES
      ('${DRIVER}', '09120004001', 'driver', 'active'),
      ('${OPS}',    '09120004002', 'ops_admin', 'active');
  `);
});

after(async () => {
  await db.close();
});

test('1: #40 comes after #13, is the newest, and applies twice unchanged', async () => {
  const names = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(names.includes(M40), 'migration #40 is missing');
  assert.equal(names.at(-1), M40, '#40 must be the newest migration');
  assert.ok(names.indexOf(M40) > names.indexOf(M13));

  const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, M13))).digest('hex');
  assert.equal(actual, M13_HASH, '#13 is hash-frozen and must not change');

  await db.exec(readFileSync(join(MIGRATIONS_DIR, M40), 'utf8'));
});

test('2: an eligible vehicle answers NULL, the way the API reads "may match"', async () => {
  const id = await insertVehicle();
  assert.equal(await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('${id}'::uuid)`), null);
});

test('3: an ineligible vehicle still answers its plate reason', async () => {
  const taxi = await insertVehicle({ plate: '12ت45678' });
  assert.equal(
    await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('${taxi}'::uuid)`),
    'plate_missing_commercial_letter',
  );

  const unapproved = await insertVehicle({ status: 'under_review' });
  assert.equal(
    await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('${unapproved}'::uuid)`),
    'vehicle_status_not_approved',
  );

  const unverified = await insertVehicle({ documentsVerified: false });
  assert.equal(
    await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('${unverified}'::uuid)`),
    'vehicle_documents_not_verified',
  );

  const privatePlate = await insertVehicle({ plateType: 'private' });
  assert.equal(
    await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('${privatePlate}'::uuid)`),
    'plate_not_public_commercial',
  );
});

test('4: an unknown vehicle id still answers vehicle_not_found (suite 13 C5 stays true)', async () => {
  assert.equal(
    await scalar(`SELECT public.tld_vehicle_freight_ineligibility_reason('00000000-0000-0000-0000-000000000000'::uuid)`),
    'vehicle_not_found',
  );
});

test('5: the function stays definer-owned with pinned search_path and the same grants', async () => {
  const rows = await query<{ definer: boolean; path: string | null; auth: boolean; anon: boolean; pub: boolean }>(
    `SELECT p.prosecdef AS definer,
            array_to_string(p.proconfig, ',') AS path,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
            has_function_privilege('public', p.oid, 'EXECUTE') AS pub
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'tld_vehicle_freight_ineligibility_reason'`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.definer, true);
  assert.match(rows[0]!.path ?? '', /search_path=public/u);
  assert.equal(rows[0]!.auth, true);
  assert.equal(rows[0]!.anon, false);
  assert.equal(rows[0]!.pub, false);
});
