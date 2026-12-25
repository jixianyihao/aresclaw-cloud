# The gateway build already compiles dist/backup-proxy and installs the locked dependencies.
ARG GATEWAY_IMAGE=registry.invalid/aresclaw/aresclaw-gateway:local
FROM ${GATEWAY_IMAGE} AS proxy
WORKDIR /srv/app/current
USER 1000:1000
EXPOSE 8443
CMD ["node", "dist/backup-proxy/index.js"]

# Build context for this target contains only the verified Linux amd64 restic executable.
FROM proxy AS gc
COPY --chmod=0755 restic /usr/local/bin/restic
ENTRYPOINT ["node", "dist/backup-proxy/gc.js"]
CMD []

FROM proxy AS production
