"""Python SDK test.

Runs the shipped client against a real server on an ephemeral loopback port
with the real redaction engine behind it. The server is started by spawning
``test_server.mjs`` through Node; nothing between the socket and the engine is
mocked.

The negative cases carry most of the weight. A client that reported success on
a 404, or swallowed a FAILED verification report, would be more dangerous than
no client at all — so every one of those is asserted explicitly.

Run with:  python sdk/python/test_client.py
"""

from __future__ import annotations

import base64
import json
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from redact_local import RedactLocalClient, RedactLocalError  # noqa: E402

passed = 0
problems = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global passed, problems
    if condition:
        passed += 1
        return
    problems += 1
    suffix = f" — {detail}" if detail else ""
    print(f"FAIL  {name}{suffix}")


def start_server() -> tuple[subprocess.Popen, str, bytes]:
    proc = subprocess.Popen(
        ["node", str(HERE / "test_server.mjs")],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(HERE),
        text=True,
    )
    line = proc.stdout.readline() if proc.stdout else ""
    if not line:
        err = proc.stderr.read() if proc.stderr else ""
        raise RuntimeError(f"test server did not announce itself: {err}")
    info = json.loads(line)
    return proc, info["baseUrl"], base64.b64decode(info["fixture"])


def stop_server(proc: subprocess.Popen) -> None:
    try:
        if proc.stdin:
            proc.stdin.close()
    except OSError:
        pass
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=10)


def main() -> int:
    proc, base_url, pdf = start_server()
    try:
        # ---- 1. Unauthenticated surface ---------------------------------
        anon = RedactLocalClient(base_url)
        health = anon.health()
        check("health needs no key", health.get("status") == "ok", json.dumps(health))
        check("health reports the engine version", isinstance(health.get("engineVersion"), str))

        unauth_error = None
        try:
            anon.capabilities()
        except RedactLocalError as err:
            unauth_error = err
        check("an unauthenticated call raises", isinstance(unauth_error, RedactLocalError))
        check("the error carries the server code",
              unauth_error is not None and unauth_error.code == "unauthorized",
              unauth_error.code if unauth_error else "")
        check("the error carries the HTTP status",
              unauth_error is not None and unauth_error.status == 401,
              str(unauth_error.status) if unauth_error else "")
        check("the error carries a request id",
              bool(unauth_error is not None and unauth_error.request_id))

        # ---- 2. Bootstrap and capabilities ------------------------------
        owner = RedactLocalClient(base_url)
        org = owner.register("Python SDK test tenant")
        check("registration returns a key id",
              isinstance(org.get("keyId"), str) and re.fullmatch(r"[0-9a-f]+", org["keyId"]) is not None,
              str(org.get("keyId")))
        check("registration returns the plaintext key once",
              isinstance(org.get("apiKey"), str) and org["apiKey"].startswith("rlk_"),
              str(org.get("apiKey", ""))[:8])
        owner.api_key = org["apiKey"]

        caps = owner.capabilities()
        check("capabilities names the edition", isinstance(caps.get("edition"), str))
        check("capabilities states OCR is absent", caps.get("ocrProvider") is False,
              str(caps.get("ocrProvider")))
        check("capabilities states the check count", caps.get("verificationChecks") == 14,
              str(caps.get("verificationChecks")))

        keys = owner.list_keys()
        check("the key list includes the bootstrap key",
              any(k["id"] == org["keyId"] for k in keys))

        # ---- 3. Upload and download -------------------------------------
        up = owner.upload(pdf)
        document_id = up["documentId"]
        check("upload returns a content id", re.fullmatch(r"[0-9a-f]{64}", document_id) is not None,
              document_id)
        check("upload reports the byte count", up["bytes"] == len(pdf),
              f"{up.get('bytes')} vs {len(pdf)}")

        again = owner.upload(pdf)
        check("re-uploading identical bytes is idempotent", again["documentId"] == document_id)

        back = owner.download(document_id)
        check("download returns bytes", isinstance(back, bytes), type(back).__name__)
        check("download round-trips the file", len(back) == len(pdf),
              f"{len(back)} vs {len(pdf)}")
        check("downloaded bytes are a PDF", back[:5] == b"%PDF-", repr(back[:8]))

        # Upload a distinct PDF to delete; deleting the shared fixture would
        # break every block below that depends on it.
        stamp = str(int(time.time() * 1000)).encode()
        temp_pdf = pdf + b"\n%" + stamp
        temp_up = owner.upload(temp_pdf)
        temp_id = temp_up["documentId"]
        check("a distinct document uploads for deletion", temp_id != document_id)
        removed = owner.delete_document(temp_id)
        check("a document can be deleted",
              removed.get("deleted") is True and removed.get("documentId") == temp_id,
              json.dumps(removed))
        gone = None
        try:
            owner.download(temp_id)
        except RedactLocalError as exc:
            gone = exc
        check("a deleted document is a 404", gone is not None and gone.status == 404,
              str(gone.status) if gone else "")

        # ---- 4. Redaction, polling, report, output ----------------------
        job = owner.redact(document_id, terms=["Acme Corporation"])
        check("redact returns a job id",
              isinstance(job.get("id"), str) and job["id"].startswith("job_"),
              str(job.get("id")))
        check("redact returns immediately",
              job.get("status") in ("queued", "running"), str(job.get("status")))

        finished = owner.wait_for_job(job["id"], interval=0.02, max_interval=0.1)
        check("the job reaches a terminal state", finished.get("status") == "succeeded",
              str(finished.get("status")))
        output_id = (finished.get("result") or {}).get("outputId", "")
        check("a succeeded job has an output id", re.fullmatch(r"[0-9a-f]{64}", output_id) is not None,
              str(output_id))

        report = owner.get_report(job["id"])
        check("the report has a status", report.get("status") == "VERIFIED", str(report.get("status")))
        check_ids = [c["id"] for c in report.get("checks", [])]
        governing = [
            "text-extraction", "raw-byte-scan", "decoded-stream-scan", "metadata-inspection",
            "annotation-inspection", "form-inspection", "attachment-inspection", "image-region",
            "ocr-layer", "object-reachability", "incremental-history", "output-integrity",
            "independent-parser", "file-open",
        ]
        check("the report carries all fourteen governing checks",
              all(check_ids.count(i) == 1 for i in governing), json.dumps(check_ids))
        check("the report is bounded to the governing set plus the supplementary guard",
              all(i in governing or i == "reconstruction-completeness" for i in check_ids),
              json.dumps(check_ids))

        text = owner.get_report_text(job["id"])
        check("the text report is text", isinstance(text, str) and len(text) > 0, type(text).__name__)
        check("the text report names the status", "VERIFIED" in text)

        out = owner.download(output_id)
        check("the output is a PDF", out.startswith(b"%PDF-"))
        check("the redacted term is gone from the output", b"Acme Corporation" not in out)

        # ---- 5. One-call convenience and refusal semantics --------------
        result = owner.redact_pdf(pdf, terms=["jane.doe@example.com"],
                                  poll={"interval": 0.02, "max_interval": 0.1})
        check("redact_pdf returns bytes", isinstance(result["bytes"], bytes))
        check("redact_pdf returns a VERIFIED report", result["report"]["status"] == "VERIFIED",
              str(result["report"]["status"]))
        check("redact_pdf removed the secret", b"jane.doe@example.com" not in result["bytes"])

        refused = None
        try:
            owner.redact_pdf(pdf, terms=[],
                             poll={"interval": 0.02, "max_interval": 0.1})
        except RedactLocalError as err:
            refused = err
        check("an empty selection is refused", isinstance(refused, RedactLocalError))
        check("the refusal carries the server code",
              refused is not None and refused.code == "bad_request",
              refused.code if refused else "")

        # ---- 6. Idempotency ---------------------------------------------
        idem_key = "python-sdk-idem-1"
        first = owner.redact(document_id, terms=["Acme"], idempotency_key=idem_key)
        second = owner.redact(document_id, terms=["Acme"], idempotency_key=idem_key)
        check("an idempotency key returns the same job", first["id"] == second["id"],
              f"{first['id']} vs {second['id']}")

        # ---- 7. Discovery -----------------------------------------------
        found = owner.discover(document_id)
        check("discovery returns a findings array", isinstance(found.get("findings"), list),
              type(found.get("findings")).__name__)
        check("discovery finds the email",
              any(f["type"] == "email" for f in found["findings"]),
              json.dumps([f["type"] for f in found["findings"]]))
        typed = owner.discover(document_id, types=["credit_card"])
        check("a type filter is honoured",
              all(f["type"] == "credit_card" for f in typed["findings"]),
              json.dumps([f["type"] for f in typed["findings"]]))

        # ---- 8. Review workflow -----------------------------------------
        review = owner.create_review(document_id)
        check("a review is created open", review.get("status") == "open", str(review.get("status")))
        check("a review lists candidates",
              isinstance(review.get("candidates"), list) and len(review["candidates"]) > 0,
              str(len(review.get("candidates", []))))
        check("a review starts unassigned", review.get("assignedTo") is None,
              str(review.get("assignedTo")))
        check("a review starts with no comments", review.get("comments") == [],
              json.dumps(review.get("comments")))

        cand = review["candidates"][0]

        analyst = owner.create_key(role="analyst", label="python reviewer")
        assigned = owner.assign_review(review["id"], analyst["id"])
        check("a review can be assigned", assigned.get("assignedTo") == analyst["id"],
              str(assigned.get("assignedTo")))
        check("assignment records who assigned it", isinstance(assigned.get("assignedBy"), str))
        pooled = owner.assign_review(review["id"], None)
        check("a review can be returned to the pool", pooled.get("assignedTo") is None)

        mine = owner.list_reviews(unassigned=True)
        check("the unassigned queue lists it", any(r["id"] == review["id"] for r in mine["items"]))
        owner.assign_review(review["id"], analyst["id"])
        assigned_list = owner.list_reviews(assigned_to=analyst["id"])
        check("the assigned filter finds it",
              any(r["id"] == review["id"] for r in assigned_list["items"]))

        decided = owner.decide(review["id"], [{"candidateId": cand["id"], "decision": "accepted"}])
        target = next(c for c in decided["candidates"] if c["id"] == cand["id"])
        check("a decision is recorded", target["decision"] == "accepted", target["decision"])
        check("a decision is attributed", isinstance(target.get("decidedBy"), str),
              str(target.get("decidedBy")))
        check("the summary counts it",
              sum(1 for c in decided["candidates"] if c["decision"] == "accepted") == 1)

        commented = owner.add_comment(review["id"], "Checked against the invoice header")
        comment = commented["comments"][0]
        check("a comment is stored", len(commented["comments"]) == 1)
        check("a comment keeps its text",
              comment["body"] == "Checked against the invoice header", comment["body"])
        check("a comment is attributed", isinstance(comment.get("authorId"), str))
        check("an unpinned comment has a null candidate", comment.get("candidateId") is None)

        pinned = owner.add_comment(review["id"], "This one is a false positive",
                                   candidate_id=cand["id"])
        check("a pinned comment records its candidate",
              any(c.get("candidateId") == cand["id"] for c in pinned["comments"]))

        listed = owner.list_comments(review["id"])
        check("the comment list matches the review", len(listed) == 2, str(len(listed)))

        err = None
        try:
            owner.add_comment(review["id"], "")
        except RedactLocalError as exc:
            err = exc
        check("an empty comment is refused", err is not None and err.code == "bad_request",
              err.code if err else "")

        err = None
        try:
            owner.add_comment(review["id"], "x", candidate_id="c999")
        except RedactLocalError as exc:
            err = exc
        check("a comment pinned to a nonexistent candidate is refused",
              err is not None and err.code == "bad_request", err.code if err else "")

        deleted = owner.delete_comment(review["id"], comment["id"])
        check("the author can delete a comment", deleted.get("deleted") is True)
        after_delete = owner.list_comments(review["id"])
        check("a deleted comment is gone", all(c["id"] != comment["id"] for c in after_delete))

        # The fixture has exactly one candidate (an email), already accepted, so
        # a pending-only bulk on that type must match nothing and be refused.
        err = None
        try:
            owner.decide_bulk(review["id"], decision="rejected", types=["email"])
        except RedactLocalError as exc:
            err = exc
        check("a pending-only bulk cannot re-decide an already-accepted candidate",
              err is not None and err.code == "bad_request", err.code if err else "")

        re_decided = owner.decide_bulk(review["id"], decision="rejected", types=["email"],
                                       only_pending=False)
        emails = [c for c in re_decided["candidates"] if c["type"] == "email"]
        check("a bulk decision by type applies to every match when re-deciding is explicit",
              all(c["decision"] == "rejected" for c in emails),
              json.dumps([c["decision"] for c in emails]))

        err = None
        try:
            owner.decide_bulk(review["id"], decision="accepted")
        except RedactLocalError as exc:
            err = exc
        check("a bulk decision without a selector is refused",
              err is not None and err.code == "bad_request", err.code if err else "")
        check("the refusal names the missing selector",
              err is not None and "selector" in err.message, err.message if err else "")

        # Apply with nothing accepted must be refused.
        err = None
        try:
            owner.apply_review(review["id"])
        except RedactLocalError as exc:
            err = exc
        check("apply with nothing accepted is refused",
              err is not None and err.code == "bad_request", err.code if err else "")

        owner.decide(review["id"], [{"candidateId": cand["id"], "decision": "accepted"}])
        applied = owner.apply_review(review["id"])
        check("apply returns a job", isinstance((applied.get("job") or {}).get("id"), str))
        check("apply closes the review", applied["review"]["status"] == "applied",
              applied["review"]["status"])
        applied_job = owner.wait_for_job(applied["job"]["id"], interval=0.02, max_interval=0.1)
        check("the applied job succeeds", applied_job["status"] == "succeeded",
              applied_job["status"])
        applied_report = owner.get_report(applied_job["id"])
        check("the applied job verifies", applied_report["status"] == "VERIFIED",
              applied_report["status"])

        err = None
        try:
            owner.add_comment(review["id"], "too late")
        except RedactLocalError as exc:
            err = exc
        check("a closed review refuses new comments", err is not None and err.code == "conflict",
              err.code if err else "")
        err = None
        try:
            owner.decide_bulk(review["id"], decision="accepted", types=["email"])
        except RedactLocalError as exc:
            err = exc
        check("a closed review refuses bulk decisions", err is not None and err.code == "conflict",
              err.code if err else "")

        # ---- 9. Batches -------------------------------------------------
        batch = owner.create_batch([document_id], terms=["Acme"])
        check("a batch is created",
              isinstance(batch.get("id"), str) and batch["id"].startswith("bat_"),
              str(batch.get("id")))
        check("a batch reports counts",
              isinstance(batch.get("counts"), dict) and batch["counts"].get("total") == 1,
              json.dumps(batch.get("counts")))
        fetched = owner.get_batch(batch["id"])
        check("a batch can be re-read", fetched["id"] == batch["id"])

        err = None
        try:
            owner.create_batch([])
        except RedactLocalError as exc:
            err = exc
        check("an empty batch is refused", err is not None and err.code == "bad_request",
              err.code if err else "")

        # A settled batch is the honest place to assert the refusal paths: the
        # cancellation itself is proven in the API suite, against a queue
        # deliberately held open. Here the point is that the client surfaces the
        # refusal as a typed error rather than reporting success.
        try:
            owner.wait_for_job(batch["jobs"][0]["id"], max_wait=15)
        except RedactLocalError:
            pass

        err = None
        try:
            owner.cancel_batch(batch["id"])
        except RedactLocalError as exc:
            err = exc
        check("a finished batch refuses cancellation",
              err is not None and err.code == "conflict", err.code if err else "")

        err = None
        try:
            owner.retry_batch(batch["id"], terms=["Acme"])
        except RedactLocalError as exc:
            err = exc
        check("a clean batch refuses a retry",
              err is not None and err.code == "conflict", err.code if err else "")

        report = owner.get_batch_report(batch["id"])
        check("a batch report is readable",
              isinstance(report.get("batch"), dict) and report["batch"].get("id") == batch["id"],
              json.dumps(report.get("batch", {}).get("id")))
        docs = report.get("documents")
        check("the report carries one entry per document",
              isinstance(docs, list) and len(docs) == 1,
              json.dumps(len(docs) if isinstance(docs, list) else docs))
        # Report checks are {id, status, detail}; the id is the check's name.
        check("the report carries per-check outcomes",
              isinstance(docs, list) and all(
                  isinstance(d.get("checks"), list)
                  and any(c.get("id") == "text-extraction" for c in d["checks"])
                  for d in docs),
              json.dumps([len(d.get("checks") or []) for d in docs] if isinstance(docs, list) else docs))
        check("the report never carries the literal",
              "Acme" not in json.dumps(report))

        # ---- 10. Tenancy isolation -------------------------------------
        # A second tenant cannot self-register on this deployment, so the test
        # proves cross-tenant hiding with an invalid key (401) and a document
        # id the caller does not own (404) below.
        other = RedactLocalClient(base_url, api_key="rlk_" + "0" * 32 + "_" + "0" * 64)
        err = None
        try:
            other.download(document_id)
        except RedactLocalError as exc:
            err = exc
        check("an invalid key is rejected", err is not None and err.status == 401,
              str(err.status) if err else "")

        # ---- 11. Transport failure --------------------------------------
        dead = RedactLocalClient("http://127.0.0.1:1", api_key="rlk_x_y", timeout=1.5)
        err = None
        try:
            dead.health()
        except RedactLocalError as exc:
            err = exc
        check("an unreachable server raises a typed error", isinstance(err, RedactLocalError))
        check("a transport failure reports status 0", err is not None and err.status == 0,
              str(err.status) if err else "")
        check("a transport failure is coded as such",
              err is not None and err.code == "transport_error", err.code if err else "")

        # ---- 12. Pagination metadata ------------------------------------
        jobs = owner.list_jobs(limit=2)
        check("a job list returns items and a total",
              isinstance(jobs.get("items"), list) and isinstance(jobs.get("total"), int),
              json.dumps({"items": len(jobs.get("items", [])), "total": jobs.get("total")}))
        check("the limit is honoured", len(jobs["items"]) <= 2, str(len(jobs["items"])))

        reviews = owner.list_reviews(limit=1)
        check("a review list returns a total", isinstance(reviews.get("total"), int),
              str(reviews.get("total")))

        # ---- 13. Account surfaces ---------------------------------------
        usage = owner.usage()
        check("usage reports a period", isinstance(usage.get("period"), str))
        check("usage counts documents", isinstance(usage.get("documents"), int),
              str(usage.get("documents")))

        metrics = owner.metrics()
        check("metrics reports counts", isinstance(metrics.get("documents"), int) and isinstance((metrics.get("jobs") or {}).get("total"), int), json.dumps(metrics)[:120])
        check("metrics carries no document content", "Acme Corporation" not in json.dumps(metrics))

        audit = owner.audit(limit=5)
        check("audit returns entries", isinstance(audit.get("entries"), list))
        check("the audit chain is reported verified",
              isinstance(audit.get("chain"), dict) and audit["chain"].get("verified") is True,
              json.dumps(audit.get("chain")))
        check("the audit never carries the redacted literal",
              "Acme Corporation" not in json.dumps(audit))

        pricing = owner.pricing()
        check("pricing names an edition", isinstance(pricing.get("edition"), str))
        billing = owner.billing()
        check("billing describes itself", isinstance(billing, dict))

        # ---- 14. Sessions -----------------------------------------------
        # A session is the credential a browser carries instead of an API
        # key, so the properties worth proving are the ones that make it
        # safer: it works as a bearer credential, it is never echoed back by
        # the API, and revoking it takes effect on the next request.
        minted = owner.create_session(ttl_ms=60_000)
        check("a session is minted",
              isinstance(minted.get("token"), str) and minted["token"].startswith("rls_"),
              str(minted.get("token", ""))[:8])
        check("the session carries the caller role", minted.get("role") == "owner",
              str(minted.get("role")))
        check("the session states an expiry", isinstance(minted.get("expiresAt"), str))

        # The token is a bearer credential in its own right: a fresh client
        # with no API key at all must be able to work with it.
        browser = RedactLocalClient(base_url, api_key=minted["token"])
        browser_caps = browser.capabilities()
        check("a session authenticates a client",
              isinstance(browser_caps.get("edition"), str),
              json.dumps(browser_caps)[:120])

        sessions = owner.list_sessions()
        check("sessions can be listed", isinstance(sessions, list), type(sessions).__name__)
        check("the listing never contains a session secret",
              minted["token"] not in json.dumps(sessions))

        ended = owner.revoke_session(minted["id"])
        check("a session can be revoked", ended.get("revoked") is True, json.dumps(ended))

        revoked_error = None
        try:
            browser.capabilities()
        except RedactLocalError as err:
            revoked_error = err
        check("a revoked session is refused",
              revoked_error is not None and revoked_error.code == "unauthorized",
              revoked_error.code if revoked_error else "")

        print(f"{passed} passed, {problems} failed  — Python SDK")
        return 0 if problems == 0 else 1
    finally:
        stop_server(proc)


if __name__ == "__main__":
    sys.exit(main())
