# Signal layers

Apply database migration 002. Import a JSON object with a signals array. Each observation supplies id, layer, source, observedAt in Unix milliseconds, severity between 0 and 1 and h3Cell. Use powerDbm for rf_jamming, elevationDeg for satellite_pass or windKt for storm. Read the scoped ranked snapshot at /api/v2/gods_eye/r32-f06/{id}/stream.
