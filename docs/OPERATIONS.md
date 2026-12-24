# Running the service

One process on one machine, with everything it stores in `DATA_DIR`. A second copy may run on the same
machine and folder for a moment, while a deploy replaces the first. More copies, or copies on different
machines, are not supported: SQLite needs a local disk.

## Database updates

The database is updated when the service starts. If two copies start together, one does it and the
other waits.

The service refuses to start on a database from newer code. So after an update that changed the
database, going back to the old code means restoring a backup from before it. Fixing the problem in a new
version is usually better.

A copy that is still running keeps working while a newer one updates the database, as long as
migrations only add things. `MIGRATIONS` in `src/service/store.ts` has the rules.
