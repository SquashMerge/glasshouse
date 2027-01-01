# External evaluation results

Use `/v1/external-evaluation-runs` to record results produced elsewhere. The API stores `client_reported` evidence, not a managed Evaluation Run. It does not execute a runner, call a provider, verify that work occurred, approve a release or issue an unattended upload token.

## Inspect a run in Glasshouse

Select the Project that received the report, then open **Evaluations → External**. **Managed** is the separate workflow for running a configured Evaluation. External is read-only: an empty list means there are no reports to inspect in this Project. Use the API below to record one.

1. Open a runner’s run link. **Uploading** means the run can still receive attempts. **Sealed partial** means some planned trials were never reported; **Sealed complete** means every trial has an outcome, even if some failed. Neither seal measures quality.
2. Check **Coverage** and the client-reported **Provenance** pins. Page through **Trials** in plan order. **Not reported** means no attempt was received, unlike an explicit **Unavailable**, **Failed** or **Excluded** outcome. **Inspect attempts** shows receipt times and earlier evidence. The highest attempt index is latest, even when a lower index arrived later. Scores retain their reported types and units; `false` and `0` are measurements.
3. **Open trace** takes you to the native trace view. A confirmed child reference requests selection of that observation when it is loaded; a trace-only reference opens the trace without selecting a particular child. Resolution is checked when the trial page is read, not continuously. Retention or a permission change can make a trace unavailable afterward. Missing or unresolved references have no link; scores remain readable. Use browser Back to return to the run.

The `/evaluations/external/{runId}` link does not select a Project or grant access. Switching Projects from a run returns to the new Project’s list. Open a saved link only after selecting its Project. Reopen or reload to see newly reported evidence.

## Compare in Glasshouse

1. Choose **Compare** on the External list or a sealed run. Select the baseline run and arm explicitly. Use the runner, model, revision and creation time to identify a run; the run ID distinguishes otherwise identical entries. Run pages show six at a time; selected options stay available when you page. Uploading runs cannot participate. Select one to four distinct candidates in the order you want to read them. Different arms of the same run are allowed.
2. With exactly one candidate, choose **Compare all metrics** to see each baseline-declared metric side by side. Each row shows the available arm results, paired delta or the reason it is withheld, the pair count, and directional change counts when eligible. Choose **View details** on a row to inspect that metric, then **Back to all metrics** to return. To start with one metric or compare several candidates, choose a metric and press **Compare**. Check the run IDs, builds, seals and compatibility reasons. **No paired delta** is not a tie. See the [comparison rules](#compare-sealed-arms) for the denominator, direction and uncertainty limits. Neither comparison starts a job.
3. Follow **View items** for a category, then **View trials** for an item. A category match on any side keeps the other sides’ actual labels and values. These pages never change whole-arm coverage. Unplanned means no such position; missing means no attempt. Metric omitted means a measured trial supplied other scores. A categorical value like **Measured · Failed** is a reported score, not a failed trial. Use the detail navigation to go back a level, or scroll the labeled table horizontally on small displays.
4. Use **Attempts** and choose the attempt index. A live, authorized reference offers **Open trace** or **Open Observation**. For a large trace, load remaining observations to reach the requested child. Without a live reference, use the run, arm, item and trial coordinates; no trace is required. Browser Back from telemetry rechecks the selected attempt in the same active workspace. Reload, Project changes or authentication revalidation can clear the selection. **Edit selection** removes the result before another comparison.

## Report a synthetic result on loopback

Use a disposable local Project and an existing authorized Basic operator identity. Save this as `example.py` and run `python3 example.py` in a private terminal with the development API on `127.0.0.1:3000`. Enter the Project UUID and username at the prompts; the password is read without echo. Do not log headers or put credentials in the script, URLs or shell arguments. The fixed example keys let the same Actor retry this example in the same Project.

```python
import base64, getpass, http.client, json, sys, uuid

if not sys.stdin.isatty():
    raise SystemExit("Run interactively")
project = uuid.UUID(input("Test Project UUID: "))
user = input("Basic operator username: ")
password = getpass.getpass()
auth = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()

def request(path, body=None, key=None):
    headers = {"Authorization": auth}
    if body is not None:
        headers["Content-Type"] = "application/json"
        if key is not None:
            headers["Idempotency-Key"] = key
        body = json.dumps(body)
    url = f"/v1/external-evaluation-runs{path}?project_id={project}"
    conn = http.client.HTTPConnection("127.0.0.1", 3000, timeout=15)
    try:
        conn.request("GET" if body is None else "POST", url, body, headers)
        response = conn.getresponse()
        if response.status not in (200, 201):
            raise SystemExit(f"HTTP {response.status}")
        return json.load(response)
    finally:
        conn.close()

manifest = {
    "version": "external.v1", "runner": "atlas-v1", "scorer": "judge-v2",
    "host": "rig-1", "model": "model-1", "options": "defaults-v1",
    "corpus": "sample", "revision": "r2", "protocol": "cold-v1",
    "arms": [{"arm": "control", "build": "b1"}, {"arm": "variant", "build": "b2"}],
    "items": [{"item_key": "case-1", "category": "basic"}],
    "definitions": [
        {"name": "exact", "type": "boolean"},
        {"name": "latency", "type": "numeric", "unit": "ms"},
        {"name": "class", "type": "categorical", "allowed_values": ["a", "b"]},
    ],
}
cell = {"arm": "control", "item_key": "case-1", "trial_index": 0}
plan = {"manifest": manifest, "cells": [cell, {**cell, "arm": "variant"}]}
run = request("", plan, "demo-create-v1")["run"]
path = "/" + run["id"]
attempt = {**cell, "attempt_index": 1, "outcome": "measured", "scores": [
    {"name": "exact", "type": "boolean", "value": False},
    {"name": "latency", "type": "numeric", "unit": "ms", "value": 0},
    {"name": "class", "type": "categorical", "value": "a"},
]}
request(path + "/attempts/batch", {"attempts": [attempt]}, "demo-batch-v1")
request(path + "/seal", {"mode": "partial"}, "demo-seal-v1")
page = request(path + "/trials")
print(page["state"], page["coverage"])
print(json.dumps(page["items"][0]["attempts"][0]["scores"]))
comparison = request("/compare", {
    "version": "comparison.v1", "metric": "exact", "view": "summary",
    "baseline": {"run_id": run["id"], "arm": "control"},
    "candidates": [{"run_id": run["id"], "arm": "variant"}],
})
print(comparison["candidates"][0]["comparison"]["reasons"])
```

Expect `sealed_partial`: two planned cells, one observed and eligible, one missing. `false` and `0` are measured values. The control attempt has `trace: null`; the variant has `attempts: []` and `latest_attempt_index: null`. Comparison reports `missing_declaration`, `partial` and `no_pairs`, not a loss for the variant.

## HTTP contract

Every request requires exactly one `?project_id=<uuid>` for an active Project. Omit `x-glasshouse-project-id`; it cannot substitute for the query and must agree if present. Use configured Basic auth or a [local session](local-sessions-runbook.md). A presented session cookie takes precedence even when invalid. All POSTs require trusted request origin checks and, for cookies, `x-glasshouse-csrf`. OTLP bearer credentials do not work here.

Effective Project authority is checked on each request, including retries. Admin, User and Read-only can list, inspect trials and runs, and use `POST /compare`, `POST /history` and `POST /revision-status` (`product_read`). Only Admin and User can create, append or seal (`curation_write`), even in compatibility mode. Only Admin can export (`destructive`). Reporter and sealer come from the authenticated Actor; writes are not restricted to the original reporter.

| Method and path | Success |
|---|---|
| `POST /v1/external-evaluation-runs` | 201: pin `manifest`, ordered `cells` and optional `predecessor_id`; state `uploading` |
| `POST /v1/external-evaluation-runs/{id}/attempts/batch` | 201: append `attempts` atomically; includes `batch_id` and ordered `attempt_ids` |
| `POST /v1/external-evaluation-runs/{id}/seal` | 200: `mode` must be `complete` when none are missing, `partial` otherwise |
| `POST /v1/external-evaluation-runs/compare` | 200: read sealed arms, including descriptive mismatches; no retry key or write receipt |
| `POST /v1/external-evaluation-runs/history` | 200: read a window of retained seals against an explicit baseline; no retry key or write receipt |
| `POST /v1/external-evaluation-runs/revision-status` | 200: latest started exact declaration or `no_match`; 503: indeterminate, retry the read |
| `GET /v1/external-evaluation-runs` | 200: `items` newest first; summary manifests omit `items`, `definitions` and `comparison` |
| `GET /v1/external-evaluation-runs/{id}` | 200: the run itself, with full manifest and current coverage |
| `GET /v1/external-evaluation-runs/{id}/trials` | 200: `run_id`, `project_id`, `state`, `coverage`, `items` in plan order (including missing cells), `next_cursor` |
| `GET /v1/external-evaluation-runs/{id}/export` | 200: one [Admin-only JSONL page](#export-a-sealed-run) of a single sealed run |

POST strict JSON with `Content-Type: application/json`. For writes, supply a fresh `Idempotency-Key` per operation. Receipts include `run` and `replayed`. After an uncertain response retry the same target, key and typed payload (array order matters, object key order does not). Keys are scoped by Organization, Project, Actor and operation, **not** by run. Matching retries return 200 with current run state and original IDs, even after sealing. A seal is final (`sealed_complete` or `sealed_partial`); correct evidence by creating a new plan with the sealed same-Project run as `predecessor_id`.

For list and trials, use query parameters `limit` (1–20, default 20) and `cursor` (up to 320 characters). Pass `next_cursor` unchanged on the same endpoint, Organization, Project and, for trials, run until null. These opaque positions are neither signed authorization nor snapshots. Restart pagination when scope changes; coverage can change while uploading.

Errors: 400 invalid request, plan, score or cursor; 401 unauthenticated; 403 origin/CSRF failure; 404 unavailable Project, authority or evidence; 409 changed retry, duplicate attempt, unsealed predecessor or seal/state conflict; 413 oversized body or comparison/history response; 500 server failure. Do not infer resource existence from a denial.

## Export a sealed run

Send a same-origin GET with the exact run UUID. For the first page, omit `cursor`:

```text
GET /v1/external-evaluation-runs/{id}/export?project_id={project_id}&format=external-export.v1&projection=comparison.v1&history=latest
```

All four query fields are required exactly once. `latest` selects the highest accepted attempt index per planned cell, even if it failed. `all` includes every accepted attempt, highest first. Both preserve missing cells, `false`, zero and optional comparison declarations. Neither reads live telemetry or exports trace links, Actor IDs, batch IDs or retry keys. Treat the remaining IDs, labels and measurements as sensitive client claims, not verified results.

- Optional `limit` is 1–20 data records (default 20); `byte_limit` is 1–262144 UTF-8 bytes (default 262144), including line feeds and any trailer. Use decimal integers without leading zeros. A page can stop early. The last trial and `export_end` must fit together.
- A 200 response is raw `application/x-ndjson`, `Cache-Control: no-store`, with the fixed attachment name `external-evidence.jsonl`. The first page contains only `export_manifest`. Pin `X-Glasshouse-Export-Id` from that response. Check each response and record against it. Pass `X-Glasshouse-Next-Cursor` unchanged as `cursor` (at most 320 characters) with the same Project, run, format, projection and history. The header is absent on the last page. The cursor is a position, not a credential.
- Write whole pages in order to a private, size-limited temporary destination. Retry the same position and limits for identical bytes; replace a retried page rather than appending twice. Do not treat a short page, a missing header alone or a disconnected response as completion. Check the [record sequence](design/external-export-projection.md), offsets, trailer counts and clean EOF before accepting the file. Discard an inconsistent prefix. A complete file may describe a `sealed_partial` run. The ID binds a revision, not the payload, origin or truth of the report.
- Unknown or repeated fields and invalid continuations are rejected. An unavailable run, Project or permission returns 404; an authorized open run returns 409. If the next whole unit cannot fit, 413 leaves the cursor unchanged on the client; retry with a larger budget. A failed page returns no evidence, export ID or continuation. Do not use `HEAD` to probe for a file.

Each page requires fresh authority. PostgreSQL records one **prepared page** per committed request, including retries, before the API returns bytes. This is not proof of delivery. The append-only receipt retains only its ID, Organization, Project, run, Actor and time, even after Project deletion. It has no automatic expiry or public audit feed. Deletion does not retract downloads or backups.

### Download raw pages

`exportExternalRunPage` serves **only NDJSON** on success. The Python generator (openapi-python-client 0.29.0) warns and omits the typed 200 from `export_external_run_page.py`. With the default settings `sync` and `asyncio` return `None` for success, not the evidence. They can return a parsed error on failure. The detailed calls retain `.content` and `.headers`, but strict unexpected-status mode raises even on 200 and the exception can contain the body. Do not log it or disable strict handling globally.

For the [loopback example](#report-a-synthetic-result-on-loopback), use an Admin on the same development API. From the repository root, with the [generated client](../.opencode/SETUP-NOTES.md#schema-and-seed-data-work) available and its `httpx` and `attrs` dependencies installed in a private Python 3.11+ environment:

```sh
PYTHONPATH=clients/python python3 infra/scripts/download_external_evidence.py
```

Enter the Project and sealed run UUIDs, `all` or `latest`, a **new** filename outside your checkout in a private directory, then the Basic username and password. The [downloader](../infra/scripts/download_external_evidence.py) uses the SDK's `get_httpx_client().stream()` with `iter_raw()` and no redirects. It stages up to 64 MiB locally, checks the page and record sequence, revision, counts, final LF and EOF, then links the closed file into place without overwriting anything. Use a filesystem that supports hard links. A larger run, refusal, interruption or inconsistent page is a failed download. After a crash, protect and discard any leftover temporary directory; never resume by appending to a prefix.

The interactive example is fixed to `127.0.0.1:3000`; do not send Basic credentials over a remote plaintext connection. For a trusted HTTPS deployment call `download(client, project_id, run_id, history, destination)` with a configured Basic or session client for that origin, UUID objects and a `pathlib.Path`. Keep TLS verification on. This is a framing check, not a full schema validator, signature check or comparison engine. It never automatically replays requests, uploads, publishes or acts on the results.

The generated TypeScript declaration describes the 200 as `string`, not a parser. In an authenticated same-origin browser session, use Fetch and read **one page** as bytes. `response.json()` is wrong even when the first page looks like a single JSON object.

```ts
async function externalPage(project: string, run: string, history: "all" | "latest",
                            previous?: { id: string; cursor: string }) {
  const query = new URLSearchParams({ project_id: project, history,
    format: "external-export.v1", projection: "comparison.v1" });
  if (previous) query.set("cursor", previous.cursor);
  const path = `/v1/external-evaluation-runs/${encodeURIComponent(run)}/export?${query}`;
  const response = await fetch(path, { credentials: "same-origin", redirect: "error", cache: "no-store" });
  const id = response.headers.get("X-Glasshouse-Export-Id");
  const cursor = response.headers.get("X-Glasshouse-Next-Cursor");
  if (response.status !== 200 || response.headers.get("Content-Type") !== "application/x-ndjson" ||
      !id || !/^[0-9a-f]{64}$/.test(id) || (previous && id !== previous.id) ||
      (cursor !== null && !/^[A-Za-z0-9_-]{1,320}$/.test(cursor))) throw Error("Invalid page");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 262144 || bytes.at(-1) !== 10) throw Error("Incomplete page");
  return { bytes, next: cursor === null ? null : { id, cursor } };
}
```

This snippet trusts the configured server to bound the response before buffering. Omit `previous` initially. Validate each page and write its unmodified bytes to a bounded private sink before requesting `next`. Do not accumulate the run in browser memory. `next: null` only ends fetching: enforce the same trailer, identity, count and EOF checks above before using any file. Use the downloader instead if you lack such a sink or validator.

## Compare sealed arms

Use the example's `comparison.v1` request with one explicit baseline and one to four ordered candidates. Each `(run_id, arm)` must be distinct; select different arms of one run or arms across runs. Choose one baseline metric by name. Unknown baseline metric, duplicate selections, invalid view or mismatched cursor return 400. An unavailable run, arm or exact target returns 404 without partial results. Any selected run still uploading returns 409; retry after sealing. Responses are bounded to 256 KiB; an unrepresentable result returns 413.

Single-metric views return the Project, selection, build and manifest pins, reporter, sealer, times and predecessor, plus **whole-arm** summaries and a comparison per candidate. Filters narrow `rows`, not those summaries. Follow `can_show_headline`, `can_classify_changes`, `can_show_ratio` and `can_show_interval` independently. Do not infer approval, significance, a winner or causation.

For `view: "overview"`, omit `metric` and pass exactly one entry in `candidates`. The response identifies the Project and both sealed arms (`baseline` and `candidate`). Its `metrics` array follows the baseline’s definition order and includes each arm’s available summary and unit plus the same pairing result as the single-metric summary. A metric missing from the candidate remains a row, not a zero. This view has no cursor, trial records or trace references.

| `view` | Extra JSON fields and result |
|---|---|
| `summary` | None; `rows` is empty. |
| `categories` | One row per category. |
| `items` | Optional `category`; one row per item with repeat statistics. |
| `trials` | Optional `category` and/or `item_key`; latest outcome, selected value and attempt index per side. `cell: null` means unplanned; a planned cell with null outcome has no attempt. |
| `evidence` | Required `target` with selected `run_id`, `arm`, `item_key`, `trial_index` and optional `attempt_index` (must exist). `evidence.trial` contains that cell's full attempt history, not just the requested attempt. Only this comparison view resolves live trace references. |

In `items` and `trials`, `category` selects a row if any selected arm plans that item or that exact `(item_key, trial_index)` under the requested label. The row retains every arm's own category and evidence, even when labels disagree. Item summaries count all repeats for that arm, with the denominator based on supplied measurements. In `trials`, an exact `item_key` must also match when provided. A different label never makes a planned cell unplanned or restores comparison eligibility. The `categories` view still groups each arm by its own labels.

For categories, items and trials, send optional integer `limit` (1–20, default 20) and `cursor` in the body. Rows cover the union of planned positions in ASCII label order, then numeric trial order. A page may end early at the byte limit. Continue with `next_cursor` until null, keeping all other fields unchanged. Each page reauthorizes; a cursor is not a credential.

### Optional comparison declaration

Before creating a **new** run, runners that can assert these semantics may add `manifest.comparison` as follows for the example definitions. Use new retry keys when changing the plan. Do not infer these labels from opaque names or retrofit sealed runs.

```json
{
  "version": "paired.v1", "suite": "routing", "scenario": "support",
  "runner_revision": "v1", "scorer_revision": "v2", "corpus_revision": "v3",
  "treatment": "arm_build", "pairing": "item_trial", "denominator": "supplied_measured_trials",
  "metrics": [
    {"name":"exact", "version":"v1", "role":"quality", "direction":"higher", "aggregation":"rate"},
    {"name":"latency", "version":"v1", "role":"performance", "direction":"lower", "aggregation":"median"},
    {"name":"class", "version":"v1", "role":"quality", "direction":"unordered", "aggregation":"frequencies"}
  ]
}
```

Declare each definition once. Roles are `quality`, `performance`, `usage` or `cost`. Boolean rates and numeric medians require `higher` or `lower`; numeric definitions also require a unit. Categories require unordered frequencies. The policy fixes the observation unit to a trial and uses only its highest-index attempt. Repeats are separate trials, retries are not.

- **Incompatible**: different runner, scorer, host, model, options, corpus, revision, protocol, definitions (including unit and allowed set), selected category mapping or explicit trial plan; empty arm; or conflicting declarations. Definition and policy order do not matter. With declarations, only the selected arm/build is the treatment: builds must differ and all context and metric policies must agree.
- **Undeclared**: known fields agree but at least one declaration is missing. Old `external.v1` plans still work. Inspect coverage, values, rates and frequencies; no implied direction, numeric summary for an undeclared side, or paired conclusion.
- **Strict**: matching declarations and structure. This describes the contract, not completeness. `shared`, `baseline_only` and `candidate_only` count planned coordinates. `both_supplied` counts shared measurements with both scores; `paired` counts those under a strict contract. `denominator` counts supplied measured values on each side; `omitted` counts eligible cells without the metric. Missing trials, exclusions, failures and unavailable outcomes remain separate.

A headline and directional changes require complete seals, a strict ordered metric, matching exclusions, no failed/unavailable outcomes or omitted scores, and at least one pair. Filtering cannot restore eligibility. For rates, `delta` is the candidate rate minus the baseline rate in percentage points. For numeric scores, `delta` is the **median of candidate-minus-baseline differences within matched trials**, in the metric unit. The separate `paired_baseline` and `paired_candidate` medians are not subtracted to compute that delta. A few large changes can move the arm medians even when most pairs move the other way. The UI shows the numeric headline’s pair count and cautions below ten pairs; the cutoff is a display rule, not a confidence or significance test.

Numeric summaries also include mean and linearly interpolated p25/p75/p90. Medians and percentiles use exact rank weights and round once to binary64. A positive baseline median can support a **descriptive available-sample** ratio even with omissions; it is not a paired effect. A ratio that overflows or rounds a nonzero quotient to zero is withheld as `out_of_range`. Whole-arm boolean rates may show a descriptive 95% Wilson interval (z ≈ 1.96) with the denominator, only for eligible pairs with no repeated contributing item on either side. This does not establish independent sampling.

For example, with eight planned trials and two matching exclusions, 3/6 versus 4/6 gives +16.67 percentage points. Omit the fourth true candidate trial and seal partial: 3/5, two excluded, one missing, **no delta**. With numeric samples `[0,10,20,30,40,missing]` and `[0,10,20,40,50,60]`, the available medians are 20 and 30 (1.50×); the five shared scores have medians 20 and 20. The omitted score prevents reporting a paired delta.

## History in Glasshouse

Any runner can report a plan, append attempts and seal the run through the API above. Keep the suite, scenario, scoring policy, context pins and trial plan stable. Use an immutable public **arm build** label for the treatment. No telemetry, managed Run or particular CI system is required.

In the selected Project, open **Evaluations → External → History**. The two reads answer different questions:

- **What was reported over time?** Choose a sealed baseline run, an arm with planned trials and a metric. The run must declare `paired.v1`. Enter the exact candidate arm, even if it isn't suggested on the current picker page. Optionally narrow to one exact build. **View history** starts at the newest seals, not the newest baseline. **Load older** appends one window, including when no points matched the last one. Restart with **View history** to see newly sealed reports.
- **Has this build been recorded?** Enter suite, scenario, arm and build under **Revision status** or copy the visible selection with **Use history labels**. **Check revision** does not need a baseline. Check the latest creation, not just the last seal: a newer uploading retry takes precedence. An arm can have no planned trials even in a complete run. **No match** means no retained exact declaration; an indeterminate read needs a retry. None of these states is a verdict.

Read the pinned policy and supplied/planned counts before the plot. Each mark is a compatible median or true rate at seal time. Marks may overlap; the newest-first list keeps each run separate, including same-build repeats, partial seals, categorical coverage and incompatibility reasons. There is no interpolation between reports. Open a run for trial evidence. **Compare** requests a fresh paired comparison only for compatible different builds with complete seals, an ordered metric and every planned trial supplying that metric on both sides. The shortcut intentionally omits cases such as matching exclusions; use the regular Compare picker to investigate. Only Compare determines paired eligibility.

Back can restore the originating window and focus after fresh reads in the same session and Project. It does not replay all appended pages. The selection is not a bookmark; reload, revalidation, a change of Project or denial can require choosing again.

Before interpreting a change, calibrate each evaluator against a fixed set of outputs independently reviewed by people. Inspect disagreements by category and record the rubric, scorer version and scoring policy. Keep tuning examples separate from a reserved holdout. Freeze the candidate and evaluator before using that holdout; if its results influence tuning, set aside a new one. Repeated trials of the same item do not create independent examples. This workflow does not verify execution, change Trellis authority or make a release decision.

## Read advisory history

Send strict JSON to `POST /v1/external-evaluation-runs/history?project_id=<uuid>`:

```json
{
  "version": "history.v1",
  "baseline": { "run_id": "00000000-0000-4000-8000-000000000001", "arm": "control" },
  "metric": "latency",
  "candidate_arm": "variant",
  "limit": 4
}
```

Use a real sealed baseline, not a latest-run convention. The baseline must have a `paired.v1` declaration, the named metric and at least one planned cell for the selected arm (400 otherwise). An unavailable run or unknown arm returns 404; an uploading baseline returns 409. Partial seals are allowed. The response identifies the Project, `client_reported` source, effective `selector`, baseline `metric` policy, type and nullable unit, `baseline` observation and ordered `points`.

One exact, case-sensitive `candidate_arm` is selected across builds in the **same declared suite and scenario**. Optionally add `"build": "B2"` to require that exact arm build; no fallback. This is the tested revision, not `manifest.revision` or the runner, scorer or corpus revision. The unfiltered selector returns `build: null`. Undeclared runs and other series are skipped, as is the exact baseline coordinate; another arm on its seal can appear. Other pin, policy or matrix mismatches stay visible with `compatibility: "incompatible"`, reasons, coverage and `summary: null`. Compatible same-build observations are repeats, not strict paired comparisons. History reports no deltas.

Read the seal state, `partial` reason (either side), planned and observed coverage, eligible trials, supplied `denominator`, `omitted` and `distinct_items` together. Summaries are descriptive whole-arm statistics, not paired results. Missing values are not zero; measured false and numeric zero count. A boolean `true_count` of zero with zero supplied trials has **no rate**. Categorical policies report coverage only, not a chart series or sample labels. Calibrate the evaluator against independently reviewed examples and reserve a holdout before interpreting changes across builds. Client reports do not prove execution or approve a release.

The integer body `limit` (1–4, default 4) bounds **seals examined**, not matches. `scanned_seals` excludes one possible lookahead. Order is descending seal time, then descending run UUID for millisecond ties, not creation time. Send `next_cursor` as `cursor` (at most 320 characters) with the same Actor, scope, baseline and effective selectors until null. The next page starts strictly after the last consumed seal, even on an empty page. This is a live traversal: concurrent seals may be missed. Even a finished traversal with no matches does not say whether a revision was submitted or is uploading.

Each page can read the baseline and four selected arms (50,000 planned cells) and returns at most 256 KiB, with `Cache-Control: no-store`. No trials, trace references or attempts are returned. Repeated reads still cost database and projection work; limit request rates accordingly.

## Check recording status for an exact build

Send `POST /v1/external-evaluation-runs/revision-status?project_id=<uuid>` without an `Idempotency-Key`. The entire JSON body is:

```json
{"version":"revision-status.v1","suite":"routing","scenario":"support","arm":"variant","build":"b2"}
```

All four labels are required and case-sensitive. `suite` and `scenario` come from the `paired.v1` declaration. `arm` and `build` must occur **together** in one `manifest.arms` entry. Use an immutable public build label for the tested revision. Glasshouse does not resolve mutable aliases, search near a revision, infer from legacy runs without a declaration, or match the manifest, runner, scorer or corpus revision. There is no baseline, metric, cursor or pass filter.

A 200 response returns `version`, canonical `project_id`, `source: "client_reported"`, the four labels in `selector`, `status` and `run`. This is a point-in-time observation of retained evidence in that Project, not a statement about what CI executed. Responses are not cached.

| `status` | Meaning |
|---|---|
| `no_match` | No retained exact declaration; `run` is null. |
| `uploading` | Run created, no seal yet. `run.sealed_at` is null. |
| `sealed_partial` | Explicit partial seal. Some planned cells in the run lack outcomes. |
| `sealed_complete` | Every planned cell in the run has an outcome, including failures, exclusions or unavailable results. |

On a match, `run` contains only `run_id`, `created_at`, `sealed_at` (UTC timestamps) and `arm_planned`. When `arm_planned` is false, the arm was declared with **no planned trials**, even if the run sealed complete. True means at least one planned cell, not that any trial succeeded. Status never starts an evaluation, reads a trace or makes a release decision.

The latest creation wins (`created_at DESC`, then `run_id DESC` only to break ties). A new same-build upload supersedes an older complete run immediately, even if an older run seals later. Replaying a create key does not start a new run. There is no fallback to earlier results. A denied or archived Project remains unavailable, not `no_match`. A cancelled lookup returns **503** `{"status":"indeterminate","retryable":true}`. Retry for a new observation; do not interpret it as absence.

## Bounds and interpretation

- Maximum body: 1 MiB or `API_MAX_BODY_BYTES` if lower. Use only safe opaque labels (including retry keys), 1–48 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`. Some credential-like strings and long hex runs are rejected; this is not redaction. Never send prompts, outputs, personal data, credentials, real hostnames, content or content digests.
- `external.v1` requires the pins shown above, 1–16 arms, 1–10,000 items and 1–16 definitions with distinct identifiers. Specify 1–10,000 unique `(arm, item_key, trial_index)` cells using declared arms and items, indices 0–9999. Only explicit cells count, not an inferred cross product.
- Append 1–100 attempts per batch. Each cell accepts each `attempt_index` from 0–7 once. Attempts read highest index first. Only that highest index counts toward coverage, regardless of arrival time. `measured` is eligible; `failed`, `unavailable` and `excluded` are observed but ineligible and require `scores: []`. Complete coverage does not mean success.
- A measured attempt requires 1–16 distinct named scores matching definitions. Booleans are JSON booleans. Numbers must be finite with safe integers and match the declared unit (including absence). `allowed_values` has 1–32 distinct entries, required for categorical labels, optional for numbers; supplied values must belong to it.
- Omit `trace` for trace-free input; do not send null. Optional `trace` takes a nonzero lowercase hex `trace_id` (32 characters) and optional `observation_id` (16, also nonzero lowercase hex). Only trials expose the reference, and only if the trace and any exact child resolve live in the same Organization and Project. Missing, expired, mismatched or failed lookups return null. Trace retention does not erase private PostgreSQL IDs, scores, attempts or seals. Archiving hides evidence; final Project deletion removes it from live stores, not [historical backups](backup-restore.md).
