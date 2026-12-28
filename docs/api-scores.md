# Submit external scores from your own evaluator

Use the Scores API to submit external scores for an existing trace or one of its observations (spans). For example, you can check a support assistant’s whole answer and separately score the step that applied a refund policy.

An external score records what the writer **reported**. Glasshouse checks authorization, request shape and target visibility, not that the evaluator ran or was correct. You do not need a Dataset, managed Evaluation Run, SDK or model provider.

## Try it with synthetic data

Run the Python 3 example below in a disposable development workspace. Set `GLASSHOUSE_PROJECT` to the active Project UUID, `GLASSHOUSE_USERNAME` to a configured Basic product principal and `GLASSHOUSE_API` to the trusted API origin (defaults to local development). The example needs both `ingest` to create the synthetic trace and `curation_write` plus `product_read` for scores. Use TLS outside local development. Enter the password at the prompt or inject `GLASSHOUSE_PASSWORD` from a secret store. Never paste credentials into a command, log or score.

```python
import base64, getpass, json, os, secrets, time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

api = os.environ.get("GLASSHOUSE_API", "http://localhost:3000").rstrip("/")
project = os.environ["GLASSHOUSE_PROJECT"].lower()
user = os.environ["GLASSHOUSE_USERNAME"]
password = os.environ.get("GLASSHOUSE_PASSWORD") or getpass.getpass()
basic = base64.b64encode(f"{user}:{password}".encode()).decode()

def request(path, body=None, headers=None, status=200):
    req = Request(api + "/v1/" + path,
                  data=json.dumps(body).encode() if body is not None else None,
                  headers={"Authorization": "Basic " + basic,
                           "Content-Type": "application/json", **(headers or {})})
    with urlopen(req, timeout=10) as res:
        assert res.status == status, res.status
        return json.load(res)

trace, span = secrets.token_hex(16), secrets.token_hex(8)
start = time.time_ns()
step = {"traceId": trace, "spanId": span, "name": "refund-policy",
        "startTimeUnixNano": str(start), "endTimeUnixNano": str(start + 1000000)}
request("traces", {"resourceSpans": [{"scopeSpans": [{"spans": [step]}]}]},
        {"x-glasshouse-project-id": project})

ids = set()
for name, target, kind, value in [
    ("correctness", {"type": "trace", "trace_id": trace}, "numeric", 0.95),
    ("compliant", {"type": "observation", "trace_id": trace,
                   "observation_id": span}, "boolean", False),
]:
    body = {"project_id": project, "target": target, "name": name,
            "value": {"type": kind, "value": value},
            "evaluator": {"name": "support-checks", "version": "v1"}}
    key = {"Idempotency-Key": f"{trace}.{name}"}
    saved = request("scores", body, key, status=201)
    assert request("scores", body, key) == saved  # retry a lost response
    assert request(f"scores/{saved['id']}?project_id={project}") == saved
    ids.add(saved["id"])

query = urlencode({"project_id": project, "trace_id": trace})
page = request("scores?" + query)
assert {item["id"] for item in page["items"]} == ids and len(ids) == 2
print("Verified both scores. Open /observability/traces/" + trace)
```

## Inspect the result

Select the same Project and open the printed path in the dashboard. The trace opens on its metadata and **Waterfall**. Expand **External scores** beside **Trace** to see just `correctness` for the whole trace. This is independent of the root span.

In **Waterfall** or **Tree**, the checklist icon (**Has external scores**) marks a span with its own reports, not a passing result. Select `refund-policy` using its row or bar, even if the inspector already shows it. Its **External scores** open below the detail tabs: `compliant` (`false`, boolean, `support-checks · v1`), not `correctness`. On narrow screens use **View span external scores** to jump there. The viewer checks targets in batches as you browse; no mark is not proof that no scores exist. You can always expand the inspector’s **External scores** manually.

Choose **All external scores** in the header for the trace and its Observations, even with the inspector closed. **Open span** closes the dialog and focuses that span’s inspector. Press **Escape** in the dialog or in an inspector opened this way to return to **All external scores**. In any results list, expand **Provenance** for the writer and time, **Refresh scores** after another submission, or **Load more scores** for older results. Refreshing scores or the trace also rechecks the markers.

If newer scores push the focused result off the page, keyboard focus returns to **Refresh scores**. In the expanded span inspector, this action sits in the **External scores** header, just before the chevron. If a refresh or a request for older scores fails, the results already loaded stay visible. Choose **Retry scores** to repeat the failed request.

If the step is outside the loaded snapshot, Glasshouse requests just that observation. **Retry observation** retries a failed read. **Observation unavailable** means Glasshouse could not find the step in the current Project and trace. If the trace itself has expired, authorized Project readers can still open **All external scores** from **Trace not found**.

This is a real write, not a dry run. Use a disposable Project, not a shared administrator password or an unattended integration. For screenshots, use only synthetic data and collapse provenance. Capture the trace header and waterfall separately from the scores dialog or expanded inspector. Exclude browser chrome, hosts, IPs, unrelated workspace content, account details, credentials, terminals and network tools. Review the crop before sharing.

## Contract and retries

- Use a product identity: configured Basic authentication, or a local session with `x-glasshouse-csrf` on POST. A presented cookie takes precedence. An ingest-only OTLP bearer cannot submit or read scores. Access is rechecked even for replays. Reads require `product_read`, writes `curation_write`, in an active Project.
- `POST /v1/scores` requires JSON `project_id`, `target`, `name`, `value`, `evaluator` and an `Idempotency-Key` header. Maximum 4,096 bytes, or the lower deployment body limit. No client timestamps, writer fields, metadata, comments or session targets. Names, evaluator names/versions and category labels are 1–64 ASCII characters, starting with a letter or digit and continuing with letters, digits, `.`, `_` or `-`. The key uses the same alphabet, 1–128 characters. Never encode sensitive data in identifiers.
- Use `numeric` for finite double-precision numbers, `boolean` for JSON booleans or `categorical` for labels such as `needs_review`. No string coercion. A Trace uses only its 32-character lowercase hex ID; an Observation also needs its 16-character lowercase hex span ID and must belong to that trace. Both must be visible in the same Project at lookup. The server briefly retries misses within a three-second lookup deadline. If ingestion is still settling, verify the IDs and retry the same request with backoff.
- A new result returns **201** with the request fields plus `id`, `writer_id` (durable Actor UUID), `source: "api"` and `created_at`. Save a unique key per intended result before sending it. Same Organization, Project, Actor and key with the same typed fields returns **200** and the original result; JSON field order and Project UUID case do not matter. Changed intent returns **409**. These retries do not depend on live telemetry. Use a new key only for new evidence; there is no update endpoint.
- **400** invalid request or cursor; **401** no valid product identity; **403** origin/CSRF failure; **404** unavailable Project, permission, score or target (including wrong parent); **413** oversized body; **503** temporary telemetry lookup failure. Do not assume a lost response means nothing was written.
- `GET /v1/scores/{id}?project_id=…` reads one result. `GET /v1/scores?project_id=…` returns `items` newest first, then descending ID. Optional exact, case-sensitive filters: `trace_id`, `target_type` (`trace` or `observation`), `observation_id`, `name`, `evaluator` (name) and `evaluator_version`. A trace ID alone includes Observation scores. An Observation ID requires the trace ID and cannot be combined with `target_type=trace`. Use `limit` 1–100 (default 50); pass `next_cursor` as `cursor` with the same Project and filters until null. This is a live list: restart at the first page to see newer scores.
- `GET /v1/scores/targets/presence?project_id=…&trace_id=…&observation_ids=…` checks for reports without reading score pages. Supply up to 100 distinct comma-separated 16-character lowercase hex IDs, or omit `observation_ids` to check only the Trace. The response contains `trace_has_scores` (Trace target only) and `observation_ids` (only the requested Observations with their own scores). This is a live read, not a check for retained telemetry. Repeated selectors and duplicate or malformed IDs return **400**.
- `GET /v1/traces/{id}?project_id=…&observation_id=…` reads telemetry, not scores. The optional `observation_id` selects exactly one canonical retained observation in the authorized Project and parent trace, with the complete logical trace summary and usual detail size limits. It returns **404** if unavailable, never a substitute step or a continuation cursor. Combining the selector with `cursor` or `observation_ids` returns **400**.

External scores are standalone, append-only Project records. They are separate from trial measurements in an external run, [managed Evaluation Run evidence](evaluation-run-evidence.md) and human Feedback (`human.feedback`). They do not qualify for release gates.

Telemetry expiry can remove a link without removing the score. Neither telemetry nor feedback retention deletes external scores. Archiving blocks access; permanent Project deletion removes its scores. Whole-instance backups can still contain them. Rolling back the API and view does not require dropping the additive table.
