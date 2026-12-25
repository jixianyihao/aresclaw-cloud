# Build on the same Ubuntu release as CubeSandbox. Supply packages from the site mirror.
ARG BASE
FROM ${BASE}
USER root
RUN --mount=type=bind,source=.,target=/tools \
    set -eu; cd /tools; \
    sha256sum --check --strict SHA256SUMS; \
    for path in debs/*.deb bin/uv bin/restic bin/micromamba bin/pnpm; do \
      sha256sum "$path" | grep -Fqx -f - SHA256SUMS || exit 1; \
    done; \
    DEBIAN_FRONTEND=noninteractive apt-get -y --no-download --no-install-recommends install ./debs/*.deb; \
    install -m 0755 bin/uv bin/restic bin/micromamba bin/pnpm /usr/local/bin/
