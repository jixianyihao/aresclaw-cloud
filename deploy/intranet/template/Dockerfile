ARG BASE
FROM ${BASE}
USER root
# Preserve the upstream tini + envd entrypoint. DSH is launched by the gateway after allocation.
RUN --mount=type=bind,source=dsh-linux-amd64.tgz,target=/tmp/dsh.tgz \
    set -eu; \
    test -x /usr/bin/envd; \
    test -x /usr/bin/setpriv; \
    test "$(id -u user)" = 1000; \
    tar xzf /tmp/dsh.tgz --no-same-owner --exclude=opt/aresclaw/web.patch.yml -C /; \
    chmod -R a+rX /opt/dsh /opt/aresclaw /opt/node; \
    install -d -m 755 /workspace; \
    install -d -m 700 -o user -g user /workspace/project /home/user/.dsh-cloud /opt/dsh-compile
# A site can supply a prebuilt plugin and its web patch under overlay/.
COPY overlay/ /opt/
RUN chmod -R a+rX /opt/dsh /opt/aresclaw && \
    setpriv --reuid=user --regid=user --init-groups --no-new-privs sh -ec '\
        test -s /opt/aresclaw/web.patch.yml; \
        test -x /opt/dsh/node_modules/.bin/dsh; \
        test -w /workspace/project; \
        test -w /home/user/.dsh-cloud; \
        test -w /opt/dsh-compile; \
        /opt/node/bin/node --version; \
        /opt/node/bin/node --check /opt/dsh/node_modules/.bin/dsh; \
        /opt/node/bin/node -p "require(\"/opt/dsh/node_modules/@deepseek-ai/dsh/package.json\").version"'
EXPOSE 49983 3081
