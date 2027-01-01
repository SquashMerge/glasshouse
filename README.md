# Glasshouse

**Glasshouse by SquashMerge** is a source-available observability and evaluation platform for agentic applications. Inspect what happened in production, turn evidence into regression cases, and measure a change before rolling it out.

[Run from source](#quick-start) · [Self-host in production](docs/self-hosted-production.md) · [Product roadmap](docs/02-roadmap.md)

## What you can do today

- **Observe.** Send [OTLP traces, logs and metrics](docs/03-otel-ingest.md) to an authorized Project. Explore logical traces, their observation trees and live updates, or find traces and observations with [bounded, exact filters](docs/03-otel-ingest.md#logical-traces-and-exact-discovery). Inspect [reported tokens and retained text](#inspect-reported-tokens-preview) without treating them as billing data.
- **Curate and evaluate.** Review trace evidence and human feedback, publish immutable [Dataset versions](docs/05-unified-dataset-workflow.md), and run a configured LLM against pinned definitions in **Evaluations → Managed**. Review [run evidence and comparisons](docs/evaluation-run-evidence.md) and use [Admin-approved release/CI gates](docs/evaluation-gates.md) for pinned runs.
- **Bring your own evaluator.** Use the [Scores API](docs/api-scores.md) to attach a typed result to an existing Trace or Observation. Use the separate [external results API](docs/external-evaluation-results.md) for trial plans, attempts and immutable seals, with or without telemetry. In **Evaluations → External**, inspect trials, [compare the baseline's metrics against one candidate](docs/external-evaluation-results.md#compare-in-glasshouse) or compare one metric against up to four candidates, browse sealed history, or check an exact build's recording status. Admins can [export sealed evidence as JSONL](docs/external-evaluation-results.md#export-a-sealed-run). These reports are advisory, not verified execution or release approval.
- **Improve and govern.** Manage immutable prompt versions, run [guarded system-prompt optimization](#gepa-prompt-optimization-and-llm-providers), and use [Project governance](docs/09-governance-runbook.md) for redaction, retention and audit. Local accounts use organization-wide Admin, User and Read-only roles; [backup and isolated restore](docs/backup-restore.md) support self-hosted operation.

**Local dev stack:** PostgreSQL 18.6 + ClickHouse 26.10.2.103 + [Valkey 9.1.3](https://valkey.io) (open-source Redis fork) + Hono + React dashboard, behind `make dev`.

See the [supported datastore contract](docs/datastore-upgrades.md) for version sources and verification. Backup/restore supports the current versions; legacy datastore migration and cross-version restore are unsupported.

OTLP metrics support HTTP JSON/protobuf/gzip and the optional gRPC MetricsService,
all five metric kinds, exact timestamps/integers, authenticated point readback and
opt-in governed retention. See [metrics ingestion and limits](docs/otlp-metrics.md)
and the authenticated **Metrics** page.

For the separate self-hosted production path, use [`docs/self-hosted-production.md`](docs/self-hosted-production.md) and `infra/compose.production.yaml`. The source development Compose files (`infra/compose.yaml`, `infra/compose.deps.yaml`) and `make dev` are not production deployments.

The development Compose files preserve the established physical data-volume IDs for PostgreSQL, ClickHouse and Valkey. Do not delete them to fix a startup or upgrade problem.

### Container log rotation

Both local Compose modes use Docker's `local` logging driver with conservative per-service defaults of `10m` maximum file size and `3` files: the full stack (`infra/compose.yaml`) and the fast local API/frontend mode (`infra/compose.deps.yaml`, started with `make deps-up`). This bounds active local container logs to approximately 30 MiB per service, excluding driver metadata and filesystem overhead; it is not a retention guarantee. Override `DOCKER_LOG_DRIVER`, `DOCKER_LOG_MAX_SIZE`, and `DOCKER_LOG_MAX_FILE` in the untracked `infra/.env` without editing tracked Compose files. The values are interpolated into every service in both files, so `max-size` and `max-file` must be accepted by the selected driver. The base files support drivers such as `local` and `json-file`; they do not claim arbitrary external-driver option compatibility. For an external driver with different options, use a deployment-specific Compose override that replaces the service logging configuration and follow that driver's retention settings.

External drivers generally send logs elsewhere and may ignore or reject these local rotation options; their backend controls retention and disk usage. Export or forward logs to the operator's logging system before local rotation removes older files. For a one-time full-stack capture, run `docker compose --project-directory . --env-file infra/.env -f infra/compose.yaml logs --no-color > glasshouse-logs.txt` from the repository root; when using `make deps-up`, use `-f infra/compose.deps.yaml` instead. Protect and transfer the resulting file according to your organization’s log-handling policy. This change only configures Docker's logging metadata and does not add credentials, authorization headers, or application payloads to logs.

## Try a workflow

Run a configured evaluation in Glasshouse, or use the [Scores API](docs/api-scores.md) to submit external scores from your own evaluator. Each score attaches a numeric, boolean, or categorical result to a trace or one observation. You don’t need a Glasshouse-managed run, Dataset, SDK, or model provider. To report a run with planned trials and attempts, use the separate [external results API](docs/external-evaluation-results.md). Trace links are optional there.

Try the [synthetic loopback example](docs/external-evaluation-results.md#report-a-synthetic-result-on-loopback) in a disposable Project. In **Evaluations → External → Compare**, select the same `atlas-v1` run for both sides, `control` as baseline, `variant` as candidate and `exact` as metric. Choose **Compare** and follow `basic` → `case-1` → trial 0. The baseline measured `false`; the candidate is missing. The partial seal does not support a headline.

See the [roadmap](docs/02-roadmap.md) for release work, evaluation and investigation follow-ups, and deferred capabilities. Glasshouse does not yet ship a first-party MCP server, an Investigations inbox, an Agent Registry, or execution of your deployed agent. The [client-reported introspection contract](docs/agent-introspection-contract.md) is not agent execution.

## License

Licensed under the [Business Source License 1.1](LICENSE) (SPDX identifier: `BUSL-1.1`). The Licensed Work is Glasshouse, © 2026 SquashMerge. Production-use eligibility and restrictions are governed by the Additional Use Grant; the Change Date and Change License are specified in `LICENSE`. Third-party materials that carry their own license remain under their original terms.

For commercial licensing inquiries, contact [support@squashmerge.ai](mailto:support@squashmerge.ai).

## GitHub Releases

The release workflow builds an application image for **Linux amd64** and a
Docker Compose v2 bundle. If no versioned [GitHub Release](https://github.com/SquashMerge/glasshouse/releases)
is available, use the source instructions below. When installing a published
release, download the compressed image archive, Compose bundle, and `SHA256SUMS`. Verify
`sha256sum -c SHA256SUMS` and stop if verification fails. Run
`docker load --input glasshouse-image.tar.gz` and unpack
`glasshouse-compose.tar.gz`; follow the README included in that bundle (see the
[source template](deploy/release/README.md)) to configure secrets, HTTPS, and
start the stack. The bundle does not pull the application image from a registry.
The checksums detect corruption, not malicious release authors.
PostgreSQL, ClickHouse, and Valkey remain separate services with persistent data.
Back up before upgrading and never delete existing volumes as a routine step.

Maintainers: require reviewed, protected `main`, and use repository rules to
restrict version-tag creation to trusted maintainers and prevent moving or
deleting release tags. Workflow code and tag creators are trust anchors;
this workflow cannot enforce its own
protection against a malicious tagged workflow. After review and green CI, a
trusted maintainer creates a version tag such as `v1.2.3` on reviewed `main`
and pushes it deliberately. Tag pushes build once, test the exported/reloaded
image using the bundled Compose files, and create a draft with generated notes.
Both archives must still match their pre-test checksums, and the tag must still
resolve to the tested commit when checked before draft creation. The workflow
never overwrites an existing release. If an upload fails, inspect
and resolve the incomplete draft before retrying. A human must inspect the
assets and notes and explicitly publish the draft. Pull requests only build and
test; they cannot create a release.

## Quick Start

### Docker-only development

Install Docker with Compose v2.13+ and GNU Make. You do not need Bun, Node.js,
or uv on the host for this path; the application images install and build their
own dependencies. From the repository root, create a private environment file
if one does not already exist:

```sh
if [ ! -e infra/.env ] && [ ! -L infra/.env ]; then
  (umask 077; set -C; cat infra/.env.example > infra/.env)
fi
```

Keep `infra/.env` readable only by your user (`chmod 600 infra/.env` for an
existing file you own). Set unique local secrets for `POSTGRES_PASSWORD`,
`CLICKHOUSE_PASSWORD`, `VALKEY_PASSWORD`, and `UI_PASSWORD`. Compose embeds
`POSTGRES_PASSWORD` in a database URL, so use only URL-unreserved ASCII
characters (`A–Z`, `a–z`, `0–9`, `-`, `.`, `_`, `~`). For example, generate
that password with `openssl rand -hex 32`. For fresh browser setup, also set
`GLASSHOUSE_AUTH_BOOTSTRAP_MODE=local` and
`GLASSHOUSE_PUBLIC_ORIGIN=http://localhost:5173` in that file before starting:

```sh
make dev
```

For a fresh browser setup, choose local mode **before** the first start, as
shown above. The default Basic bootstrap is useful for API-only work but
permanently closes browser first-Admin setup. `UI_USERNAME` and `UI_PASSWORD`
are not browser sign-in credentials. Do not switch modes on an existing
instance to try to reopen setup.
If you use a different loopback hostname or web port, use that exact origin
both in `GLASSHOUSE_PUBLIC_ORIGIN` and in the browser.

Once `make dev` is healthy, provision the one-time setup secret with OpenSSL
and the Bun runtime already in the API container:

```sh
umask 077
setup_file=$(mktemp)
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$setup_file"
docker compose --project-directory . --env-file infra/.env -f infra/compose.yaml \
  exec -T api sh -c '
    set -eu
    umask 077
    token_file=$(mktemp)
    trap '\''rm -f "$token_file"'\'' EXIT
    cat > "$token_file"
    GLASSHOUSE_LOCAL_BOOTSTRAP_TOKEN_FILE="$token_file" bun run --cwd /app/apps/api auth:provision-bootstrap
  ' < "$setup_file"
```

Open [the loopback setup page](http://localhost:5173/setup), enter the secret
from `$setup_file`, and create a distinct local Admin username and password.
Delete the file (`rm -f "$setup_file"`) after use. See the
[bootstrap runbook](docs/local-credentials-runbook.md#first-admin-bootstrap)
for expiry, replacement and recovery. For production, follow the separate
[HTTPS deployment guide](docs/self-hosted-production.md).

`make doctor` checks the host development toolchain as well as the environment; it is not a prerequisite for `make dev`. The Makefile passes an explicit Compose file, so it does not automatically load `infra/compose.override.yaml`. If you use an override, pass it as a second `-f` after `-f infra/compose.yaml` with the same `--project-directory .` and `--env-file infra/.env`. Do not assume that override file is gitignored.

### Host development prerequisites

- Docker with Compose v2.13+ and GNU Make as above
- Bun 1.3.14+ (replaces both the package manager and the runtime; install from [bun.sh](https://bun.sh))
- Node.js 22.12+ (required by local migration tooling; install from [nodejs.org](https://nodejs.org/))
- uv (for the Python codegen client; install from [docs.astral.sh/uv](https://docs.astral.sh/uv/))

Docker selects the native ClickHouse image (`linux/arm64` on Apple Silicon,
`linux/amd64` on x86-64). Do not force the amd64 variant on Apple Silicon:
ClickHouse can fail to start when running under emulation.

#### Option A — automatic install via asdf

If you use [asdf](https://asdf-vm.com/), the repo's `.tool-versions` pins the asdf-managed dev tools at the versions the project was built against:

```
bun 1.3.14
nodejs 22.12.0
```

The Postgres, ClickHouse, and Valkey **servers** run in Docker (Compose brings them up). Their CLI clients (`psql`, `clickhouse-client`, `valkey-cli`) are best installed via your OS package manager — see Option B.

Run once after cloning:

```sh
make setup-tools
```

This installs the asdf plugins for every tool and installs the pinned versions. It first uses asdf's plugin index, with explicit upstream fallbacks for Bun and Node.js when the index is unavailable. Re-run anytime `.tool-versions` changes.

### Dependency supply-chain policy

Bun's resolution policy requires a seven-day publication age for newly resolved npm versions (`bunfig.toml`). New direct dependencies are saved as exact versions. A trusted-base workflow independently checks package versions newly added to `bun.lock` against the npm registry without checking out or executing pull-request code. Review that result before merging; the workflow is not currently enforced by the repository's branch rules. Do not override this policy or add exclusions without a documented security review.

> Note: asdf-managed Postgres / Redis plugins build from source and need a C toolchain (`gcc`) plus `unzip`/`uconv` etc. That's why `.tool-versions` only lists Bun and Node.js — the dev tools the runtime actually needs.

#### Option B — install manually

| Tool | Install |
|---|---|
| Bun | `curl -fsSL https://bun.sh/install \| bash` (or via asdf) |
| Node.js 22 | `nvm install 22` (or via asdf) |
| uv | `curl -LsSf https://astral.sh/uv/install.sh \| sh` |
| Postgres client (`psql`) | `apt-get install postgresql-client` / `brew install libpq` |
| Valkey client (`valkey-cli`) | `apt-get install valkey-tools` / `brew install valkey` |
| ClickHouse client | `curl https://clickhouse.com/ \| sh` (or `brew install clickhouse`) |

`make doctor` checks the minimum versions after install.

Before running the API or web app on the host, create and populate the gitignored `infra/.env` as above if you have not already done so. Install the exact committed Bun dependency graph:

```sh
bun install --frozen-lockfile
```

### `make dev`

Brings up the full stack (Postgres + ClickHouse + Valkey + Hono API + Vite web) with healthchecks and waits for all services to be ready. Every API start validates PostgreSQL migration filenames, then runs the PostgreSQL and ClickHouse migration runners concurrently and starts serving only after both succeed. PostgreSQL waits for the `node-pg-migrate` advisory lock before applying or verifying migrations, while ClickHouse checksum-verifies changesets before skipping ones it has already applied. ClickHouse schema application is serialized with a PostgreSQL advisory lock, so multiple API instances sharing the same PostgreSQL and ClickHouse instances cannot apply one changeset concurrently.

Development Compose publishes the API and dashboard on `127.0.0.1` by default. Set `API_BIND_ADDRESS` or `WEB_BIND_ADDRESS` in `infra/.env` only when you intend to expose that service on another host interface. `API_PORT` and `WEB_PORT` change the published host ports without changing the container listeners. Development endpoints use plain HTTP; keep them off untrusted networks.

On Apple Silicon, verify that `make dev` finishes and that
`docker exec glasshouse-clickhouse uname -m` reports `aarch64`. If an earlier
setup forced amd64, remove the platform override (including
`DOCKER_DEFAULT_PLATFORM` if set to amd64), then refresh the ClickHouse image
with `docker compose --project-directory . --env-file infra/.env -f infra/compose.yaml pull clickhouse`
and rerun `make dev`. Do not delete the data volume.

### Local dev (deps in Docker, api + web via bun)

If you want fast HMR on the api + frontend without rebuilding Docker images on every change, run the data services in Docker and the api + web locally with bun. Open three terminals:

```sh
# Terminal 1: data services only
make deps-up

# Terminal 2: Hono API on localhost:3000 (sources infra/.env, watches apps/api/src)
make dev-backend

# Terminal 3: Vite dev server on localhost:5173 (proxies /v1 -> :3000)
make dev-frontend
```

The local API connects to Postgres / ClickHouse / Valkey on `localhost` (the ports Docker Compose maps to the host). `make dev-backend` runs the same concurrent migration step before starting its watcher, so a fresh `deps-up` stack is migrated automatically. Watch-triggered source reloads do not repeat migrations.

The Vite dev server listens on `127.0.0.1` by default and proxies `/v1/*`, `/openapi.json`, `/reference`, and `/health` to `localhost:3000`. Set `WEB_BIND_ADDRESS` in the shell running `make dev-frontend` to opt in to another interface. This does not change how the separately started `make dev-backend` API listens.

Don't run `make dev` and `make deps-up` at the same time — the ports collide.

### Isolated OpenCode development with Dev Containers

For concurrent AI-assisted development, Glasshouse provides a Compose-based devcontainer at `.devcontainer/`. It runs PostgreSQL, ClickHouse, and Valkey on the branch container network without publishing their ports to the host. With the `opencode-devcontainers` plugin configured, start an isolated branch with `/devcontainer <branch-name>` and use `make devcontainer-db-migrate` / `make devcontainer-ch-schema` for migrations. See [`.devcontainer/README.md`](.devcontainer/README.md) for the complete workflow and required `infra/.env` setup.

### URLs after `make dev` (or local workflow)

| URL | Purpose |
|---|---|
| http://localhost:5173/setup | First Admin setup (operator secret, only while available) |
| http://localhost:5173/login | Local username/password sign-in (HttpOnly cookie session) |
| http://localhost:5173/enroll | First password or re-enrollment using an Admin-provided code |
| http://localhost:5173/access | Local account enrollment and organization-wide role management (Admin) |
| http://localhost:5173 | Dashboard (auth-gated; fresh setup or sign-in redirect) |
| http://localhost:5173/observability | Trace, observation, and log lists (auth-gated) |
| http://localhost:5173/observability/traces/:id | Trace detail with observation tree (auth-gated) |
| http://localhost:5173/audit-log | Authorized user actions and governance audit evidence |
| http://localhost:5173/evaluations/external | Read-only external runs and trial evidence for the selected Project |
| http://localhost:5173/evaluations/external/compare | [Compare sealed arms](docs/external-evaluation-results.md#compare-in-glasshouse) without launching a run |
| http://localhost:5173/evaluations/external/history | [History](docs/external-evaluation-results.md#history-in-glasshouse): inspect a named arm across sealed builds or check recording status for an exact revision without a baseline |
| http://localhost:3000/v1/traces | OTLP HTTP/JSON trace ingest (POST; auth-gated) and product trace list (GET) |
| http://localhost:3000/v1/logs | OTLP HTTP JSON/protobuf log ingest (POST; auth-gated) and typed product log list (GET) |
| http://localhost:3000/v1/external-evaluation-runs | [External evaluation results API](docs/external-evaluation-results.md): record and inspect Project-scoped, client-reported attempts and seals (`project_id` required); no managed execution or approval |
| http://localhost:3000/v1/external-evaluation-runs/compare | [Read-only POST](docs/external-evaluation-results.md#compare-sealed-arms): compare one metric with up to four candidates, or all baseline-declared metrics with one candidate, in the same Project |
| http://localhost:3000/v1/external-evaluation-runs/history | [Read-only POST](docs/external-evaluation-results.md#read-advisory-history): browse retained seals against an explicit baseline |
| http://localhost:3000/v1/external-evaluation-runs/revision-status | [Read-only POST](docs/external-evaluation-results.md#check-recording-status-for-an-exact-build): latest started declaration, not a test verdict |
| `GET /v1/external-evaluation-runs/{id}/export` | [Admin-only JSONL pages](docs/external-evaluation-results.md#export-a-sealed-run) of one sealed, client-reported run; each prepared page is audited |
| http://localhost:3000/reference | Scalar UI for the typed OpenAPI contract (auth-gated) |
| http://localhost:3000/health | Backend health check (public; no auth) |
| http://localhost:3000/openapi.json | OpenAPI 3.1 JSON document (auth-gated) |

### Find traces from a run

The trace list, detail and usage dashboard count a trace once per Project even when its child and root arrive in separate exports. The root supplies the name; duration covers the complete retained interval. The Spans tab counts the same span ID separately in different traces.

For an authorized Project, use `GET /v1/traces` or `GET /v1/observations` with `project_id`, `filter[resource.bench.run_id]`, `filter[time.from]` and `filter[time.to]` (inclusive UTC, up to seven days). Combine with `filter[session_id]`, `filter[resource.bench.trial_id]` or allowlisted `filter[attr.…]` values to match one observation. Only observations with the requested discovery labels participate. On `413`, narrow the window or add a more selective label. This is a live view: repeat the window and deduplicate after late arrivals. Logs and metrics are outside this discovery contract. See [exact filters and coverage](docs/03-otel-ingest.md#logical-traces-and-exact-discovery).

The [synthetic CLI](infra/scripts/trace-discovery.ts) follows both list cursors without fetching details. On a loopback test API with synthetic Basic credentials in `UI_USERNAME` and `UI_PASSWORD` and `E2E_API_BASE` set to its origin, run:

```sh
bun --no-env-file infra/scripts/trace-discovery.ts "$GLASSHOUSE_PROJECT_ID" run-1 2026-11-01T00:00:00Z 2026-11-01T01:00:00Z
```

For a self-contained example in the [isolated devcontainer](.devcontainer/README.md) with system Chromium installed, run `bun run build`, then `cd apps/api && bun --no-env-file tests/fixtures/trace-discovery.ts`. This creates disposable stores, sends a child, retry and root, verifies the CLI and browser, and removes the fixture databases.

### Optional OTLP/gRPC receiver

Set `OTLP_GRPC_PORT` to enable the native OTLP endpoints at
`opentelemetry.proto.collector.trace.v1.TraceService/Export`,
`opentelemetry.proto.collector.logs.v1.LogsService/Export`, and
`opentelemetry.proto.collector.metrics.v1.MetricsService/Export`. It defaults to a
loopback bind and accepts only loopback or private addresses. The listener is
plaintext, so expose it only through a TLS-terminating gRPC proxy or an
operator-controlled private network. Add the same `authorization` and
`x-glasshouse-project-id` metadata used by HTTP exporters. Logs preserve typed bodies and exact
nanoseconds; see [OTLP logs](docs/03-otel-ingest.md#logs) for limits, readback,
opt-in governance retention, and the separate Logs tab. See [OTLP metrics](docs/otlp-metrics.md)
for supported instruments and readback.

For production or an image-only snapshot, add `-f infra/compose.otlp-grpc.yaml`
or `-f deploy/snapshot/compose.otlp-grpc.yaml` to the relevant Compose command.
The optional overlay resolves the listener's private Docker service address and
publishes its port on host loopback only; a remote exporter still needs an
operator-managed TLS proxy. The GitHub Release Compose bundle ships with HTTP
ingestion only and does not include either gRPC overlay.

### Local credential foundation

PostgreSQL local credential storage supports organization-scoped ASCII usernames,
versioned Argon2id hashes, operator-token-guarded first-Admin setup, and Admin-created
first-password enrollment. See the [operator/security runbook](docs/local-credentials-runbook.md)
before selecting `GLASSHOUSE_AUTH_BOOTSTRAP_MODE=local` on a fresh install. The default
`basic` mode preserves existing operator bootstrap behavior; no environment
password is imported into a local account. The [local session API](docs/local-sessions-runbook.md) supplies
login/current-session/logout/password-change endpoints, eight-hour revocable HttpOnly
cookies, CSRF protection and the same trusted workspace principal. Configure HTTPS,
`NODE_ENV=production` and the exact `GLASSHOUSE_PUBLIC_ORIGIN` behind a proxy. The setup/account
browser UX is available at `/setup`, `/login`, `/enroll` and `/access`.
Dashboard sign-in uses separately provisioned local credentials; direct API
clients retain Basic Auth compatibility.
See [local account management](docs/local-account-management.md) for manual
enrollment-code handoff, last-Admin protection, HTTPS, recovery and the Basic
operator/API compatibility boundary. There is no email delivery or public registration.

### GEPA prompt optimization and LLM providers

Prompt optimization uses the isolated Python worker with GEPA `0.1.4` and LiteLLM for normal model-string execution. The dashboard optimizes system prompts only; it does not offer user-prompt optimization. It uses held-out validation, safe GEPA budget callback telemetry, and a strict worker-side metric-call cap; GEPA's best outputs are not retained. The dashboard asks for those two model identifiers when optimization starts; it does not collect or persist API keys. The identifiers are pinned into the job configuration and must be present in `GEPA_ALLOWED_MODELS`.

For direct provider access, inject the provider credential into the API/worker environment and allow the exact model identifiers, for example:

```sh
GEPA_ALLOWED_MODELS=openai/gpt-4o-mini,openai/gpt-4o
OPENAI_API_KEY=your-key-here
```

or:

```sh
GEPA_ALLOWED_MODELS=anthropic/claude-sonnet-4-20250514
ANTHROPIC_API_KEY=your-key-here
```

GEPA accepts provider-prefixed model names through its default adapter. Common LiteLLM-compatible providers include OpenAI, Anthropic, Google/Gemini, Azure OpenAI, and AWS Bedrock; the exact model format and required environment variables are provider-specific and must be supported by the installed GEPA/LiteLLM stack. Glasshouse does not currently maintain a provider catalog or model discovery endpoint.

An OpenAI-compatible LiteLLM proxy can be used by pointing the worker's OpenAI adapter at the proxy and supplying the proxy credential as the OpenAI key, for example:

```sh
GEPA_ALLOWED_MODELS=openai/my-proxy-model
OPENAI_API_BASE=https://litellm.example.com/v1
OPENAI_API_KEY=your-proxy-key
```

The current UI exposes model names and the metric-call budget, but not provider credentials, proxy administration, connection testing, or model discovery. Never commit these credentials or store them in prompt/job records. For Docker Compose, place them in the gitignored `infra/.env`; for production, use the deployment secret mechanism. Each job supplies GEPA with a durable provider-dispatch root key; LiteLLM derives unique deterministic task/reflection sequence keys, disables automatic retries, and sends the key through provider idempotency and request-ID facilities. `GEPA_WORKER_MODE=fake` is only for deterministic tests and does not perform LLM calls.

#### Held-out optimization datasets and promotion

Every new optimization pins an embedded `dataset.version: 1` snapshot containing a human-readable scoring rubric/objective, one or more training examples, and one or more held-out validation examples. The raw examples remain server and worker data; job responses expose only the rubric, split counts, and version. Candidates that copy example input material are blocked, including for legacy drafts at read time. Training and validation inputs must be unique and must not materially overlap, contain one another, or use reordered near-identical token sets after Unicode normalization, whitespace collapsing, and lowercasing.

The default adapter executes candidates against expected-answer labels. Training score is a diagnostic only. GEPA ranks candidates by held-out validation score, and automatic publication requires at least two independent held-out examples, a finite candidate validation score that strictly improves on the source prompt's held-out score, and a passed leakage check. A one-example validation score, including `1`, is not evidence of general quality and produces a review-required draft instead of a new prompt version.

Expected answers are evaluation labels, not few-shot prompt material. Glasshouse's reflection adapter does not put them in proposal feedback, and the API blocks normalized full expected-answer token multisets and copied material spans of at least eight normalized tokens and 48 characters, including reordered copies. The check removes control, format, and combining Unicode characters before comparison. Blocked candidates are never stored as drafts or published. Intentional few-shot prompt authoring is a separate reviewed authoring concern and is not created by optimization.

Review-required drafts retain the safe candidate, source/candidate diff, rubric, split counts, baseline and candidate held-out metrics, and leakage outcome. An authenticated actor scoped to the same project may promote a safe draft through `POST /v1/prompt-optimizations/{id}/promote`; promotion fails if the source version is no longer current. This preserves an explicit human review boundary without putting credentials, worker diagnostics, or expected-answer text in lifecycle events.

#### Development-only local CLI authentication

For local development, `GEPA_WORKER_MODE=cli` makes GEPA call a locally authenticated LLM CLI instead of a provider API key. The complete Codex setup is:

1. Install and authenticate Codex on the **same host where the Glasshouse API runs**:

   ```sh
   npm install -g @openai/codex
   codex login
   # If your CLI opens the interactive sign-in flow instead, run `codex`
   # and choose “Sign in with ChatGPT”.
   ```

2. Create the local Python environment used by the GEPA worker:

   ```sh
   uv venv worker/.venv
   uv pip install --python worker/.venv/bin/python --require-hashes -r worker/requirements.lock
   ```

3. Add the development settings to the gitignored `infra/.env` file:

   ```env
   GEPA_WORKER_MODE=cli
   GEPA_ALLOWED_MODELS=gpt-5.6-terra,gpt-5.6-luna
   GLASSHOUSE_DEV_LLM_COMMAND='["codex","exec","--model","{model}","-"]'
   GEPA_PYTHON="$PWD/worker/.venv/bin/python"
   ```

4. Start the local data services and backend:

   ```sh
   make deps-up
   make dev-backend
   ```

5. In the GEPA optimization dialog, enter either `gpt-5.6-terra` or `gpt-5.6-luna` for both the task model and reflection model. The value must be present in `GEPA_ALLOWED_MODELS`.

`make dev-backend` sources `infra/.env` from the repository root, so `$PWD` expands to the checkout path and gives the worker a canonical interpreter path. The `{model}` placeholder is replaced only within argv elements; Glasshouse sends each prompt on standard input, never invokes a shell, and reads standard output as the answer. The command must be a JSON array, so another CLI can be used when it implements the same stdin/stdout contract.

Codex's ChatGPT subscription OAuth remains in the local CLI credential store and is never read, copied, or persisted by Glasshouse. This mode is development-only and is rejected when `NODE_ENV=production`. Do not enable it in Docker or production deployments; use normal provider API credentials there. Optional limits are `GLASSHOUSE_DEV_LLM_TIMEOUT_SECONDS` (default 60, maximum 1800) and `GLASSHOUSE_DEV_LLM_MAX_OUTPUT_BYTES` (default and maximum 65536).

### Sending traces from your agent

For an OTLP HTTP/JSON sender, configure the following. `GLASSHOUSE_PROJECT_ID` must be the UUID of a project that belongs to the authenticated user's organization:

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:3000"
export GLASSHOUSE_PROJECT_ID="YOUR_PROJECT_UUID"
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Basic $(printf '%s' 'glasshouse:YOUR_PASSWORD' | base64),x-glasshouse-project-id=$GLASSHOUSE_PROJECT_ID"
export OTEL_SERVICE_NAME="my-agent"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment=production"
```

The receiver supports OTLP/HTTP JSON and protobuf, plus an optional OTLP/gRPC listener. This is a breaking migration: update clients previously using `/v1/otel/v1/traces`. See [`docs/03-otel-ingest.md`](docs/03-otel-ingest.md) for details and limitations.

For headless setup, an authorized operator can list Projects with `GET /v1/projects`. An organization Admin can send `{ "project_id": "<uuid>", "name": "my-exporter" }` to `POST /v1/admin/otlp-credentials`. See the [OpenAPI contract](openapi.yaml) for required authentication and request headers. Store the returned secret immediately; it is shown once. Configure the [bearer and Project headers](docs/03-otel-ingest.md#authentication) on the exporter. This credential cannot read telemetry or submit evaluation results.

### Check an answer and a tool call

Follow the [Scores API quickstart](docs/api-scores.md) to send a synthetic support trace and report `correctness` for the answer and `compliant` for the refund-policy Observation. Expand **External scores** beside **Trace** for the whole answer. Select the marked refund-policy row in **Waterfall** or **Tree** to see just that step’s results below the inspector’s details. **All external scores** opens both scopes together.

`POST /v1/scores` requires a product writer and a stable `Idempotency-Key`, not an ingest-only token. External scores describe what your evaluator reported. They are separate from human Feedback and trial measurements in an external run, and do not change managed Evaluation Run gates.

### Inspect reported tokens (preview)

In **Observability → Traces**, select a Project and open a Trace. **Token usage** checks the whole retained Trace, even if only the first page is visible. Select a step and open **Usage and retained text** to see that Observation’s reported tokens and their sources. Where measured, the UTF-8 byte counts show input and output text after redaction, before and after retention clipping. A short excerpt alone doesn’t tell you whether ingestion clipped the text.

For a comparison across Traces, open **Session usage** on the Traces tab. Enter an exact telemetry session ID and two inclusive UTC bounds, at most seven days apart, then choose **Read usage**. This covers matching retained Observation starts, not necessarily the whole conversation.

These [on-demand reads](docs/03-otel-ingest.md#whole-trace-token-evidence) summarize operational token reports within the selected Project. A reported zero is a measurement; missing reports and unavailable reads are not. Check coverage before comparing results: a span can report tokens without qualifying for a rollup. The preview does not infer missing totals, calculate costs or provide billing data. [#94](https://github.com/SquashMerge/glasshouse/issues/94) tracks producer coverage, including Claude Code's unconfirmed calls, and cost evidence.

### Client code generation

`openapi.yaml` is the tracked canonical OpenAPI artifact. `bun run codegen` regenerates the typed TypeScript and Python clients from it; `bun run openapi:snapshot` updates only the artifact. `bun run openapi:check` regenerates to a temporary file and rejects missing or stale canonical artifacts. `make codegen` and `make openapi-snapshot` provide equivalent generation targets. These commands are idempotent: running them twice produces no diff.

### `make seed-traces`

Bulk-loads OTLP traces into a running stack for query-perf testing or UI demos. Defaults to **100k mixed-genai+openinference traces spread across the last 30 days** (~2.3k traces/sec on the local dev stack). Override via env or flags:

```sh
make seed-traces                                 # 100k mixed, last 30 days
make seed-traces SEED_COUNT=1000                 # quick smoke
SEED_CONVENTION=genai make seed-traces           # only OTel GenAI attrs
SEED_CONVENTION=openinference make seed-traces   # only Arize Phoenix attrs
make seed-traces-reset                           # wipe + re-seed (TRUNCATE traces + observations first)
SEED_PROJECT_ID=<uuid> make seed-traces          # target a non-default project
```

The seeder resolves the authenticated organization's current `default` Project from `GET /v1/projects` and sends its ID on every OTLP request. Ingestion requires an explicit authorized Project header; use `SEED_PROJECT_ID` or `--project-id` to target another Project.

Seeded timestamps use decimal nanosecond strings, and each root span's time range contains all of its children. Trace timelines accept the API's ISO UTC timestamps as well as ClickHouse UTC timestamps, so previously seeded traces do not need to be recreated to display their timing.

Or invoke the script directly for finer control:

```sh
infra/scripts/seed-traces.sh --count 5000 --convention mixed --batch-size 100 --concurrency 8 --days 30
infra/scripts/seed-traces.sh --help
```

### `make smoke`

Runs smoke checks against an already-running stack. It verifies health, the OpenAPI collection roots, the API reference, authentication boundaries, OTLP ingestion/querying, malformed-OTLP rejection, and the Playwright dashboard smoke test.

## Docs

- [`docs/00-explainer.md`](docs/00-explainer.md) — General explainer (the "why" in plain terms)
- [Product roadmap](docs/02-roadmap.md) — what has landed on `main`, release priorities, planned work and intentional deferrals
- [OTLP ingestion](docs/03-otel-ingest.md), [Scores API](docs/api-scores.md), and [external results](docs/external-evaluation-results.md) — integration guides
- [Production operations](docs/self-hosted-production.md) and [backup/restore](docs/backup-restore.md) — self-hosted deployment, upgrade and recovery
- [`docs/05-unified-dataset-workflow.md`](docs/05-unified-dataset-workflow.md) — implementation contract for versioned datasets, reusable evaluation definitions, and runs
- [Archived platform research](docs/01-platform-design.md) — historical Agent Registry ideas, not current behavior or commitments
- [`docs/research/`](docs/research/) — Competitive analysis and framework research

## Troubleshooting

**`$'\r': command not found` when running shell scripts** — your checkout has Windows CRLF line endings (Git on Windows defaults to `core.autocrlf=true`). Fix with one of:

```sh
# Re-normalize tracked files in place
make normalize

# Or, after pulling the latest .gitattributes, force git to re-checkout:
git rm --cached infra/scripts/setup-tools.sh infra/scripts/smoke.sh infra/scripts/doctor.sh Makefile
git checkout -- infra/scripts/setup-tools.sh infra/scripts/smoke.sh infra/scripts/doctor.sh Makefile
```

The repo's `.gitattributes` enforces `eol=lf` for `*.sh`, `Makefile`, and all source files so future checkouts normalize correctly.

**`bun` plugin install fails with `unzip: command not found`** — install unzip (`apt-get install unzip` on Debian/Ubuntu, `brew install unzip` on macOS), then `make setup-tools` again.

**`docker compose ... lstat .../infra/apps: no such file or directory`** — the Compose files are invoked with the repository root as `--project-directory`, so build contexts must be `context: .` and Dockerfiles remain `apps/api/Dockerfile` / `apps/web/Dockerfile`. Pull the latest commit if your checkout still uses `context: ..`.

**`asdf plugin add nodejs` fails** — `make setup-tools` first tries asdf's plugin index and then falls back to the official `https://github.com/asdf-vm/asdf-nodejs.git` repository. If both fail, verify that git can reach GitHub and retry.

**`/health` returns 503 with `valkey: down`** — the valkey container failed healthcheck (probably wrong password or compose started before .env was edited). Run `make doctor` first; if `.env` still has `CHANGE_ME`, edit it and `make dev` again.

**`make dev` reports that `VALKEY_PASSWORD` must be set** — add a nonempty local secret to `infra/.env`. `make dev` requires the file, and Compose rejects a missing or empty required value.

**Local dev (`make dev-backend`) can't connect to Postgres / ClickHouse / Valkey** — `make deps-up` first; it brings the data services up on `localhost:5432 / 8123 / 6379`. If you ran `make dev` (full Docker stack) before, ports may still be bound; run `make down` and then `make deps-up`.

**`/v1/*` requests from the local frontend 404** — make sure `make dev-backend` is running so the Vite proxy has something to forward to. Verify with `curl http://localhost:3000/health`.

**`make dev-backend` fails with `unexpected EOF while looking for matching '`** — your `infra/.env` has Windows CRLF line endings. Pull the latest commit (which moved env-sourcing into `infra/scripts/with-local-env.sh` that self-normalizes) and re-run. Or run `make normalize` to strip CRLF in place.
