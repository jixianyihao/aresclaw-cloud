# Read-only managed DSH image for the `standard` SandboxProfile (no custom Skill installation).
# Build on top of the production DSH image built by deploy/intranet/template/Dockerfile:
#   docker build -f deploy/intranet/template/Standard.Dockerfile --build-arg BASE=<registry>/ac-dsh-warm:<tag> ...
ARG BASE
FROM ${BASE} AS standard
USER root

# Optional site-approved standard skills bundle may be baked in via overlay or /opt/aresclaw/standard-skills.
# Enforce two-layer defense (§3.3) + pre-initialize read-only web profile for faster cold start:
# 1. Guest user (uid 1000) CANNOT write /opt/dsh, /opt/aresclaw, /home/user/.dsh-cloud/profiles, or profiles/web/package.json.
# 2. Only /home/user/.dsh-cloud/profiles/web/cordis.yml (rewritten to `[]` by DSH on every boot) stays writable so DSH boots cleanly.
# 3. Guest user CAN write /workspace/project, /home/user/.dsh-cloud/sessions, and /home/user/.dsh-cloud/attachments.
# 4. Package installers are locked to root-only and plugin-manager UI is disabled in standard mode.
RUN set -eu; \
    install -d -m 0700 -o user -g user /workspace/project /home/user/.dsh-cloud /home/user/.dsh-cloud/sessions /home/user/.dsh-cloud/attachments; \
    printf '\n# Standard managed sandbox: hide plugin marketplace/inventory UI\n- id: ui-plugin-manager\n  disabled: true\n- id: plugin-inventory\n  disabled: true\n- id: plugin-package-inventory-deepseek\n  disabled: true\n' >> /opt/aresclaw/web.patch.yml; \
    CI=1 DSH_TELEMETRY_DISABLED=1 DSH_HOME=/home/user/.dsh-cloud /opt/node/bin/node --preserve-symlinks /opt/dsh/node_modules/.bin/dsh --profile web --patch /opt/aresclaw/web.patch.yml --dump-config >/dev/null; \
    chown -R root:user /opt/dsh /opt/aresclaw /home/user/.dsh-cloud/profiles; \
    chmod -R a=rX,go-w /opt/dsh /opt/aresclaw /home/user/.dsh-cloud/profiles; \
    chown user:user /home/user/.dsh-cloud/profiles/web/cordis.yml; \
    chmod 0644 /home/user/.dsh-cloud/profiles/web/cordis.yml; \
    for pm in /usr/local/bin/pnpm /usr/local/bin/uv /usr/local/bin/micromamba /usr/bin/pip3 /opt/node/bin/npm /opt/node/bin/npx /opt/node/bin/corepack; do \
      if [ -e "$pm" ] && [ ! -L "$pm" ]; then chmod 0700 "$pm"; fi; \
    done; \
    rm -f /home/user/.local/bin/pnpm; \
    setpriv --reuid=user --regid=user --init-groups --no-new-privs sh -ec '\
      test -w /workspace/project; \
      test -w /home/user/.dsh-cloud/sessions; \
      test -w /home/user/.dsh-cloud/attachments; \
      test ! -w /home/user/.dsh-cloud/profiles; \
      test ! -w /home/user/.dsh-cloud/profiles/web; \
      test ! -w /home/user/.dsh-cloud/profiles/web/package.json; \
      test -w /home/user/.dsh-cloud/profiles/web/cordis.yml; \
      test ! -w /opt/dsh; \
      test ! -w /opt/aresclaw; \
      /opt/node/bin/node --version | grep -q "^v24\."'
