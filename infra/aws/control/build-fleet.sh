#!/usr/bin/env bash
# Builds images on the control box and pushes them to ECR: fleet, api and gateway for the box itself
# (arm64, native), worker for the sandbox hosts (amd64, under emulation). Restarts the controller
# when it rebuilt it. The laptop only packs the committed source; no local Docker.
#   infra/aws/control/build-fleet.sh [tag] [fleet|api|gateway|worker ...]   (default: fleet)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tag=${1:-p3}
shift || true
apps=("${@:-fleet}")
region=ap-south-1
export MSYS_NO_PATHCONV=1 PYTHONUTF8=1
infra=$(cd "$here/.." && { pwd -W 2>/dev/null || pwd; })
instance=$(terraform -chdir="$infra" output -raw control_instance_id)
registry=$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$region.amazonaws.com

run() {
  local params id status
  params=$(printf '%s' "$1" | python -c 'import json,sys; print(json.dumps({"commands": [sys.stdin.read()]}))')
  id=$(aws ssm send-command --region $region --instance-ids "$instance" \
    --document-name AWS-RunShellScript --timeout-seconds 3600 --parameters "$params" \
    --query Command.CommandId --output text)
  while :; do
    status=$(aws ssm get-command-invocation --region $region --command-id "$id" \
      --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)
    case $status in Pending | InProgress | Delayed) sleep 3 ;; *) break ;; esac
  done
  aws ssm get-command-invocation --region $region --command-id "$id" --instance-id "$instance" \
    --query '[StandardOutputContent,StandardErrorContent]' --output text
  [ "$status" = Success ]
}

[ -z "$(cd "$root" && git status --porcelain)" ] || { echo "commit or stash first: the image is built from the tree"; exit 1; }
# The web app, docs and infra are not in the fleet image; the web manifest stays so the
# workspace and lockfile still line up for turbo prune.
src=$(cd "$root" && git ls-files | grep -vE '^(docs|infra)/' | grep -vE '^apps/web/' ; echo apps/web/package.json)
b64=$(cd "$root" && printf '%s\n' "$src" | tar -czf - -T - | base64 -w0)
echo "source $(( ${#b64} * 3 / 4 / 1024 )) KB at $(cd "$root" && git rev-parse --short HEAD)"

run "rm -f /tmp/fleet-src.b64" >/dev/null
# Windows caps a command line near 32 KB, and the chunk travels inside one.
for ((i = 0; i < ${#b64}; i += 24000)); do
  run "printf '%s' '${b64:i:24000}' >> /tmp/fleet-src.b64" >/dev/null
done

builds=""
for app in "${apps[@]}"; do
  case $app in
    fleet | api | gateway) platform=linux/arm64 ;;
    worker) platform=linux/amd64 ;;
    *) echo "unknown app $app"; exit 1 ;;
  esac
  builds+="docker buildx build -q --platform $platform -f apps/$app/Dockerfile -t $registry/pullo-$app:$tag --load .
docker push -q $registry/pullo-$app:$tag
"
done
restart=""
[[ " ${apps[*]} " == *" fleet "* ]] && restart="cd /opt/pullo && docker compose up -d fleet 2>&1 | tail -1"

run "set -euo pipefail
rm -rf /tmp/fleet-src && mkdir /tmp/fleet-src && cd /tmp/fleet-src
base64 -d /tmp/fleet-src.b64 | tar -xzf - && rm /tmp/fleet-src.b64
aws ecr get-login-password --region $region | docker login --username AWS --password-stdin $registry >/dev/null
docker run --privileged --rm tonistiigi/binfmt --install amd64 >/dev/null
$builds$restart
rm -rf /tmp/fleet-src && docker image prune -f >/dev/null
echo built ${apps[*]}"
