#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
worker_root="${HERMES_WORKER_ROOT:-/home/hermes/.local/lib/hermes-hub}"
runtime_compose_root="${HERMES_COMPOSE_ROOT:-/home/hermes/hermes-hub-runtime}"
system_unit_root="${HERMES_SYSTEM_UNIT_ROOT:-/etc/systemd/system}"
start_runtime_reconciler="${HERMES_START_RUNTIME_RECONCILER:-1}"
if [[ "${start_runtime_reconciler}" != "0" && "${start_runtime_reconciler}" != "1" ]]; then
  echo "HERMES_START_RUNTIME_RECONCILER must be 0 or 1" >&2
  exit 1
fi
updater_source="${repo_root}/runtime-worker/hermes-upstream-update"
runtime_patch_source="${repo_root}/runtime-worker/patches/hermes-agent-api-server-session-chat-v1.patch"
browser_patch_source="${repo_root}/runtime-worker/patches/hermes-agent-browser-multimodal.patch"
reconciler_service_source="${repo_root}/runtime-worker/hermes-runtime-reconciler.service"
legacy_skills_helper_source="${repo_root}/runtime-worker/ensure-legacy-skills-disabled.py"
if [ ! -f "${updater_source}" ] && [ -f "${repo_root}/../deploy/hermes-upstream-update" ]; then
  # Direct install from a full source checkout (release.sh stages the same
  # canonical file into runtime-worker/ because releases contain hub/ only).
  updater_source="${repo_root}/../deploy/hermes-upstream-update"
fi
if [ ! -f "${reconciler_service_source}" ] && [ -f "${repo_root}/../deploy/hermes-runtime-reconciler.service" ]; then
  # Full source checkout fallback. release.sh stages the same canonical unit
  # beside this installer because production releases otherwise contain only
  # hermes-hub/.
  reconciler_service_source="${repo_root}/../deploy/hermes-runtime-reconciler.service"
fi

# Install one host-side Python payload without exposing a truncated destination
# to a concurrently running service. The temporary file is created beside the
# target so the final rename is atomic on the destination filesystem.
install_worker_lib_file_atomic() (
  set -e
  source_file="$1"
  target_file="$2"
  file_mode="$3"
  file_owner="$4"
  file_group="$5"
  label="$6"

  if [[ ! -f "${source_file}" || -L "${source_file}" ]]; then
    echo "${label} source must be a regular non-symlink file: ${source_file}" >&2
    exit 1
  fi
  target_parent="$(dirname "${target_file}")"
  if [[ ! -d "${target_parent}" || -L "${target_parent}" ]]; then
    echo "${label} target parent must be a regular directory: ${target_parent}" >&2
    exit 1
  fi
  if [[ -e "${target_file}" || -L "${target_file}" ]]; then
    if [[ ! -f "${target_file}" || -L "${target_file}" ]]; then
      echo "${label} target must be absent or a regular non-symlink file: ${target_file}" >&2
      exit 1
    fi
  fi

  stage_file=""
  cleanup_worker_lib_stage() {
    if [[ -n "${stage_file}" && ( -e "${stage_file}" || -L "${stage_file}" ) ]]; then
      rm -f -- "${stage_file}"
    fi
  }
  trap cleanup_worker_lib_stage EXIT HUP INT TERM
  stage_file="$(mktemp "${target_parent}/.$(basename "${target_file}").stage.XXXXXX")"
  install -m "${file_mode}" -o "${file_owner}" -g "${file_group}" \
    "${source_file}" "${stage_file}"
  mv -f -- "${stage_file}" "${target_file}"
  stage_file=""
)

# Reload the newly installed units and make the worker/broker payloads live.
# `enable --now` is insufficient here: systemd deliberately leaves an already
# active service running, so it can keep the pre-release Python modules mapped
# after the files above have been replaced. Keep each phase fail-closed and use
# one restart transaction for the two cooperating services.
activate_runtime_worker_services() {
  systemctl daemon-reload || return $?
  systemctl enable \
    hermes-runtime-worker.service \
    hermes-connection-broker.service \
    hermes-runtime-reconciler.service || return $?
  systemctl restart \
    hermes-runtime-worker.service \
    hermes-connection-broker.service || return $?
}

# Keep installer helpers directly testable without executing the host service
# installation when this script is sourced by its contract tests.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0
fi

# The reconciler invokes this copy from DEFAULT_LIB with --check/--write. A
# stale copy accepts only the historical positional argument and makes every
# runtime fail the release convergence gate, so validate it before touching
# any host installation path.
if [[ ! -f "${legacy_skills_helper_source}" || -L "${legacy_skills_helper_source}" ]]; then
  echo "legacy skill disabler source must be a regular non-symlink file: ${legacy_skills_helper_source}" >&2
  exit 1
fi
for patch_source in "${runtime_patch_source}" "${browser_patch_source}"; do
  if [[ ! -f "${patch_source}" || ! -s "${patch_source}" || -L "${patch_source}" ]]; then
    echo "runtime patch must be a nonempty regular non-symlink file: ${patch_source}" >&2
    exit 1
  fi
done

# Every payload below is 0500 and runs as `hermes` (both units set User=hermes),
# so ownership is not cosmetic: installed as root, mode 0500 means the service
# account cannot read its own entrypoint and systemd fails with 203/EXEC before
# a single line runs. This script is documented as `sudo install-runtime-worker.sh`
# in DEPLOYMENT_HANDOFF §9, so -o/-g must be explicit on every install.
install -d -m 0700 -o hermes -g hermes "${worker_root}" "${runtime_compose_root}"
install -d -m 0755 "${system_unit_root}"
# This helper is read by the host Python interpreter rather than executed
# directly, matching the 0400 hermes-owned library payloads below. Install it
# before replacing the reconciler binary so the new --check/--write caller can
# never observe the old positional-only helper after a partial install.
install_worker_lib_file_atomic \
  "${legacy_skills_helper_source}" \
  "${worker_root}/ensure-legacy-skills-disabled.py" \
  0400 hermes hermes "legacy skill disabler"
# Root-owned release controls. The worker user can read the immutable patch and
# converged-image manifest but cannot replace the updater or patch artifact.
[ -f "${updater_source}" ] || { echo "missing release updater: ${updater_source}" >&2; exit 1; }
[ -f "${runtime_patch_source}" ] || { echo "missing runtime patch: ${runtime_patch_source}" >&2; exit 1; }
[ -f "${reconciler_service_source}" ] || { echo "missing runtime reconciler unit: ${reconciler_service_source}" >&2; exit 1; }
install -d -m 0755 /usr/local/share/hermes-hub/patches /usr/local/sbin
install -m 0500 -o root -g root "${updater_source}" /usr/local/sbin/hermes-upstream-update
install -m 0500 -o root -g root \
  "${repo_root}/runtime-worker/runtime_reconciler.py" \
  /usr/local/sbin/hermes-runtime-reconciler
install -m 0644 -o root -g root \
  "${reconciler_service_source}" \
  "${system_unit_root}/hermes-runtime-reconciler.service"
install -m 0444 -o root -g root \
  "${runtime_patch_source}" \
  /usr/local/share/hermes-hub/patches/hermes-agent-api-server-session-chat-v1.patch
install -m 0444 -o root -g root \
  "${browser_patch_source}" \
  /usr/local/share/hermes-hub/patches/hermes-agent-browser-multimodal.patch
install -d -m 0750 -o hermes -g hermes /home/hermes/.local/state/hermes-hub
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/hermes_runtime_worker.py" "${worker_root}/hermes_runtime_worker.py"
# Imported by hermes_runtime_worker; the worker fails to start without it.
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/native_scope.py" "${worker_root}/native_scope.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/native_execution_history.py" "${worker_root}/native_execution_history.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/native_collaboration.py" "${worker_root}/native_collaboration.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/cron_output_collector.py" "${worker_root}/cron_output_collector.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/connection_broker.py" "${worker_root}/connection_broker.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/provision-employee-runtimes.py" "${worker_root}/provision-employee-runtimes.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/company_integration_helper.py" "${worker_root}/company_integration_helper.py"
# 0444, not 0500: hermes-upstream-update bind-mounts both of these into a
# candidate container that runs as a different uid, so they must be world-readable
# and are never executed here.
install -m 0444 -o hermes -g hermes "${repo_root}/runtime-worker/upstream_contract.py" "${worker_root}/upstream_contract.py"
install -m 0444 -o hermes -g hermes "${repo_root}/runtime-worker/check-upstream-contract.py" "${worker_root}/check-upstream-contract.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/apply_brain_release.py" "${worker_root}/apply_brain_release.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_offboarding.py" "${worker_root}/personal_offboarding.py"
# P-sweep worker loop modules — all imported by hermes_runtime_worker.py at
# startup, so the worker fails with ImportError if any is missing.
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_notifier.py" "${worker_root}/personal_notifier.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/slack_format.py" "${worker_root}/slack_format.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/error_reporter.py" "${worker_root}/error_reporter.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/model_usage_rollup.py" "${worker_root}/model_usage_rollup.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/runtime_insights_sync.py" "${worker_root}/runtime_insights_sync.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_export.py" "${worker_root}/personal_export.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_ops.py" "${worker_root}/personal_ops.py"
# Job Hunt run handler — imported at the top of hermes_runtime_worker.py, so a
# missing copy crash-loops the worker AND the connection broker (2026-09-04).
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/job_hunt_job.py" "${worker_root}/job_hunt_job.py"
# Bot identity sweep (Hub agent name/description -> runtime profile ui_meta).
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/bot_identity_sync.py" "${worker_root}/bot_identity_sync.py"
# Agent-to-agent message relay (the worker is the hermes peer for the fleet).
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/peer_message_relay.py" "${worker_root}/peer_message_relay.py"
# Profile multiplexing sweep (per-profile API keys, /p/<profile>/ reachability).
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/profile_multiplex_sync.py" "${worker_root}/profile_multiplex_sync.py"
# ...and the job_hunt package it imports (guardrails, sources, matching, mail).
# A package, not a module: every .py must land, __pycache__ must not.
install -d -m 0700 -o hermes -g hermes "${worker_root}/job_hunt"
for module in "${repo_root}"/runtime-worker/job_hunt/*.py; do
  install -m 0500 -o hermes -g hermes "${module}" "${worker_root}/job_hunt/$(basename "${module}")"
done
# Staged into each personal container's /opt/data/.hub by personal_ops.py
# (resolved next to itself, re-staged on hash change); invoked via python, so
# read-only is enough.
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/personal_ops_helper.py" "${worker_root}/personal_ops_helper.py"
# Imported by hermes_runtime_worker at module scope; omitting it crash-loops the
# worker on ModuleNotFoundError (happened on the 2026-08-07 deploy). The
# personal_import package next to it is docker-cp'd into the user's runtime, so
# it ships as data (0400) in a directory the worker can read.
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_import_job.py" "${worker_root}/personal_import_job.py"
install -d -m 0700 -o hermes -g hermes "${worker_root}/personal_import"
for personal_import_module in "${repo_root}"/runtime-worker/personal_import/*.py; do
  install -m 0400 -o hermes -g hermes "${personal_import_module}" \
    "${worker_root}/personal_import/$(basename "${personal_import_module}")"
done
# Scheduled-run outbox (cron_output_collector): 0700 — the Hub runs as the same
# user and reads it directly; model output never travels through Supabase.
install -d -m 0700 -o hermes -g hermes "${HERMES_CRON_OUTBOX_DIR:-/home/hermes/cron-outbox}"
# Sibling payloads the provisioner copies into each new personal runtime. These
# were never installed, so a fresh worker host could not provision at all
# (runtime_source_missing on agent_registry_mcp.py, found 2026-08-07).
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/personal_tool_gateway.py" "${worker_root}/personal_tool_gateway.py"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/agent_registry_mcp.py" "${worker_root}/agent_registry_mcp.py"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/browser_context.py" "${worker_root}/browser_context.py"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/task_capability_recovery.py" "${worker_root}/task_capability_recovery.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/reconcile-personal-runtimes.py" "${worker_root}/reconcile-personal-runtimes.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/registry-mount-canary.py" "${worker_root}/registry-mount-canary.py"
# Prepare existing registry bind mounts before compose can create root-owned
# empty directories. Only the host worker user ever owns these signing keys.
runuser -u hermes -- python3 "${worker_root}/browser_context.py" \
  --bootstrap-targets "${HERMES_RUNTIME_TARGETS_FILE:-/home/hermes/.config/hermes-hub/runtime-targets.json}" \
  --runtime-root "${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}"
# Agent-facing Composio CLI: the provisioner resolves it next to itself and copies it into the runtime when
# --composio is on, aborting with "Personal Composio CLI is missing" otherwise.
# It holds no credential; it presents the gateway bearer the agent already has.
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/personal_composio_cli.py" "${worker_root}/personal_composio_cli.py"
# The connected-apps skill next to it (provisioner + reconciler + the manual
# ensure-composio-skill.py helper all read this one copy).
install -d -m 0755 -o hermes -g hermes "${worker_root}/skills/productivity/apps"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/skills/productivity/apps/SKILL.md" "${worker_root}/skills/productivity/apps/SKILL.md"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/ensure-composio-skill.py" "${worker_root}/ensure-composio-skill.py"
install -d -m 0700 -o hermes -g hermes "${worker_root}/skills/hawala/agent-builder"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/skills/hawala/agent-builder/SKILL.md" "${worker_root}/skills/hawala/agent-builder/SKILL.md"
install -d -m 0700 -o hermes -g hermes "${worker_root}/skills/hawala/browser"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/skills/hawala/browser/SKILL.md" "${worker_root}/skills/hawala/browser/SKILL.md"
install -d -m 0700 -o hermes -g hermes "${worker_root}/skills/hawala/ops"
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/skills/hawala/ops/SKILL.md" "${worker_root}/skills/hawala/ops/SKILL.md"
# Hermes-native Agent Reach: the helper performs deterministic config/profile
# convergence; the complete pinned skill tree (references + MIT notice) is
# staged as data and copied read-only into each runtime. Runtime code never
# downloads or self-updates this package.
install -m 0400 -o hermes -g hermes \
  "${repo_root}/runtime-worker/ensure-agent-reach.py" \
  "${worker_root}/ensure-agent-reach.py"
agent_reach_source="${repo_root}/runtime-worker/skills/hawala/agent-reach"
agent_reach_target="${worker_root}/skills/hawala/agent-reach"
agent_reach_parent="${worker_root}/skills/hawala"
for required_agent_reach_file in \
  SKILL.md SOURCE.md LICENSE \
  references/upstream-SKILL.md references/search.md references/social.md \
  references/career.md references/dev.md references/web.md references/video.md; do
  if [[ ! -f "${agent_reach_source}/${required_agent_reach_file}" || -L "${agent_reach_source}/${required_agent_reach_file}" ]]; then
    echo "Agent Reach release payload is incomplete: ${required_agent_reach_file}" >&2
    exit 1
  fi
done
install -d -m 0700 -o hermes -g hermes "${agent_reach_parent}"
agent_reach_stage="$(mktemp -d "${agent_reach_parent}/.agent-reach-stage.XXXXXX")"
agent_reach_file_list="$(mktemp "${agent_reach_parent}/.agent-reach-files.XXXXXX")"
cleanup_agent_reach_stage() {
  if [[ -n "${agent_reach_stage:-}" && -e "${agent_reach_stage}" ]]; then
    rm -rf -- "${agent_reach_stage}"
  fi
  if [[ -n "${agent_reach_file_list:-}" && -e "${agent_reach_file_list}" ]]; then
    rm -f -- "${agent_reach_file_list}"
  fi
}
trap cleanup_agent_reach_stage EXIT
chown hermes:hermes "${agent_reach_stage}"
chmod 0700 "${agent_reach_stage}"
find "${agent_reach_source}" -type f -print0 >"${agent_reach_file_list}"
while IFS= read -r -d '' agent_reach_file; do
  agent_reach_relative="${agent_reach_file#${agent_reach_source}/}"
  install -d -m 0700 -o hermes -g hermes \
    "${agent_reach_stage}/$(dirname "${agent_reach_relative}")"
  install -m 0400 -o hermes -g hermes "${agent_reach_file}" \
    "${agent_reach_stage}/${agent_reach_relative}"
done <"${agent_reach_file_list}"
rm -f -- "${agent_reach_file_list}"
agent_reach_file_list=""
for required_agent_reach_file in SKILL.md SOURCE.md LICENSE references/upstream-SKILL.md; do
  [[ -f "${agent_reach_stage}/${required_agent_reach_file}" ]] || {
    echo "Agent Reach staging lost required file: ${required_agent_reach_file}" >&2
    exit 1
  }
done

# Stop the old loop only after a complete replacement is staged. This prevents
# it from observing a half-written authoritative source and propagating that
# partial tree into the runtime fleet.
if systemctl is-active --quiet hermes-runtime-reconciler.service; then
  systemctl stop hermes-runtime-reconciler.service
fi
agent_reach_previous="${agent_reach_parent}/.agent-reach-previous.$$"
if [[ -e "${agent_reach_previous}" ]]; then
  echo "unsafe pre-existing Agent Reach backup: ${agent_reach_previous}" >&2
  exit 1
fi
agent_reach_moved_previous=0
if [[ -e "${agent_reach_target}" ]]; then
  if [[ -L "${agent_reach_target}" || ! -d "${agent_reach_target}" ]]; then
    echo "unsafe Agent Reach worker target: ${agent_reach_target}" >&2
    exit 1
  fi
  mv -- "${agent_reach_target}" "${agent_reach_previous}"
  agent_reach_moved_previous=1
fi
if ! mv -- "${agent_reach_stage}" "${agent_reach_target}"; then
  if [[ "${agent_reach_moved_previous}" == "1" && ! -e "${agent_reach_target}" ]]; then
    mv -- "${agent_reach_previous}" "${agent_reach_target}"
  fi
  exit 1
fi
agent_reach_stage=""
if [[ "${agent_reach_moved_previous}" == "1" ]]; then
  rm -rf -- "${agent_reach_previous}"
fi
trap - EXIT
# Read (not executed) by apply_brain_release, which installs it into the
# company container as /opt/data/bin/brain-search on every release apply.
install -m 0400 -o hermes -g hermes "${repo_root}/runtime-worker/brain_search.py" "${worker_root}/brain_search.py"
# Company Brain sweep modules: Company Base re-snapshot (+ the manifest script
# it shells out to), agent-proposed learning mirror, and the bootstrap miner.
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/refresh_company_base.py" "${worker_root}/refresh_company_base.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/refresh-company-manifest.py" "${worker_root}/refresh-company-manifest.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/learning_proposal_sync.py" "${worker_root}/learning_proposal_sync.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/brain_bootstrap.py" "${worker_root}/brain_bootstrap.py"
# Curation input for the Company Base skills subtree. Installed only if absent
# so an ops-tuned allowlist on the host is never clobbered by a redeploy.
company_base_root="${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}/company-base"
if [ ! -f "${company_base_root}/company-base-allowlist.txt" ]; then
  install -d -m 0755 -o hermes -g hermes "${company_base_root}"
  install -m 0644 -o hermes -g hermes \
    "${repo_root}/infra/runtime/company-base-allowlist.txt" \
    "${company_base_root}/company-base-allowlist.txt"
fi

company_data_dir="${HERMES_COMPANY_DATA_DIR:-/home/hermes/runtimes/data/marlon-company}"
if [[ -d "${company_data_dir}" ]]; then
  install -d -m 0700 -o hermes -g hermes "${company_data_dir}/.hub"
  install -m 0500 -o hermes -g hermes \
    "${repo_root}/runtime-worker/company_integration_helper.py" \
    "${company_data_dir}/.hub/company_integration_helper.py"
fi
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/hermes-runtime-worker-launch" "/home/hermes/.local/bin/hermes-runtime-worker-launch"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/hermes-connection-broker-launch" "/home/hermes/.local/bin/hermes-connection-broker-launch"
install -m 0600 -o hermes -g hermes "${repo_root}/infra/runtime/compose.personal.yaml" "${runtime_compose_root}/compose.personal.yaml"
install -m 0600 -o hermes -g hermes "${repo_root}/infra/runtime/compose.personal-hawala.yaml" "${runtime_compose_root}/compose.personal-hawala.yaml"
# Composio overlay + broker compose. The provisioner defaults to
# ${runtime_compose_root}/compose.personal-composio.yaml and aborts with
# "Composio Personal compose overlay is missing" when --composio is requested
# and the file is absent, so it has to ship with the other compose files rather
# than be copied by hand at enablement time.
install -m 0600 -o hermes -g hermes "${repo_root}/infra/runtime/compose.personal-composio.yaml" "${runtime_compose_root}/compose.personal-composio.yaml"
install -m 0600 -o hermes -g hermes "${repo_root}/infra/runtime/compose.composio-broker.yaml" "${runtime_compose_root}/compose.composio-broker.yaml"
# Composio broker payload. The broker container bind-mounts these two from the
# runtime root, and refuses to start if the registry/policy files are readable
# by group or others — hence 0500/0600 here. The API key is NOT installed by
# this script: it lives only in composio-broker.env (root-owned 0600), written
# once per host per docs/runbooks/COMPOSIO_ROLLOUT.md.
# Hawala memory plugin. The provisioner defaults --hawala-memory to
# <provisioner dir>/../agent-plugins/hawala-memory, which resolves to
# ${worker_root}/../agent-plugins/hawala-memory once installed, and aborts with
# "Hawala memory plugin is missing" when it is absent. Mirror the repo layout
# one level above the worker root so that default keeps resolving.
# Missing sources WARN instead of aborting: this script runs mid-activation, so
# a hard failure here leaves the Hub rolled back and the worker half-installed.
# A stale plugin only breaks --composio/--hawala-memory provisioning later, and
# that failure names itself clearly.
agent_plugins_root="$(dirname "${worker_root}")/agent-plugins"
# hawala-jev (the Jev decision layer) ships the same way and is the
# provisioner's --hawala-jev default; reconcile-personal-runtimes.py reads it
# from the same installed root to bring existing containers up to date.
for runtime_plugin in hawala-memory hawala-jev; do
  if [ -d "${repo_root}/agent-plugins/${runtime_plugin}" ]; then
    install -d -m 0755 -o hermes -g hermes "${agent_plugins_root}"
    rm -rf "${agent_plugins_root}/${runtime_plugin}"
    cp -a "${repo_root}/agent-plugins/${runtime_plugin}" "${agent_plugins_root}/${runtime_plugin}"
    chown -R hermes:hermes "${agent_plugins_root}/${runtime_plugin}"
    find "${agent_plugins_root}/${runtime_plugin}" -type d -exec chmod 0755 {} +
    find "${agent_plugins_root}/${runtime_plugin}" -type f -exec chmod 0644 {} +
  else
    printf 'install-runtime-worker: WARN: agent-plugins/%s not in payload; skipping\n' "${runtime_plugin}" >&2
  fi
done

composio_broker_root="${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}/composio-broker"
install -d -m 0700 -o hermes -g hermes "${composio_broker_root}"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/personal_composio_broker.py" "${composio_broker_root}/personal_composio_broker.py"
# Same WARN-not-abort rule as the plugin above: the catalog lives outside
# runtime-worker/, so an unsealed payload must not take the whole release down.
if [ -f "${repo_root}/lib/composio/policy-catalog.json" ]; then
  install -m 0600 -o hermes -g hermes "${repo_root}/lib/composio/policy-catalog.json" "${composio_broker_root}/policy-catalog.json"
else
  printf 'install-runtime-worker: WARN: lib/composio/policy-catalog.json not in payload; skipping\n' >&2
fi
install -m 0644 "${repo_root}/infra/runtime/hermes-runtime-worker.service" "${system_unit_root}/hermes-runtime-worker.service"
install -m 0644 "${repo_root}/infra/runtime/hermes-connection-broker.service" "${system_unit_root}/hermes-connection-broker.service"
# Model credential broker (BYO model keys): payloads + unit are installed, but
# the service is enabled manually AFTER HERMES_MODEL_CREDENTIAL_BROKER_TOKEN
# (32+ bytes) lands in runtime-worker.env:
#   systemctl enable --now hermes-model-credential-broker.service
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/model_credential_broker.py" "${worker_root}/model_credential_broker.py"
install -m 0500 -o hermes -g hermes "${repo_root}/runtime-worker/hermes-model-credential-broker-launch" "/home/hermes/.local/bin/hermes-model-credential-broker-launch"
install -m 0644 "${repo_root}/infra/runtime/hermes-model-credential-broker.service" "${system_unit_root}/hermes-model-credential-broker.service"

activate_runtime_worker_services
# Converge and restart only runtimes that changed before returning control to
# release.sh. The nonzero convergence gate leaves the continuous loop stopped
# and aborts the release instead of activating a partially updated fleet.
/usr/local/sbin/hermes-runtime-reconciler \
  --apply --interval 0 --require-converged --restart-repaired
if [[ "${start_runtime_reconciler}" == "1" ]]; then
  systemctl start hermes-runtime-reconciler.service
else
  echo "runtime reconciler converged; continuous loop left stopped for release ordering"
fi
systemctl --no-pager --full status hermes-runtime-worker.service
systemctl --no-pager --full status hermes-connection-broker.service
if [[ "${start_runtime_reconciler}" == "1" ]]; then
  systemctl --no-pager --full status hermes-runtime-reconciler.service
fi
