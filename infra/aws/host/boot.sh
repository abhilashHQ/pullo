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

umask 077
{
  echo "WORKER_ID=$instance"
  echo "DATABASE_URL=$(param database_url)"
  echo "REDIS_URL=$(param redis_url)"
  echo "OTEL_EXPORTER_OTLP_ENDPOINT=$(param otlp_endpoint)"
  echo "OTEL_SERVICE_NAME=pullo-worker"
  echo "SANDBOX_IMAGE=$(cat /etc/pullo/sandbox-image)"
  echo "SANDBOX_RUNTIME=$(param sandbox_runtime)"
  echo "WORKER_CONCURRENCY=$(param worker_concurrency)"
  echo "SPOT_INTERRUPTION_POLL=1"
  echo "ALLOW_FILE_REPOS=true"
  echo "SESSION_SANDBOXES_MAX=0"
  echo "LLM_PROVIDER=mock"
  echo "LLM_MODEL=mock"
  echo "LLM_MOCK_SCRIPT=/srv/pullo/mock-script.json"
  echo "LLM_MOCK_LATENCY_MS=$(param llm_mock_latency_ms)"
} > /etc/pullo/worker.env
umask 022
param llm_mock_script > /srv/pullo/mock-script.json

aws ecr get-login-password --region "$region" |
  docker login --username AWS --password-stdin "$(cut -d/ -f1 /etc/pullo/worker-image)" >/dev/null
docker pull -q "$(cat /etc/pullo/worker-image)" || true
systemctl start pullo-worker
