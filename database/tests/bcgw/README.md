# BCGW verification

`npm run test:bcgw` (from `database/`) applies the BCGW migration to a minimal schema in a disposable
database, checks reader access and view behaviour, then rolls back and replays the migration.

Requires Docker and the local PostGIS container (`BCGW_TEST_CONTAINER`, default `biohub-db-all-container`).

| File | Purpose |
| --- | --- |
| `schema.sql` | Minimal tables required by the views |
| `fixtures.sql` | Typed-property, taxonomy and closure fixtures |
| `assertions.sql` | Security, taxonomy, relationships, geometry, timestamps, cutoffs and property metadata |
| `verify.cjs` | Runs the migration, assertions, rollback and replay |
