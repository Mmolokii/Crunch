# Contributing to Crunch

Thanks for helping. This covers how to get set up and how a change gets to production. The code conventions and the security model are in [AGENTS.md](AGENTS.md); read that before your first PR.

## Setup

Follow [docs/guides/local-setup.md](docs/guides/local-setup.md): Bun, Node 22, Docker, then `bun run db:start`, `bun run db:env` and `bun run dev`. You work against a local database with fictional seed data, so you don't need production access or any secrets. Production secrets are never committed or shared in chat.

## Making a change

1. **Pick or file a Linear issue** in the CRU team. Every change should trace back to one.
2. **Branch off `main`** as `<type>/<issue-key>-<slug>`, for example `fix/cru-23-lock-down-calendar-feed-urls`. Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`.
3. **Commit** with the same prefix: `fix(cru-23): validate calendar feed URLs at fetch time`. Keep each commit to one area.
4. **Check locally** before pushing:
   ```sh
   bun run lint
   bun run test
   bun run build
   bun run typecheck   # after build: it needs the generated route tree
   ```
5. **Open a PR** and fill in the template, including how you tested it and anything that must be done by hand after merging.

## Review and merge

- `main` is protected: it needs a pull request, one approving review, and four passing CI jobs: `check`, `schema`, `security` and `e2e`. The branch must be up to date with `main` and every review conversation resolved. Merges are squash-only, and force-pushes are blocked. The `audit` job isn't required; the [testing guide](docs/guides/testing.md#at-a-glance) explains why.
- CODEOWNERS requests a review automatically. Database migrations, auth and anything touching the service-role client get the closest look.
- Merging deploys to production on Vercel. Database migrations are **not** applied automatically: whoever merges applies them to production and records them, following the [migrations guide](docs/guides/migrations.md#apply-it-to-production).

## Database changes

Follow the [migrations guide](docs/guides/migrations.md). In short:

- One additive migration per change in `supabase/migrations/`, with its RLS policies and `REVOKE`/`GRANT` in the same file.
- Test it with `bun run db:reset`, then run `bun run db:types` and `bun run db:grants` and commit what changed.
- A maintainer applies it to production by hand, after a backup.

## Tests

The [testing guide](docs/guides/testing.md) covers what each kind proves, [where a new test goes](docs/guides/testing.md#where-does-my-test-go) and what to do when one fails.

- `bun run test`: unit tests. No setup needed.
- `bun run test:security`: attacks the database's access rules. Add a check when you change a policy, grant or `SECURITY DEFINER` function.
- `bun run test:e2e`: smoke and accessibility tests in a browser. Update them when you change a flow they cover, and add new pages to the accessibility list.

The last two need the local database from [local setup](docs/guides/local-setup.md).

## Keeping docs current

Docs live in the repo and change in the same pull request as the behaviour they describe. A reviewer should ask for the doc change the same way they'd ask for a test. The map of what lives where is [docs/README.md](docs/README.md).

- **Changed how something works?** Update the doc that describes it: the [architecture overview](docs/architecture/overview.md), the [data model](docs/architecture/data-model.md), the [runbook](docs/runbook.md), the README's environment table, or `AGENTS.md`.
- **Made or reversed a significant decision?** Add an ADR (see [docs/adr/README.md](docs/adr/README.md)). Never rewrite an accepted ADR; supersede it.
- **Changed the schema?** Update the data model and regenerate `src/integrations/supabase/types.ts` in the same PR.
- **New env var?** Add it to `.env.example` and the README table.
- **Found a doc that's wrong?** Fix it in your PR, or file a Linear issue if it's bigger.

Each doc names an owner and a "last reviewed" date. At the start of each semester, the owners walk through their docs (a recurring Linear issue), and the runbook is also checked after every incident. A new contributor's first task is to follow the setup steps and fix whatever was unclear.

## Reporting security issues

Don't open a public issue. See [SECURITY.md](SECURITY.md).

## When something goes wrong in production

Follow [docs/runbook.md](docs/runbook.md): severity levels, how to rotate each secret, how to stop signups or take the app offline, and who must be told.
