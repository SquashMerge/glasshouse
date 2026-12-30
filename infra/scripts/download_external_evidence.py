"""Download one sealed run using the generated client's raw HTTP transport."""

import base64
import getpass
import json
import os
import re
import sys
import tempfile
import warnings
from pathlib import Path
from uuid import UUID


MAX_PAGE = 262144
MAX_FILE = 64 * 1024 * 1024
FORMAT = "external-export.v1"
PROJECTION = "comparison.v1"


def require(condition):
    if not condition:
        raise ValueError("Invalid or incomplete export")


def records(http, project_id, run_id, history, output, limit, byte_limit):
    require(isinstance(project_id, UUID) and isinstance(run_id, UUID))
    require(history in ("latest", "all") and 1 <= limit <= 20 and 1 <= byte_limit <= MAX_PAGE)
    params = dict(project_id=str(project_id), format=FORMAT, projection=PROJECTION,
                  history=history, limit=str(limit), byte_limit=str(byte_limit))
    revision = None
    while True:
        with http.stream("GET", f"/v1/external-evaluation-runs/{run_id}/export", params=params,
                         headers={"Accept-Encoding": "identity"}, follow_redirects=False) as response:
            if response.status_code != 200:
                raise ValueError(f"Export refused: HTTP {response.status_code}")
            headers = response.headers
            require(headers.get("content-type") == "application/x-ndjson")
            require(headers.get("cache-control") == "no-store")
            require(headers.get("content-disposition") == 'attachment; filename="external-evidence.jsonl"')
            require(headers.get("content-encoding", "identity") == "identity")
            if revision is None:
                revision = headers.get("x-glasshouse-export-id")
                require(re.fullmatch("[0-9a-f]{64}", revision or ""))
            require(headers.get("x-glasshouse-export-id") == revision)
            cursor = headers.get("x-glasshouse-next-cursor")
            if cursor is not None:
                require(re.fullmatch("[A-Za-z0-9_-]{1,320}", cursor) and cursor != params.get("cursor"))
            page = bytearray()
            for chunk in response.iter_raw():
                require(len(page) + len(chunk) <= byte_limit)
                page.extend(chunk)

        require(output.tell() + len(page) <= MAX_FILE and page.endswith(b"\n") and b"\r" not in page)
        count = page.count(b"\n") - int(cursor is None)
        require(1 <= count <= limit)
        rows = [json.loads(line) for line in page[:-1].decode("utf-8").split("\n")]
        for row in rows:
            require(row["export_id"] == revision and row["history"] == history)
            require(row["format"] == FORMAT and row["projection"] == PROJECTION)
        require(all(row["kind"] == rows[0]["kind"] for row in rows[:count]))
        require(rows[0]["kind"] != "export_end")
        if cursor is None:
            require(rows[0]["kind"] == "trial" and rows[-1]["kind"] == "export_end")
        output.write(page)
        yield from rows
        if cursor is None:
            return
        params["cursor"] = cursor


def check_sequence(rows, run_id, history):
    def take(kind, offset):
        row = next(rows, None)
        require(row is not None and row["kind"] == kind)
        require(type(row["offset"]) is int and row["offset"] == offset)
        return row

    header = take("export_manifest", 0)
    require(header["run_id"] == str(run_id) and header["source"] == "client_reported")
    definitions, items, planned = header["definition_count"], header["item_count"], header["planned"]
    require(all(type(n) is int for n in (definitions, items, planned)))
    require(1 <= definitions <= 16 and 1 <= items <= 10000 and 1 <= planned <= 10000)
    for i in range(definitions):
        take("metric_definition", i)
    for i in range(items):
        take("item", i)
    missing = attempts = 0
    for i in range(planned):
        trial = take("trial", i)
        require(type(trial["position"]) is int and trial["position"] == i + 1)
        require(isinstance(trial["attempts"], list))
        indexes = [a["attempt_index"] for a in trial["attempts"]]
        require(all(type(index) is int and 0 <= index <= 7 for index in indexes))
        require(trial["missing"] is (not indexes))
        require(not indexes or type(trial["latest_attempt_index"]) is int)
        require(trial["latest_attempt_index"] == (indexes[0] if indexes else None))
        require(len(indexes) <= (1 if history == "latest" else 8))
        require(indexes == sorted(set(indexes), reverse=True))
        missing += int(not indexes)
        attempts += len(indexes)
    require(header["state"] == ("sealed_partial" if missing else "sealed_complete"))
    trailer = take("export_end", 0)
    expected = dict(definition_count=definitions, item_count=items, trial_count=planned,
                    observed_count=planned - missing, missing_count=missing,
                    attempt_count=attempts, record_count=2 + definitions + items + planned)
    require(all(type(trailer[key]) is int and trailer[key] == value for key, value in expected.items()))
    require(next(rows, None) is None)
    return header["export_id"]


def download(client, project_id: UUID, run_id: UUID, history: str, destination: Path,
             *, limit=20, byte_limit=MAX_PAGE):
    if destination.exists():
        raise FileExistsError("Choose a new destination")
    with tempfile.TemporaryDirectory(dir=destination.parent) as private:
        with tempfile.NamedTemporaryFile(dir=private, delete=False) as output:
            rows = records(client.get_httpx_client(), project_id, run_id, history, output, limit, byte_limit)
            revision = check_sequence(rows, run_id, history)
        # Same filesystem, no replacement even if the destination appeared during the download.
        os.link(output.name, destination)
    return revision


def main():
    import httpx
    from glasshouse_client import AuthenticatedClient

    if not sys.stdin.isatty():
        raise SystemExit("Run interactively")
    project = UUID(input("Test Project UUID: "))
    run = UUID(input("Sealed run UUID: "))
    history = input("History (latest or all): ")
    destination = Path(input("New file in a private directory: "))
    user = input("Basic Admin username: ")
    warnings.simplefilter("error", getpass.GetPassWarning)
    token = base64.b64encode(f"{user}:{getpass.getpass()}".encode()).decode("ascii")
    with AuthenticatedClient(base_url="http://127.0.0.1:3000", prefix="Basic", token=token,
                             timeout=httpx.Timeout(15), httpx_args={"trust_env": False}) as client:
        download(client, project, run, history, destination)
    print("Download complete. Treat the file as sensitive, unverified evidence.")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Download failed. Check the client setup, destination, permissions and limits.")
