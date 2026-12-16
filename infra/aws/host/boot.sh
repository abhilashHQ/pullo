#!/bin/bash
# User data for every sandbox host: identity from instance metadata, config from Parameter Store
# (written by the control box), then the worker.
set -euo pipefail
region=ap-south-1
token=$(curl -sfX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')
instance=$(curl -sf -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/instance-id)
param() {
  aws ssm get-parameter --region "$region" --name "/pullo/$1" --with-decryption \
    --query Parameter.Value --output text
}
optional() { param "$1" 2>/dev/null || echo "$2"; }

umask 077
{
  echo "WORKER_ID=$instance"
  echo "DATABASE_URL=$(param database_url)"
  echo "REDIS_URL=$(param redis_url)"
  echo "OTEL_EXPORTER_OTLP_ENDPOINT=$(param otlp_endpoint)"
  echo "OTEL_SERVICE_NAME=vouch-worker"
  echo "SANDBOX_IMAGE=$(cat /etc/pullo/sandbox-image)"
  echo "SANDBOX_RUNTIME=$(param sandbox_runtime)"
  echo "WORKER_CONCURRENCY=$(param worker_concurrency)"
  echo "SPOT_INTERRUPTION_POLL=1"
  echo "ALLOW_FILE_REPOS=true"
  echo "SESSION_SANDBOXES_MAX=0"
  # Model calls go to the gateway on the control box, which holds the provider keys and the mock
  # script (ADR 0019); the host names a model and nothing more.
  echo "GATEWAY_URLS=$(param gateway_urls)"
  echo "GATEWAY_TOKEN=$(param gateway_token)"
  echo "LLM_PROVIDER=$(optional llm_provider mock)"
  echo "LLM_MODEL=$(optional llm_model mock)"
} > /etc/pullo/worker.env
umask 022

aws ecr get-login-password --region "$region" |
  docker login --username AWS --password-stdin "$(cut -d/ -f1 /etc/pullo/worker-image)" >/dev/null
docker pull -q "$(cat /etc/pullo/worker-image)" || true
systemctl start pullo-worker
