#!/usr/bin/env python3
import argparse
import re
import sys
import xml.etree.ElementTree as ET

REQUIRED_NAMES = {
    "external-export": [
        "sealed export keeps the highest accepted failure, sparse history, missing cells and canonical public fields without telemetry",
        "sealed export retries exactly across windows and never sends an end for an interrupted complete run",
        "sealed export requires a transaction, active scoped run, actual seal and scoped sealed predecessor",
        "sealed export withholds the manifest on missing stored plan positions or unsupported declarations",
        "sealed export checks even withheld scores but not unrequested positions or superseded payloads",
        "sealed export rejects oversized stored JSON before projection without exposing payloads",
        "sealed export reads only selected score rows and resumes at the first whole withheld trial",
    ],
    "external-results": [
        "external list reads only current Project evidence",
        "external create pins the matrix with current Actor and immutable retry identity",
        "external append is atomic, ordered by index, replayable after seal and never executes work",
        "external bounds, strict typed values, units and selectors are enforced before persistence",
        "external partial, unavailable and failed are distinct; successor and cursor scope stay pinned",
        "external private references resolve only live scoped trace and exact child",
        "external fresh and populated 90063 upgrade apply and replay through the production ledger",
        "external seal and append serialize on the run in either order",
        "external reads and writes reauthorize after waiting for revocation and archive",
        "external limits accept a full plan and full batch without unbounded reads",
        "external comparison reads authorized sealed arms without inferring legacy semantics",
        "external comparison distinguishes equal counts from matched planned coordinates",
        "external comparison requires current authority for the entire selection and a terminal seal",
        "external comparison keeps cookie CSRF and organization boundaries on read-only POST",
        "external comparison preserves declaration identity and never creates managed work",
        "external comparison rejects undefined policies and distinguishes numeric zero from absent semantics",
        "external comparison evaluates mixed candidates independently against canonical pins and plans",
        "external comparison cannot hide lost coverage, shifted exclusions or failed repeats in a group",
        "external comparison discloses only live exact scoped references and preserves attempt provenance",
        "external comparison pins paired policy and separates paired from available samples",
        "external comparison preserves signed medians from stored scores",
        "external comparison pages categories, sparse trials and exact attempts without crossing selections",
        "external comparison filters rows without losing differently categorized counterparts",
        "external comparison continues at a whole item when wide distributions reach the byte limit",
        "external comparison bounds five trace-free CI arms without truncating denominators",
        "external history reads another arm of the baseline seal without changing comparison",
        "external history rejects invalid selections and rechecks principal and cursor scope",
        "external history preserves sparse latest measurements and incompatible revision coverage",
        "external history follows seal ties through empty windows without build or arm fallback",
        "external history uses indexed keysets and one bounded batch for 50000 cells",
        "external revision status enforces fresh projection constraints and guarded cleanup",
        "external revision status upgrades populated 90067 across queued application inserts and replay",
        "external revision status returns the exact declared upload",
        "external revision status derives scoped immutable arm keys on insert",
        "external revision status matches only one exact declared arm and never infers a build",
        "external revision status follows fresh retries and seals without claiming an unplanned arm",
        "external revision status orders by creation and UUID despite reversed seals",
        "external revision status rejects invalid scope, bearer admission, write keys and nonselectors",
        "external revision status rolls back a cancelled lookup once and releases the Project",
        "external revision status seeks one key for exact hits, misses and repeated builds",
        "external export prepares one scoped Admin page before releasing HTTP bytes",
        "external export keeps ordinary reads but refuses non-Admin and non-GET pages without auditing",
        "external export rejects ambiguous selectors, open runs and mismatched continuations without a page",
        "external export reconstructs both histories across retry and terminal byte boundaries without telemetry",
        "external export preserves paired comparison inputs across raw HTTP page sizes and histories",
        "external export audit rejects a mismatched Project and survives authorized deletion without UUID reuse",
        "external export rechecks destructive authority after role and archive lock waits on resume",
        "external export fails closed on incomplete sealed storage and bounded audit lock contention",
        "external export withholds data on audit insert and commit failures",
        "external Project deletion clears private evidence and preserves the other scope and lifecycle audit",
    ],
    "fidelity": [
        "fidelity fixture never connects to an inherited Valkey pub/sub sink",
        "ClickHouse upgrade/replay preserves legacy rows without invented nanos; fresh schema matches",
        "logical trace: child, identical retry, then root",
        "session attribution rejects ambiguous aliases and redacted fallback",
        "session attribution survives clipping and preserves historical unknown",
        "session attribution replays interrupted 0018 over populated 0017 without backfill",
        "session attribution retries keep the first physical write across writers and approved policy changes",
        *[f"session attribution preserves official {transport} SDK sources, occurrences and drops"
          for transport in ("http", "grpc")],
        "session usage rechecks full-history winners across physical copies",
        "session usage withholds cross-window and cross-session nested calls",
        "session usage preserves nonlinkable ancestry without leaking siblings",
        "session usage distinguishes zero, no measurement and budget exhaustion",
        "session usage reauthorizes after revocation and archive",
        "session usage follows scoped retention, restore and Project deletion",
        "session usage bounds candidate and full-history reads",
        "reported tokens: accepted HTTP span persists its input count",
        "reported tokens: zero without a derived total",
        "reported tokens: total precedes both detail limits",
        *[f"reported tokens: {state} has no numeric result"
          for state in ("conflict", "duplicate", "invalid")],
        "reported tokens: redaction blocks alias fallback",
        "reported tokens: short wrapper vs CLIENT LLM child",
        "trace usage covers confirmed calls beyond the first REST page",
        "trace usage withholds nested and unresolved calls without masking independent reports",
        "trace usage withholds both calls across an all-zero CHAIN wrapper but keeps an independent root",
        "trace usage returns no partial sums beyond the logical cap in REST detail",
        "reported tokens: same IDs in another Project",
        "REST evidence rechecks revoked read access even with an issued cursor",
        "REST evidence uses one winner after the complete legacy order, independent of insertion order",
        "reported tokens: populated replay and old inserts",
        "bounded discovery: only matching canonical spans in one resource context",
        "equal starts, conflicts and retries stay distinct across traces, Projects and organizations",
        "live discovery rechecks canonical winners, typed labels and redaction",
        "discovery survives scoped physical restore and follows whole-trace and Project deletion",
        "discovery prunes unrelated histories on both list and total queries",
        *[f"official {transport} SDK fidelity, exact nanos, redaction={redaction}, retry and authenticated tenant denial"
          for transport in ("http", "grpc") for redaction in ("false", "true")],
        "bounded JSON detail preserves counts, precision and every continuation page",
        "revoked ingestion credential cannot persist event/link spans",
    ],
    "session-usage": [
        "session usage rechecks canonical attribution and both inclusive endpoints within the authorized scope",
        "only identical attestations survive complete REST ties in either insert order",
        "complete legacy detail, usage and retained text precede attribution",
        "topology crosses the window and labels but never crosses Trace identities",
        "all four matching states can report zero; history never becomes session coverage",
        "both candidate and entire history caps apply even to a single matching call",
        "retained all-zero Trace identity cannot contribute or hide unrelated valid reports",
        "the production topology ceiling admits exactly 10,000 and withholds the lookahead",
    ],
    "session-usage-route": [
        "mounted session usage returns only retained, attested evidence to a read-only Actor",
        "invalid, missing, repeated and alternate selectors cannot dispatch",
        *[f"session usage {action} first: admitted read waits, then denies without dispatch"
          for action in ("archive", "revoke")],
        *[f"session usage read first: {action} waits through real ClickHouse settlement"
          for action in ("archive", "revoke")],
        "a Basic identity unlinked during the Project wait cannot dispatch",
        "session usage Project lock timeout is resource exhaustion, not lost authority",
        "a valid cookie wins, then a committed session revoke defeats the waiting auth fence",
        "cancellation during Project acquisition cannot dispatch after the lock clears",
        "session usage cancellation before dispatch and during body settlement releases the fence",
        "session usage deadlines, quotas, incomplete reads and unexpected errors expose no partial results",
        "authentication, tenant, inactive Project and ingest-only denials never reach ClickHouse",
    ],
    "trace-payload-bounds-real": [
        "keeps existing JSON identical across REST detail, lists and detail SSE",
        "persists first-bound UTF-8 evidence after the Observation writer re-bounds text",
        "measures empty input and multibyte output after null and absent values",
        "measures multibyte input and empty output after unset or non-string values",
        "withholds facts when duplicate or malformed preferred strings match the fallback",
        "distinguishes empty and missing fields without measuring removed aliases or replacements",
        "persists bounded UTF-8 fields and exposes every REST and SSE continuation page",
    ],
    "legacy-trace-payload-upgrade": [
        "keeps historical multibyte rows untouched while REST and raw SSE materialize bounded text",
    ],
    "logs": [
        "standard JSON logs persist with trusted scope, resource/scope metadata, and exact nanoseconds",
        "public physical-duplicate pagination is bounded and reauthorizes every Project-scoped cursor read",
        "log retention makes honest bounded progress through a duplicate group above 500",
        *[f"log retention holds the Project fence and reports only scoped removals through {fault} and retry"
          for fault in ("merge", "before-delete", "after-delete", "partial-delete", "readback")],
        "malformed administrative copies of one physical UUID fail closed instead of exceeding retention's budget",
        *[f"official SDK {transport} {suffix}" for transport in ("http", "grpc") for suffix in (
            "log exporter writes real correlated logs",
            "rejects anonymous and cross-Project log exports without writes",
        )],
    ],
    "logs-readback": [
        "log keysets sort UInt64 numerically across decimal widths and reject scope/filter reuse",
        "typed log pages honor their UTF-8 budget and continue without losing retained bodies",
        "readable log cursors expose only a scoped UUIDv4 position and reject coordinate-era or non-v4 positions",
        "fresh physical UUIDs do not defeat token deduplication and remain stored across part rewrites",
        "an administrative scoped physical restore preserves UUIDs without importing another tenant",
        "ClickHouse rejects physically unscoped logs",
    ],
    "logs-physical-upgrade": [
        "0012 refuses an existing installation without drained-writer maintenance acknowledgement",
        *[f"0012 preserves populated preview rows and stored UUIDs after {interruption} interruption, replay and startup"
          for interruption in ("after-add", "partial-backfill", "before-ledger")],
    ],
    "metrics": [
        "metrics has real tenant-bearing ClickHouse storage after the normal migrations",
        "metrics pagination bounds every page and rejects cursors from another Project or filter",
        "metrics reads and cursors use the authorized canonical Project UUID across valid spellings",
        "official protobuf metadata is retained/redacted through HTTP and gRPC rather than silently dropped",
        *[f"official Python SDK {transport} exporter succeeds only after metrics are stored and readable"
          for transport in ("http", "grpc")],
    ],
    "scores-roundtrip": [
        "a lost response is replayable after expiry; neither conflicts nor retries need live telemetry",
        "concurrent first writers serialize exact replay and conflicting category",
        "Project and Actor isolate idempotency; a valid OTLP bearer has no score capability",
        "authorization first: insert holds the writer role until commit, then even replay is denied",
        "archive during target lookup: no Project/role lock retained and final authorization denies insert",
        "demotion during target lookup: no Project/role lock retained and final authorization denies insert",
        "permanent deletion clears only the deleted Project, with no feedback or audit content",
    ],
}


def verify(suite, report):
    root = ET.parse(report).getroot()
    if root.tag not in {"testsuites", "testsuite"}:
        raise ValueError("expected a JUnit test suite")
    for tag in ("skipped", "failure", "error"):
        if next(root.iter(tag), None) is not None:
            raise ValueError(f"report contains {tag}")
    for element in root.iter():
        for attribute in ("skipped", "failures", "errors"):
            if int(element.get(attribute, "0")) != 0:
                raise ValueError(f"report declares {attribute}")
    names = [case.get("name", "") for case in root.iter("testcase")]
    if suite == "process-shutdown":
        required = [re.escape(f"API shuts down HTTP and gRPC on {signal}")
                    for signal in ("SIGTERM", "SIGINT")]
    elif suite == "extension-depth":
        required = [
            rf"public ingest redacts unknown {location} fields \({depth} wrappers, [0-9]+ bytes\)"
            for depth, location in ((100, "value"), (16000, "value"), (20000, "attribute"),
                                    (20000, "value"), (32000, "value"), (80000, "value"))
        ] + [re.escape("deep extensions cannot bypass public authentication, tenant provenance, or body bounds")]
    else:
        required = [re.escape(name) for name in REQUIRED_NAMES[suite]]
    for pattern in required:
        if sum(re.fullmatch(pattern, name) is not None for name in names) != 1:
            raise ValueError(f"required case absent or duplicated: {pattern}")
    print(f"Verified required OTLP {suite} cases ({len(required)} required, {len(names)} total; no skips)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=("extension-depth", "process-shutdown", *REQUIRED_NAMES))
    parser.add_argument("report")
    args = parser.parse_args()
    try:
        verify(args.suite, args.report)
    except (OSError, ValueError, ET.ParseError) as error:
        sys.exit(f"Required OTLP {args.suite} coverage failed: {error}")
