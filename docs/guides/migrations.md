# Migrations

**Owner:** Mmoloki Kgololosego · **Last reviewed:** 26 December 2026

How to change the database, from an empty file to production. The short version of the rules is in [AGENTS.md](../../AGENTS.md#database-changes). This guide explains them and gives the steps.

You can do everything up to the pull request on your own machine, with no production access. Only a maintainer can do the last part, [applying it to production](#apply-it-to-production).

You need the local stack from [local setup](local-setup.md): Docker running, then `bun run db:start`.

## How it works here

- `supabase/migrations/` is the source of truth for the schema. Files run in name order, starting with `00000000000000_baseline.sql`.
- Merging a pull request deploys the app straight away, but **doesn't touch the production database**. A maintainer applies each migration by hand.
- `supabase/migrations-archive/` is history. Nothing runs it.

## Write the migration

### 1. Create the file

One migration per change, named `YYYYMMDDHHMMSS_cru_<n>_<slug>.sql`:

```text
supabase/migrations/20261103090000_cru_72_lecturer_audit_log.sql
                    └── version ──┘└──────── name ─────────┘
```

The version must be later than every file already there. Check again before you merge, in case someone else's migration landed first.

Start the file with a comment that says what changes and why. A reviewer, and whoever reads it in a year, won't have your context.

### 2. Follow the rules

**Additive only.** Add tables, columns, indexes and functions. Don't drop columns, and don't change existing unique constraints. The old version of the app keeps running until the new one is deployed, and it is what you roll back to, so both versions must work with the new schema. Be careful when you replace a function or tighten a grant: the file is still additive, but it can break the version that is running. Give a new column a default or let it be null.

**Never edit a migration that has been applied to production.** Production won't run it again, so the repo and production would no longer match. Write a new one.

**Access rules go in the same file as the thing they protect.** Otherwise there is a gap where the table exists and its protection doesn't.

**`REVOKE` first, then grant only what's needed.** Supabase's default privileges give `anon` and `authenticated` everything on each new table, and `EXECUTE` on each new function. A migration that says nothing about grants opens the object to both roles. Revoke everything, then grant the few privileges you need:

```sql
REVOKE ALL ON public.my_table FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.my_table TO authenticated;
```

**Turn on Row Level Security yourself.** Every table needs `ENABLE ROW LEVEL SECURITY`. Don't rely on `rls_auto_enable`: the migrations create that function but not the event trigger that calls it, so a local or CI database doesn't have it.

**Row Level Security doesn't replace grants.** It doesn't govern `TRUNCATE`, for example, which is another reason to revoke first.

**Privileged writes go in a `SECURITY DEFINER` function.** It runs with its owner's rights, which skips Row Level Security, so it must do its own checks:

- Set a fixed `search_path`. The strictest is `SET search_path TO ''`, with every schema name written out.
- If students or lecturers can call it, take the user from `auth.uid()`, never from an argument, and refuse when it is null.
- Check that the caller owns the row inside the function body.
- Write `RAISE EXCEPTION` messages for users. The app shows them on screen, and replaces every other database error with a generic message.

If you use `CREATE OR REPLACE FUNCTION` with the same arguments, the existing grants stay. If you change the argument types, Postgres creates a second function with the default grants, so it needs its own `REVOKE`.

### Example

A table students can read, and a function that is the only way to write to it. This example isn't part of Crunch.

```sql
-- CRU-999: students can keep a private note on each of their own events.
--
-- Reads go through RLS. Writes go only through save_event_note, which checks
-- that the event is in one of the caller's own courses.

CREATE TABLE public.event_notes (
  event_id uuid PRIMARY KEY REFERENCES public.events (id) ON DELETE CASCADE,
  note text NOT NULL CHECK (char_length(note) BETWEEN 1 AND 500),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.event_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.event_notes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.event_notes TO authenticated;
GRANT ALL ON public.event_notes TO service_role;

CREATE POLICY "Users can read notes on their own events" ON public.event_notes
  FOR SELECT TO authenticated
  USING (event_id IN (
    SELECT e.id
    FROM public.events e
    JOIN public.courses c ON c.id = e.course_id
    WHERE c.user_id = auth.uid()
  ));

CREATE OR REPLACE FUNCTION public.save_event_note(_event_id uuid, _note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF _note IS NULL OR char_length(_note) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'A note must be 1 to 500 characters';
  END IF;

  -- The ownership check. Same message whether the event is missing or
  -- someone else's, so the caller can't tell which.
  IF NOT EXISTS (
    SELECT 1
    FROM public.events e
    JOIN public.courses c ON c.id = e.course_id
    WHERE e.id = _event_id AND c.user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Event not found';
  END IF;

  INSERT INTO public.event_notes (event_id, note)
  VALUES (_event_id, _note)
  ON CONFLICT (event_id) DO UPDATE SET note = excluded.note, updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.save_event_note(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_event_note(uuid, text) TO authenticated;
```

For real ones, read `20261030180000_cru_27_sync_runs.sql` (a table only the server uses), `20261102090000_cru_66_claim_calendar_sync.sql` (a new column and a server-only function) and `20261103090000_cru_72_lecturer_audit_log.sql` (a table written only by functions).

### 3. Test it locally

```sh
bun run db:reset        # rebuilds the database from every migration, then the seed
bun run db:env          # only if you haven't got a .env.local yet
bun run test:security   # the attacks still fail
```

`db:reset` wipes your local data. `bun run db:start` alone won't pick up a new migration if your database already exists.

If the reset fails, the `schema` CI job will fail too. Fix the file and reset again. You can edit it as often as you like until it has been applied to production.

If you changed a policy, a grant or a function, [add a check to the security matrix](testing.md#add-a-check) in the same pull request.

### 4. Regenerate the types

```sh
bun run db:types
```

This rewrites `src/integrations/supabase/types.ts` from your local database. Commit the result, and never edit the file by hand. The `schema` CI job fails if it doesn't match the migrations.

### 5. Update the grants snapshot

```sh
bun run db:grants            # compare
bun run db:grants --update   # rewrite supabase/grants.txt
```

Run the comparison first and read it. Lines starting `+` are new in the database, and each one should be a grant you meant to make. For the example above you would see exactly these two:

```text
+ function save_event_note(uuid,text) authenticated EXECUTE
+ table event_notes authenticated SELECT
```

If `anon` appears, or `authenticated` has more than you granted, fix the `REVOKE` in your migration instead of updating the snapshot. A table that only the server uses adds no lines at all.

Once the list is right, run `--update` and commit `supabase/grants.txt`, so that reviewers see the grant change as a diff. The `security` CI job fails on any difference.

### 6. Open the pull request

It should contain the migration, `types.ts`, `grants.txt` if it changed, the matrix check, and an updated [data model](../architecture/data-model.md). Under **After merging** in the template, write exactly what has to be done by hand:

- the file to apply;
- whether any app code in this pull request needs it (see the next section);
- any dashboard setting that goes with it, such as turning on an Auth hook.

## Apply it to production

For maintainers. Whoever merges the pull request applies the migration, in this order.

**When to apply it.** Usually straight after merging. But merging deploys the app at once, so if the new code needs the new table, column or function, it will fail until the migration is in. In that case apply the migration first, once the pull request is approved and green, and then merge. Check that the version already running still works with it, and don't change the file after applying it. CRU-66's migration was applied before its pull request merged.

### 1. Take a backup

Run `scripts/backup-db.sh` and wait for it to say the dump was `verified readable`. The [runbook](../runbook.md#database-restore) has the command, what it needs, and how to restore. Don't continue without a backup.

### 2. Apply it and record it, in one transaction

Production keeps a list of applied migrations in `supabase_migrations.schema_migrations`. The Supabase tools fill it in for a local database, but the SQL editor doesn't, so you add the row yourself. Putting both in one transaction means production can't end up with a change that isn't recorded, or a record of a change that didn't happen.

First check which migrations are already there. Anything older that is missing has to be applied first:

```sql
select version, name from supabase_migrations.schema_migrations order by version desc limit 10;
```

Copy the file from an up-to-date checkout. On macOS:

```sh
LC_ALL=en_US.UTF-8 pbcopy < supabase/migrations/<file>.sql
```

The `LC_ALL` part matters. In a shell without a UTF-8 locale, `pbcopy` turns `—` into `‚Äî`, which silently changes a function's body.

In the Supabase SQL editor, check that you're in the **Crunch** project, then run all of this together:

```sql
BEGIN;

-- paste the whole migration file here

INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
VALUES ('20261103090000', 'cru_72_lecturer_audit_log', '{}');

COMMIT;
```

`version` is the 14 digits at the start of the file name. `name` is the rest, without the underscore after the digits and without `.sql`. `statements` stays empty (`'{}'`), because the file in the repo is the record of what ran.

### 3. Do any manual step

If the pull request lists a dashboard setting, change it now. A migration can create an Auth hook's function, for example, but someone has to turn the hook on in the dashboard.

### 4. Check that production matches the repo

Two read-only queries compare production with your local database. They return hashes and grant names, never student data. Run `bun run db:reset` on the branch you applied (or on `main`, if you've merged) first, so that your local database is what production should look like.

**The schema fingerprint** covers columns, constraints, indexes, Row Level Security, policies, functions, triggers and table grants.

```sh
bun run db:fingerprint --sql                   # prints the query
```

Run that query in the production SQL editor and download the result as CSV. Then:

```sh
bun run db:fingerprint --compare <file>.csv
```

You want `Production matches the migrations`. Otherwise it names each object that differs:

| Line                     | Meaning                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `only in the migrations` | It isn't in production. A migration wasn't applied, or only part of it was pasted                                                        |
| `different`              | It exists in both with a different definition. For a function, suspect the copy and paste (see the `pbcopy` note above)                  |
| `only in production`     | Someone changed production directly, or your local database is out of date. Run `bun run db:reset` on the right branch and compare again |

**The grants query** covers one thing the fingerprint doesn't: who may `EXECUTE` each function. Copy the SQL inside `QUERY` in `scripts/check-grants.ts`, run it in the SQL editor, and compare the lines with `supabase/grants.txt`. They should be the same.

### 5. Run the security matrix against production

Do this whenever the migration touched a policy, a grant or a function:

```sh
bun --env-file=.env.test scripts/adversarial-test-matrix.ts --signup-probe
```

It needs a `.env.test` with two student accounts, one of which has a synced course with at least one event. The script's header lists the variables and the side effects: it logs hours on one event and then restores them, and `--signup-probe` tries to create an account that the Auth hook should refuse. All checks should pass. The lecturer and service-role checks run only locally, so they won't appear here.

### 6. Write it down

Comment on the Linear issue: when you applied it, the name of the backup file, and the results of steps 4 and 5.

## If it goes wrong

**The SQL editor shows an error.** The transaction never reached `COMMIT`, so nothing was kept. Run `ROLLBACK;` in case it is still open, and check that the version isn't in `schema_migrations`. Don't patch production by hand to get past the error. Find out why production differs from your local database, fix the file in a pull request, and start again.

**It applied, but it's wrong.** Write a new migration that corrects it and take it through the same steps. Don't undo it by hand, and don't edit the applied file.

**The app broke.** Roll the deploy back first ([runbook](../runbook.md#take-the-app-offline)). The previous version of the app should still work with the new schema, which is the reason for the additive rule. If it doesn't, or if you can't tell what broke, follow the runbook.

**It exposed data, or let someone do something they shouldn't.** Treat it as an incident and follow the [runbook](../runbook.md) from the top. Containing it comes before a tidy fix. If you revoke a grant directly in production to contain it, put the same `REVOKE` in a migration too, or the repo and production will disagree.

**It damaged or deleted data.** Stop, and follow [database restore](../runbook.md#database-restore) in the runbook. Never restore a dump straight onto production.

**It was applied but not recorded.** Confirm with the fingerprint that the whole migration is there, then run only the `INSERT` from step 2.

## Next

- [Testing](testing.md): what each check proves and how to debug it
- [Data model](../architecture/data-model.md): every table, access rule and function
- [Architecture decisions](../adr/README.md): write one if the change is hard to reverse
