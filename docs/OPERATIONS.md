# Running the service

One process on one machine, with everything it stores in `DATA_DIR`. A second copy may run on the same
machine and folder for a moment, while a deploy replaces the first. More copies, or copies on different
machines, are not supported: SQLite needs a local disk.

## Deploying, stopping and restarting

Start the new copy, wait until its `/health` answers 200, then send the old one SIGTERM. Stopping the old
one first works too, with the site gone for a few seconds. Links to files are signed, so both copies need the
same `LINK_SECRET`.

- **SIGTERM** stops the current render and puts it back in the queue, which doesn't count as an attempt.
  The site answers until that is done. Then open requests get 3 seconds, so a long upload or download is cut
  off. It all takes at most 15 seconds, and usually one. Give it 20 before killing it.
- **If the process is killed**, its render is started over by whichever copy runs next. Each running render
  belongs to one process, which renews a lease on it. A minute after the last renewal it is up for grabs. After
  the second time, the render fails and the credits go back.
- **Containers** of a killed process are removed when its render is taken over. They also have a time limit of
  their own.

A render always starts from the beginning. What was done before a restart is lost, but it isn't charged
twice. During a deploy two videos can be rendering at once, one per copy.

## Health

`GET /health` answers 200 or 503, and says which commit is running:

```json
{
  "ok": true,
  "commit": "4f6a7e5…",
  "checks": { "worker": true, "database": true },
  "waitingSeconds": 0
}
```

- `worker` turns false when nothing has worked for two minutes: the worker is stuck, Docker or the
  renderer image is missing, or the database can't be written to. Each step of a render is
  allowed its own time limit on top, so a long video is not a failure. The log has the reason.
- `waitingSeconds` is how long the oldest video has been in the queue. It never makes the check fail, since a
  restart doesn't help. Set an alert on it.
- `commit` comes from the `COMMIT` setting, or from git when running from a checkout.

Restart the service when `/health` fails or doesn't answer for a few minutes. The process also exits if it can't
start, so something has to start it again.

Not covered: `/health` says nothing about free disk space or payments. A render that hangs is only noticed at
its time limit, which is hours for long 4K videos.

## Database updates

The database is updated when the service starts. If two copies start together, one does it and the
other waits.

The service refuses to start on a database from newer code. So after an update that changed the
database, going back to the old code means restoring a backup from before it. Fixing the problem in a new
version is usually better.

A copy that is still running keeps working while a newer one updates the database, as long as
migrations only add things. `MIGRATIONS` in `src/service/store.ts` has the rules.
