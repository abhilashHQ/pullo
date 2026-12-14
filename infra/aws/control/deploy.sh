#!/usr/bin/env bash
# Ships this folder and the observability configs to the control box over SSM and (re)starts the
# stack. Secrets are generated on the box the first time and never leave it.
#   infra/aws/control/deploy.sh [tag]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tag=${1:-p3}
region=ap-south-1
instance=$(terraform -chdir="$here/.." output -raw control_instance_id)
registry=$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$region.amazonaws.com

stage=$(mktemp -d)
cp "$here/compose.yml" "$stage/"
cp -r "$root/infra/observability" "$stage/observability"
rm -f "$stage/observability/compose.yml"
bundle=$(tar -C "$stage" -czf - . | base64 -w0)
rm -rf "$stage"

script=$(cat <<SCRIPT
set -euo pipefail
cd /opt/pullo
echo '$bundle' | base64 -d | tar -xzf -
if [ ! -f .env ]; then
  umask 077
  printf 'POSTGRES_PASSWORD=%s\nREDIS_PASSWORD=%s\n' "\$(openssl rand -hex 24)" "\$(openssl rand -hex 24)" > .env
fi
sed -i '/^REGISTRY=/d;/^TAG=/d' .env
printf 'REGISTRY=$registry\nTAG=$tag\n' >> .env
aws ecr get-login-password --region $region | docker login --username AWS --password-stdin $registry >/dev/null
docker compose pull -q
docker compose up -d --remove-orphans
docker compose ps --format '{{.Name}} {{.Status}}'
token=\$(curl -sfX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
ip=\$(curl -sf -H "X-aws-ec2-metadata-token: \$token" http://169.254.169.254/latest/meta-data/local-ipv4)
set -a; . ./.env; set +a
put() { aws ssm put-parameter --region $region --overwrite --name "/pullo/\$1" --type "\$2" --value "\$3" >/dev/null; }
put database_url SecureString "postgresql://pullo:\$POSTGRES_PASSWORD@\$ip:5432/pullo"
put redis_url SecureString "redis://:\$REDIS_PASSWORD@\$ip:6379"
put otlp_endpoint String "http://\$ip:4318"
echo "published host config for \$ip"
SCRIPT
)

id=$(aws ssm send-command --region $region --instance-ids "$instance" \
  --document-name AWS-RunShellScript --timeout-seconds 900 \
  --parameters "$(printf '%s' "$script" | python -c 'import json,sys; print(json.dumps({"commands": [sys.stdin.read()]}))')" \
  --query Command.CommandId --output text)
echo "ssm command $id"
while :; do
  status=$(aws ssm get-command-invocation --region $region --command-id "$id" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)
  case $status in Pending | InProgress | Delayed) sleep 5 ;; *) break ;; esac
done
aws ssm get-command-invocation --region $region --command-id "$id" --instance-id "$instance" \
  --query '[Status,StandardOutputContent,StandardErrorContent]' --output text
[ "$status" = Success ]
