#!/bin/sh
# Dumps the market's database and puts the dump in the backups bucket. Run on a schedule.
set -eu
: "${DATABASE_URL:?}" "${S3_ENDPOINT:?}" "${S3_BUCKET:?}" "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
name="market-$(date -u +%Y%m%dT%H%M%SZ).sql"
# To a file first, so a dump that fails stops the script here instead of being hidden by a pipe.
pg_dump --no-owner --no-privileges -f "/tmp/$name" "$DATABASE_URL"
# pg_dump ends a complete dump with this line. Without it, the dump is not a backup.
if ! tail -n 5 "/tmp/$name" | grep -q "PostgreSQL database dump complete"; then
  echo "The dump is incomplete. Not uploaded." >&2
  exit 1
fi
gzip -9 "/tmp/$name"
size=$(wc -c < "/tmp/$name.gz")
aws s3 cp "/tmp/$name.gz" "s3://$S3_BUCKET/$name.gz" --endpoint-url "$S3_ENDPOINT" --only-show-errors
echo "Backed up $name.gz ($size bytes)"
