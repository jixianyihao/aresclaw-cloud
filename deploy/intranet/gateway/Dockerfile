ARG REGISTRY=registry.invalid/aresclaw
FROM ${REGISTRY}/node:24.22.3-bookworm-slim
WORKDIR /srv/app/current
COPY --chown=1000:1000 . .
ENV NODE_ENV=production \
    ARES_DATA_DIR=/srv/data
USER 1000:1000
EXPOSE 4318
CMD ["node", "dist/index.js"]
