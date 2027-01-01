# Daily UG Tracker digest

Run this worker on a trusted Linux scheduler host with Python 3.9+ and its time-zone data, PostgreSQL 17 client access, and an approved sendmail-compatible relay. The project checkout has no existing relay configuration. The digest adds no app endpoint.

1. Verify Russell's exact mailbox address and that Max can read it through the authorized email connector. Verify the relay sender and restrict envelope delivery for this worker to that mailbox. Configure these values as UG_DIGEST_RECIPIENT and UG_DIGEST_SENDER in a private service environment.
2. Back up and test on staging. Run install.sql as the database owner in ugtracker. Provision a dedicated login with membership in ug_digest_reader and require the normal database authentication and transport controls. Grant no app roles or direct table privileges. Restrict the login's network origin and verify it cannot read public.tools, public.staff_accounts, or public.staff_sessions. Keep the database off public networks. Configure libpq via PGHOST, PGDATABASE, PGUSER and PGPASSFILE (mode 0600). For TCP use verified TLS. Never use an app PIN.
3. Run report.py --dry-run for a synthetic preview. Before enabling production, verify a synthetic digest through the approved relay and validate the view queries against staging.
4. Create a private persistent directory owned by the service account (mode 0700), set UG_DIGEST_STATE to its absolute path, and schedule report.py under that account daily at 17:00 Africa/Johannesburg (15:00 UTC). Set the scheduler time zone explicitly. The worker accepts runs until 18:00 SAST. Monitor job exit and relay logs. The durable date marker prevents a duplicate even if the relay times out. Check the relay before removing a marker for a confirmed failed delivery.
5. Configure Max to read the exact verified sender and dated subject UG Tracker daily report | YYYY-MM-DD after 17:00 SAST, allowing for delivery delay. A missing digest or unavailable data should be reported as such.

Activity counts use server-recorded timestamps from midnight up to 17:00, exclusive. Open and overdue allocations use the stated snapshot timestamp. The mileage source is the app's capped mileage log. Missing data or a per-vehicle mismatch against returns is flagged. Carry-in mileage is whole-trip distance and cannot be split at midnight. Cartrack GPS is outside this data source.

Rollback by disabling the scheduler and revoking membership in ug_digest_reader. Keep the delivery markers until reconciliation. Drop the three ug_digest views, then the schema and group role if they are no longer needed.

## Optional MCP delivery

The MCP service offers one tool, get_daily_operations_report. It uses the same database role and SAST reporting window, with current allocations measured at request time. It returns today's report from 17:00 onward. Mail and mail credentials are unnecessary for MCP.

Install requirements-mcp.txt in a dedicated Python 3.11+ environment and run mcp_server.py under a dedicated service account. Keep its loopback listener private. Terminate HTTPS at a trusted reverse proxy with the service at /mcp and route the SDK OAuth resource metadata paths to it. Preserve the loopback upstream Host header and verify DNS rebinding protection remains active. Set UG_MCP_RESOURCE to the exact external HTTPS /mcp URI and UG_MCP_ISSUER to the exact OAuth issuer. Register the client and grant only ugtracker.report.read. Configure the authorization server so only Russell's verified subject can receive this scope for this resource and client.

Set UG_MCP_INTROSPECTION_URL, UG_MCP_INTROSPECTION_CLIENT and UG_MCP_INTROSPECTION_SECRET for the OAuth provider's authenticated token introspection endpoint. It must supply active, iss, aud, client_id, sub, exp and scope. Set UG_MCP_ALLOWED_CLIENT and UG_MCP_ALLOWED_SUBJECT to the approved client ID and subject. Keep credentials in the scheduler or host secret store.

On staging, verify an approved token can invoke the tool. Verify anonymous, expired, revoked, wrong-scope, wrong-audience and wrong-subject requests fail. Run a scheduled test from Max after 17:00 SAST and confirm refresh works without interactive approval. Use synthetic data. Then configure the daily task to invoke the tool shortly after 17:00 SAST. Disable the proxy route and revoke the OAuth grant to roll back MCP access.
