#!/usr/bin/env bash
set -euo pipefail

runtime_root="${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}"
gateway_source="${MODEL_GATEWAY_SOURCE:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)}"
policy_python="${HERMES_POLICY_PYTHON:-/home/hermes/.hermes/hermes-agent/venv/bin/python}"
policy_script="${HERMES_POLICY_SCRIPT:-${gateway_source}/../runtime-worker/enforce-runtime-config-policy.py}"
gateway_url="http://model-gateway:8787/v1"
gateway_env="${runtime_root}/secrets/model-gateway.env"

if [[ ! -f "${gateway_env}" ]]; then
  echo "Missing ${gateway_env}. Install the company provider credential first." >&2
  exit 1
fi
if ! grep -qE '^COMPANY_OPENAI_API_KEY=.+$' "${gateway_env}"; then
  echo "COMPANY_OPENAI_API_KEY is missing from the gateway secret file." >&2
  exit 1
fi
default_model="${HERMES_COMPANY_DEFAULT_MODEL:-$(sed -n 's/^COMPANY_DEFAULT_MODEL=//p' "${gateway_env}" | tail -n 1)}"
if [[ -z "${default_model}" ]]; then
  echo "COMPANY_DEFAULT_MODEL or HERMES_COMPANY_DEFAULT_MODEL is required." >&2
  exit 1
fi

umask 077
mkdir -p "${runtime_root}/model-gateway"
install -m 0500 "${gateway_source}/gateway.py" "${runtime_root}/model-gateway/gateway.py"

"${gateway_source}/write-runtime-routes.py" \
  --output "${runtime_root}/routes/model-gateway-routes.json" \
  --runtime "33333337-3333-4333-8333-000000000007,company,${runtime_root}/secrets/marlon-company.env" \
  --runtime "33333336-3333-4333-8333-000000000006,personal,${runtime_root}/secrets/marlon-personal.env"

for runtime_name in marlon-company marlon-personal; do
  HERMES_MODEL_GATEWAY_URL="${gateway_url}" \
  HERMES_MODEL_GATEWAY_MODEL="${default_model}" \
    "${policy_python}" "${policy_script}" "${runtime_root}/data/${runtime_name}/config.yaml"
done

chmod 0600 \
  "${gateway_env}" \
  "${runtime_root}/routes/model-gateway-routes.json" \
  "${runtime_root}/secrets/marlon-company.env" \
  "${runtime_root}/secrets/marlon-personal.env"

echo "Model Gateway configuration prepared for Company and Personal runtimes."
