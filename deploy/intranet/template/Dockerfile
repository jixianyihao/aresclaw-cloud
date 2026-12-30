ARG REGISTRY=registry.invalid/aresclaw
ARG BASE=${REGISTRY}/cubesandbox-base:latest
FROM ${REGISTRY}/node:24.22.3-bookworm-slim AS node
FROM ${BASE} AS basic
USER root
# Preserve the upstream tini + envd entrypoint. DSH is launched by the gateway after allocation.
COPY --from=node /usr/local/bin/node /opt/node/bin/node
COPY dsh/ /opt/dsh/
RUN set -eu; \
    test -x /usr/bin/envd; \
    test "$(getent passwd root | cut -d: -f6)" = /root; \
    rm -f /etc/sudoers.d/user; \
    test -u /usr/bin/sudo; \
    visudo -cq; \
    test "$(sudo -n id -u)" = 0; \
    install -d -m 0700 -o root -g root /root /root/workspace /root/.dsh /opt/dsh-compile
ENV HOME=/root USER=root LOGNAME=root
# A site can supply a prebuilt plugin and its web patch under overlay/.
COPY overlay/ /opt/
RUN set -eu; \
    test "$(id -un):$(id -u):$(id -g)" = root:0:0; \
    for dir in "$HOME" "$HOME/workspace" "$HOME/.dsh" /opt/dsh-compile; do \
      test ! -L "$dir"; test "$(stat -c %u:%g:%a "$dir")" = 0:0:700; \
    done; \
    test -s /opt/aresclaw/web.patch.yml; \
    test -x /opt/dsh/node_modules/.bin/dsh; \
    /opt/node/bin/node --version | grep -q "^v24\."; \
    /opt/node/bin/node --check /opt/dsh/node_modules/.bin/dsh; \
    export CI=1 DSH_TELEMETRY_DISABLED=1 NODE_COMPILE_CACHE=/opt/dsh-compile; \
    scratch=$(mktemp -d); \
    HOME="$scratch" DSH_HOME="$scratch/.dsh" /opt/node/bin/node /opt/dsh/node_modules/.bin/dsh --help >/dev/null; \
    test -n "$(find "$NODE_COMPILE_CACHE" -type f -size +0c -print -quit)"; \
    rm -rf -- "$scratch"
EXPOSE 49983 3081

FROM basic AS production
ENV PATH="/opt/node/bin:${PATH}" NODE_USE_SYSTEM_CA=1
COPY intranet-ca.crt /usr/local/share/ca-certificates/ares-intranet.crt
COPY --chmod=0700 guest/ac-backupd /usr/local/bin/ac-backupd
COPY --chmod=0600 restic.exclude /etc/aresclaw/restic.exclude
RUN set -eu; \
    for tool in git curl python3 pip3 make gcc g++ rg uv pnpm micromamba zstd restic; do \
      command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }; \
    done; \
    restic backup --help | grep -q -- --skip-if-unchanged; \
    pnpm --version; \
    chmod 0644 /usr/local/share/ca-certificates/ares-intranet.crt; \
    update-ca-certificates; \
    openssl verify /usr/local/share/ca-certificates/ares-intranet.crt; \
    find / -xdev -type f -perm /4000 ! -path /usr/bin/sudo -exec chmod u-s {} +; \
    test "$(find / -xdev -type f -perm /4000 -print)" = /usr/bin/sudo; \
    install -d -m 0700 /run/ac-backupd /tmp/restic-cache; \
    sed -i 's/\r$//' /usr/local/bin/ac-backupd /etc/aresclaw/restic.exclude; \
    /usr/bin/python3 -I -c 'p="/usr/local/bin/ac-backupd"; compile(open(p).read(), p, "exec")'
