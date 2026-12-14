#!/bin/bash
# Runs once on the builder instance that becomes the host AMI: Docker, gVisor, the worker and
# sandbox images, the benchmark fixture repo and the worker's systemd unit. Expects REGISTRY and
# TAG in the environment and the bundle unpacked in the current directory.
set -euxo pipefail
dnf install -y docker git bzip2
systemctl enable --now docker

# Releases ship as one tarball: runsc and the containerd shim at the top, plus a gvisor-bin/ dir
# that runsc loads its helpers from, so the layout is kept next to runsc.
gvisor=20261207
url=https://storage.googleapis.com/gvisor/releases/release/$gvisor/x86_64
cd /tmp
curl -fsSLO "$url/gvisor.tar.bz2"
curl -fsSLO "$url/gvisor.tar.bz2.sha512"
sha512sum -c gvisor.tar.bz2.sha512
tar -xjf gvisor.tar.bz2 -C /usr/local/bin --no-same-owner
rm gvisor.tar.bz2 gvisor.tar.bz2.sha512
cd -
/usr/local/bin/runsc install
systemctl restart docker
runsc --version

aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin "$REGISTRY"
docker pull "$REGISTRY/pullo-worker:$TAG"
docker pull "$REGISTRY/pullo-sandbox:$TAG"
docker run --rm --runtime=runsc --network none "$REGISTRY/pullo-sandbox:$TAG" node -e 'console.log("runsc ok")'

mkdir -p /etc/pullo /srv/pullo
echo "$REGISTRY/pullo-worker:$TAG" > /etc/pullo/worker-image
echo "$REGISTRY/pullo-sandbox:$TAG" > /etc/pullo/sandbox-image

rm -rf /srv/pullo/fixture.git /tmp/fixture-work
cp -r fixture /tmp/fixture-work
git -C /tmp/fixture-work init -q -b main
git -C /tmp/fixture-work -c user.name=t -c user.email=t@t add -A
git -C /tmp/fixture-work -c user.name=t -c user.email=t@t commit -qm init
git clone -q --bare /tmp/fixture-work /srv/pullo/fixture.git
chmod -R a+rX /srv/pullo
# git refuses repos owned by another uid, so the fixture belongs to the worker image's user.
chown -R "$(docker run --rm --entrypoint id "$REGISTRY/pullo-worker:$TAG" -u)" /srv/pullo/fixture.git
docker run --rm -v /srv/pullo:/srv/pullo:ro --entrypoint git "$REGISTRY/pullo-worker:$TAG" \
  clone -q file:///srv/pullo/fixture.git /tmp/fixture-check
echo "fixture clone ok"

install -m 0644 pullo-worker.service /etc/systemd/system/pullo-worker.service
systemctl daemon-reload
