# GNSS interference reports

Use the workspace configuration in control-plane.md. In Workspace controls
select R32-F42, add an area and pick it in the GNSS form. Provide an H3
index, ADS-B NIC and NACp scores and AIS displacement in kilometres. The
operator must supply observations or connect an authenticated R07 feed.
No provider credentials are bundled. Each feeder needs its own verified
actor. Multiple keys for one actor still produce one vote.

Use the full feature slug or /api/v2/gods_eye/r32-f42. GET supports limit
1–100 (default 50), offset 0–1000000 and status active or paused. POST
a title to create an area. PATCH and DELETE require version. All writes
require a unique Idempotency-Key of 12–128 alphanumeric, dash or underscore
characters. Reuse it only for identical retries. POST /samples accepts
cellId, h3Index, nicScore, nacpScore, aisJumpKm and optional ISO sampledAt
and sampleCount. Supply capture time when forwarding a feed. A missing
timestamp means a live report at receipt. Refresh GET /heatmap for GeoJSON.

Within each H3 cell only the newest observation per actor counts. At least
two high or critical votes and a strict majority are required. Uncertainty
is the fraction of dissenting actors. Expiry is the next time the voter set
changes. Older reports remain in history. The map shows indications rather
than proof of intentional interference. Use Refresh for a fresh snapshot.

Back up SQLite before deployment. Migration 018 adds feeder identity and a
time index to migration 009. Unattributed historical samples cannot vote.
Rollback by restoring the old application with the extra nullable column
intact. Restore the pre-upgrade backup only if reversing the data migration.
