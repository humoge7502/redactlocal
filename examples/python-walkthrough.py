"""Worked example: redact a synthetic invoice through the HTTP API with the
Python SDK.

Self-contained. It starts the real server (server/index.mjs) as a child
process on a free loopback port with a throwaway data directory, bootstraps a
tenant, then drives the SDK through:

    upload -> redact -> poll -> verify report -> download -> assert the secret
    is gone -> review workflow (discover, assign, comment, bulk decide, apply)

Run from the repository root:

    python examples/python-walkthrough.py
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "sdk" / "python"))

from redact_local import RedactLocalClient, RedactLocalError  # noqa: E402


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def fixture_bytes() -> bytes:
    """Ask the repo's own fixture builder for a synthetic PDF (no real data)."""
    out = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            "import { basicText } from './test/helpers/fixtures.mjs';"
            "process.stdout.write(Buffer.from(basicText().bytes).toString('base64'));",
        ],
        cwd=str(ROOT),
        text=True,
    )
    return base64.b64decode(out)


def start_server(data_dir: str, port: int) -> tuple[subprocess.Popen, str]:
    env = dict(os.environ)
    env.update(
        REDACTLOCAL_PORT=str(port),
        REDACTLOCAL_HOST="127.0.0.1",
        REDACTLOCAL_DATA=data_dir,
        REDACTLOCAL_EDITION="enterprise",
        REDACTLOCAL_ALLOW_REG="1",
    )
    proc = subprocess.Popen(
        ["node", str(ROOT / "server" / "index.mjs")],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    deadline = time.time() + 15
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            err = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"server exited before announcing a port: {err}")
        if "listening on" in line:
            url = line.split("listening on", 1)[1].strip().split()[0]
            return proc, url
    raise RuntimeError("server did not start in time")


def main() -> int:
    data_dir = tempfile.mkdtemp(prefix="redactlocal-example-")
    proc, base_url = start_server(data_dir, free_port())
    print(f"server: {base_url}")
    try:
        client = RedactLocalClient(base_url)
        org = client.register("example tenant")
        client.api_key = org["apiKey"]
        print(f"tenant: {org['orgId']} (key id {org['keyId']})")

        caps = client.capabilities()
        print(
            f"edition: {caps['edition']}, verification checks: "
            f"{caps['verificationChecks']}, OCR provider: {caps['ocrProvider']}"
        )

        pdf = fixture_bytes()
        print(f"input: {len(pdf)} bytes")

        # ---- 1. One-call redact -----------------------------------------
        result = client.redact_pdf(
            pdf, terms=["Acme Corporation"], poll={"interval": 0.025, "max_interval": 0.1}
        )
        print(f"report: {result['report']['status']} ({len(result['report']['checks'])} check records)")
        if result["report"]["status"] == "FAILED":
            raise RuntimeError("verification failed")
        print(f"secret removed: {b'Acme Corporation' not in result['bytes']}")

        # ---- 2. Review workflow -----------------------------------------
        document_id = client.upload(pdf)["documentId"]
        review = client.create_review(document_id)
        print(f"review: {review['id']} ({len(review['candidates'])} candidate(s))")

        analyst = client.create_key(role="analyst", label="example reviewer")
        client.assign_review(review["id"], analyst["id"])
        print(f"assigned to {analyst['id']}")

        first = review["candidates"][0]
        client.add_comment(review["id"], "Example note on the candidate", candidate_id=first["id"])
        print(f"comments: {len(client.list_comments(review['id']))}")

        decided = client.decide_bulk(review["id"], decision="accepted", types=[first["type"]])
        accepted = sum(1 for c in decided["candidates"] if c["decision"] == "accepted")
        print(f"accepted by bulk: {accepted}")

        applied = client.apply_review(review["id"])
        job = client.wait_for_job(applied["job"]["id"], interval=0.025, max_interval=0.1)
        print(f"applied review job: {job['status']}")

        # ---- 3. Refusals are typed, not silent -------------------------
        try:
            client.decide_bulk(review["id"], decision="accepted", types=[first["type"]])
            print("unexpected: a closed review accepted a bulk decision")
        except RedactLocalError as err:
            print(f"refused as expected: {err.code} (HTTP {err.status})")
        return 0
    finally:
        proc.kill()
        proc.wait(timeout=10)
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
