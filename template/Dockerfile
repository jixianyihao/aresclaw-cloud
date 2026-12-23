# AresClaw Cloud E2B guest template: full native DSH 0.3.0-rc.3 on Node 24.
# For Docker builds. The Beijing template uses template/aliyun.mjs.
FROM node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

RUN test "$(node -v)" = "v24.22.3" && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash bubblewrap build-essential ca-certificates curl python3 python3-venv ripgrep tar util-linux zstd && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /opt/dsh /opt/aresclaw

COPY template/package.json /opt/dsh/package.json
RUN cd /opt/dsh && \
    npm_config_nodedir=/usr/local npm install --omit=dev --no-audit --no-fund && \
    npm cache clean --force

COPY guest/web.patch.yml /opt/aresclaw/
RUN chmod 0644 /opt/aresclaw/web.patch.yml && \
    (id user >/dev/null 2>&1 || useradd -m -s /bin/bash user) && \
    ln -s /usr/local /opt/node && install -d -m 0700 -o user -g user /workspace/project /home/user/.dsh-cloud /opt/dsh-compile && \
    /opt/dsh/node_modules/.bin/dsh --version | grep -qx "0.3.0-rc.3"

ENV DSH_TELEMETRY_DISABLED=1
WORKDIR /workspace/project
EXPOSE 3081
