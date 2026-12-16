#!/usr/bin/env bash
# Ships this folder and the observability configs to the control box over SSM and (re)starts the
# stack. Secrets are generated on the box the first time and never leave it. Provider keys are put
# by hand under /pullo/provider-keys/<ENV_NAME> and land in the gateway's env file only.
#   infra/aws/control/deploy.sh [tag]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tag=${1:-p3}
region=ap-south-1
instance=$(terraform -chdir="$here/.." output -raw control_instance_id)
registry=$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$region.amazonaws.com

stage=$(mktemp -d)
cp "$here/compose.yml" "$here/gateway.env" "$stage/"
cp -r "$root/infra/observability" "$stage/observability"
rm -f "$stage/observability/compose.yml"
bundle=$(tar -C "$stage" -czf - . | base64 -w0)
rm -rf "$stage"

script=$(cat <<SCRIPT
set -euo pipefail
cd /opt/pullo
rm -rf observability
echo '$bundle' | base64 -d | tar -xzf -
if [ ! -f .env ]; then
  umask 077
  printf 'POSTGRES_PASSWORD=%s\nREDIS_PASSWORD=%s\n' "\$(openssl rand -hex 24)" "\$(openssl rand -hex 24)" > .env
fi
grep -q '^GATEWAY_TOKEN=' .env || printf 'GATEWAY_TOKEN=%s\n' "\$(openssl rand -hex 32)" >> .env
sed -i '/^REGISTRY=/d;/^TAG=/d;/^LLM_MOCK_LATENCY_MS=/d' .env
printf 'REGISTRY=$registry\nTAG=$tag\n' >> .env
ssm() { aws ssm "\$@" --region $region; }
latency=\$(ssm get-parameter --name /pullo/llm_mock_latency_ms --query Parameter.Value --output text 2>/dev/null || true)
[ -z "\$latency" ] || printf 'LLM_MOCK_LATENCY_MS=%s\n' "\$latency" >> .env
# Provider keys reach the gateway container only, never .env, the api or the hosts (ADR 0019).
umask 077
ssm get-parameters-by-path --path /pullo/provider-keys --with-decryption \
  --query 'Parameters[].[Name,Value]' --output text |
  while read -r name value; do printf '%s=%s\n' "\${name##*/}" "\$value"; done > provider-keys.env
echo "provider keys: \$(cut -d= -f1 provider-keys.env | paste -sd' ' -)"
umask 022
ssm get-parameter --name /pullo/llm_mock_script --query Parameter.Value --output text > mock-script.json 2>/dev/null ||
  echo '[]' > mock-script.json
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
put gateway_urls String "http://\$ip:3002"
put gateway_token SecureString "\$GATEWAY_TOKEN"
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
