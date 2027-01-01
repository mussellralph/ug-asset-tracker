BEGIN;
CREATE ROLE ug_digest_reader NOLOGIN;
CREATE SCHEMA ug_digest;
REVOKE ALL ON SCHEMA ug_digest FROM PUBLIC;
CREATE VIEW ug_digest.events AS
SELECT COALESCE(NULLIF(l.asset_id, ''), l.tool_id) AS id,
       COALESCE(NULLIF(l.asset_name, ''), l.tool_name) AS name,
       COALESCE(NULLIF(l.holder, ''), l.tech) AS holder,
       COALESCE(NULLIF(l.job_ref, ''), l.job) AS job,
       l.action, COALESCE(l.timestamp, l.created_at) AS at,
       (COALESCE(t.category = 'Fleet / Vehicle', false)
        OR COALESCE(l.asset_id, l.tool_id, '') ILIKE 'UG-VEH-%') AS vehicle
FROM public.activity_logs l
LEFT JOIN public.tools t ON t.id = COALESCE(NULLIF(l.asset_id, ''), l.tool_id)
WHERE l.action IN ('SIGN OUT', 'RETURN')
  AND COALESCE(l.asset_id, l.tool_id, '') NOT LIKE '\_\_UG\_%';
CREATE VIEW ug_digest.assets AS
SELECT id, name, COALESCE(NULLIF(current_holder, ''), holder) AS holder,
       job_ref AS job, status, condition, expected_return AS due,
       (COALESCE(category = 'Fleet / Vehicle', false) OR id ILIKE 'UG-VEH-%') AS vehicle
FROM public.tools
WHERE id NOT LIKE '\_\_UG\_%' AND
 (status IN ('Checked Out', 'In Repair', 'Damaged') OR condition = 'Damaged');
CREATE VIEW ug_digest.mileage AS
WITH source AS (
  SELECT updated_at, COALESCE(NULLIF(condition_notes, ''), notes) AS raw
  FROM public.tools WHERE id = '__UG_VEHICLE_LOGS__'
), parsed AS (
  SELECT updated_at, CASE WHEN pg_input_is_valid(raw, 'jsonb') THEN raw::jsonb END AS data
  FROM source
)
SELECT updated_at, CASE WHEN jsonb_typeof(data) = 'array' THEN COALESCE((
  SELECT jsonb_agg(jsonb_build_object(
    'vehicleId', item->'vehicleId', 'checkoutTime', item->'checkoutTime',
    'returnTime', item->'returnTime', 'distanceKm', item->'distanceKm'))
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(data) = 'array' THEN data END) AS entries(item)
), '[]'::jsonb)::text END AS payload
FROM parsed;
REVOKE ALL ON ALL TABLES IN SCHEMA ug_digest FROM PUBLIC;
GRANT USAGE ON SCHEMA ug_digest TO ug_digest_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA ug_digest TO ug_digest_reader;
COMMIT;

