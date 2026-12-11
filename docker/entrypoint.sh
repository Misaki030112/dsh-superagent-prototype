#!/bin/sh
set -eu

profile_dir="${DSH_HOME}/profiles/${DSH_SUPERAGENT_PROFILE}"
mkdir -p "${DSH_SUPERAGENT_STATE_DIR}"

if [ ! -e "${profile_dir}" ]; then
  dsh "${DSH_SUPERAGENT_PROFILE}" --from-default-profile web --dump-config > /dev/null
  cat > "${profile_dir}/cordis.patch.yml" <<PATCH
- id: webserver
  config:
    host: 0.0.0.0
    port: 3082
- id: dsh-superagent
  config:
    stateDir: ${DSH_SUPERAGENT_STATE_DIR}
- id: dsh-superagent-wecom
  disabled: false
PATCH
elif [ ! -f "${profile_dir}/package.json" ]; then
  echo "Incomplete DSH profile at ${profile_dir}. Restore the profile or select an unused DSH_SUPERAGENT_PROFILE." >&2
  exit 1
fi

if ! grep -q '"dsh-superagent"' "${profile_dir}/package.json" 2>/dev/null; then
  dsh plugin --profile "${DSH_SUPERAGENT_PROFILE}" add link:/app
fi

exec dsh --profile "${DSH_SUPERAGENT_PROFILE}" --no-open
