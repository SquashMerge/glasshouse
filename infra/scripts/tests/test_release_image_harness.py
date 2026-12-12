import gzip
import io
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "infra/scripts/test-release-image.sh"


class ReleaseImageHarnessTest(unittest.TestCase):
    def test_requires_an_archive(self):
        result = subprocess.run(["bash", str(SCRIPT)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("image archive is required", result.stderr)

    def test_rejects_missing_archive_before_starting_services(self):
        result = subprocess.run(["bash", str(SCRIPT), "/not-present/glasshouse.tar.gz", "bundle.tar.gz", "glasshouse:test"], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("archive not found", result.stderr)

    def test_loads_the_exact_compressed_image_archive(self):
        source = SCRIPT.read_text()
        self.assertIn('gzip -dc -- "$archive" | docker load', source)
        self.assertIn('sha256sum "$archive"', source)

    def run_until_compose_pull(self, bundle_license, image_license):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            archive = work / "image.tar.gz"
            archive.write_bytes(gzip.compress(b"synthetic image archive"))
            bundle = work / "compose.tar.gz"
            with tarfile.open(bundle, "w:gz") as tar:
                if bundle_license is not None:
                    member = tarfile.TarInfo("./LICENSE")
                    member.size = len(bundle_license)
                    tar.addfile(member, io.BytesIO(bundle_license))
            fake = work / "docker"
            fake.write_text(
                "#!/usr/bin/env bash\n"
                "case \"$1 ${2-}\" in\n"
                "  'load ') cat >/dev/null ;;\n"
                "  'image inspect') printf 'sha256:sample\\n' ;;\n"
                "  'run --rm')\n"
                "    [[ \"$*\" == 'run --rm --network none --entrypoint cat sha256:sample /app/LICENSE' ]] || exit 88\n"
                "    cat -- \"$RUNNER_TEMP/image-license-fixture\" ;;\n"
                "  'compose --project-directory')\n"
                "    if [[ \"$*\" == *' pull postgres clickhouse valkey' ]]; then\n"
                "      printf 'reached compose pull\\n' >&2; exit 77\n"
                "    fi ;;\n"
                "  *) exit 89 ;;\n"
                "esac\n"
            )
            fake.chmod(0o700)
            if image_license is not None:
                (work / "image-license-fixture").write_bytes(image_license)
            return subprocess.run(
                ["bash", str(SCRIPT), str(archive), str(bundle), "glasshouse:test"],
                env={**os.environ, "PATH": f"{work}:{os.environ['PATH']}", "RUNNER_TEMP": directory},
                capture_output=True,
                text=True,
            )

    def test_rejects_missing_or_changed_bundle_license_before_starting_services(self):
        expected = (ROOT / "LICENSE").read_bytes()
        for supplied in (None, b"not the root license"):
            with self.subTest(supplied=supplied):
                result = self.run_until_compose_pull(supplied, expected)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Compose bundle LICENSE missing or differs", result.stderr)
                self.assertNotIn("reached compose pull", result.stderr)

    def test_rejects_missing_or_changed_loaded_image_license_before_starting_services(self):
        expected = (ROOT / "LICENSE").read_bytes()
        for supplied in (None, b"not the root license"):
            with self.subTest(supplied=supplied):
                result = self.run_until_compose_pull(expected, supplied)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Image /app/LICENSE missing or differs", result.stderr)
                self.assertNotIn("reached compose pull", result.stderr)

    def test_accepts_exact_license_bytes_in_both_artifacts(self):
        expected = (ROOT / "LICENSE").read_bytes()
        result = self.run_until_compose_pull(expected, expected)
        self.assertEqual(result.returncode, 77, result.stderr)
        self.assertIn("reached compose pull", result.stderr)


if __name__ == "__main__":
    unittest.main()
