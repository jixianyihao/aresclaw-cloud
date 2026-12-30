# Read-only managed DSH image for the `standard` SandboxProfile (no custom Skill installation).
# Build on top of the production DSH image built by deploy/intranet/template/Dockerfile:
#   docker build -f deploy/intranet/template/Standard.Dockerfile --build-arg BASE=<registry>/ac-dsh-warm:<tag> ...
ARG BASE
FROM ${BASE} AS standard
USER root

# Optional site-approved standard skills bundle may be baked in via overlay or /opt/aresclaw/standard-skills.
# Enforce two-layer defense (§3.3) + pre-initialize read-only web profile for faster cold start:
# 1. Guest user (uid 1000) CANNOT write /opt/dsh, /opt/aresclaw, /home/aresclaw/.dsh/profiles, or profiles/web/package.json.
# 2. Only /home/aresclaw/.dsh/profiles/web/cordis.yml (rewritten to `[]` by DSH on every boot) stays writable so DSH boots cleanly.
# 3. Guest user CAN write /home/aresclaw/workspace, /home/aresclaw/.dsh/sessions, and /home/aresclaw/.dsh/attachments.
# 4. Package installers are locked to root-only and plugin-manager UI is disabled in standard mode.
RUN set -eu; \
    install -d -m 0700 -o aresclaw -g aresclaw /home/aresclaw/workspace /home/aresclaw/.dsh /home/aresclaw/.dsh/sessions /home/aresclaw/.dsh/attachments; \
    printf '\n# Standard managed sandbox: hide plugin marketplace/inventory UI\n- id: ui-plugin-manager\n  disabled: true\n- id: plugin-inventory\n  disabled: true\n- id: plugin-package-inventory-deepseek\n  disabled: true\n' >> /opt/aresclaw/web.patch.yml; \
    CI=1 DSH_TELEMETRY_DISABLED=1 DSH_HOME=/home/aresclaw/.dsh /opt/node/bin/node --preserve-symlinks /opt/dsh/node_modules/.bin/dsh --profile web --patch /opt/aresclaw/web.patch.yml --dump-config >/dev/null; \
    chown -R root:aresclaw /opt/dsh /opt/aresclaw /home/aresclaw/.dsh/profiles; \
    chmod -R a=rX,go-w /opt/dsh /opt/aresclaw /home/aresclaw/.dsh/profiles; \
    chown aresclaw:aresclaw /home/aresclaw/.dsh/profiles/web/cordis.yml; \
    chmod 0644 /home/aresclaw/.dsh/profiles/web/cordis.yml; \
    for pm in /usr/local/bin/pnpm /usr/local/bin/uv /usr/local/bin/micromamba /usr/bin/pip3 /opt/node/bin/npm /opt/node/bin/npx /opt/node/bin/corepack; do \
      if [ -e "$pm" ] && [ ! -L "$pm" ]; then chmod 0700 "$pm"; fi; \
    done; \
    rm -f /home/aresclaw/.local/bin/pnpm; \
    setpriv --reuid=aresclaw --regid=aresclaw --init-groups --no-new-privs sh -ec '\
      test -w /home/aresclaw/workspace; test ! -L /home/aresclaw/workspace; \
      test -w /home/aresclaw/.dsh/sessions; \
      test -w /home/aresclaw/.dsh/attachments; \
      test ! -w /home/aresclaw/.dsh/profiles; \
      test ! -w /home/aresclaw/.dsh/profiles/web; \
      test ! -w /home/aresclaw/.dsh/profiles/web/package.json; \
      test -w /home/aresclaw/.dsh/profiles/web/cordis.yml; \
      test ! -w /opt/dsh; \
      test ! -w /opt/aresclaw; \
      /opt/node/bin/node --version | grep -q "^v24\."'
