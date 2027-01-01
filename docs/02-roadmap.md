# Glasshouse product roadmap

**Status:** Authoritative product sequencing. “On `main`” describes the source tree, not a published release or a deployed instance.

Glasshouse is an **agent-first observability and evaluation platform**. Its durable
product promise is not a generic trace dashboard or a prompt playground: teams
can turn production evidence into governed regression cases, run reproducible
evaluations, understand the result, and deliberately improve their system.

The immediate priority is the first versioned self-hosted release. Build on the
existing observability, Dataset and Evaluation foundations rather than waiting
for an Agent Registry. MCP and built-in Investigations are separate planned
tracks, neither a release prerequisite nor a Registry implementation.

## Product principles

1. **Observe → curate → evaluate → learn.** Production traces and human review
   create candidate evidence; curated datasets turn that evidence into durable
   regression cases; evaluations produce reproducible results; improvement is
   deliberate, reviewable, and never an automatic production mutation.
2. **Foundation before surface area.** A feature is not complete because a page
   or endpoint exists. It needs durable schema contracts, project isolation,
   authorization, provenance, lifecycle/recovery behavior, migration coverage,
   and trustworthy UI state before Glasshouse expands it.
3. **One product model across UI, API, and SDK.** A Dataset or Evaluation made
   in the dashboard is the same resource used by the API and future SDK/CI
   integrations. There are no separate “UI datasets” or hidden execution paths.
4. **Reproducibility is a product feature.** A completed run must always answer:
   *which target, Dataset version, Evaluation definition version, evaluator
   configuration, and access scope produced this result?*
5. **Humans retain control.** Feedback is evidence, not ground truth. No raw
   feedback, judge score, optimization candidate, or draft may automatically
   change a Dataset, Evaluation gate, model, Agent, or deployment. The shipped
   GEPA **system-prompt-only** path is the deliberately narrow exception: only a
   candidate that passes configured held-out validation, leakage checks, and the
   source-version guard may publish a new prompt version; all other prompt
   candidates remain review-required or blocked.
6. **Security and tenancy are intrinsic.** Every product record, query, event,
   and background task is bound to an authorized organization and Project.
   Client-selected IDs, browser cache, telemetry attributes, and IdP claims are
   selectors or inputs—not authorization proof.
7. **Low-friction integrations remain the destination.** When the Agent
   Registry arrives, normal adoption will be OTLP configuration or a short SDK
   registration call. Declarative manifests are an export/GitOps escape hatch,
   not a prerequisite for ordinary users.

## What is already on main

| Capability | Status on `main` | Evidence / remaining boundary |
|---|---|---|
| Platform foundation and typed API | Available | PostgreSQL, ClickHouse, Valkey, Hono, React dashboard, OpenAPI and client generation, migrations, and CI quality checks. |
| OTLP and telemetry | Available | [OTLP/HTTP](03-otel-ingest.md) traces, logs and metrics, optional private OTLP/gRPC, logical traces across split exports, and [bounded exact discovery](03-otel-ingest.md#logical-traces-and-exact-discovery) for traces and observations. This does not add equivalent log/metric attribute discovery. |
| Token and retained-text evidence | Preview available | Observation-level reports and clipping evidence, plus bounded whole-Trace and exact-session rollups. Not a cost or billing ledger; [#94](https://github.com/SquashMerge/glasshouse/issues/94) remains partial. |
| Prompt management and optimization | Available | Immutable prompt versions, labels/provenance, guarded GEPA workflows, review-required outcomes, and lifecycle/SSE coverage. |
| Dataset lifecycle and Evaluation definitions | Available | Project-scoped Datasets and versions, stable Evaluation identity, ETag-protected definition drafts, immutable Definition Versions, and archive/restore/tombstone lifecycle routes. |
| Managed Evaluations and feedback | Available | Pinned configured-LLM Runs, cancellation/recovery, [bounded evidence and comparisons](evaluation-run-evidence.md), [Admin-approved gates](evaluation-gates.md), and human feedback. Historical `legacy_ad_hoc` Experiments are not Managed Run aliases. |
| External evidence | Available | [Scores API](api-scores.md) for standalone Trace/Observation results; separate [external run reports](external-evaluation-results.md) with trial and attempt inspection, a two-arm metrics overview, single-metric drill-down, history, exact-build status and audited Admin JSONL export. Neither is a Managed Run or a gate input. |
| Local identity and Project isolation | Available | [Local accounts, sessions and manual enrollment](local-account-management.md), organization-wide Admin/User/Read-only roles, server-authorized Project selection, scoped REST/worker/SSE/telemetry, and governed Project lifecycle. BYO IdP remains future work. |
| Governance and operations | Available | Project redaction, preview and bounded retention, content-free audit, [self-hosted Compose](self-hosted-production.md), and [backup and isolated restore](backup-restore.md). Versioned release tooling is present; publishing a verified release is separate. |

The [Agent Introspection Report](agent-introspection-contract.md) is limited to
client-reported references on an existing Evaluation Run task. It does not ship
Agent execution, Agno, an SDK, or the deferred [Agent Registry](https://github.com/SquashMerge/glasshouse/issues/30).

## Near-term priorities

### 1. Cut the first versioned self-hosted release

Treat defects that undermine data integrity, tenant isolation, recovery or
accessibility as release blockers. Start from a reviewed `main` with green
required checks. Exercise the tagged Linux amd64 image and Compose bundle as
an installer would: verify the archives,
load the saved image without a registry pull for the application, and check fresh
setup, HTTPS sign-in, OTLP/HTTP ingestion and readback, and backup/restore on the
[supported datastore versions](datastore-upgrades.md). The release workflow
creates a draft; a maintainer inspects the assets and notes before publishing.
State platform and transport limits in the notes: Apple Silicon development is
not an arm64 release bundle, and the bundle does not ship an OTLP/gRPC overlay.
Keep [private GHCR snapshots](https://github.com/SquashMerge/glasshouse/issues/1)
separate: the disabled-by-default workflow and image-only bundle exist, but
private registry bootstrap, access verification and controlled publication are
still tracked there.

### 2. Tighten the existing evidence loop

- **External comparison adoption:** the two-arm overview and corrected paired
  numeric delta have landed ([#139](https://github.com/SquashMerge/glasshouse/pull/139)).
  Validate each external runner's coverage and metric semantics before relying
  on its comparisons. Existing numeric `comparison.v1` consumers must interpret
  `delta` as the median of matched candidate-minus-baseline differences, not the
  difference of the two arm medians. See the [comparison rules](external-evaluation-results.md#compare-sealed-arms).
- **Managed evaluation and reviewer UX:** improve trace-to-case handoff, case
  authoring, evidence-linked comparisons, provenance and evidence coverage
  ([#60](https://github.com/SquashMerge/glasshouse/issues/60),
  [#61](https://github.com/SquashMerge/glasshouse/issues/61),
  [#62](https://github.com/SquashMerge/glasshouse/issues/62),
  [#63](https://github.com/SquashMerge/glasshouse/issues/63),
  [#67](https://github.com/SquashMerge/glasshouse/issues/67)). Improve the
  existing optimization, large-trace and home surfaces separately
  ([#64](https://github.com/SquashMerge/glasshouse/issues/64),
  [#65](https://github.com/SquashMerge/glasshouse/issues/65),
  [#66](https://github.com/SquashMerge/glasshouse/issues/66)).
- **Telemetry and onboarding:** trace and observation filters cover part of
  [#93](https://github.com/SquashMerge/glasshouse/issues/93); the same exact
  discovery contract does not cover logs and metrics. [#94](https://github.com/SquashMerge/glasshouse/issues/94)
  still tracks producer recognition and cost evidence: Claude Code token
  reports need not qualify for aggregation, and costs are not inferred. The
  Quick Start distinguishes Docker-only use from host development; host-tool
  checking and automatic local override handling remain follow-ups in
  [#95](https://github.com/SquashMerge/glasshouse/issues/95).

### 3. Two planned investigation tracks

**External clients: [Glasshouse MCP](https://github.com/SquashMerge/glasshouse/issues/127).**
Start with a local stdio adapter and a revocable Project-scoped product
credential whose read-only limits are enforced by the API, not just the client
([#128](https://github.com/SquashMerge/glasshouse/issues/128)). Add bounded,
citable telemetry tools ([#129](https://github.com/SquashMerge/glasshouse/issues/129)).
Separately grant evidence-only Dataset draft capture and execution of
preapproved, pinned managed evaluations
([#130](https://github.com/SquashMerge/glasshouse/issues/130)); those actions need
their own authorization, audit and budget limits. Only then pilot a recurring
regression workflow in one opt-in Project
([#131](https://github.com/SquashMerge/glasshouse/issues/131)). Evaluation-guided
prompt recommendations are an optional exploration
([#132](https://github.com/SquashMerge/glasshouse/issues/132)), not authority to
start optimization or promote a prompt.

**In-app triage: [Glasshouse Investigations](https://github.com/SquashMerge/glasshouse/issues/133).**
Replay recurring error-marked traces in a Project-scoped shadow detector first
([#134](https://github.com/SquashMerge/glasshouse/issues/134)). Shadow makes no
live finding writes or provider calls. Then offer an evidence-linked inbox and
human triage without AI ([#136](https://github.com/SquashMerge/glasshouse/issues/136)),
with manual regression-case handoff, pinned evaluation links and separately
measured recurrence ([#137](https://github.com/SquashMerge/glasshouse/issues/137)).
Only enable an optional cited investigator after a separate quality, outbound
data and budget gate ([#135](https://github.com/SquashMerge/glasshouse/issues/135),
[#138](https://github.com/SquashMerge/glasshouse/issues/138)). An error-marked
trace does not prove user impact; incomplete coverage does not prove recovery.
This track does not depend on MCP. Neither track publishes Datasets, promotes
prompts, changes gates or deploys fixes on its own.

## Delivery rule for every roadmap slice

Before a slice is called complete, it must have all of the following where
applicable:

- project-scoped database, ClickHouse, API, worker, and SSE behavior;
- authorization at the server-side resource boundary, not only a hidden UI
  control;
- append-only or immutable evidence for published/versioned resources;
- explicit state transitions, cancellation/retry/recovery rules, and idempotency
  at asynchronous boundaries;
- safe redaction, retention, and content-free audit behavior;
- generated OpenAPI/client compatibility and an accessible, loading-safe UI;
- migration fresh-install and upgrade coverage;
- focused regression tests plus the repository's format, lint, typecheck, build,
  test, security, migration, and browser/CI gates.

A release may improve ergonomics in parallel, but it must not make a roadmap
feature look complete while bypassing these conditions.

---

## Foundation and later phases

### P1 — Identity, roles, and BYO IdP foundation

**Goal:** make Glasshouse usable by real organizations without overbuilding an RBAC
platform, while preserving the existing server-authorized organization/Project
boundary.

#### Current access model

Glasshouse uses three organization roles:

| Role | Scope and capability |
|---|---|
| **Admin** | Manages organization accounts and roles, Project lifecycle, and protected or destructive actions. Last-usable-Admin protection and operator recovery remain in force. |
| **User** | Contributor across active Projects in the organization. Curates Datasets, creates Evaluation drafts and Runs, and participates in review. Cannot manage organization security, membership, or protected controls. |
| **Read-only** | Inspects permitted traces, Datasets, Evaluations, runs and audit history in active Projects. Cannot mutate resources, execute work or approve protected actions. |

Organization role establishes authority; the selected Project is a server-validated
workspace/data boundary, not a per-user grant. See [local account management](local-account-management.md)
and the [authorization runbook](08-project-workspace-authorization-runbook.md)
for current behavior and migration/recovery details.

Local credentials and configured Basic identities already resolve to durable
Actors. Basic remains an operator/API compatibility path, not browser sign-in.
Future IdP linkage must preserve Actor and audit continuity without granting
access solely by matching a username, email or provider claim. Verified-domain
email and external-domain invitations remain separate from manual enrollment
([#2](https://github.com/SquashMerge/glasshouse/issues/2), [#3](https://github.com/SquashMerge/glasshouse/issues/3)).

#### BYO IdP / SSO contract

Planned work starts with organization-configured SSO using standard
**OpenID Connect (OIDC) Authorization Code + PKCE** and a durable provider
connection model that also accommodates **SAML 2.0** connections. The goal is
customers using their own identity provider, not a Glasshouse-hosted directory.
OIDC connection and sign-in, explicit mapping and enforcement, and SAML are
tracked separately in [#29](https://github.com/SquashMerge/glasshouse/issues/29),
[#28](https://github.com/SquashMerge/glasshouse/issues/28) and
[#27](https://github.com/SquashMerge/glasshouse/issues/27).

Required behavior:

- link a verified external subject to an immutable Actor ID without using a
  mutable email or Basic Auth username alone as identity;
- bind each IdP connection to exactly one organization and validate issuer,
  audience/client, redirect URI, signature/key rotation, nonce, state, PKCE,
  and session lifetime;
- map users to Glasshouse organization roles through an explicit,
  auditable administrator-controlled mapping. An IdP group/claim is never an
  authorization decision until it is mapped and validated server-side;
- support a safe bootstrap and break-glass Admin path during rollout, and never
  let a malformed IdP connection lock an organization out of Glasshouse;
- make SSO enforcement an explicit organization setting after connection testing
  and administrator confirmation, not an implicit behavior change;
- record content-free audit evidence for provider changes, login/link events,
  role changes, connection testing, and enforcement changes;
- preserve the same actor/organization/Project authorization checks for REST,
  Web, OTLP ingestion credentials, SSE, workers, and recovery paths.

**Not in P1:** SCIM provisioning, just-in-time role escalation, social login,
custom policy expressions, nested teams, or a broad marketplace of identity
connectors. SCIM may follow once the stable User, membership, provider, and
audit contract has real production use.

#### P1 exit criteria

- Admin/User/Read-only permissions are enforced at API, database, UI, SSE, and
  worker boundaries and are covered by a role × Project × resource test matrix.
- An organization has a recoverable administrator path and cannot lose its last
  active Admin through normal APIs or IdP synchronization.
- An OIDC organization connection is configured, tested, enabled, and disabled
  safely; its identity and organization-role mapping cannot leak or cross tenant
  boundaries.
- SAML support uses the same Actor and authorization model rather than a
  parallel login or access model.
- Existing Basic Auth deployments migrate safely and remain explicitly supported
  only as the documented compatibility/bootstrap mechanism. They resolve
  through the durable actor mapping until an operator enables SSO enforcement,
  preserving prior membership and audit continuity.

### P2 — Dataset lifecycle: durable regression assets

**Status:** the versioned Dataset foundation is available. Guided case
authoring and the trace-to-regression handoff remain follow-ups.

#### Scope

1. **Stable Dataset identity.** Project-local slug, editable display metadata,
   tombstoned identity on deletion/archive, and explicit ownership/audit fields.
2. **Drafts and immutable published versions.** Editing happens in a draft;
   publishing atomically validates, snapshots, hashes, allocates a version, and
   records provenance. Published versions cannot be mutated.
3. **Dataset-item provenance and revision.** Preserve source trace and
   observation IDs, sanitized capture context, external source identity, stable
   item keys, ordered snapshots, and curator/audit metadata. Never turn raw
   trace output or feedback into unreviewed ground truth.
4. **Schema and validation.** Explicit input, optional expected-output, and
   metadata contracts; clear row-level errors; deterministic validation before
   publish or execution.
5. **Collaborative safety.** Revision/ETag conflict behavior, idempotent
   publish/import, intentional archive/delete semantics, and safe handling of
   items referenced by historical runs.
6. **First-class dashboard/API parity.** Create/import/edit/curate/publish/diff
   flows work through the same API for UI, API, and eventual SDK callers.

#### P2 non-goals

Do not add bulk automation that changes a published Dataset without a human
publication decision. Do not make semantic clustering, model-generated labels,
training exports, or automatic prompt/agent updates a prerequisite for a strong
Dataset foundation.

#### P2 exit criteria

- A production trace can become a redacted, reviewable Dataset draft item with
  preserved provenance, then an immutable published version.
- Historical Evaluation runs remain explainable after later Dataset edits,
  archival, or new publication.
- UI and API changes share the same draft, version, validation, audit and
  Project authorization contracts. Any future SDK must use those same contracts.
- Dataset-version integrity, conflict, publish/retry, cross-Project access,
  and retention/deletion behavior have deterministic regression coverage.

### P3 — Evaluation definitions and reproducible execution

**Status:** Evaluation identity, immutable Definition Versions, durable Run
admission/execution, bounded evidence, comparison, and release/CI gates are
available. Managed execution uses a configured LLM; schedules, richer custom
evaluators and LLM judges remain future work.

**Goal:** make the reusable Definition and Run workflow easier to operate and
review without weakening its reproducibility or authorization boundaries.

#### Scope

1. **Keep definition and run separate.** An immutable Definition Version
   contains Dataset binding, evaluator settings/mappings, execution defaults,
   thresholds, and target selector; an Evaluation Run is one resolved execution.
2. **Atomic resolution.** Before queueing, resolve and persist the exact
   Evaluation Definition version, Dataset version, target configuration,
   evaluator versions/settings, deterministic sample, Project, actor, and safe
   trigger metadata. A queued run never reads a mutable draft.
3. **Execution integrity.** Define cancellation, retry, lease/recovery,
   concurrency, idempotency, item-level state, trace linkage, SSE lifecycle,
   and result retention semantics before expanding evaluator breadth.
4. **Evaluation evidence.** Show run summary, per-item evidence, source
   Dataset/provenance, evaluation-emitted trace, score rationale, and explicit
   run comparison. Failure results remain inspectable rather than being reduced
   to a single opaque percentage.
5. **Narrow evaluator growth.** Keep deterministic evaluators and clearly
   bounded configured-LLM evaluation reliable first. Add each richer evaluator
   only with typed config, cost/time limits, redaction, reproducibility, and
   calibration/evidence requirements.
6. **Approval-aware gates.** A release/CI gate may consume a pinned,
   administrator-approved Evaluation Definition version only after the access,
   dataset, and execution contracts above are complete.

#### P3 — Externally reported evidence

Teams that run their own evaluators can use the [Scores API](api-scores.md)
to submit external scores and inspect them in the trace view. Each score is
a standalone result for an existing Trace or Observation. Glasshouse records
who submitted it and when, not proof of which check actually ran. No managed
Run or Dataset is required. This contributes to #63 and #67 without
completing their broader evaluation and comparison requirements.

The separate [external results API](external-evaluation-results.md) records
a pinned run plan, trial attempts and a complete or partial seal. Inspect
coverage, reported measurements and optional trace links in **Evaluations →
External**. [Compare](external-evaluation-results.md#compare-in-glasshouse)
shows ordered sealed arms, whole-arm and paired coverage, eligibility reasons
and category → item → trial → attempt evidence. [History](external-evaluation-results.md#history-in-glasshouse)
shows whole-arm reports over seal time and separately checks the latest started
declaration for an exact suite, scenario, arm and build. It does not detect drift
or infer submission status from missing points. This covers part of the reviewer
and evidence work above, not general lineage, evaluator verification or managed
gate UX. Admins can download
[bounded JSONL pages](external-evaluation-results.md#export-a-sealed-run) from one
sealed report. That export does not establish third-party reader parity or
benchmark adoption; validate each integration separately. External reports are
advisory and do not qualify for release gates. Session-wide scores are out of scope.

#### P3 non-goals

No evaluator marketplace, arbitrary uploaded code, broad multi-judge scoring,
or automatic production action before baseline definitions and runs are
trustworthy. Schedules and CI gates follow pinned definitions; they do not
follow mutable “latest” data by accident.

#### P3 exit criteria

- A team can create a Dataset version and Evaluation Definition version in the
  UI or API, execute it, inspect immutable evidence, and reproduce the run.
- A run records non-null resolved Dataset and Evaluation Definition versions;
  no mutable draft can influence an in-flight or completed result.
- State/retry/cancellation/recovery, Project/role isolation, SSE, and
  configured-LLM error paths are verified with deterministic tests and real
  integration coverage where infrastructure is available.
- A comparison or gate clearly identifies its pinned evidence and rejects
  unauthorized or unapproved use.

### P4 — Agent Registry and version-bound targets

**Deferred:** [Agent Registry #30](https://github.com/SquashMerge/glasshouse/issues/30).
The existing `client_reported` introspection contract does not activate legacy
Agent routes or ship Agent identity, manifests, targets, execution, Agno, or
SDK support.

**Prerequisites:** the remaining P1 identity/SSO work and dependable P2 Dataset
and P3 Evaluation contracts. Managed evaluation and the two investigation
tracks do not need to wait for P4.

The Agent Registry remains the differentiated strategic primitive, but it ships
as a **narrow identity/version contract**, not a framework-integration flood:

- project-scoped stable Agent identity and immutable manifest versions;
- canonical manifest serialization and content-hash idempotency;
- source/framework/version metadata and safe manifest summaries;
- explicit, role-authorized version history and diffing;
- Evaluation Runs pinned to a resolved Agent/manifest version;
- a generic/HTTP target or one carefully selected SDK path only after its
  execution boundary is hardened.

Normal onboarding stays low-friction: OTLP configuration and SDK
`register(agent)`/introspection are preferred; agent manifests are generated
artifacts for export, audit, or GitOps—not user-authored YAML required at setup.

### P5 — Integrations, GitOps, and organizational automation

After P4 proves useful with production users:

- additional framework adapters and HTTP endpoint registration;
- version comparison, environment binding, and drift detection, only after
  immutable artifact/environment-binding revisions, trace provenance, explicit
  fail-closed uncertainty behavior, and gate authorization are implemented;
- protected environment promotion, distinct from the existing
  organization-approved Evaluation Gate API;
- a GitHub Action and API/SDK ergonomics built on pinned Evaluation definitions;
- SCIM provisioning if P1's identity/membership operations show that manual
  administration is the real scaling bottleneck.

[Terraform deployment for AWS and GCP](https://github.com/SquashMerge/glasshouse/issues/37)
is a separate later operations track, dependent on image delivery. It is not
part of the first Compose release.

### P6 — Intelligence and scale

Later expansion, beyond the narrow investigation pilots above:

- evaluator library growth, LLM-as-judge calibration, and transparent scoring;
- broader cross-run failure analysis, clustering and regression-candidate workflows;
- closed-loop optimization proposals with explicit human review/promotion;
- atomic manifest rollback, voice-agent support and broader enterprise controls.

---

## Explicit sequencing decisions

| Decision | Why |
|---|---|
| Release and improve the existing product without waiting for SSO or the Agent Registry. | Local accounts, scoped roles, Dataset versions and managed gates already provide an accountable foundation. IdP rollout and version-bound agent targets still have separate gates. |
| Build Dataset versions before reusable Evaluation definitions. | An Evaluation cannot be reproducible if its source suite remains mutable. |
| Build Evaluation Definitions/Runs before Agent Registry. | Glasshouse needs a dependable place to bind and evaluate a future Agent version; configured-LLM targets let us prove the execution model now. |
| Keep Agent Registry deferred; do not put MCP or Investigations behind it. | Both investigation tracks can reuse the existing telemetry and evaluation services. Introspection reports are not an implementation of the Registry. |
| Add SCIM, complex RBAC, and broad IdP catalogs later. | The three-role, Project-scoped model must prove secure and usable before automating administration. |
| Defer automatic Dataset/model/deployment changes and unguarded prompt promotion. | Glasshouse should make evidence and decisions stronger before it automates consequential changes; the existing held-out-validation, leakage-checked, source-version-guarded GEPA prompt exception remains deliberately narrow. |

## Measures that tell us the roadmap is working

- A Read-only user cannot mutate or execute anything, even through a direct API
  call or stale browser state.
- A User can turn a production failure into a reviewed Dataset version without
  needing an administrator or an engineer-only path.
- An Admin can connect their IdP, map access safely, test it, and recover from a
  bad configuration without tenant leakage or lockout.
- Any completed Evaluation Run can be reproduced and explained from stored,
  immutable references.
- A customer can adopt Glasshouse's future Agent integration without rewriting an
  existing framework agent or hand-authoring a manifest.

## Deferred intentionally

The following remain strategically valuable but are **not** prerequisites for
P1–P4: broad framework coverage, generic custom-code evaluators, evaluator
marketplaces, semantic feedback clustering, unguarded automatic prompt/model
changes, SCIM, custom role builders, enterprise billing, GitHub Actions, manifest drift
detection, and voice support.

Deferral is a focus decision—not abandonment. Each deferred area must consume
the access, Dataset, Evaluation, and Agent-version contracts established above
rather than creating a parallel model.
