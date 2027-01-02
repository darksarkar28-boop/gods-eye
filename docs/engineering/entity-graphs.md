# OSINT entity graphs

Set GODS_EYE_GRAPH_SIGNING_KEY on the server to an Ed25519 PKCS8 PEM from secret storage. Reuse it across workers and restarts. Graph requests return 503 without a key. Use /api/v2/gods_eye/r32-f05 with a title and a nonempty entities array containing unique id, name and type fields.

Supply metadata.sanctions with a positive integer version and entries containing
id, name and an HTTPS evidence url. Use Refresh to apply a newer version.
Only matching identifiers and names are marked. Similar names require review.
