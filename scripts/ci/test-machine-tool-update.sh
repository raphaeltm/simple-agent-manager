#!/usr/bin/env bash
# Update a real, older Docker with SAM's own program, as a person's machine does when its owner
# presses "Update Docker". Only for a machine that is thrown away afterwards: it adds Docker's package
# source, goes back one version of Docker, and restarts Docker several times.
#
#   bash scripts/ci/test-machine-tool-update.sh
set -euo pipefail

if [[ "${CI:-}" != "true" ]]; then
  echo "This changes the Docker of the machine it runs on. Set CI=true to do that." >&2
  exit 1
fi

# shellcheck source=/dev/null
. /etc/os-release
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL --retry 3 "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" |
  sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update --quiet

# The newest, and the newest of another Docker: a repaired package alone would show nothing.
mapfile -t versions < <(
  apt-cache madison docker-ce | awk '{ split($3, v, "-"); if (!(v[1] in seen)) { seen[v[1]] = 1; print $3 } }'
)
if [[ "${#versions[@]}" -lt 2 ]]; then
  echo "Docker's package source has no older version" >&2
  exit 1
fi
echo "Going back to docker-ce ${versions[1]}, newest is ${versions[0]}"
sudo apt-get install --quiet --yes --allow-downgrades \
  "docker-ce=${versions[1]}" "docker-ce-cli=${versions[1]}"

cd "$(dirname "${BASH_SOURCE[0]}")/../../packages/vm-agent"
sudo env "PATH=$PATH" SAM_TEST_UPDATES_DOCKER=1 \
  go test -v -tags integration -timeout 12m -run ToolUpdateOfThisMachine ./internal/machine/
