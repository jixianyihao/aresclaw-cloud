ARG BASE
FROM ${BASE} AS basic
USER root
# Preserve the upstream tini + envd entrypoint. DSH is launched by the gateway after allocation.
RUN --mount=type=bind,source=dsh-linux-amd64.tgz,target=/tmp/dsh.tgz \
    set -eu; \
    test -x /usr/bin/envd; \
    test -x /usr/bin/setpriv; \
    groupmod -n aresclaw user; \
    usermod -l aresclaw -d /home/aresclaw -m user; \
    test "$(id -u aresclaw)" = 1000; \
    test "$(id -g aresclaw)" = 1000; \
    test "$(getent passwd aresclaw | cut -d: -f6)" = /home/aresclaw; \
    rm -f /etc/sudoers.d/user; \
    if dpkg-query -W -f='${Status}' sudo 2>/dev/null | grep -q ' installed$'; then \
      SUDO_FORCE_REMOVE=yes DEBIAN_FRONTEND=noninteractive dpkg --purge sudo; \
    fi; \
    if command -v sudo >/dev/null; then exit 1; fi; \
    tar xzf /tmp/dsh.tgz --no-same-owner --exclude=opt/aresclaw/web.patch.yml -C /; \
    chmod -R a+rX /opt/dsh /opt/aresclaw /opt/node; \
    install -d -m 755 /workspace; \
    install -d -m 700 -o aresclaw -g aresclaw /workspace/project /home/aresclaw/.dsh /opt/dsh-compile
# A site can supply a prebuilt plugin and its web patch under overlay/.
COPY overlay/ /opt/
RUN chmod -R a+rX /opt/dsh /opt/aresclaw && \
    setpriv --reuid=aresclaw --regid=aresclaw --init-groups --no-new-privs sh -ec '\
        test -s /opt/aresclaw/web.patch.yml; \
        test -x /opt/dsh/node_modules/.bin/dsh; \
        test -w /workspace/project; \
        test -w /home/aresclaw/.dsh; \
        test -w /opt/dsh-compile; \
        /opt/node/bin/node --version | grep -q "^v24\."; \
        /opt/node/bin/node --check /opt/dsh/node_modules/.bin/dsh; \
        HOME=$(mktemp -d); \
        export HOME CI=1 DSH_TELEMETRY_DISABLED=1 NODE_COMPILE_CACHE=/opt/dsh-compile; \
        export DSH_HOME=$HOME/.dsh; \
        /opt/node/bin/node /opt/dsh/node_modules/.bin/dsh --help >/dev/null; \
        test -n "$(find "$NODE_COMPILE_CACHE" -type f -size +0c -print -quit)"; \
        rm -rf -- "$HOME"'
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
    find / -xdev -type f -perm /4000 -exec chmod u-s {} +; \
    test -z "$(find / -xdev -type f -perm /4000 -print -quit)"; \
    install -d -m 0700 /run/ac-backupd /tmp/restic-cache; \
    sed -i 's/\r$//' /usr/local/bin/ac-backupd /etc/aresclaw/restic.exclude; \
    /usr/bin/python3 -I -c 'p="/usr/local/bin/ac-backupd"; compile(open(p).read(), p, "exec")'; \
    setpriv --reuid=aresclaw --regid=aresclaw --init-groups --no-new-privs sh -ec '\
      test ! -r /usr/local/bin/ac-backupd; test ! -w /run/ac-backupd; test ! -w /etc/aresclaw'
