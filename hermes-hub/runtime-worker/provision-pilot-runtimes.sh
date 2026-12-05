#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source_home="${HERMES_SOURCE_HOME:-/home/hermes/.hermes}"
runtime_root="${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}"
company_profile="${source_home}/profiles/hawala"
runtime_user="${HERMES_RUNTIME_USER:-hermes}"
rotate_runtime_keys="${HERMES_ROTATE_RUNTIME_KEYS:-0}"
policy_python="${HERMES_POLICY_PYTHON:-${source_home}/hermes-agent/venv/bin/python}"
platform_secret_pattern='^(API_SERVER_|HERMES_DASHBOARD_SESSION_TOKEN|SLACK_|TELEGRAM_|DISCORD_|MATRIX_|WHATSAPP_|IMESSAGE_|SIGNAL_|TEAMS_|GOOGLE_CHAT_|WECOM_|WECHAT_|LINE_|IRC_)'
agent_reach_helper="${script_dir}/ensure-agent-reach.py"
agent_reach_skill="${script_dir}/skills/hawala/agent-reach"

if [[ ! -d "${company_profile}" ]]; then
  echo "Company profile not found: ${company_profile}" >&2
  exit 1
fi
if [[ ! -f "${agent_reach_helper}" || ! -d "${agent_reach_skill}" ]]; then
  echo "Agent Reach release payload is incomplete" >&2
  exit 1
fi

umask 077
mkdir -p \
  "${runtime_root}/company-base/hawala-current" \
  "${runtime_root}/data/marlon-company" \
  "${runtime_root}/data/marlon-personal" \
  "${runtime_root}/secrets"

copy_if_present() {
  local source_path="$1"
  local destination_dir="$2"
  if [[ -e "${source_path}" ]]; then
    cp -a "${source_path}" "${destination_dir}/"
  fi
}

sync_directory_if_present() {
  local source_dir="$1"
  local destination_dir="$2"
  if [[ -d "${source_dir}" ]]; then
    mkdir -p "${destination_dir}"
    cp -a "${source_dir}/." "${destination_dir}/"
  fi
}

# Versioned company behavior/skill inputs are mounted read-only. Credentials,
# sessions, writable memory, and SQLite state are deliberately excluded.
copy_if_present "${company_profile}/SOUL.md" "${runtime_root}/company-base/hawala-current"
copy_if_present "${company_profile}/config.yaml" "${runtime_root}/company-base/hawala-current"
copy_if_present "${company_profile}/skills" "${runtime_root}/company-base/hawala-current"

# Seed only configuration and credentials. Existing mixed history/state is
# classified and imported separately after the clean runtime passes isolation.
for item in .env auth.json config.yaml SOUL.md context_length_cache.yaml; do
  copy_if_present "${company_profile}/${item}" "${runtime_root}/data/marlon-company"
  copy_if_present "${source_home}/${item}" "${runtime_root}/data/marlon-personal"
done

# Company skills and the read-only Hawala data client are runtime inputs, not
# credentials. Keep them in the persistent runtime home as well as the
# versioned base so container recreation cannot silently remove capabilities.
sync_directory_if_present \
  "${company_profile}/skills" \
  "${runtime_root}/data/marlon-company/skills"
install -d -m 0700 "${runtime_root}/data/marlon-company/bin"
install -m 0500 "${script_dir}/hawala-sql-read" \
  "${runtime_root}/data/marlon-company/bin/hawala-sql-read"
install -m 0400 "${script_dir}/hawala_sql_read.py" \
  "${runtime_root}/data/marlon-company/bin/hawala-sql-read.py"
install -m 0500 "${script_dir}/sentry-cli" \
  "${runtime_root}/data/marlon-company/bin/sentry-cli"
for readonly_tool in intercom github sentry; do
  install -d -m 0700 \
    "${runtime_root}/data/marlon-company/tools/${readonly_tool}-readonly"
  install -m 0400 \
    "${script_dir}/${readonly_tool}_readonly_server.py" \
    "${runtime_root}/data/marlon-company/tools/${readonly_tool}-readonly/server.py"
done
"${policy_python}" "${script_dir}/migrate-company-capabilities.py" \
  --apply \
  --source hawala "${source_home}/profiles/hawala/skills" \
  --source dashboard "${source_home}/profiles/dashboard/skills" \
  --source global "${source_home}/skills" \
  --company-skills "${runtime_root}/data/marlon-company/skills" \
  --archive-root "${runtime_root}/data/marlon-company/capability-archive/skills" \
  --manifest "${runtime_root}/data/marlon-company/capability-manifest.json" \
  >/dev/null

for runtime_name in marlon-company marlon-personal; do
  runtime_home="${runtime_root}/data/${runtime_name}"
  mkdir -p "${runtime_home}/sessions" "${runtime_home}/memories" "${runtime_home}/logs"

  source_env="${runtime_home}/.env"
  secret_env="${runtime_root}/secrets/${runtime_name}.env"
  if [[ -f "${source_env}" ]]; then
    sanitized_env="${source_env}.sanitized"
    grep -vE "${platform_secret_pattern}" "${source_env}" >"${sanitized_env}" || true
    chmod --reference="${source_env}" "${sanitized_env}"
    mv "${sanitized_env}" "${source_env}"
  fi
  if [[ -f "${runtime_home}/config.yaml" ]]; then
    "${policy_python}" "${script_dir}/enforce-runtime-config-policy.py" \
      "${runtime_home}/config.yaml"
    if [[ "${runtime_name}" == "marlon-company" ]]; then
      "${policy_python}" "${script_dir}/ensure-company-capabilities.py" \
        "${runtime_home}/config.yaml"
    fi
  fi
  if [[ ! -f "${secret_env}" || "${rotate_runtime_keys}" == "1" ]]; then
    if [[ -f "${secret_env}" && "${rotate_runtime_keys}" == "1" ]]; then
      cp -p "${secret_env}" "${secret_env}.pre-rotation"
    fi
    dashboard_token="$(openssl rand -hex 32)"
    api_server_key="$(openssl rand -hex 32)"
    if [[ -f "${source_env}" ]]; then
      grep -vE "${platform_secret_pattern}" \
        "${source_env}" >"${secret_env}" || true
    else
      : >"${secret_env}"
    fi
    printf '\nAPI_SERVER_KEY=%s\nHERMES_DASHBOARD_SESSION_TOKEN=%s\n' \
      "${api_server_key}" "${dashboard_token}" >>"${secret_env}"
  fi
  chmod 0600 "${secret_env}"
  if [[ "${EUID}" -eq 0 ]]; then
    chown -R --reference="${runtime_home}" "${runtime_home}"
  fi
done

install -d -m 0700 "${runtime_root}/data/marlon-company/.hub"
install -m 0500 "${script_dir}/company_integration_helper.py" \
  "${runtime_root}/data/marlon-company/.hub/company_integration_helper.py"

(
  cd "${runtime_root}/company-base/hawala-current"
  rm -f MANIFEST.sha256
  find . -type f -print0 | sort -z | xargs -0 sha256sum >MANIFEST.sha256
)

chmod -R u=rwX,go= "${runtime_root}/data" "${runtime_root}/secrets"
chmod -R u=rwX,go=rX "${runtime_root}/company-base"
if [[ "${EUID}" -eq 0 ]]; then
  chown -R "${runtime_user}:${runtime_user}" "${runtime_root}/data/marlon-company/.hub"
  chown -R "${runtime_user}:${runtime_user}" "${runtime_root}/secrets"
fi

# Public internet context is a common runtime capability. Run this after the
# legacy bulk chmod/chown above so its root-owned 0555/0444 managed tree and
# child-profile helper do not immediately drift or become unreadable.
for runtime_name in marlon-company marlon-personal; do
  runtime_home="${runtime_root}/data/${runtime_name}"
  "${policy_python}" "${agent_reach_helper}" \
    --runtime-root "${runtime_home}" \
    --skill-source "${agent_reach_skill}" \
    --all-profiles \
    --write
  install -d -m 0700 "${runtime_home}/.hub"
  install -m 0555 "${agent_reach_helper}" \
    "${runtime_home}/.hub/ensure-agent-reach.py"
done

echo "Provisioned clean Company and Personal runtime homes at ${runtime_root}."
