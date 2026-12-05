#!/usr/bin/env bash
set -euo pipefail

runtime_root="${HERMES_RUNTIME_ROOT:-/home/hermes/runtimes}"
mapfile -t company_containers < <(docker ps --filter label=com.hawala.hermes.workspace-kind=company --format '{{.Names}}' | sort)
mapfile -t personal_containers < <(docker ps --filter label=com.hawala.hermes.workspace-kind=personal --format '{{.Names}}' | sort)
containers=("${company_containers[@]}" "${personal_containers[@]}")
failed=0

check() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    printf 'PASS %s\n' "${label}"
  else
    printf 'FAIL %s\n' "${label}"
    failed=1
  fi
}

check "runtime root is private" test "$(stat -c %a "${runtime_root}")" = "700"
check "data root is private" test "$(stat -c %a "${runtime_root}/data")" = "700"
check "secret root is private" test "$(stat -c %a "${runtime_root}/secrets")" = "700"
check "exactly one shared Company container exists" test "${#company_containers[@]}" = "1"

while IFS= read -r secret_file; do
  check "secret file mode 0600: $(basename "${secret_file}")" \
    test "$(stat -c %a "${secret_file}")" = "600"
done < <(find "${runtime_root}/secrets" -maxdepth 1 -type f -print | sort)

for container_name in "${containers[@]}"; do
  check "${container_name} is healthy" \
    test "$(docker inspect --format '{{.State.Health.Status}}' "${container_name}")" = "healthy"
  check "${container_name} root filesystem is read-only" \
    test "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "${container_name}")" = "true"
  check "${container_name} drops all capabilities by default" \
    sh -c "docker inspect --format '{{json .HostConfig.CapDrop}}' '${container_name}' | grep -q '\"ALL\"'"
  check "${container_name} blocks privilege escalation" \
    sh -c "docker inspect --format '{{json .HostConfig.SecurityOpt}}' '${container_name}' | grep -q 'no-new-privileges:true'"
  check "${container_name} cannot write its image filesystem" \
    sh -c "! docker exec '${container_name}' touch /opt/hermes/.privacy-write-test"
done

networks_are_disjoint() {
  local company_container="$1"
  local personal_container="$2"
  local company_networks personal_networks company_network personal_network
  company_networks="$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "${company_container}")"
  personal_networks="$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "${personal_container}")"
  for company_network in ${company_networks}; do
    for personal_network in ${personal_networks}; do
      if [[ "${company_network}" == "${personal_network}" ]]; then
        return 1
      fi
    done
  done
}

for personal_container in "${personal_containers[@]}"; do
  check "Company and ${personal_container} do not share a Docker network" \
    networks_are_disjoint "${company_containers[0]:-missing}" "${personal_container}"
done

# personal <-> personal disjointness (HIGH H3): every personal runtime reaches
# the model gateway, and if two of them share a bridge to do so they are
# L3-reachable from each other with only the per-runtime API_SERVER_KEY bearer
# in between. Assert that no two DIFFERENT employees' personal runtimes share a
# Docker network. Containers belonging to the SAME employee (runtime + its
# sidecars) legitimately share that employee's per-project personal-runtime
# network, so pairs with the same employee-slug label are skipped.
employee_slug_of() {
  docker inspect \
    --format '{{index .Config.Labels "com.hawala.hermes.employee-slug"}}' "$1"
}

personal_count="${#personal_containers[@]}"
for ((i = 0; i < personal_count; i++)); do
  for ((j = i + 1; j < personal_count; j++)); do
    a="${personal_containers[i]}"
    b="${personal_containers[j]}"
    if [[ "$(employee_slug_of "${a}")" == "$(employee_slug_of "${b}")" ]]; then
      continue
    fi
    check "${a} and ${b} do not share a Docker network" \
      networks_are_disjoint "${a}" "${b}"
  done
done

exit "${failed}"
