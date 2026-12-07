-- R3 support for the staff resolution RPC. Apply after resolve_tapflow_incident.sql
-- and resolve_tapflow_incident_r2.sql; keep both earlier files for history.
-- The function below is the resolver exported from the live project (the R2
-- definition) with R3_CONTINUOUS_WATER_USAGE added to the allowed alert codes.
-- Signature, SECURITY DEFINER, pinned search_path, the staff check, the row lock
-- and the resolved_at / resolved_by / resolution_remark audit fields are unchanged.
-- CREATE OR REPLACE keeps the existing owner and EXECUTE grants (authenticated only).
-- Review in the SQL Editor before applying. This does not touch detectors, RLS,
-- alert rows, or the staff allowlist.
begin;

CREATE OR REPLACE FUNCTION public.resolve_tapflow_incident(p_incident_id text, p_remark text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare
  incident public.tapflow_r1_alerts%rowtype;
  actor uuid := auth.uid();
  remark text := nullif(btrim(p_remark), '');
begin
  -- Verify the signed-in account against the enabled staff list.
  if actor is null or not public.tapflow_can_resolve_r1() then
    raise exception 'Staff access required'
      using errcode = '42501';
  end if;

  if p_incident_id is null
     or p_incident_id !~ '^[1-9][0-9]*$'
     or length(p_incident_id) > 19
     or (
       length(p_incident_id) = 19
       and p_incident_id > '9223372036854775807'
     ) then
    raise exception 'Invalid incident ID'
      using errcode = '22023';
  end if;

  if length(remark) > 2000 then
    raise exception 'Resolution remark must be 2000 characters or fewer'
      using errcode = '22023';
  end if;

  -- Find the selected R1, R2, or R3 incident and lock it for resolution.
  select *
  into incident
  from public.tapflow_r1_alerts
  where id = p_incident_id::bigint
    and code in (
      'R1_MISSING_FLOW_SIGNAL',
      'R2_UNAUTHORIZED_WATER_FLOW',
      'R3_CONTINUOUS_WATER_USAGE'
    )
  for update;

  if not found then
    raise exception 'Incident not found'
      using errcode = 'P0002';
  end if;

  if incident.status = 'ACTIVE' then
    update public.tapflow_r1_alerts
    set
      status = 'RESOLVED',
      resolved_at = clock_timestamp(),
      resolved_by = actor,
      resolution_remark = remark
    where id = incident.id
    returning * into incident;

  elsif incident.status <> 'RESOLVED' then
    raise exception 'Unsupported incident status'
      using errcode = '22023';
  end if;

  -- Repeated calls return the original resolution details.
  return jsonb_build_object(
    'id', incident.id::text,
    'detected_at', incident.detected_at,
    'room_id', incident.room_id,
    'code', incident.code,
    'status', incident.status,
    'evidence', incident.evidence,
    'resolved_at', incident.resolved_at,
    'last_detected_at', to_jsonb(incident) -> 'last_detected_at',
    'resolved_by', incident.resolved_by,
    'resolution_remark', incident.resolution_remark
  );
end;
$function$;

notify pgrst, 'reload schema';
commit;
