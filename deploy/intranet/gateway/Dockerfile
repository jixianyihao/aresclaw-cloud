ARG REGISTRY=registry.invalid/aresclaw
FROM ${REGISTRY}/node:24.22.3-bookworm-slim
WORKDIR /srv/app/current
ADD --chown=1000:1000 assets/gateway-deps.tgz gateway/app.tgz /srv/app/current/
ENV NODE_ENV=production \
    ARES_DATA_DIR=/srv/data
USER 1000:1000
EXPOSE 4318
CMD ["node", "dist/index.js"]
