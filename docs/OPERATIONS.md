# Running the service

One process on one machine, with everything it stores in `DATA_DIR`. A second copy may run on the same
machine and folder for a moment, while a deploy replaces the first. More copies, or copies on different
machines, are not supported: SQLite needs a local disk.

## Deploying, stopping and restarting

Start the new copy, wait until it answers, then send the old one SIGTERM. Stopping the old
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

## Database updates

The database is updated when the service starts. If two copies start together, one does it and the
other waits.

The service refuses to start on a database from newer code. So after an update that changed the
database, going back to the old code means restoring a backup from before it. Fixing the problem in a new
version is usually better.

A copy that is still running keeps working while a newer one updates the database, as long as
migrations only add things. `MIGRATIONS` in `src/service/store.ts` has the rules.
