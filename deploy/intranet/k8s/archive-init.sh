#!/bin/sh
set -eu
# Job 中的凭据仅从 Secret 注入，网关拿到独立用户，不能读模板桶。
export MC_HOST_store="http://${MINIO_USER}:${MINIO_PASS}@ac-cube-minio:9000"
export MC_CONFIG_DIR=/tmp/ares-mc
mc mb --ignore-existing store/cube-volumes
mc mb --ignore-existing store/aresclaw-archives
cat > /tmp/archives.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket"],"Resource":["arn:aws:s3:::aresclaw-archives"]},
    {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],"Resource":["arn:aws:s3:::aresclaw-archives/*"]}
  ]
}
JSON
mc admin policy create store ac-archives /tmp/archives.json
mc admin user add store ac-archives "$ARCHIVE_PASS" >/dev/null
mc admin policy attach store ac-archives --user ac-archives
export MC_HOST_gw="http://ac-archives:${ARCHIVE_PASS}@ac-cube-minio:9000"
mc ls gw/aresclaw-archives >/dev/null
