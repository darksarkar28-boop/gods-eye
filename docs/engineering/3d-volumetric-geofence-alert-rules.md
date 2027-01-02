# R32-F03 workspace controls

Use the standalone server with the existing signing secret and private SQLite
file. Back up the database before deploying the matching browser and server
bundles. Migration 001 supplies the feature table. Deploy both together and
restart the process. Roll back both bundles together and retain the database.

Open Workspace controls, authenticate and select R32-F03. The domain API at
\`/api/v2/gods_eye/3d-volumetric-geofence-alert-rules\` also accepts the short alias \`r32-f03\`.
Generic controls remain under \`/control\`. Use the returned version for edits
and deletes. Retry an identical mutation with the same Idempotency-Key.
