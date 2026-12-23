#!/bin/sh
# Disposable integration test. No host volumes, shared buckets or existing databases.
set -eu
pg=
s3=
cleanup() {
  if [ -n "$pg" ]; then docker stop -t 1 "$pg" >/dev/null; fi
  if [ -n "$s3" ]; then docker stop -t 1 "$s3" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM
password=$(node -p "require('node:crypto').randomBytes(20).toString('hex')")
export MINIO_ROOT_USER=aresclaw_test MINIO_ROOT_PASSWORD="$password" POSTGRES_PASSWORD="$password"
pg=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:16-alpine)
s3=$(docker run -d --rm -p 127.0.0.1::9000 -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD minio/minio:latest server /data)
export ARES_TEST_PG="postgresql://postgres:$password@$(docker port "$pg" 5432/tcp)/postgres"
export ARES_TEST_MINIO="http://$(docker port "$s3" 9000/tcp)"
export ARES_TEST_MINIO_USER="$MINIO_ROOT_USER" ARES_TEST_MINIO_PASS="$password"
i=0
until docker exec "$pg" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && curl -fs "$ARES_TEST_MINIO/minio/health/ready" >/dev/null; do
  i=$((i+1))
  [ "$i" -lt 60 ] || exit 1
  sleep 1
done
echo TEMPORARY_POSTGRES_AND_MINIO_READY
if [ -n "${ARES_TEST_RESTIC:-}" ]; then
  export RESTIC_REPOSITORY="s3:$ARES_TEST_MINIO/ares-restic-test"
  export AWS_ACCESS_KEY_ID="$MINIO_ROOT_USER" AWS_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD"
  export RESTIC_PASSWORD="$password"
  export RESTIC_CACHE_DIR="$(mktemp -d)"
  "$ARES_TEST_RESTIC" init --quiet
  echo RESTIC_MINIO_READY
fi
if [ -f test/agent.test.ts ]; then node --import tsx --test test/agent.test.ts; fi
node --import tsx scripts/verify-local-e2e.ts
