# Managed DSH defaults for the `standard` SandboxProfile.
# Build on top of the production DSH image built by deploy/intranet/template/Dockerfile:
#   docker build -f deploy/intranet/template/Standard.Dockerfile --build-arg BASE=<registry>/ac-dsh-warm:<tag> ...
ARG BASE=registry.invalid/aresclaw/ac-dsh-warm:local
FROM ${BASE} AS standard
USER root

# Optional site-approved standard skills bundle may be baked in via overlay or /opt/aresclaw/standard-skills.
# Both profiles use root. The standard profile hides plugin management and
# preloads defaults. The backup policy determines which changes survive rebuilds.
RUN set -eu; \
    install -d -m 0700 "$HOME/.dsh/sessions" "$HOME/.dsh/attachments"; \
    printf '\n# Standard managed sandbox: hide plugin marketplace/inventory UI\n- id: ui-plugin-manager\n  disabled: true\n- id: plugin-inventory\n  disabled: true\n- id: plugin-package-inventory-deepseek\n  disabled: true\n' >> /opt/aresclaw/web.patch.yml; \
    CI=1 DSH_TELEMETRY_DISABLED=1 DSH_HOME="$HOME/.dsh" /opt/node/bin/node --preserve-symlinks /opt/dsh/node_modules/.bin/dsh --profile web --patch /opt/aresclaw/web.patch.yml --dump-config >/dev/null; \
    test -s "$HOME/.dsh/profiles/web/package.json"; \
    test -f "$HOME/.dsh/profiles/web/cordis.yml"
