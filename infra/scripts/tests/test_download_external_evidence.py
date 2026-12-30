import importlib.util
import json
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4


SPEC = importlib.util.spec_from_file_location(
    "download_external_evidence", Path(__file__).parents[1] / "download_external_evidence.py"
)
assert SPEC and SPEC.loader
downloader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(downloader)


class RawDownloadTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "evidence.jsonl"
        self.project, self.run_id = uuid4(), uuid4()
        self.pin = "a" * 64
        self.calls = []
        self.headers = {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
            "content-disposition": 'attachment; filename="external-evidence.jsonl"',
            "x-glasshouse-export-id": self.pin,
        }
        self.pages = [
            self.line("export_manifest", run_id=str(self.run_id), source="client_reported",
                      state="sealed_partial", definition_count=1, item_count=1, planned=1),
            self.line("metric_definition"),
            self.line("item"),
            self.line("trial", position=1, attempts=[], latest_attempt_index=None, missing=True)
            + self.line("export_end", definition_count=1, item_count=1, trial_count=1,
                        observed_count=0, missing_count=1, attempt_count=0, record_count=5),
        ]

    def line(self, kind, **fields):
        row = dict(kind=kind, format="external-export.v1", projection="comparison.v1",
                   history="latest", export_id=self.pin, offset=0, **fields)
        return json.dumps(row).encode() + b"\n"

    @contextmanager
    def stream(self, method, path, *, params, headers, follow_redirects):
        self.assertFalse(follow_redirects)
        self.assertEqual((method, path), ("GET", f"/v1/external-evaluation-runs/{self.run_id}/export"))
        self.assertEqual(params["project_id"], str(self.project))
        self.assertEqual(headers["Accept-Encoding"], "identity")
        self.assertFalse(self.path.exists())
        i = len(self.calls)
        self.calls.append(params.get("cursor"))
        page = self.pages[i]
        response = self.headers.copy()
        if i < len(self.pages) - 1:
            response["x-glasshouse-next-cursor"] = f"page-{i + 1}"
        yield SimpleNamespace(status_code=200, headers=response, iter_raw=lambda: (page[:3], page[3:]))

    def download(self):
        client = SimpleNamespace(get_httpx_client=lambda: self)
        return downloader.download(client, self.project, self.run_id, "latest", self.path, limit=1)

    def reject(self):
        with self.assertRaises(ValueError):
            self.download()
        self.assertEqual(list(self.path.parent.iterdir()), [])

    def test_preserves_chunks_until_clean_end_and_never_overwrites(self):
        self.assertEqual(self.download(), self.pin)
        self.assertEqual(self.path.read_bytes(), b"".join(self.pages))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(FileExistsError):
            self.download()
        self.assertEqual(self.calls, [None, "page-1", "page-2", "page-3"])

    def test_missing_cursor_is_not_completion(self):
        self.pages.pop()
        self.reject()

    def test_no_final_lf(self):
        self.pages[-1] = self.pages[-1][:-1]
        self.reject()

    def test_mismatched_record_and_header(self):
        self.pages[2] = self.pages[2].replace(self.pin.encode(), b"b" * 64)
        self.reject()

    def test_wrong_trailer_count(self):
        self.pages[-1] = self.pages[-1].replace(b'"record_count": 5', b'"record_count": 6')
        self.reject()

    def test_data_after_trailer(self):
        self.pages[-1] += self.pages[2]
        self.reject()

    def test_oversized_page(self):
        self.pages[1] = b" " * downloader.MAX_PAGE + self.pages[1]
        self.reject()

    def test_total_file_limit(self):
        with patch.object(downloader, "MAX_FILE", len(b"".join(self.pages)) - 1):
            self.reject()


if __name__ == "__main__":
    unittest.main()
