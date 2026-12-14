#!/usr/bin/env bash
# Bakes the sandbox host AMI: launches a builder from Amazon Linux 2023, runs install.sh on it over
# SSM, images it and terminates it. Prints the AMI id for terraform's host_ami_id.
#   infra/aws/host/bake.sh [tag]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tag=${1:-p3}
region=ap-south-1
# Git Bash rewrites /-prefixed args such as SSM parameter names, so conversion stays off and
# Windows-native terraform gets a C:/ style path (pwd -W) instead.
export MSYS_NO_PATHCONV=1
# The AWS CLI on Windows prints through cp1252 and dies on the install log's non-ASCII output.
export PYTHONUTF8=1 PYTHONIOENCODING=utf-8
infra=$(cd "$here/.." && { pwd -W 2>/dev/null || pwd; })
tf() { terraform -chdir="$infra" output -raw "$1"; }
registry=$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$region.amazonaws.com
subnet=$(terraform -chdir="$infra" output -json subnet_ids | python -c 'import json,sys; print(json.load(sys.stdin)[0])')
base=$(aws ssm get-parameter --region $region \
  --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --query Parameter.Value --output text)

instance=$(aws ec2 run-instances --region $region --image-id "$base" --instance-type c7i.large \
  --subnet-id "$subnet" --security-group-ids "$(tf hosts_security_group_id)" \
  --iam-instance-profile Name=pullo-host \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1 \
  --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=30,VolumeType=gp3,Encrypted=true}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=pullo-host-builder},{Key=project,Value=pullo}]' \
  --query 'Instances[0].InstanceId' --output text)
echo "builder $instance"
trap 'aws ec2 terminate-instances --region $region --instance-ids "$instance" >/dev/null; echo "terminated $instance"' EXIT

until [ "$(aws ssm describe-instance-information --region $region \
  --filters Key=InstanceIds,Values="$instance" \
  --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)" = Online ]; do
  sleep 10
done

stage=$(mktemp -d)
cp "$here/install.sh" "$here/pullo-worker.service" "$stage/"
cp -r "$root/packages/agent/fixtures/add-bug" "$stage/fixture"
bundle=$(tar -C "$stage" -czf - . | base64 -w0)
rm -rf "$stage"
script="set -euo pipefail; rm -rf /root/bake; mkdir -p /root/bake; cd /root/bake
echo '$bundle' | base64 -d | tar -xzf -
REGISTRY=$registry TAG=$tag bash install.sh 2>&1 | tail -40"
id=$(aws ssm send-command --region $region --instance-ids "$instance" \
  --document-name AWS-RunShellScript --timeout-seconds 1800 \
  --parameters "$(printf '%s' "$script" | python -c 'import json,sys; print(json.dumps({"commands": [sys.stdin.read()]}))')" \
  --query Command.CommandId --output text)
while :; do
  status=$(aws ssm get-command-invocation --region $region --command-id "$id" --instance-id "$instance" \
    --query Status --output text 2>/dev/null || echo Pending)
  case $status in Pending | InProgress | Delayed) sleep 10 ;; *) break ;; esac
done
aws ssm get-command-invocation --region $region --command-id "$id" --instance-id "$instance" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text
[ "$status" = Success ] || { echo "install failed: $status"; exit 1; }

ami=$(aws ec2 create-image --region $region --instance-id "$instance" \
  --name "pullo-host-$tag-$(date -u +%Y%m%d%H%M)" \
  --tag-specifications 'ResourceType=image,Tags=[{Key=project,Value=pullo}]' 'ResourceType=snapshot,Tags=[{Key=project,Value=pullo}]' \
  --query ImageId --output text)
aws ec2 wait image-available --region $region --image-ids "$ami"
echo "ami $ami"
