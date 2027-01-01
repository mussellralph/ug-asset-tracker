-- Run as the dedicated report login. Fails on excess or missing access.
DO $check$
BEGIN
  IF NOT has_schema_privilege(current_user, 'ug_digest', 'USAGE')
     OR has_schema_privilege(current_user, 'ug_digest', 'CREATE')
     OR has_schema_privilege(current_user, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Unexpected report login schema privileges';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES ('ug_digest.events'), ('ug_digest.assets'), ('ug_digest.mileage')) v(name)
    WHERE NOT has_table_privilege(current_user, name, 'SELECT')
       OR has_table_privilege(current_user, name, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  ) THEN
    RAISE EXCEPTION 'Unexpected report view privileges';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
      AND (
        has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
      )
  ) THEN
    RAISE EXCEPTION 'Report login can access public application objects directly';
  END IF;
END;
$check$;
