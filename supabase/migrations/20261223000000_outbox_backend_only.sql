-- Migration #39: outbox functions are backend-only.
--
-- The four outbox RPCs (enqueue, claim, mark_sent, mark_failed) were granted
-- to `authenticated` in Migration #30 so the worker could use them. But the
-- worker runs on the service-role client, which never needs a grant from a
-- client role. Granting them to `authenticated` lets any signed-in user claim
-- the queue, move another user's rows to processing, mark them sent, or enqueue
-- arbitrary notifications addressed to any user. This Migration revokes those
-- grants: the outbox stays reachable only by the service role (and the SECURITY
-- DEFINER functions keep their role gates).
--
-- Scope:
--   39A. REVOKE EXECUTE ON the four outbox functions FROM authenticated and
--       FROM anon (Supabase's default privileges on public functions grant
--       EXECUTE to both client roles).
--   39B. GRANT EXECUTE ON the four outbox functions TO service_role when that
--       role exists, so the worker keeps working on a plain PostgreSQL host
--       that has no Supabase default privileges.
--   39C. The enqueue function may still be called by backend triggers (Migration
--       #35's load dispatch) with the service role; nothing else changes.

DO $guard$
BEGIN
  IF to_regprocedure('public.tld_outbox_enqueue(text, uuid, jsonb, text)') IS NULL THEN
    RAISE EXCEPTION 'Migration #39 requires Migration #30 (tld_outbox_enqueue)';
  END IF;
  IF to_regprocedure('public.tld_load_dispatch(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration #39 requires Migration #35 (tld_load_dispatch)';
  END IF;
END;
$guard$;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_claim(integer) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_sent(uuid) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_load_dispatch(uuid) FROM anon';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_claim(integer) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_sent(uuid) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_load_dispatch(uuid) FROM authenticated';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_outbox_claim(integer) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_outbox_mark_sent(uuid) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_load_dispatch(uuid) TO service_role';
  END IF;
END;
$grants$;

COMMENT ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) IS
  'SECURITY DEFINER enqueue; a duplicate idempotency key enqueues nothing and returns NULL; backend-only since Migration #39';
COMMENT ON FUNCTION public.tld_outbox_claim(integer) IS
  'claims up to p_limit pending rows for the current worker; backend-only since Migration #39';
COMMENT ON FUNCTION public.tld_outbox_mark_sent(uuid) IS
  'moves a processing row to sent; backend-only since Migration #39';
COMMENT ON FUNCTION public.tld_outbox_mark_failed(uuid, text) IS
  'returns a processing row to pending with backoff; backend-only since Migration #39';
