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
pg=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:15-alpine)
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
python3 deploy/intranet/k8s/migrate.py | docker exec -i "$pg" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1
node --import tsx scripts/verify-local-e2e.ts
