-- Migration #40: tld_vehicle_freight_ineligibility_reason returned
-- 'vehicle_not_found' for an eligible vehicle.
--
-- Migration #13 defined the row helper as
--
--   SELECT coalesce((SELECT tld_freight_plate_ineligibility(...) FROM vehicles
--                    WHERE id = p_vehicle_id), 'vehicle_not_found');
--
-- tld_freight_plate_ineligibility returns NULL when the vehicle IS eligible,
-- and the scalar subquery also returns NULL when no row matches. coalesce
-- collapsed both NULLs into 'vehicle_not_found', so the API's
-- GET /api/loads/matching refused every approved vehicle with 422
-- VEHICLE_NOT_ELIGIBLE and no driver could ever see a matching load. The
-- suite 13 case C5 only pinned the unknown-id answer and missed the eligible
-- NULL. Found while running the phase 13 E2E suite against the real database.
--
-- Scope:
--   40A. Redefine the helper: keep the plate/status rule's answer when a row
--        exists (NULL means eligible), and say 'vehicle_not_found' only when
--        the row is absent. No other function, grant, policy or table is
--        touched; #13 stays hash-frozen and the other #13 functions are not
--        redefined.

CREATE OR REPLACE FUNCTION public.tld_vehicle_freight_ineligibility_reason(p_vehicle_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT CASE
    WHEN v.id IS NULL THEN 'vehicle_not_found'
    ELSE public.tld_freight_plate_ineligibility(
           v.vehicle_status,
           v.vehicle_documents_verified,
           v.plate_type,
           v.plate_background_color,
           v.plate_normalized)
  END
    FROM public.vehicles v
   WHERE v.id = p_vehicle_id
  UNION ALL
  SELECT 'vehicle_not_found'
   WHERE NOT EXISTS (SELECT 1 FROM public.vehicles v2 WHERE v2.id = p_vehicle_id);
$function$;

COMMENT ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) IS
  'NULL when the vehicle may take part in freight matching, otherwise the reason. The row-level entry point for the same rule the activation trigger applies to NEW. Migration #40 fixed the coalesce that turned the eligible NULL into vehicle_not_found.';

REVOKE EXECUTE ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) TO authenticated;
