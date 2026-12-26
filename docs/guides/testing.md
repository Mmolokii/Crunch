# Testing

**Owner:** Mmoloki Kgololosego · **Last reviewed:** 26 December 2026

What each kind of test proves, how to run it, where a new test goes, and what to do when one fails. If you haven't run the app yet, do [local setup](local-setup.md) first.

## At a glance

| Kind                                  | Where it lives                                   | Command                                | Needs                 | CI job                |
| ------------------------------------- | ------------------------------------------------ | -------------------------------------- | --------------------- | --------------------- |
| [Unit](#unit-tests)                   | `src/**/*.test.ts`                               | `bun run test`                         | `bun install`         | `check` (required)    |
| [Security matrix](#security-matrix)   | `scripts/adversarial-test-matrix.ts`             | `bun run test:security`                | Local stack           | `security` (required) |
| [Grants snapshot](#grants-snapshot)   | `supabase/grants.txt`, `scripts/check-grants.ts` | `bun run db:grants`                    | Local stack           | `security` (required) |
| [Schema checks](#schema-checks)       | `supabase/migrations/`, the generated `types.ts` | `bun run db:reset`, `bun run db:types` | Local stack           | `schema` (required)   |
| [Smoke tests](#smoke-tests)           | `e2e/*.spec.ts`                                  | `bun run test:e2e`                     | Local stack, Chromium | `e2e` (required)      |
| [Accessibility](#accessibility-tests) | `e2e/accessibility.spec.ts`                      | `bun run test:e2e`                     | Local stack, Chromium | `e2e` (required)      |

"Local stack" means Docker is running and you have run these two commands:

```sh
bun run db:start   # local Supabase from the migrations, plus the seed
bun run db:env     # writes .env.local, which the tests read
```

`db:start` keeps your data between runs. After you add or change a migration, or pull one, run `bun run db:reset` so the tests see it.

The jobs are defined in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) and run on every pull request and every push to `main`. A pull request can't merge until all four required jobs pass. The `check` job also runs the linter, the production build and the type checker.

The fifth job, `audit`, fails on a high or critical advisory in any dependency. It isn't required, because a new advisory shouldn't block unrelated work, but the [go-live checklist](../go-live-checklist.md) needs it green.

## Unit tests

Unit tests run with Bun's test runner and sit next to the code they test: `src/lib/ics-parser.ts` has `src/lib/ics-parser.test.ts`. They cover logic with no I/O, such as parsing, scoring, validation and sync planning.

```sh
bun run test                              # all of them, in well under a second
bun test src/lib/ics-parser.test.ts       # one file
bun run test -t "accepts a password"      # tests whose name matches
```

**They prove** that a function gives the right answer for the inputs you thought of.

**They don't prove** that the database, a server function or a page works. None of them touches Postgres or a browser.

### Add one

Import from `bun:test` and put the file beside the module. Bun only looks in `src`, so a test anywhere else won't run.

```ts
import { describe, expect, test } from "bun:test";

import { isAllowedFeedUrl } from "./ics-url";

describe("isAllowedFeedUrl", () => {
  test("refuses plain http", () => {
    expect(isAllowedFeedUrl("http://mystudies.iie.edu.za/d2l/le/calendar/feed/x")).toBe(false);
  });
});
```

If the logic is tangled up with a database call or a `fetch`, move it into its own module first. `src/lib/sync-plan.ts` is an example: it decides what the sync should change, and the sync itself does the writing. If a test sets an environment variable, put the old value back afterwards, as `src/lib/ics-url.test.ts` does.

## Security matrix

`scripts/adversarial-test-matrix.ts` attacks the database the way a malicious client would. It signs in as two students and sends requests straight through `supabase-js` with the public key, skipping the app's own server functions. It tries to read and change another student's rows, call functions it shouldn't, and write to tables that only the server may write.

```sh
bun run test:security
```

Each check prints `PASS` or `FAIL` with the evidence (an error message or a row count), and the script exits with an error if any check fails. This command passes `--local`, which signs in as the seed accounts and refuses any address that isn't your own machine.

**It proves** that the specific attacks it lists are refused, and that the matching allowed actions still work.

**It doesn't prove** that no other attack works. A new table or function has no coverage until someone writes a check for it. The header of the script lists what it knowingly leaves out.

Some checks run only with `--local`, because they need the seed lecturer or the service role. The script can also run against production with two student accounts, which is part of [applying a migration](migrations.md#5-run-the-security-matrix-against-production).

### Add a check

Add one whenever you change a policy, a grant or a `SECURITY DEFINER` function.

1. Use the next free number and put the issue key in the name, for example `CRU-72: student reads the audit log → refused`.
2. Pick the helper that matches how the request should be stopped:
   - `isDenied`: the role has no grant, so Postgres answers "permission denied".
   - `isEmpty`: the role has the grant, but Row Level Security hides the rows. A blocked read or update is not an error: it returns 0 rows. (A blocked insert is an error, so check `r.error` for those.)
   - `errorIs`: a function refused with its own message, such as `Event not found`.
3. Test the allowed case as well as the refused one. A function that refuses everybody passes every attack.
4. Clean up anything the check creates or changes. If it needs the seed lecturer or the service role, put it with the checks that only run when `local` is true.
5. See it fail once. Break the rule in your local database (for example, grant the privilege back with `psql`), run the matrix, and confirm your check reports `FAIL`. Then run `bun run db:reset`.

## Grants snapshot

`supabase/grants.txt` lists everything the two API roles, `anon` (signed out) and `authenticated` (signed in), may do in the `public` schema. `bun run db:grants` compares it with your local database. It also reports any table that has Row Level Security turned off.

**It proves** that no migration changed what those roles hold without the change showing up in review.

**It doesn't prove** that the policies are right: a policy that lets every student read every row leaves this file unchanged. It also doesn't list what the service role holds.

There is nothing to write here. When you mean to change a grant, update the snapshot as described in [the migrations guide](migrations.md#5-update-the-grants-snapshot).

## Schema checks

The `schema` job builds an empty database from `supabase/migrations/` alone and loads `supabase/seed.sql`. It then regenerates `src/integrations/supabase/types.ts` and fails if the result differs from the committed file.

To do the same locally:

```sh
bun run db:reset
bun run db:types
git diff src/integrations/supabase/types.ts   # should show only changes you expect
```

**It proves** that the migrations and the seed apply from scratch, in order, and that the TypeScript types match them.

**It doesn't prove** that production has the same schema. Migrations are applied there by hand, and the [schema fingerprint](migrations.md#4-check-that-production-matches-the-repo) checks that.

## Smoke tests

The specs in `e2e/` use Playwright to drive a production build in Chromium against the local stack.

| File                    | Covers                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke.spec.ts`         | Landing page and its Content Security Policy, fonts, sign-up refusal, student dashboard, signed-out redirect, lecturer heatmap, a new student's first sign-in |
| `password.spec.ts`      | Password reset and change, email confirmation, account deletion                                                                                               |
| `feed-link.spec.ts`     | The settings page never sends the saved calendar link back to the browser                                                                                     |
| `accessibility.spec.ts` | See [accessibility tests](#accessibility-tests)                                                                                                               |

```sh
bunx playwright install chromium            # once
bun run test:e2e                            # builds, then runs every spec
bun run test:e2e e2e/smoke.spec.ts          # builds, then runs one file
bun run test:e2e -g "a student signs in"    # builds, then runs tests by name
```

Stop `bun run dev` first. Both use port 8080, and outside CI Playwright uses whatever server is already there, so you would be testing the dev server instead of the production build.

**They prove** that the main flows work from the browser through to the database. Every test in `smoke.spec.ts` also fails if its page throws or logs a console error, which includes a script blocked by the Content Security Policy.

**They don't prove** that every page or edge case works. They run only in Chromium, with no real calendar feed and no real email.

### Add one

- If you change a flow that a spec covers, update the spec in the same pull request.
- Find elements the way a person would, by label, role or visible text. The existing specs do this.
- Use the seed accounts for reading. If the test changes a password, deletes an account or saves settings, create a throwaway account and remove it afterwards. `newAccount()` in `password.spec.ts` shows how.
- If you use the service role to set data up, check first that the address is `127.0.0.1`, as `password.spec.ts` and `feed-link.spec.ts` do.
- The console-error check comes from the custom `test` at the top of `smoke.spec.ts`. The other files import Playwright's plain `test` and don't have it.

## Accessibility tests

`e2e/accessibility.spec.ts` opens the public, student and lecturer pages at phone width (Pixel 7). It fails if axe finds a WCAG 2.2 A or AA violation, or if a page scrolls sideways. It runs as part of `bun run test:e2e`. To run it alone:

```sh
bun run test:e2e e2e/accessibility.spec.ts
```

**It proves** that the pages have none of the problems axe can detect automatically, such as low contrast or a field with no label.

**It doesn't prove** that a page is easy to use. axe can't judge whether the focus order makes sense or whether a label is helpful. Check a new screen by keyboard and on a real phone too.

### Add a page

Add its path to the list for the people who can see it: the public list, `student pages` or `lecturer pages`. To check a state that needs clicks to reach, such as a form showing errors, get the page into that state and call `check(page, "")`, as the `sign-in form errors` test does.

## Where does my test go?

Pick the first row that fits. A change can need more than one.

| You changed                                                           | Add or update                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Parsing, scoring, validation or any other logic with no I/O           | A unit test                                                                |
| Who may read or write something: a policy, grant or database function | A security matrix check, and the grants snapshot if a grant changed        |
| A table, column or function signature                                 | The generated types. The `schema` job does the rest                        |
| A page, or a flow through several pages                               | A smoke test for the main path                                             |
| A new page                                                            | Its path in `accessibility.spec.ts`                                        |
| A bug fix                                                             | A test that fails without the fix, in the cheapest place that can catch it |

Prefer the cheapest test that would catch the mistake. A unit test takes milliseconds and points at one function. A smoke test needs a build, a database and a browser. The exception is access control: a unit test can't show that Postgres refuses something, so it always needs a matrix check.

## When a test fails

### Locally

| What you see                                                            | Likely cause and fix                                                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `Couldn't query the local database`                                     | The stack isn't running. `bun run db:start`                                                                                  |
| `--local only runs against the local stack; SUPABASE_URL is …`          | `.env.local` is missing. `bun run db:env`                                                                                    |
| `Could not sign in student A`                                           | The stack is stopped, or the seed accounts changed. `bun run db:start`, then `bun run db:reset`                              |
| A matrix check or page can't find your new table or function            | Your database predates the migration. `bun run db:reset`                                                                     |
| `db:grants` prints lines starting `+` or `-`                            | `+` is in the database only and `-` is in the snapshot only. An unexpected `+` usually means a migration forgot its `REVOKE` |
| `db:grants` prints `rls-off <table>`                                    | The migration didn't turn on Row Level Security for that table                                                               |
| `typecheck` can't find the route tree                                   | It is generated by the build. `bun run build`, then `bun run typecheck`                                                      |
| Playwright can't find its browser                                       | `bunx playwright install chromium`                                                                                           |
| Only the Content Security Policy test fails, or your change isn't there | Something else is on port 8080, usually `bun run dev`. Stop it and run again                                                 |
| A smoke test reports `console: …` or `pageerror: …`                     | The page logged an error or threw. The text after the colon is the browser's own message                                     |
| An accessibility test lists something like `color-contrast (serious)`   | The axe rule and its impact, followed by up to five selectors for the elements to fix                                        |
| An accessibility test reports `sideways scroll`                         | It lists up to five elements that stick out past the right edge                                                              |

When a Playwright test fails, it saves a screenshot and a trace in `test-results/`. The trace lets you step through the test and see the page at each point:

```sh
bunx playwright show-trace test-results/<test-folder>/trace.zip
```

If you're stuck, start clean: `bun run db:stop`, `bun run db:start`, `bun run db:reset`, `bun run db:env`.

### In CI

1. Open the failed job from the pull request and read the first error, not the last.
2. Run the same command locally. The workflow file shows the command behind each step.
3. For `e2e`, download the `playwright-report` artifact from the run's summary page. It holds the report, screenshots and traces, and is kept for 7 days.
4. If it passes for you and fails in CI, look for something your machine has and CI doesn't: uncommitted files, or data left in your local database. `bun run db:reset` gives you CI's starting point.
5. `schema`, `security` and `e2e` start Supabase from scratch and retry once if it doesn't come up. If the job still failed while starting the database, before any test ran, re-run it.

CI retries each failed Playwright test once, so a test can fail and the job still pass. The log marks that test as flaky. Treat it as a bug in the test or the page, and don't add a fixed wait to hide it.

`scripts/` isn't covered by `bun run typecheck`. If you edit the matrix or another script, run it.

## Next

- [Migrations](migrations.md): from an empty file to production
- [Data model](../architecture/data-model.md): the access rules the security matrix tests
- [CONTRIBUTING.md](../../CONTRIBUTING.md): how a change gets from a branch to production
