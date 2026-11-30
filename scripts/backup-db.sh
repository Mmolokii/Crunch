#!/usr/bin/env bash
# Encrypted backup of the production database (CRU-42). The project is on
# Supabase Free, which keeps no backups; use this before every production
# migration, weekly, and on launch day, until (or instead of) Supabase Pro.
#
# Needs:
#   pg_dump / pg_restore 17   brew install libpq && brew link --force libpq,
#                             or Docker (falls back to the postgres:17 image)
#   openssl                   preinstalled on macOS
#   SUPABASE_DB_URL           Supabase → Connect → Session pooler URI, with the
#                             database password, percent-encoded if it has
#                             characters like @ / # ?. Never commit it.
#   BACKUP_PASSPHRASE         long and random; keep it in a password manager.
#                             Without it a backup can't be restored.
#   PGCONNECT_TIMEOUT         optional, seconds (default 15). Some networks,
#                             such as the campus Wi-Fi, silently drop database
#                             traffic; this makes the script fail instead of
#                             hanging. Use another network if it times out.
#
# Usage:
#   SUPABASE_DB_URL=... BACKUP_PASSPHRASE=... scripts/backup-db.sh
#   BACKUP_PASSPHRASE=... scripts/backup-db.sh --self-test   # checks encryption, no database
#
# Writes BACKUP_DIR (default ~/CrunchBackups, outside the repo) with
# owner-only permissions. The dump is encrypted before it touches disk, then
# decrypted and listed to prove it can be read back. Encrypted dumps older
# than 30 days are deleted: they hold students' personal information (POPIA).
set -euo pipefail

OUT_DIR="${BACKUP_DIR:-$HOME/CrunchBackups}"
RETENTION_DAYS=30
ENC=(openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE)

die() { echo "backup-db: $*" >&2; exit 1; }

[[ -n "${BACKUP_PASSPHRASE:-}" ]] || die "set BACKUP_PASSPHRASE"
[[ ${#BACKUP_PASSPHRASE} -ge 20 ]] || die "BACKUP_PASSPHRASE must be at least 20 characters"
command -v openssl >/dev/null || die "openssl not found"

umask 077
mkdir -p "$OUT_DIR"
case "$(cd "$OUT_DIR" && pwd -P)" in
  "$(git rev-parse --show-toplevel 2>/dev/null || echo /nonexistent)"*) die "BACKUP_DIR must be outside the repository" ;;
esac

if [[ "${1:-}" == "--self-test" ]]; then
  sample="$(head -c 4096 /dev/urandom | base64)"
  enc_file="$OUT_DIR/.self-test.enc"
  printf '%s' "$sample" | "${ENC[@]}" -out "$enc_file"
  roundtrip="$("${ENC[@]}" -d -in "$enc_file")"
  rm -f "$enc_file"
  [[ "$roundtrip" == "$sample" ]] || die "self-test FAILED: decrypted data differs"
  if BACKUP_PASSPHRASE="wrong-passphrase-wrong-passphrase" "${ENC[@]}" -d -in <(printf '%s' "$sample" | "${ENC[@]}") >/dev/null 2>&1; then
    die "self-test FAILED: a wrong passphrase decrypted the data"
  fi
  echo "backup-db: self-test passed (encrypt, decrypt, wrong passphrase refused) in $OUT_DIR"
  exit 0
fi

[[ -n "${SUPABASE_DB_URL:-}" ]] || die "set SUPABASE_DB_URL (Supabase → Connect → Session pooler)"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
[[ "$PGCONNECT_TIMEOUT" =~ ^[0-9]+$ ]] || die "PGCONNECT_TIMEOUT must be a whole number of seconds"
# Local client tools if installed, otherwise the same tools from the official
# image (Docker is already needed for local development). Version 17 matches
# the server; an older pg_dump refuses to dump it.
if command -v pg_dump >/dev/null && command -v pg_restore >/dev/null; then
  PG_DUMP=(pg_dump) PG_RESTORE=(pg_restore)
elif command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  PG_DUMP=(docker run --rm -i -e PGCONNECT_TIMEOUT postgres:17-alpine pg_dump)
  PG_RESTORE=(docker run --rm -i postgres:17-alpine pg_restore)
else
  die "pg_dump not found: brew install libpq && brew link --force libpq, or start Docker"
fi

stamp="$(date -u +%Y%m%dT%H%MZ)"
file="$OUT_DIR/crunch-$stamp.dump.enc"

# The dump only gets its final name once it has been read back, so a failed run
# leaves nothing that the restore drill could pick up as the newest backup.
partial="$file.partial"
trap 'rm -f "$partial"' EXIT
# Ctrl-C, a closed terminal or kill: exit normally so the EXIT trap still runs.
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM

# public: the app's data. auth: accounts and identities. supabase_migrations:
# the migration history. Custom format so pg_restore can restore selectively.
"${PG_DUMP[@]}" "$SUPABASE_DB_URL" \
  --format=custom --no-owner --no-privileges \
  --schema=public --schema=auth --schema=supabase_migrations \
  | "${ENC[@]}" -out "$partial" \
  || die "pg_dump failed; nothing kept. If it timed out, try another network (see PGCONNECT_TIMEOUT above)"

# Prove it can be read back before trusting it.
"${ENC[@]}" -d -in "$partial" | "${PG_RESTORE[@]}" --list >/dev/null \
  || die "verification FAILED: the dump could not be decrypted and read; nothing kept"
mv "$partial" "$file"

find "$OUT_DIR" -name 'crunch-*.dump.enc' -type f -mtime +"$RETENTION_DAYS" -delete

echo "backup-db: wrote $file ($(du -h "$file" | cut -f1)), verified readable"
echo "backup-db: encrypted dumps kept: $(find "$OUT_DIR" -name 'crunch-*.dump.enc' -type f | wc -l | tr -d ' ') (older than $RETENTION_DAYS days are deleted)"
