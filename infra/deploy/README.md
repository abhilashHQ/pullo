# infra/deploy

Production stack for one VM ([ADR 0012](../../docs/decisions/0012-single-vm-deployment.md)), on AWS
EC2 ([ADR 0013](../../docs/decisions/0013-hosting-on-aws-ec2.md)):
Caddy in front, web, api, the LLM gateway, worker and Redis behind it, Postgres on Neon.

| Service   | Image                                 | Exposed    | Gets                                                            |
| --------- | ------------------------------------- | ---------- | --------------------------------------------------------------- |
| `caddy`   | `caddy:2.10-alpine`                   | 80, 443    | `PULLO_DOMAIN`; certificates in the `caddy-data` volume         |
| `web`     | `${PULLO_IMAGE}-web:${PULLO_TAG}`     | no         | `API_URL`, `PULLO_PASSWORD_HASH`, `SESSION_SECRET`              |
| `api`     | `${PULLO_IMAGE}-api:${PULLO_TAG}`     | no         | `DATABASE_URL`, LLM model settings, the gateway and token       |
| `gateway` | `${PULLO_IMAGE}-gateway:${PULLO_TAG}` | no         | lanes, failover chains, provider keys, `DATABASE_URL`           |
| `worker`  | `${PULLO_IMAGE}-worker:${PULLO_TAG}`  | no         | the api's, `DATABASE_URL_UNPOOLED`, sandbox, Docker, GitHub App |
| `redis`   | `redis:7.4-alpine`                    | no         | append-only file in the `redis-data` volume                     |
| `sandbox` | `${SANDBOX_IMAGE}`                    | never runs | listed so `docker compose --profile image pull` fetches it      |

- `Caddyfile`: TLS for `PULLO_DOMAIN`, HSTS and other security headers, compression, and
  `flush_interval -1` so the live stream isn't buffered. Caddy sets `X-Forwarded-For` from the
  connection, which the login rate limit relies on.
- `.env.example`: every variable, copied to `.env` (mode 600) on the server. Compose reads it only
  to fill in the services' `environment`, so no service sees variables it doesn't use.
- The GitHub App key is mounted as a Compose secret at `/run/secrets/github-app`; the file must be
  readable by uid 1000 (the images' `node` user). Leave `GITHUB_APP_ID` empty to run without
  publishing.

## Run it

The full runbook, from the AWS account to operating the instance, is [`docs/deploy.md`](../../docs/deploy.md);
`bootstrap.sh` prepares a fresh Ubuntu VM (Docker, swap, security updates, `/opt/pullo`). On the
VM this folder is all of the repository there is: a sparse checkout at `/opt/pullo`, updated with
`git pull`, next to the `.env` and key file that never leave the server.

```bash
cp .env.example .env && chmod 600 .env    # fill it in
docker compose --profile image pull sandbox
docker compose pull && docker compose up -d
docker compose ps && docker compose logs -f worker
```

To try it on a development machine, build the images instead (`docker compose build`, or set
`PULLO_IMAGE` and `PULLO_TAG` to local tags) and use `PULLO_DOMAIN=localhost`, for which Caddy issues
a certificate from its own local authority (`curl -k`). Use a project name of your own
(`docker compose -p pullo-local ...`) so it doesn't share containers or volumes with the
development Redis in `infra/compose.yml`.

## Images

Built from the repository root: `apps/api/Dockerfile`, `apps/gateway/Dockerfile`, `apps/worker/Dockerfile`,
`apps/web/Dockerfile`, and `infra/sandbox` for the sandbox.

- `turbo prune <app> --docker` copies only the app's workspace packages; dependencies install
  from the pruned lockfile before the sources are copied, so code changes reuse the install layer.
- api and worker run their TypeScript directly on Node 22 (type stripping), as in development,
  with production dependencies only. The worker image adds `git` and `tini`.
- web is a Next.js standalone build (`output: 'standalone'`, traced from the repository root).
- All run as `node` (uid 1000) and have health checks: api `/healthz`, gateway `/healthz`, web
  `/healthz` (outside the sign-in gate). api and worker wait for the gateway to be healthy.

## The AWS fleet

The fleet stack ([ADR 0017](../../docs/decisions/0017-sandbox-fleet.md)) lives in `infra/aws`:
Terraform, `control/compose.yml` for the control box and `host/` for the sandbox hosts. The
gateway ([ADR 0019](../../docs/decisions/0019-llm-gateway.md)) runs there as one replica on the
control box, next to Postgres and the API.

- **Keys.** Provider keys are SecureString parameters under `/pullo/provider-keys/<ENV_NAME>`
  (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`), put by hand.
  `control/deploy.sh` reads them on the box into `provider-keys.env` (mode 600), which only the
  gateway service loads. The host role has an explicit deny on that path, so a host, its worker or
  anything that escapes a sandbox can't read them.
- **Lanes.** `control/gateway.env` holds `GATEWAY_LANES` and `FAILOVER_CHAINS` for prod: a mock
  lane for load tests, gemini, anthropic and openrouter lanes, and chains that fail
  `gemini-3.1-flash-lite` and `claude-haiku-5-5` over to the same model on OpenRouter first. Every
  lane with a `keyEnv` needs its key or the gateway won't start; drop the lanes you have no key for.
- **Callers.** The API reaches it at `http://gateway:3002`. `deploy.sh` publishes
  `/pullo/gateway_urls` (the box's private address) and `/pullo/gateway_token` (generated once in
  the box's `.env`) and `host/boot.sh` puts both in the worker env, with `LLM_PROVIDER` and
  `LLM_MODEL` from `/pullo/llm_provider` and `/pullo/llm_model` (both default to `mock`). The
  control security group opens 3002 to the hosts' group only.
- **Mock.** The mock script and latency (`/pullo/llm_mock_script`, `/pullo/llm_mock_latency_ms`)
  moved from the hosts to the gateway, since mock calls now run there.
- **Telemetry.** The gateway exports traces and metrics to the box's collector; Grafana
  provisions the gateway dashboard from `infra/observability/grafana/dashboards/pullo-gateway.json`.

```bash
# once per key, from the laptop (Git Bash: MSYS_NO_PATHCONV=1 keeps /pullo/... intact)
MSYS_NO_PATHCONV=1 aws ssm put-parameter --region ap-south-1 --type SecureString \
  --name /pullo/provider-keys/GEMINI_API_KEY --value "$GEMINI_API_KEY"
# image (built on the box from committed source), then the stack
infra/aws/control/build-fleet.sh p3 api fleet gateway worker
infra/aws/control/deploy.sh p3
```
