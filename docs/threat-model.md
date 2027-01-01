# Glasshouse threat model

**Status:** Living security design baseline; not a certification, penetration-test report, or guarantee that every control is correctly implemented.

**Baseline reviewed:** `main` at `6d1d3060d46b379bd45745a7c123c3d030fed6ab` (2026-10-06). Revalidate implementation claims against the exact branch/commit under review; update this model when architecture, data flows, identity, deployment, or security controls materially change.

## How agents must use this document

Use this model to identify relevant attacker goals, trust boundaries, assets, and residual risks when reviewing or changing Glasshouse. It is a map for analysis, not authorization to assume that a control works. Verify each relied-upon control in current code, schema/migrations, configuration, and tests. Treat documented-but-unverified behavior as an assumption, not proof. If the implementation differs, report the discrepancy and update this document in the same change when the model is affected.

For a security-sensitive change:

1. Trace the public route or worker entry point through authentication, authorization, validation, persistence, asynchronous effects, and response/event delivery.
2. Treat every client-supplied ID, role, organization, Project, telemetry attribute, prompt, dataset row, model output, and event as untrusted until validated at the server-side boundary.
3. Check REST, OTLP, SSE, worker dispatch, retries, cancellation, restart recovery, and migration paths where the feature touches them. A UI restriction or request-admission check alone is not an authorization control.
4. Add or update a regression at the boundary that prevents the harmful effect; do not use this document as a substitute for tests, code review, or deployment review.
5. State which threats are mitigated, deployment-dependent, residual, or out of scope. Do not describe roadmap items as shipped or infer a security guarantee from a test name.

## System and scope

Glasshouse is a self-hosted observability and evaluation platform. The shipped system includes a React/Vite web application, a TypeScript/Hono API, PostgreSQL transactional state, ClickHouse trace/evidence data, Valkey coordination/pub-sub, and asynchronous evaluation/optimization work. The API can send evaluation or optimization inputs to configured LLM providers. The optional GEPA Python worker is a child process of the API. Operators deploy the application and its dependencies; deployment topology, TLS, network policy, backups, and secret delivery are operator-controlled.

In scope: confidentiality, integrity, and availability of authentication material, organization/Project data, telemetry, prompts, datasets, evaluation evidence, governance decisions, provider credentials, and deployment configuration; tenant isolation; authorization and revocation; data egress; abuse of public/authenticated interfaces; and the software delivery path.

Not shipped and therefore not assumed protected by this model: SSO/OIDC/SAML, SCIM, a production Agent Registry or manifest-bound real-agent execution, SDK/CI agent execution, and drift detection. The current Agent Introspection contract is explicitly client-reported supplemental evidence, not proof of execution. See [the roadmap](02-roadmap.md) and [the introspection contract](agent-introspection-contract.md).

## Security objectives and assets

- Keep organizations and Projects isolated across reads, writes, search, exports, OTLP ingestion, events, worker work, and recovery.
- Allow only currently authorized actors to use product data or perform governed, destructive, administrative, and recovery actions; revoke future effects when authority is removed.
- Protect passwords, one-time setup/enrollment tokens, session cookies/CSRF values, Basic credentials, Project-scoped OTLP bearer credentials, database/cache credentials, and model-provider keys from unauthorized disclosure, logs, audits, URLs, browser storage, and untrusted reports. Session and CSRF values may be delivered to the intended authenticated browser client for protocol use; protect them from other clients and unintended recipients. Enrollment codes are intentionally returned once to an authorized provisioning/reset caller; never disclose them outside that one-time handoff or in lists, logs, audits, or URLs. Project-scoped OTLP secrets are returned only at create/rotate time, persisted as a one-way digest, and accepted only for trace, log and metric ingestion.
- Preserve the confidentiality and integrity of prompts, trace input/output, dataset examples, feedback, evaluation definitions/results, and audit/provenance records.
- Bound resource use and make asynchronous work, destructive operations, and failures recoverable without unsafe replay or cross-tenant effects.
- Make security-sensitive behavior reviewable through typed contracts, migrations, safe audit evidence, and reproducible tests.

## Actors and trust boundaries

| Actor/component | Trust and authority |
|---|---|
| Anonymous network client | Untrusted. Can reach only explicitly public method/path operations; may send malformed, oversized, replayed, or abusive traffic. |
| Authenticated Admin, User, or Read-only actor | Authenticated but not universally trusted. Authority is role- and operation-dependent; a valid identity does not authorize another Organization or arbitrary Project. |
| Organization/Project administrator | May manage defined resources in their own scope. An administrator account compromise can expose or alter that scope; it does not justify trusting client-supplied scope elsewhere. |
| Operator/deployment administrator | Controls runtime secrets, bootstrap/recovery configuration, network exposure, TLS/proxy, database access, backups, and application images. This is a high-trust boundary; compromise can defeat application controls. |
| Browser ↔ edge/API | Browser input, cookies, headers, origins, cached state, and displayed telemetry cross a network boundary. Production must use one configured HTTPS origin; proxy behavior is part of the security boundary. |
| API ↔ PostgreSQL / ClickHouse / Valkey | Service credentials and network access are trusted infrastructure. Database constraints and scoped predicates are defense-in-depth; a database/service compromise is outside ordinary request authorization. |
| API ↔ GEPA worker / configured LLM provider | Inputs and outputs can contain sensitive prompt/dataset material. The provider is an external recipient. The worker is a subprocess, not a separately sandboxed security domain. |
| Repository/CI/dependencies ↔ release/deployment | PR content and third-party packages are untrusted inputs to the build/review process. Deployment credentials or Docker access materially increase impact. |

## GitHub Release trust boundary

The release workflow builds and tests an exported application image with its
Compose bundle before creating a draft. Only the tag job receives release-write
authority; PR jobs are read-only. A maintainer must publish the draft. Repository
rules, trusted maintainers and reviewed `main` are external prerequisites: anyone
who can push an untrusted tag or modify its workflow can defeat workflow-level
checks. The workflow verifies the archives against checksums calculated before
integration and re-resolves the tag to the tested commit before creating the
draft. That lookup is not atomic with release creation; repository rules must
prevent tags from being moved or deleted. SHA-256 checksums detect changes,
not malicious content or publisher identity. The bundle uses the locally
loaded application image without a registry fallback. Operators must obtain
releases from a trusted source, protect runtime secrets, and back up persistent
data before applying migrations. The workflow
does not attest assets or enforce GitHub repository protections.

## Whole-instance backup boundary

The native backup and restore scripts are trusted-host operator tools, not an API or Organization/Project administrator capability. They may expose all tenants and credential/session digests. Neither checksum verification nor `pg_restore --list` authenticates an artifact or makes arbitrary SQL safe. The operator must authenticate provenance independently and protect private artifacts and the local staging filesystem. Root, Docker administrators, and processes running as the operator remain trusted. Source-unavailable recovery requires authenticated source daemon and Compose-project metadata, exact operator attestations, and a separately provisioned empty target with exclusive local optionless named volumes; older artifacts missing metadata fail closed in this mode. Different daemon IDs and project names are not cryptographic proof of a distinct physical host or storage, and Docker inspection cannot establish isolation against aliases, hidden mounts, or concurrent changes. The operator must independently establish isolation and keep it throughout recovery. Restored PostgreSQL session records and credentials can regain validity; invalidate sessions and re-secure credentials before cutover. See [backup and restore](backup-restore.md).

## Principal attack scenarios

### A. Cross-tenant or cross-Project access (high impact)

**Attacker:** authenticated actor or malicious client controlling request IDs, query/body selectors, OTLP headers/attributes, cursors, or stale browser state.

**Goal:** read, write, stream, ingest into, export, mutate, or cause work in another tenant's data.

**Expected control:** authentication establishes a trusted actor and Organization; a supplied `project_id` is only a resource selector. The API must authorize the operation against that actor and active Project, and bind both scopes in database/ClickHouse operations. Persisted tenant keys/FKs and authorization checks on worker/recovery/SSE paths reinforce this boundary. Cursor scope must be validated wherever cursors are used; any future cache must include the complete tenant/Project identity in its key and invalidation contract. OTLP payload metadata must not establish scope. Project-scoped OTLP bearer credentials derive organization and Project from the stored credential, are accepted only for `POST /v1/traces`, `POST /v1/logs`, and `POST /v1/metrics`, and must reject a missing or mismatched Project header; their management requires an organization Admin. Trace, log and metric GETs and trace detail/SSE remain product reads, with separate Project authorization and no OTLP bearer access. See [authorization contract](07-project-workspace-authorization.md), [runbook](08-project-workspace-authorization-runbook.md), `apps/api/src/middleware/auth.ts`, `apps/api/src/tenancy.ts`, and `AGENTS.md`.

**Review focus:** IDOR through any route or alternate method; missing/ambiguous Project selectors; SQL predicates and composite references; cache/cursor/SSE leakage after switching Projects; archived/deleting Project behavior; stale or unscoped historical rows; and background actions that outlive the initiating request. Never infer tenant authority from UI visibility or a UUID's unguessability.

Resource `glasshouse.project.id` selectors are validated before redaction: duplicates (even identical), malformed values and unknown attribute/AnyValue extensions reject the export, rather than being dropped to expose another selector. Missing resource selectors inherit the authorized header Project; valid conflicting selectors reject. Both persistence scope and the policy read bind the trusted authorized Project, never a post-redaction selector. Public HTTP + real PostgreSQL/ClickHouse regressions cover the malformed-first/foreign-second switch and zero writes/publications on rejection.

**Organization usage aggregate exception:** `GET /v1/organization/usage` is intentionally available to every authenticated organization member, including Read-only actors, and exposes only Project identity/lifecycle metadata and aggregate logical Trace and Observation counts. It must derive the organization from trusted authentication context, recheck active organization membership, enumerate only that organization's active/archived Projects, and filter both ClickHouse tables by the same organization and those Project IDs. It must not return payload columns or imply access to detail/query/export routes. This deliberately reveals organization-wide aggregate activity to every member; do not generalize the exception to other Project surfaces. Dependency health is a separate service-availability signal, not evidence of telemetry ingestion.

**Trace discovery:** The [exact label filters](03-otel-ingest.md#logical-traces-and-exact-discovery) are product reads, not OTLP bearer operations. Each page checks Project access. Valid Project UUIDs use the same lowercase spelling for storage reads and cursor binding as for authorization. Candidate, canonical and count queries bind both tenant keys. All labels are checked again on one selected Observation; a client can forge session, version, environment, run and trial identifiers, including conflicting copies. Neither a match nor the preferred root proves provenance or execution. The list cursor's scope/filter digest detects mismatched reuse, not intentional tampering. It is not a secret, a grant or a snapshot. Concurrent ingestion and deletion can change positions and counts.

Trace detail's optional `observation_ids` selects at most seven distinct OTLP span IDs, never a different scope or a cursor. Both the logical summary and the matching detail rows retain the Organization, Project and Trace predicates. The 256 KiB response ceiling applies to the whole requested set. The ID cap limits returned rows, not the cost of ranking historical copies or summarizing a large Trace. Do not log these query values.

### B. Revocation races in requests, streams, and background work (high impact)

**Attacker/event:** a valid actor's role, session, credential, or Project is revoked while a request, SSE stream, queued job, retry, or recovery is active.

**Goal:** continue reading, dispatching provider calls, or persisting results after access is revoked; duplicate uncertain external work.

**Expected control:** short-lived credential/membership/Project fences and a documented lock order serialize relevant decisions. SSE revalidates each frame through delivery; workers recheck durable requester authority at admission and before effects. Durable effect claims prevent blindly replaying provider/trace work whose remote result is unknown. These are logical coordination controls, not a distributed transaction: a provider or ClickHouse effect whose claim committed before revocation may already have happened and cannot be undone. See `docs/08-project-workspace-authorization-runbook.md` and `apps/api/src/lib/authorized-sse.ts`, `apps/api/src/lib/execution-admission.ts`.

**Review focus:** prove interleavings with real storage-backed tests where required; check every emitted frame and every persistence/provider effect, not just initial admission. Do not hold database authorization locks across provider calls. Do not claim revocation can undo an already-dispatched external action.

### C. Credential theft, brute force, CSRF, and account recovery (high impact)

**Attacker:** remote login attacker, malicious cross-site page, compromised browser/device, or someone with access to deployment secrets.

**Goal:** take over an account, replay a session/enrollment/bootstrap secret, forge a cookie-authenticated mutation, enumerate accounts, or abuse recovery.

**Expected control:** local password hashes use Argon2id; sessions are random opaque 32-byte values stored as digests with an eight-hour absolute lifetime, revocation, `HttpOnly`/`SameSite=Strict` cookies, `Secure` in production, Origin/Fetch-Metadata checks, and CSRF tokens for unsafe cookie requests. Login errors are non-enumerating and verification is rate/concurrency bounded. Admin-issued enrollment/reset codes are high-entropy, single-use, expiring, stored by digest, and not returned in list/audit responses. The first-Admin setup token is supplied by the operator: provisioning validates canonical encoding and stores only its digest, but does not measure entropy. Operators must provision it as a 32-byte CSPRNG token encoded as unpadded base64url, as specified in the [credential runbook](local-credentials-runbook.md). Cookie presence takes precedence over Basic; an invalid cookie must not fall back to Basic. Break-glass is operator-configured and audited. See [session runbook](local-sessions-runbook.md), [credential runbook](local-credentials-runbook.md), and [account management](local-account-management.md).

All local password operations, including login and current-password verification, require at least 12 Unicode code points and at most 1024 UTF-8 bytes. Shorter stored passwords are intentionally unsupported; the same validator gates hashing and verification.

**Residual/deployment considerations:** Basic Auth remains an API/operator compatibility mechanism. SSO/MFA are not shipped. HTTPS, exact public-origin configuration, proxy header/body logging exclusions, secret storage/rotation, and edge rate limiting are deployment responsibilities. Do not put secrets in URLs, logs, issue text, screenshots, browser storage, or command output.

The optional OTLP gRPC TraceService/LogsService/MetricsService listener is disabled unless an operator configures `OTLP_GRPC_PORT`; its host defaults to loopback and rejects public bind addresses. The optional production and snapshot Compose overlay resolves Docker's private `api` service address and publishes only a host-loopback port. Operators must still place remote access behind TLS and network policy. gRPC accepts only one authorization and one Project-selector metadata value, rejecting both repeated entries and comma-joined ambiguity before forwarding the original protobuf bytes through the corresponding HTTP authentication, Project authorization, reauthorization lock, provenance, redaction, and persistence path. Receive/decompression budgets bound message bytes; known-message depth is checked after protobuf decoding, so malformed recursive protobuf also relies on decoder failure being caught. Transport-level rate limits and TLS termination remain deployment responsibilities.

The OTLP credential page keeps revealed secrets in component state, while shared query/mutation caches retain only credential metadata. Dismissal, replacement, and revocation clear the revealed secret; Project/authority changes and unmount invalidate pending reveals. Reveal eligibility is captured at submission, before an offline mutation can pause, so returning to the original Project cannot reauthorize its stale reveal on reconnect. This limits application retention, not access by someone controlling the browser or copies explicitly placed on the clipboard. Credential management requires current organization Admin authority, not creator identity. Bearer ingestion uses the creator Actor's current authority and enabled-account state, so an unrevoked credential marked Active can still be unusable. See [OTLP authentication](03-otel-ingest.md#authentication).

On protected-page focus, the browser starts a fresh session request and fences older in-flight session responses, including when cross-tab storage invalidation is unavailable. It resets mounted query observers and refetches active queries, including `/v1/me`, so cached query results and prior role/capability flags are absent during refresh. To keep components whose routes remain mounted from losing local form state, the provider retains only the last selected Project as a non-authoritative read-only shell, with management/governance capabilities disabled; if `/v1/me` fails, organization authority remains unavailable and project capability remains least-privileged. The NewPromptPage composer has regression coverage. EditPromptPage retains a source snapshot scoped to its Project, prompt slug, and source version during a same-context query reset so the composer stays mounted; a changed Project, slug, or source version remounts the composer and discards its local draft. An error or authority failure still removes the editor rather than retaining private content. The complete protected subtree is immediately visually/accessibility-hidden and inert behind an opaque full-viewport modal in the browser's top layer, covering and inactivating portaled UI as well. Only the newest check may reveal content once its session request and active-query refresh both finish. Same-identity drafts reappear unchanged only in components that stayed mounted; a changed Actor, Organization, authentication kind, or username remounts the protected subtree while hidden to discard private drafts. The cached session expiry remains enforced during pending checks; invalid sessions clear workspace state and unavailable checks unmount protected content. Focus and storage events are browser freshness controls, not continuous revocation or a substitute for server-side authorization.

Trace detail uses the retained Project only for component identity. On focus the gate suspends detail requests before resetting active queries, including the selected generation's prompt-provenance observer. The page aborts live reconciliation and pagination, closes its stream, and stops feedback reads and new captures until both checks settle. A pending Dataset revision read cannot dispatch a capture across that boundary. Already dispatched mutations are not undone. The Actor/session key and Project/Trace key still discard local drafts on identity or Project change or loss of access.

Ordinary navigation within the protected workspace reuses the verified in-memory session and does not itself revalidate browser authority. Initial entry, reload and return from a public authentication page still check the session; expiry, logout and cross-tab invalidation remain enforced. Server-side request authorization remains independent of this browser cache.

### D. Sensitive telemetry, prompts, datasets, and model-provider disclosure (high impact)

**Attacker/event:** malicious or compromised instrumented agent, authorized user submitting sensitive examples, misconfigured redaction, or an external model provider receiving an evaluation/optimization request.

**Goal:** persist or disclose credentials, PII, prompts, tool results, feedback, or customer data beyond its intended scope; poison evidence or manipulate evaluation outcomes.

**Expected control:** OTLP payloads are bounded and normalized; tenant scope comes from authentication plus an authorized Project selector, not payload attributes. Optional server-side redaction applies before new ingestion persistence, including configured keys nested in OTLP arrays and key-value lists; traversal is depth/node-bounded and drops a branch it cannot safely inspect. Governance policy can add stricter redaction. Trace text/metadata and events have size limits; audit records are designed to be content-free. Governance/retention currently covers only documented resource classes; it is not universal deletion. See [OTLP guide](03-otel-ingest.md), [governance runbook](09-governance-runbook.md), and `apps/api/src/db/redact.ts`.

OTLP JSON null-valued fields are normalized as unset before validation and redaction; null elements in known repeated fields are rejected. Normalization traverses only known message fields, so ignored extension fields cannot invalidate an otherwise valid export. Known message objects and repeated-field arrays deeper than 32 levels below the request root reject the export before recursive schema validation or persistence; the guard never returns an unvalidated subtree. Nested AnyValue fields share the recursive wire schema for type validation. Unknown attribute fields remain visible to fail-closed redaction rather than being stripped by schema validation or repaired by null normalization. Retry identity hashes bounded, decompressed original bytes with a JSON/protobuf discriminator and trusted tenant/fallback Project scope; it never recursively serializes unknown extensions. Identical-byte retries preserve tokens across redaction changes, while differing bytes (even ignored or redacted data) remain distinct. Gzip is transport-only; protobuf media aliases and the gRPC bridge share identity. Only digests reach writer settings, not raw bodies, and digests are not a confidentiality control against payload guessing. Authorization and current redaction still run on every attempt; committed rows are not retroactively redacted. Earlier row-based tokens are not compatible across an algorithm upgrade. Retained-span identity requirements and trusted tenant provenance still apply. Each Trace/Observation insert has a 30-second wall-clock deadline that uses the pinned client's supported `AbortSignal` and awaits cancellation; timers are cleared on settlement. Deadline expiry and the client's exact uncoded native timeout are normalized only at this insert boundary to produce a retryable HTTP `503`/gRPC `UNAVAILABLE`; arbitrary timeout-like errors are not a general retry signal. Bun 1.3.14 loopback regressions verify request settlement and TCP closure before headers and during response-body draining, for both tables and HTTP/gRPC, including cancellation before the native socket timeout. Native-Node coverage retains the uncoded-error contract. These tests inject authorization/tenant dependencies; they do not prove authentication or remote ClickHouse cancellation. A storage timeout can leave an uncertain write outcome even after local I/O is aborted, and retry deduplication is bounded rather than an exactly-once guarantee. The per-insert deadline does not bound the entire request's authorization/lock acquisition.

OTLP logs add a separately tenant-constrained ClickHouse table with exact UInt64
event/observed/receipt timestamps and typed AnyValue JSON. Scope is trusted
authentication plus the explicit Project header; every resource Project claim
must agree. Current Actor and credential authority are fenced through write
settlement. Body, record, resource and scope redaction uses bounded traversal and
drops unknown/uninspectable branches; all-text mode replaces the whole body.
The per-record retained ceiling is 64 KiB. A separate 4 MiB serialized retained
export budget is accumulated after redaction, including expanded resource/scope
copies, nested JSON-string escaping and row delimiters; either limit rejects
the entire export before inserts with HTTP 413 / gRPC `RESOURCE_EXHAUSTED`.
Only a bounded prefix of retained rows is accumulated before rejection. Product
list pages stop at 256 KiB. New public log IDs HMAC the original-wire digest and
record position using the authorized Project's durable PostgreSQL identity key
from migration 90063, in a domain separate from metric series/point IDs. The
unkeyed digest stays in the internal retry token and neither it nor the key is
exposed by product reads/cursors, errors or application logs. Identical-wire
retry tokens remain policy-independent and gzip/plain equivalent. Keys survive
API restarts and must accompany ClickHouse backups on restore; earlier unkeyed
log IDs are not rewritten. This prevents offline payload comparison without the
key, not linkability or online guessing by actors able to both ingest and read.
Log reads reject conflicting repeated Project query selectors. Log cursors bind
Organization/Project/filters but are not authentication tokens;
every read independently reauthorizes under Project and principal fences. The
version-3 keyset uses a stored random UUIDv4 position, generated at the trusted
writer per occurrence on every actual insert attempt and never accepted from
caller/copied input. Wire retry tokens stay stable and a deduplicated retry
preserves already committed UUIDs. Cursors expose no table-wide block counters;
physical UUIDs are omitted from product items, not authorization proof. All rows
and independent payloads remain retained; UUIDs survive merges, mutations and
physical restore but do not establish a concurrent-read snapshot. Reads fail
closed on invalid UUIDs or duplicates only within the fetched filtered page plus
one lookahead row, checked before response-byte truncation. Copies outside that
set can go undetected; no history-wide read-integrity scan or continuous global
UUID uniqueness enforcement is performed. The exact filtered physical-row total
ignores pagination and can still scan Project history under the Project fence.
Old cursors fail validation and require fresh traversal. Logs protobuf decoding
uses pinned upstream v1.11.1 wire definitions, including field-12 event names, on a private
protobufjs root rather than the legacy trace exporter's generated schema. The
Logs UI derives its detail only from the current Project query, discarding it
on Project changes/errors. Log retention is explicitly opt-in in approved
policies and selects at most 500 expired physical UUIDs under scoped predicates,
including within larger public-ID duplicate groups. Under the Project write
fence it verifies selected UUID format/uniqueness across the entire scoped set,
including nonexpired copies, before deletion. Counts require synchronous
mutation settlement and absence readback; a failed/uncertain effect can already
have deleted rows without atomic PostgreSQL progress. Project deletion always replays
scoped log cleanup before finalization, including older deletion-job checkpoints.
Whole-database backups include sensitive log bodies; restore can reinstate them
and previously valid credentials. Byte-identity deduplication has the same
bounded/uncertain-outcome limits as trace ingestion. No log SSE, metrics receiver,
or organization-wide log usage aggregate is implied by this slice.

Additive ClickHouse 0012 backfills only zero-sentinel physical UUIDs and preserves
preexisting materialized values on partial replay. Every active populated part
must physically store the column before the runner records success. Existing
unfinished log mutations are polled before submission/recovery; completed data
is validated without another rewrite. The 0012 stage has a five-minute explicit
abort deadline (operator-configurable up to one hour), including checks and the
ledger write. Timeout fails startup while durable mutations can continue;
restart recovery does not cancel them or replace stored UUIDs. Failed pending
mutations require operator repair, and exact uniqueness validation still has
table-wide I/O/memory cost. Existing
installations fail startup unless an operator explicitly acknowledges drained
writers with `GLASSHOUSE_LOG_UUID_MAINTENANCE=1`. This is an offline maintenance
precondition, not an automatically proven state: the migration lock serializes
runners but cannot drain old binaries, direct writers or already admitted
ClickHouse effects. Operators must stop/drain all writers and asynchronous
inserts through completion; falsely acknowledging maintenance is unsafe.
The UUIDv4 storage CHECK rejects subsequent UUID-less/zero/non-v4 inserts by old
binaries. No unique index prevents privileged administrative UUID duplication:
reads detect it only within page plus lookahead, while retention verifies each
selected UUID across the entire authorized Organization/Project before deletion.
These are scoped detection controls, not continuous global uniqueness enforcement;
direct operator writes can race the application fence. Physical restores must
retain UUIDs into an empty target; new occurrences require new UUIDs. No control here
protects against a malicious database administrator.

The authenticated user audit-log route reads only an allowlisted projection of
existing content-free PostgreSQL audit ledgers. Every query binds Organization
scope to the trusted authenticated Actor; Project-bearing rows additionally
evaluate current `audit_read` authorization in SQL, including filtering, search,
and cursor traversal. Organization-wide records are visible only to current
durable Organization roles. Prompt creation/version and feedback creation add
only immutable Actor/Organization/Project/resource provenance; they retain no
prompt, feedback, or telemetry payload. The projection excludes secrets,
credential/session material, payloads, correlation IDs, arbitrary JSON, and
internal diagnostics. A bounded, five-minute PostgreSQL snapshot holds the
allowlisted projection selected in one MVCC statement, ordered by the exact
microsecond timestamp and event/source tie-breakers. Later commits are excluded
from that traversal. Authenticated cursors bind the trusted Organization,
Actor, filters and position. Current authorization is rechecked under session,
role and Project fences; credential, role and Project lifecycle changes
invalidate affected snapshots. Snapshot quotas and row/byte limits fail closed
rather than silently truncate. Snapshot copies add short-lived sensitive
metadata in PostgreSQL, including Actor labels and resource identifiers; expired
rows are physically removed by a later allocation. See the user audit-log
section of the authorization contract for limits and restart behavior.

**Residual:** redaction defaults off unless configured; redaction is not retroactive and cannot reliably identify every secret. Trace input/output, dataset examples, prompts, and model outputs may be sensitive. Evaluation/optimization can send configured input to a third-party LLM; treat that provider and configured endpoint as data recipients. Verify model/provider, endpoint, retention terms, and data approval before sending sensitive content. Prompt injection in a trace or dataset is untrusted content and can influence model output/score; never treat model output as authorization, code, or a trusted release decision. Review dataset curation, output handling, retention scope, and provider egress in every relevant change.

OTLP event/link spans now retain redacted resource/scope/status/event/link context in the Observation's bounded `otlp` envelope. Attribute-key removal and bounded fail-closed recursive inspection cover every attribute collection; `all_text` additionally replaces free telemetry strings and bytes, including exception/status messages, scope names, trace state and schema URLs. Structural IDs, numeric values, times and attribute keys are retained and must not carry secrets. Links do not authorize navigation or reads. The envelope is limited to 32 KiB per row (also checked by ClickHouse), 8 MiB per export, 8 KiB per string, 32 levels and 4,096 values; truncation is visible separately from source dropped counts. It inherits Observation retention/deletion and authenticated detail/SSE scoping, is omitted from lists, and does not alter credential fences. Exact source times are nullable UInt64s exposed as decimal strings; legacy precision is never reconstructed. Unsafe JSON integer forms and invalid ranges fail before writes. Millisecond indexing/cursors remain compatible and span calendar times are restricted to 1970–2299; event uint64s retain their full range. The trace protobuf descriptor explicitly includes span/link flags; official Python HTTP/protobuf and gRPC readback tests guard against silent descriptor loss. Permanent exactly-once delivery remains unimplemented.

The `all_text` structural exceptions are limited to recognized top-level OpenInference kind enums and an atomic, validated, generation-only prompt provenance tuple; explicit configured-key removal still takes precedence. Provenance is derived from original attributes so redaction cannot promote a malformed/duplicate tuple. Raw reserved prompt attributes remain stripped from metadata, OTLP detail and bus events. These client-reported identifiers/hashes can still carry sensitive identifiers or support guessing; they are not authority and must not contain secrets.

When a single retained Observation exceeds the detail-SSE frame budget, a marked compact snapshot/live projection (`detail_omitted`) permits bounded delivery; full retained detail stays behind the separately authenticated Project-scoped REST trace read and its cursors. The UI explicitly starts that read from page one. This changes transport presentation, not storage retention, per-frame authorization or read authorization. Compact frames/queues still fail closed if they exceed configured limits.

Observation token evidence (`0016`) is untrusted, not proof of execution or cost. It can outlive presentation of the corresponding attribute: the writer uses the redacted span before detail clipping. A dropped usage key suppresses that field across aliases. Removing an invocation marker cannot promote a span to confirmed. Only fixed source/status enums, bounded integer counts and versioned classification are added to the owning row; Observation scope, deletion and backup risks apply. Physical copies can disagree. REST detail projects the canonical report and summarizes the retained Trace; neither lists nor SSE expose these additions.

Observation retained text evidence (`0017`) can reveal the byte length of a permitted string beyond its retained prefix. Only the post-redaction, normalized field is measured. `all_text`, an ambiguous or missing source, or a removed source key (including a competing alias) withholds that field's lengths and clip state. No replacement marker is used to infer redaction. The scalar facts share the owning row's tenant scope, deletion and backup risks. REST detail exposes these measurements. Both sets of evidence break otherwise complete REST ties without changing stored rank or entering event payloads.

### Session usage authorization and disclosure

`GET /v1/session-usage` is a product read, not the Organization dashboard exception. Cookie precedence and Basic authentication apply; ingest bearers cannot read. The four exact selectors confer no authority. The API binds both tenant keys, rechecks active `product_read` under the existing principal, membership and Project fences, and checks Basic identity or session expiry again after waits. Initial authentication has its own connection. The Project transaction retains its locks through bounded ClickHouse body settlement and response materialization, not network transmission. A winning role revocation or archive prevents dispatch; a subsequent change cannot retract a read that won the fence. Direct administrator changes outside application locks are not serialized by these checks.

Attribution (`0018`) records a decision about a permitted decoded label, not ownership, original wire uniqueness or trust in the reporter. Tied contradictory attestations, historical unknowns and unattributed rows are not assigned. Nonmatching relatives can veto independence without disclosing their own reports. Authorized callers can still probe activity and infer relationships from differing aggregates, timing and budget errors. Browser history, proxies and database diagnostics can retain sensitive selectors despite parameter binding, path-only application request logging and `private, no-store`; exclude query strings and bindings upstream. Retention and deletion act on owning rows; backups can reinstate them. [Read budgets](03-otel-ingest.md#session-usage) limit each scan, not concurrent requests or pool waits. Long histories can exhaust the budget even for a single millisecond, and reads can delay competing mutations. Apply ingress rate limits.

### Trace discovery storage and availability

ClickHouse 0014–0015 add internal ranks and post-redaction search labels to the owning rows, not a separate store. Treat labels and their indexes as sensitive: they can preserve searchable values even when detail presentation is clipped. Query strings can be recorded by browsers and proxies; exclude them from logs and do not put secrets in labels. `all_text` suppresses discovery labels. Key removal precedes normalization, so another permitted alias or resource value can still supply a normalized field. Neither the rank digest nor redaction anonymizes identifiers. Old rows are not mined for labels. Scoped retention and Project deletion remove the owning rows; physical backups can restore old values and coverage gaps.

Exact discovery rejects invalid or unbounded windows and uses parameterized equality with a six-label, seven-day limit. Per-query ClickHouse limits on candidate sets (10,000 trace IDs), rows (500,000), bytes (256 MiB) and execution time (10 seconds) reject oversized searches with `413`, not silently truncated totals. Skipping indexes can produce false positives and older parts may lack them. Engine checks can overshoot by read blocks; these settings are not connection limits or a wall-clock guarantee. Ordinary lists and usage aggregation can still read substantial history to select logical identities. Capacity planning and request rate limits remain operator responsibilities.

### OTLP metric boundary

Metrics use a separate tenant-constrained ClickHouse table and the same trusted
credential/Actor/Project locks as trace ingestion, with `ingest` authority
rechecked before the insert. Product GETs bind both tenant keys and recheck
`product_read` under the Project fence. All five metric kinds preserve original
64-bit times/integers, temporality, distributions and bounded exemplars; invalid
or oversized exports fail before persistence rather than truncating a histogram.
Limits bound known recursive values, nodes, point/series counts per request,
buckets, exemplars and retained/readback bytes. Unknown fields are discarded;
recursive redaction covers every stored attribute context. Metric persistence
errors log a content-free event, not raw storage errors or telemetry. Generic
HTTP/gRPC error responses do not reveal tenant/credential state.

Metric read predicates and cursor scope use the authorized canonical Project
UUID, not its caller-selected spelling. Valid UUID case variants select the same
Project; malformed tokens are rejected before authorization rather than repaired.
The reader orders same-point copies by a stored physical UUIDv4, checks UUIDs
within each fetched page and lookahead, and omits them from returned items.
Cursor UUIDs are positions, not authorization; cursors are not immutable
snapshots. Privileged administrative duplicate UUIDs outside a fetched page may
remain undetected, because ClickHouse has no uniqueness constraint. Migration
0013 validates historical scoped uniqueness and physical materialization under
operator-enforced drained-writer maintenance. The acknowledgement flag is not
a writer fence and rolling upgrades are unsupported. Old cursors retain their
exclusive point boundary; restart traversal to recover its tied copies.

Metric series IDs HMAC canonical original attributes before redaction to prevent
label collapse; exposed point IDs also use a domain-separated HMAC. A random
per-Project key (also used for separately domain-separated public log IDs) is
backfilled/provisioned by PostgreSQL migration 90063, retained in PostgreSQL only
and cascade-deleted with its Project. Exposed IDs do not allow
offline dictionary comparison without the key, but retain linkability and allow
online guessing by an actor who can both ingest and read in that Project. This
is not anonymization; database operators and PostgreSQL backups are trusted with
the keys. Earlier unkeyed IDs are not rewritten. `all_text` redacts attribute string/
byte values and descriptions, not structural names, keys, units or schema URLs.
Exemplar IDs are untrusted references, never proof of trace ownership. Retry
identity uses bounded original wire bytes and trusted scope with a finite
ClickHouse deduplication window; it is not an exactly-once ledger. Revocation
cannot undo an already admitted remote write, and ClickHouse writes are not
atomic with PostgreSQL. Metric retention is opt-in under an approved policy.
It selects bounded physical part/offset pairs under the Project write fence,
repeats both tenant keys and the expiry predicate in synchronous deletion, and
reports the observed expired-row decrease. Identical point IDs may be split
across runs. Merged-away parts match nothing; three zero-progress attempts fail
without claiming selected rows as deleted. The fence excludes concurrent
application writes, not direct operator mutations, and the row budget does not
bound scan/rewrite I/O. An uncertain ClickHouse response or a crash before the
PostgreSQL progress commit can still leave removals unrecorded and requires
reconciliation. Project deletion synchronously clears metric rows before
finalization, including on retries. Native database backups retain metrics and
may resurrect deleted points and old credentials on restore. Network rate limits,
lifetime cardinality quotas and storage capacity remain deployment responsibilities. See
[metric limits and residual behavior](otlp-metrics.md).

### E. Ingestion, expensive work, and availability abuse (medium/high impact)

**Attacker:** anonymous or authenticated client flooding login, health, OTLP, search, run creation, SSE, or expensive LLM/GEPA paths.

**Goal:** exhaust CPU, memory, database/ClickHouse connections, storage, provider quota, or concurrency; create duplicate work or unbounded event queues.

**Expected control:** API body-size and route-level structural bounds, bounded model-call/sample/concurrency budgets, worker output/diagnostic limits, bounded SSE frames/bytes/timeouts, and idempotent/recovery rules reduce selected paths. Login verification also has bounded admission. These limits do not by themselves prove system-wide rate limiting or capacity safety.

GEPA job creation enforces separate active-job caps per Project and per durable requester Actor across all Projects. A transaction-scoped, requester-namespaced advisory lock keyed by the trusted authorization Actor UUID follows authorization/Project locks and precedes counting/insertion; admission acquires no further Project locks while holding it. Counts join each job to its Project's Organization and resolve stored `requested_by` provenance with `trusted_actor_subject_matches`, so equivalent Basic username spellings share capacity while their original provenance remains intact. Active-job replay precedes capacity checks. This bounds job admission, not provider-side resource consumption after dispatch.

**Residual:** operators must configure ingress/network rate limits, capacity, monitoring, quotas, disk limits, and backups. Health and other documented public operations can still be availability targets. Test worst-case bounded paths and cancellation/recovery when changing these controls.

### F. Provider configuration and worker execution boundary (high impact)

Provider credentials are configured by the operator, not the caller. The current OpenAI-compatible client sends the API key to the configured base URL; changing `OPENAI_API_BASE` therefore changes the credential recipient. Restrict that setting to an explicitly trusted HTTPS endpoint and do not let request or dataset content select it. Provider responses are untrusted input and must be bounded/validated before persistence or user display.

The development CLI provider introduces a separate command-execution boundary. `GLASSHOUSE_DEV_LLM_COMMAND` is parsed as a JSON argv array and spawned by the API; the child receives the API process environment and prompt input. Keep the command and executable operator-controlled, never derive them from request/dataset content, and assume the child can read every inherited secret. This provider is blocked in production, and the production validator rejects `GLASSHOUSE_ALLOW_DEV_LLM_IN_PRODUCTION=true`; the setting remains a local-development-only compatibility control, not a sandbox. Separately constrain the command, environment, filesystem, and network egress in development.

The optional GEPA worker receives a structured request over stdin and has bounded/validated output and filtered diagnostics, but the API spawns it with inherited environment variables. It is not an OS/container sandbox and may have access to the API process's provider credentials. Do not run untrusted worker code/configuration in production or claim isolation based only on the JSON protocol. See `apps/api/src/lib/gepa-worker.ts`, `worker/gepa_worker.py`, `apps/api/src/lib/llm.ts`, and `docs/02-roadmap.md`.

### G. Supply chain, CI, and deployment compromise (high impact)

The disabled-by-default snapshot workflow checks private package metadata, authenticated bootstrap reads and anonymous denial before publication, but these probes do not establish effective package permissions, inheritance, or public-repository/fork isolation. A package administrator must review those controls and exclusive writer authority; compatibility of the organization package metadata endpoint with the Actions token is unverified. Exact source admission and registry writes refresh origin's main history, but the check and registry write are not atomic and rely on main protection. Bounded reconciliation persists a private checkpoint and verifies trusted-writer reservation evidence, image digests and SBOM hashes; a completed pair can be reconciled after CI evidence expires, but an incomplete pair cannot. GHCR tag and checkpoint writes are not compare-and-swap: deletion, rollback or another writer can defeat retry protection or forge the unsigned records. The private source/digest/SBOM verifier relies on the exclusive-writer boundary, not a signature. The scanner constructs bounded diagnostics containing allowlisted categories, CVEs and unsalted package-name SHA-256 fingerprints, but the publisher currently logs only the error class. If those diagnostics are exposed for troubleshooting, guessed names or low-entropy secrets in package names can be recovered by dictionary attack, and dependency relationships are disclosed. Live registry behavior remains unverified. Do not enable publication until the documented prerequisites are satisfied; see [snapshot publication security](snapshot-publication-security.md).

The disabled publisher runs archived candidate integration code as the publisher's user while credentials may be available. Child environment scrubbing is not a same-user security boundary: candidate code and same-runner dependencies must be trusted with publisher authority, or execution must be isolated before enablement. Its Trivy image scans and SBOM generation use explicit empty configurations and fixed database mirrors rather than inherited Trivy settings; this does not protect against same-user interference or a compromised scanner or database. See the same-runner trust boundary in [snapshot publication security](snapshot-publication-security.md).

The hosted OTLP SDK interoperability job uses generated high-entropy Compose project names, rejects all caller/Compose project overrides, checks project-labeled containers, networks, and volumes are absent before startup, and removes no volumes. Its cleanup requires a fresh inventory and matching project labels on every candidate container/network; an inventory or ownership failure leaves resources untouched. Before Compose builds, the job archives only allowlisted immutable `HEAD` source paths, refusing any tracked or assume-unchanged change and symlinked build input; working-tree paths, including a substituted symlink parent, cannot reach the Docker build context. The job uses synthetic credentials plus scrubbed child environments and a temporary Docker configuration to avoid carrying runner Compose/Docker/OTel overrides into the fixture. These controls reduce accidental interference with other Docker projects, but Docker-label inspection is not proof against a compromised Docker daemon or a concurrent actor able to create resources bearing the newly generated label. Docker-backed SDK execution is hosted-CI evidence, not a devcontainer guarantee.

The same disposable job runs deep-extension authentication and persistence, both API signal-shutdown cases, trace fidelity and discovery, logs, logs readback, populated physical-UUID upgrade/replay, metrics, score round trips, external evaluation results, session usage and its HTTP route, and retained Trace payload bounds and legacy upgrade. The full-dependency test service has a hash-locked Python SDK interpreter; required official HTTP/protobuf and gRPC exporter cases cannot be skipped. Before each suite, the harness rechecks per-run/project/service identity and that the runner, API, PostgreSQL, ClickHouse, and Valkey containers each attach only to the same owned default network. A fixed allowlisted test environment disables dotenv loading and starts with only synthetic private-service configuration; it does not enable recovery-capable tests on an existing devcontainer stack. A wrapper for the two payload suites gives the child a separate synthetic PostgreSQL database and migrates a separate ClickHouse database for the bounds suite. The legacy-upgrade fixture owns its own pre-upgrade ClickHouse database. The wrapper drops only databases it successfully created. Every suite's JUnit verification fails closed on missing required cases/reports, duplicate required cases, failures/errors, or skips. The fidelity fixture additionally replaces inherited pub/sub configuration with an owned loopback TCP probe before setup, scrubs the override before creating the app, and resets bus clients/restores its environment on cleanup. This is CI coverage enforcement and fixture isolation, not additional application authorization or protection from a compromised daemon/concurrent same-authority runner actor.

**Attacker:** malicious PR/dependency, compromised action/package/repository credential, unsafe self-hosted runner, or operator/deployment host compromise.

**Goal:** execute code in CI/deployment, inject a backdoor, steal secrets, or replace the running application.

**Current measures:** lockfile-based installs (including hash-verified Python worker installs in app images and devcontainer setup), pinned GitHub Actions by commit, a dependency-release-age verifier that structurally parses merge-base/target Bun JSONC lockfile blobs from a trusted-base workflow without executing PR code, a Trivy filesystem vulnerability/secret scan, and workflow permissions that are read-only where declared. The verifier compares npm package identities/versions independent of formatting and rejects unsupported lockfile structures/sources. The root `.dockerignore` excludes local environment/credential files, backups/dumps, Git/tool state, dependencies, virtual environments, and generated artifacts from both app build contexts while retaining required sources and migration inputs. These filters govern new builds, not existing registry images, and cannot identify arbitrarily named secret files. The repository notes that the dependency-age workflow is advisory rather than an enforced required check on GitHub Free; verify the exact PR checks and branch rules rather than assuming it gates merge.

An experimental image-only Compose bundle under `deploy/snapshot` accepts operator-selected images but does not authenticate their origin, verify a paired source revision, or enforce digest references. No snapshot publisher or private-package access policy is implemented by this bundle. The public source repository must not be assumed safe to link to private packages: fork workflow access, package visibility, authorized pulls and anonymous denial require independent verification before publishing any application contents.

**Residual:** a compromised maintainer account, dependency, CI action, host, secret store, or Docker daemon can exceed application-level controls. Base/database image tags remain mutable; final-image scanning/signing/provenance verification is not configured here. These are assurance gaps, not proof of an exploitable vulnerability. Review workflow trigger/permissions changes, action pinning, package updates, provenance, and deployment runner authority. The development Compose file is not a production security boundary; inspect the actual deployment override, ports, proxy, TLS, secret mounts, network, backup, and restore process for each deployment.

### H. Destructive actions and evidence integrity (high impact)

**Attacker:** authorized but malicious/compromised actor, stale approval, concurrent lifecycle request, or unsafe recovery/retry.

**Goal:** delete or alter evidence, bypass governance approval, publish an unintended prompt/dataset version, remove the final Admin, or misrepresent an evaluation.

**Expected control:** server-side operation roles, immutable/versioned records, ETags/optimistic concurrency where applicable, approved governance policies and single-use previews, durable audit/lifecycle records, last-Admin safeguards, and bounded recovery are documented. Every newly created Project receives a system-created and system-approved baseline policy (30-day trace retention, 90-day dataset and feedback retention, and redaction mode `none`) without human review. This is an automatic provisioning default, not a human governance approval; subsequent policy versions still require Project Admin approval. Feedback and judge scores are evidence, not ground truth; normal workflow does not automatically promote them. The intentionally narrow GEPA system-prompt path has its own held-out validation, leakage, and source-version guards. See [roadmap](02-roadmap.md), [governance runbook](09-governance-runbook.md), and [dataset feedback design](06-dataset-feedback-future.md).

**Review focus:** check direct API calls as well as UI flows; preserve approval/version semantics; ensure destructive actions are scoped, auditable, bounded, and replay-safe; inspect each data store's actual retention/deletion coverage. A documented retention run is not proof that every resource class is deleted.

New human feedback is attributed from the trusted authorization Actor, never a client-supplied author. A PostgreSQL unique index separates trace from Observation targets and serializes duplicate Actor/Project/target inserts; current-feedback reads reauthorize the Project and filter to that Actor. Legacy feedback authors are unknown and are not guessed or deduplicated. Project-scoped idempotency keys cannot replay another Actor's record, including unattributed legacy records. Feedback remains evidence, not ground truth or an automatic Dataset/deployment change.

#### Client-reported external evaluation results

External trial measurements do not require telemetry and do not create `/v1/scores` records. A reported trace or Observation ID is an optional reference, not a grant to read telemetry.

An authorized writer can fabricate scores, select a favorable final attempt or seal incomplete evidence. The [external results API](external-evaluation-results.md) records attribution, not execution proof, approval or provider work. A session or enabled Basic identity supplies Organization and Actor; OTLP credentials grant no access. Ordinary reads and writes recheck active Project `product_read` and `curation_write` respectively under authorization locks, including retries. Any authorized writer can append or seal. PostgreSQL scopes parent references to both tenant keys, serializes append/seal on the run, guards immutable rows and separates retry keys by Actor and operation within the Project. Coverage uses the highest explicit attempt index, not arrival order. Cursors encode scoped positions, not secrets, access grants or stable snapshots.

The [sealed JSONL export](external-evaluation-results.md#export-a-sealed-run) is a separate bulk disclosure. Only the exact GET uses `destructive` (Admin); `HEAD` cannot prepare a page. The route checks request origin, preserves cookie precedence over Basic and takes the credential/session fence **inside** the page transaction. Each page rechecks active Project authority under membership and Project locks, renders at most 256 KiB without telemetry, then inserts an append-only receipt under the Project provenance lock. No bytes or continuation are released until commit and connection release. An insertion or commit error withholds the page. An acknowledged commit is not required for a receipt to exist after connection loss; retries can create additional receipts.

`external_export_page_audit_events` retains only the event, Organization, Project, run and Actor IDs and time. It is not part of the public audit feed. Project deletion removes the private report but preserves this linkable metadata and bars Project UUID reuse. There is no automatic expiry. Each request repeats the bounded plan check; lock and statement timeouts do not cap aggregate load or receipt growth. Revision and cursor bindings are not signatures and cannot establish content authenticity, truthful reporting or a complete download. `no-store` cannot protect downloaded copies. Operators must protect backups and keep query strings, headers and evidence out of proxy diagnostics.

Strict labels, typed scores and request/plan/page limits bound individual operations, not lifetime storage or request rates. Labels, keys, scores and IDs can still encode sensitive data; OTLP redaction does not protect these records. Keep request bodies and credentials out of diagnostics. Trial reads expose optional IDs only after bounded same-scope ClickHouse checks of the live trace and any exact Observation parentage; absence, lookup failure or timeout yields null. This is neither a cross-store snapshot nor proof that the reporter produced the trace. Trace retention does not purge the stored PostgreSQL references or results. Archive hides them; authorized Project deletion removes live evidence, not retained lifecycle audit or prior backups.

The exact comparison POST uses `product_read` without bypassing origin or cookie CSRF checks. Every request reauthorizes the active Project and resolves the complete selection there before reporting upload state. A single-metric request reads at most five sealed arms (50,000 planned cells total), returning the latest outcome and one metric per cell to the projection. The overview accepts exactly two distinct sealed arms and projects up to 16 baseline-declared metrics from their latest outcomes and scores; it returns aggregates, not trial rows, attempts or trace references. Only exact evidence expands attempts and checks live telemetry, using the trial visibility rules above. The 256 KiB response ceiling does not bound repeated query cost or Project lock contention. Cursor bindings detect mismatched selections, not forgery. A writer controls the optional pairing declaration and treatment labels; even strict agreement and complete paired coverage are descriptive, not proof of comparability or a managed gate.

The exact history POST uses the same read and CSRF fences. It binds a versioned position to the Actor, Organization, Project, explicit baseline and seal, metric, candidate arm, optional build and effective limit. The encoding and checksum are not secret or signed. Every page checks the anchor and evidence under both tenant keys. It exposes seal positions (including filtered-out seals) to Project readers, not a snapshot: concurrent commits can be missed. History cannot establish submission status. A writer controls series membership through the declared suite, scenario and labels. Same-build repeats and partial results are descriptive, not paired effects. The reader consumes at most four seals plus one key of lookahead and batches at most 50,000 latest cells including the baseline. It does not hydrate trace references or return samples. The 256 KiB encoded limit is not a database I/O, memory, latency or request-rate bound; manifest parsing, index probes, sorting and projection can still delay other Project operations.

The exact revision-status POST rechecks active `product_read` under the same principal and Project locks, with origin and cookie CSRF checks and no bearer admission. Only exact `paired.v1` suite, scenario and same-arm build labels are searchable. Readers can probe retained declarations including unsealed runs. The scoped PostgreSQL projection copies sensitive labels and creation time, not Actors, retry keys, outcomes or telemetry. It is derived on parent insert, guarded against independent mutation and removed with the run on authorized Project deletion. Trigger integrity assumes trusted database privileges and restore inputs. Backups can restore old keys. A writer can reuse or mislabel a build and supersede an earlier report with a fresh upload. Neither `arm_planned` nor a complete seal proves measurement, execution or success. A single statement observes the newest matching creation and probes its seal and plan; cancellation is indeterminate (503), not absence. The local 250 ms statement timeout does not bound authorization waits, total request latency, repeated probes or storage growth.

The protected comparison page cancels reads and removes results during session revalidation or loss of the selected Project. It checks the returned scope, ordered arms, metric, view, row filters and exact trial/attempt coordinates before display. A return from a live trace can reuse in-memory picker and navigation controls bound to the session object, Project and history entry, not a stored comparison response. A comparison 403 or 404 drops the saved return snapshot without disabling Retry. Editing after that denial discards the current picker selections and asks for a fresh scoped list before showing run options. These are freshness controls, not authorization. Trace URLs can contain telemetry identifiers and a link can expire between reading an attempt and opening it.

The signed-in History workspace sends exact selectors in same-origin POST bodies, not navigation URLs. It checks the Project, declaration, seal, metric policy, point order and coverage before display. It aborts superseded reads and removes the workspace during session revalidation. A short-lived in-memory return position is keyed by session and scope and matched to the History entry. An opaque navigation identifier can select an in-memory Compare handoff, not authorize it. Only run/arm coordinates and the metric initialize a new comparison read. History and revision responses are not written to browser storage. A 403/404 discards the saved position; Project changes remove scoped queries. Run URLs still contain IDs. These checks cannot prevent a compromised client from copying evidence, make a live traversal a snapshot or detect dishonest labels and scores. Protect request bodies from proxy logging.

#### External scores on traces and observations

`/v1/scores` accepts untrusted evidence from product principals, never OTLP-only credentials. The Project, telemetry IDs, evaluator/version, category and value are claims. The server derives Organization and durable Actor from authentication. Reads require active `product_read`; submissions, conflicts and replays require active `curation_write`. Cookie precedence, CSRF and the credential/session fence apply. PostgreSQL locks membership before Project, both for replay lookup and again at commit. A unique Organization/Project/Actor/key-digest constraint and immutable row bind a retry to one normalized request. A cursor checksum detects filter changes; it is not a signature or an access grant. Reads always scope the cursor row and results independently.

New writes check only for existence of a matching Trace and, if applicable, Observation under the same Organization, Project and trace ID. The bounded ClickHouse check runs outside membership and Project locks; it cannot be atomic with PostgreSQL. Telemetry can expire between lookup and commit. Reused IDs or dishonest reports can mislead readers: no proof of execution, evaluator identity or correctness is implied. Never use these scores for managed gates, Feedback review or automatic promotion.

`GET /v1/scores/targets/presence` uses the same active Project read fence. The browser can check one trace and up to 100 requested span IDs without fetching the underlying reports. Both indexed probes bind the authenticated Organization, authorized Project and exact trace. The response exposes only trace-level presence and matching requested IDs, including for expired telemetry. IDs are visible in query strings; they must not contain secrets. Request bounds do not rate-limit repeated reads.

A score is not a grant to read telemetry. When the inspector needs an unloaded target, `GET /v1/traces/{id}` with `observation_id` still requires Project `product_read`. It returns at most one canonical Observation by Organization, Project, parent trace and observation ID under the normal detail presentation and byte limits. As with `observation_ids`, this does not bound the cost of ranking historical copies or computing the whole Trace summary. The inspector reads scores separately with the Project, trace and observation filters; a missing telemetry target does not delete the report.

The [contract](api-scores.md) bounds bodies, identifiers and pages. Identifiers can still encode sensitive data. They are visible to Project readers, not redacted telemetry. Do not put secrets or personal data in fields or retry keys. Keys are hashed for comparison, not protected against guessing. A writer can submit many distinct keys; apply deployment request and storage limits. Values are not copied to lifecycle audit results. Scores remain in PostgreSQL independently of telemetry or Feedback retention, cascade on authorized permanent Project deletion and may persist in protected whole-instance backups until those backups expire.

## Production deployment path

The supported single-host production topology is `infra/compose.production.yaml`
with an operator-managed HTTPS reverse proxy in front of loopback-bound API and
web ports. PostgreSQL, ClickHouse, and Valkey have no host port bindings in
that file. The API rejects non-production `NODE_ENV`, non-HTTPS public origins,
weak required secrets, the development GEPA CLI mode, and the explicit
development LLM override at startup. These are configuration controls, not a
replacement for host firewalling, proxy hardening, secret management, or
backup/restore testing. The local `make dev` Compose path remains development-
only and is not a production security boundary. Its published API and dashboard
ports default to IPv4 loopback, as does the separate `make dev-frontend` Vite
listener. Bind overrides can expose these development endpoints over plain HTTP;
do not enable them on untrusted networks. These defaults do not configure the
separately launched native API (`make dev-backend`).

Production Compose explicitly maps the required Valkey password, deployment
redaction floor, and Evaluation model/budget envelope into the API environment;
an interpolation `--env-file` alone does not inject service environment variables.
The local environment-normalization helper writes a private same-directory
temporary file, preserves owner restrictions while removing group/world access,
atomically replaces the original, rejects symlinks, and cleans up on errors and
catchable termination signals. Trace reset sends ClickHouse client credentials
over stdin into a private container configuration file, removes it on normal/error
unwinding, and suppresses raw client diagnostics. Host/container administrators
can still inspect secrets, and forced termination or loss of container access can
prevent cleanup; these are operational secret-handling controls, not sandboxing.

## Important assumptions and non-guarantees

Current-version backup/restore uses a separate empty target with inspected
non-overlapping mounts. PostgreSQL restore is fail-fast and single-transaction,
but there is no atomic restore across PostgreSQL and ClickHouse. A partial
restore needs another empty target. Legacy datastore migration and cross-version
restore are unsupported. Artifact validation checks checksums and declared supported
versions, not provenance or custom-schema compatibility; current-version CI does not replace an installation's
recovery drill. See [supported datastores](datastore-upgrades.md) and
[backup/restore](backup-restore.md).

- This is a self-hosted application; operators control TLS termination, firewall/network reachability, runtime secrets, database access, backup/restore, and host security. Do not assume the repository's development Compose defaults are safe production settings.
- Control descriptions above are implementation claims at the stated baseline, not independent audit results. Verify changed or security-critical paths against code, migrations, configuration, and tests on the exact reviewed revision.
- PostgreSQL, ClickHouse, Valkey, the host, and configured external providers are trusted infrastructure boundaries. This document does not model compromise of their administrators as an application-level adversary the app can fully contain.
- There is no guarantee of zero data loss, permanent deduplication, undo of an already-sent provider request, complete automatic redaction, or universal retention/deletion across all stores.
- No formal STRIDE/attack-tree exercise, external penetration test, compliance audit, or assurance of all dependencies is implied by this file.

## Change triggers for this model

Revisit this document whenever a change adds or modifies: identity/session/provider authentication; organization/Project roles or tenant-bearing data; a route, export, event stream, worker, retry/recovery path, or external egress; prompt/dataset/evaluation handling; redaction/retention/deletion; secrets; database/ClickHouse/Valkey topology; public ports/proxy/TLS; or CI/deployment permissions and dependencies. Keep current controls, assumptions, residual risks, and future capabilities clearly distinguished.
