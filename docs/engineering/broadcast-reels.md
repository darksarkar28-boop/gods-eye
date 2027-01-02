# Broadcast reels

Apply SQLite migration 002. Run one renderer per database. Install Blender, FFmpeg and FFprobe on PATH. Set GODS_EYE_REEL_SCENE to an absolute path to a trusted local Blender scene and GODS_EYE_REEL_DIR to a private writable directory outside the web root. Unconfigured installations support saved camera plans and Python downloads. Rendering requires both paths.

In Workspace controls select R32-F07, choose resolution, codec and frame rate, then import an array of camera keyframes with increasing timeSec values and lat, lon, altitudeM, pitchDeg and headingDeg. Coordinates use local east, north and up in metres relative to the first keyframe. Save a plan, start the video and open Status for live progress. Refresh after a disconnect. Cancel stops the worker. Completed records offer a MOV file. The Python download sets up the camera and a PNG frame sequence for local use.

The worker renders one job at a time, accepts up to 32 queued or running jobs and has a 30-minute timeout per job. Interrupted renders requeue on restart. Optional GODS_EYE_REEL_UPLOAD specifies a fixed HTTPS base for PUT uploads. Set GODS_EYE_REEL_CALLBACK to the exact permitted HTTPS callback and GODS_EYE_WEBHOOK_SECRET to the signing secret. Supply that URL as webhookUrl on job creation to opt in. Verify the X-Gods-Eye-Signature header over the exact CloudEvent bytes with HMAC-SHA256. Deduplicate by Idempotency-Key. Retry transient responses only.

Back up the private directory and database together before upgrades. Stop the worker and roll back matching server and client versions together. Retain the database and rendered assets.
