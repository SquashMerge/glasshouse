# External evaluation results

Use `/v1/external-evaluation-runs` to record results produced elsewhere. The API stores `client_reported` evidence, not a managed Evaluation Run. It does not execute a runner, call a provider, verify that work occurred, approve a release or issue an unattended upload token.

## Inspect a run in Glasshouse

Select the Project that received the report, then open **Evaluations → External**. **Managed** is the separate workflow for running a configured Evaluation. External is read-only: an empty list means there are no reports to inspect in this Project. Use the API below to record one.

1. Open a runner’s run link. **Uploading** means the run can still receive attempts. **Sealed partial** means some planned trials were never reported; **Sealed complete** means every trial has an outcome, even if some failed. Neither seal measures quality.
2. Check **Coverage** and the client-reported **Provenance** pins. Page through **Trials** in plan order. **Not reported** means no attempt was received, unlike an explicit **Unavailable**, **Failed** or **Excluded** outcome. **Inspect attempts** shows receipt times and earlier evidence. The highest attempt index is latest, even when a lower index arrived later. Scores retain their reported types and units; `false` and `0` are measurements.
3. **Open trace** takes you to the native trace view. A confirmed child reference requests selection of that observation when it is loaded; a trace-only reference opens the trace without selecting a particular child. Resolution is checked when the trial page is read, not continuously. Retention or a permission change can make a trace unavailable afterward. Missing or unresolved references have no link; scores remain readable. Use browser Back to return to the run.

The `/evaluations/external/{runId}` link does not select a Project or grant access. Switching Projects from a run returns to the new Project’s list. Open a saved link only after selecting its Project. Reopen or reload to see newly reported evidence.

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
        headers.update({"Content-Type": "application/json", "Idempotency-Key": key})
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
```

Expect `sealed_partial`: two planned cells, one observed and eligible, one missing. `false` and `0` are measured values. The control attempt has `trace: null`; the variant has `attempts: []` and `latest_attempt_index: null`.

## HTTP contract

Every request requires exactly one `?project_id=<uuid>` for an active Project. Omit `x-glasshouse-project-id`; it cannot substitute for the query and must agree if present. Use configured Basic auth or a [local session](local-sessions-runbook.md). A presented session cookie takes precedence even when invalid. Writes require trusted request origin checks and, for cookies, `x-glasshouse-csrf`. OTLP bearer credentials do not work here.

Effective Project authority is checked on each request, including retries. Admin, User and Read-only can GET (`product_read`); only Admin and User can POST (`curation_write`), even in compatibility mode. Reporter and sealer come from the authenticated Actor; writes are not restricted to the original reporter.

| Method and path | Success |
|---|---|
| `POST /v1/external-evaluation-runs` | 201: pin `manifest`, ordered `cells` and optional `predecessor_id`; state `uploading` |
| `POST /v1/external-evaluation-runs/{id}/attempts/batch` | 201: append `attempts` atomically; includes `batch_id` and ordered `attempt_ids` |
| `POST /v1/external-evaluation-runs/{id}/seal` | 200: `mode` must be `complete` when none are missing, `partial` otherwise |
| `GET /v1/external-evaluation-runs` | 200: `items` newest first; summary manifests omit `items` and `definitions` |
| `GET /v1/external-evaluation-runs/{id}` | 200: the run itself, with full manifest and current coverage |
| `GET /v1/external-evaluation-runs/{id}/trials` | 200: `run_id`, `project_id`, `state`, `coverage`, `items` in plan order (including missing cells), `next_cursor` |

POST strict JSON with `Content-Type: application/json` and a fresh `Idempotency-Key` per operation. Receipts include `run` and `replayed`. After an uncertain response retry the same target, key and typed payload (array order matters, object key order does not). Keys are scoped by Organization, Project, Actor and operation, **not** by run. Matching retries return 200 with current run state and original IDs, even after sealing. A seal is final (`sealed_complete` or `sealed_partial`); correct evidence by creating a new plan with the sealed same-Project run as `predecessor_id`.

Only list and trials take `limit` (1–20, default 20) and `cursor` (up to 320 characters). Pass `next_cursor` unchanged on the same endpoint, Organization, Project and, for trials, run until null. These opaque positions are neither signed authorization nor snapshots. Restart pagination when scope changes; coverage can change while uploading.

Errors: 400 invalid request, plan, score or cursor; 401 unauthenticated; 403 origin/CSRF failure; 404 unavailable Project, authority or evidence; 409 changed retry, duplicate attempt, unsealed predecessor or seal/state conflict; 413 oversized body; 500 server failure. Do not infer resource existence from a denial.

## Bounds and interpretation

- Maximum body: 1 MiB or `API_MAX_BODY_BYTES` if lower. Use only safe opaque labels (including retry keys), 1–48 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`. Some credential-like strings and long hex runs are rejected; this is not redaction. Never send prompts, outputs, personal data, credentials, real hostnames, content or content digests.
- `external.v1` requires the pins shown above, 1–16 arms, 1–10,000 items and 1–16 definitions with distinct identifiers. Specify 1–10,000 unique `(arm, item_key, trial_index)` cells using declared arms and items, indices 0–9999. Only explicit cells count, not an inferred cross product.
- Append 1–100 attempts per batch. Each cell accepts each `attempt_index` from 0–7 once. Attempts read highest index first. Only that highest index counts toward coverage, regardless of arrival time. `measured` is eligible; `failed`, `unavailable` and `excluded` are observed but ineligible and require `scores: []`. Complete coverage does not mean success.
- A measured attempt requires 1–16 distinct named scores matching definitions. Booleans are JSON booleans. Numbers must be finite with safe integers and match the declared unit (including absence). `allowed_values` has 1–32 distinct entries, required for categorical labels, optional for numbers; supplied values must belong to it.
- Omit `trace` for trace-free input; do not send null. Optional `trace` takes a nonzero lowercase hex `trace_id` (32 characters) and optional `observation_id` (16, also nonzero lowercase hex). Only trials expose the reference, and only if the trace and any exact child resolve live in the same Organization and Project. Missing, expired, mismatched or failed lookups return null. Trace retention does not erase private PostgreSQL IDs, scores, attempts or seals. Archiving hides evidence; final Project deletion removes it from live stores, not [historical backups](backup-restore.md).
