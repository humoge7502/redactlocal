"""RedactLocal Python SDK.

Zero dependencies on purpose. The engine this talks to is local-first, and its
promise is that a confidential document never leaves the machine you control;
a client that dragged in a transitive tree of PyPI packages would undercut that
promise at the boundary. Everything here is built on the standard library's
``urllib``.

The client mirrors the JavaScript SDK method-for-method and keeps the shape of
the underlying API rather than hiding it: upload is two steps, redaction is
asynchronous, and a refused job is a real outcome the caller must see.

Usage::

    from redact_local import RedactLocalClient, RedactLocalError

    client = RedactLocalClient("http://127.0.0.1:8787", api_key=key)
    with open("invoice.pdf", "rb") as fh:
        result = client.redact_pdf(fh.read(), terms=["Acme Corporation"])
    assert result["report"]["status"] == "VERIFIED"
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterable, Optional


TERMINAL_STATUSES = frozenset({"succeeded", "failed", "refused"})


class RedactLocalError(Exception):
    """Raised for any non-2xx response, a transport failure, or a timeout.

    ``message`` is safe to log: the server never puts document content in an
    error, and this client does not either.
    """

    def __init__(
        self,
        message: str,
        *,
        code: str = "transport_error",
        status: int = 0,
        request_id: Optional[str] = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.request_id = request_id
        self.details = details

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.message


class RedactLocalClient:
    """Client for the RedactLocal HTTP API.

    :param base_url: e.g. ``http://127.0.0.1:8787``
    :param api_key: bearer key; required for everything except ``/healthz``
    :param timeout: per-request socket timeout in seconds (default 60)
    """

    def __init__(
        self,
        base_url: str,
        api_key: Optional[str] = None,
        *,
        timeout: float = 60.0,
    ) -> None:
        if not base_url:
            raise ValueError("base_url is required")
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    # ---- transport -------------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        raw: bool = False,
        headers: Optional[Dict[str, str]] = None,
        query: Optional[Dict[str, Any]] = None,
        envelope: bool = True,
    ) -> Any:
        """One request, unwrapping the ``{success, data, meta}`` envelope.

        ``raw=True`` skips the envelope: PDF download and the text-format report
        return their body untouched.

        ``envelope=False`` is for the one route that answers with a bare
        payload. ``/healthz`` predates the envelope and monitoring tools poll it
        expecting ``{status, engineVersion, policyVersion}`` at the top level, so
        the exception is named and used exactly once rather than the check being
        relaxed for every call.
        """
        url = self.base_url + path
        if query:
            filtered = {k: v for k, v in query.items() if v is not None}
            if filtered:
                url += "?" + urllib.parse.urlencode(filtered)

        hdrs: Dict[str, str] = dict(headers or {})
        if self.api_key:
            hdrs["Authorization"] = f"Bearer {self.api_key}"

        data: Optional[bytes] = None
        if body is not None:
            if isinstance(body, (bytes, bytearray, memoryview)):
                data = bytes(body)
                hdrs.setdefault("Content-Type", "application/pdf")
            elif isinstance(body, str):
                data = body.encode("utf-8")
            else:
                data = json.dumps(body).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")

        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)

        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                status = resp.status
                resp_headers = resp.headers
                payload_bytes = resp.read()
        except urllib.error.HTTPError as err:
            status = err.code
            resp_headers = err.headers
            payload_bytes = err.read()
        except urllib.error.URLError as err:
            reason = getattr(err, "reason", err)
            raise RedactLocalError(
                f"Could not reach the server: {reason}",
                code="transport_error",
                status=0,
            ) from err
        except TimeoutError as err:
            raise RedactLocalError(
                f"Request timed out after {self.timeout}s",
                code="transport_error",
                status=0,
            ) from err

        request_id_header = resp_headers.get("x-request-id") if resp_headers else None
        content_type = (resp_headers.get("content-type") if resp_headers else "") or ""

        if 200 <= status < 300 and raw:
            if content_type.lower().startswith("text/"):
                return payload_bytes.decode("utf-8")
            return payload_bytes

        parsed: Any = None
        if "application/json" in content_type:
            try:
                parsed = json.loads(payload_bytes.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                parsed = None
        else:
            try:
                parsed = payload_bytes.decode("utf-8")
            except UnicodeDecodeError:
                parsed = None

        if not (200 <= status < 300):
            error = parsed.get("error") if isinstance(parsed, dict) else None
            message = (
                error.get("message")
                if isinstance(error, dict) and error.get("message")
                else f"Request failed with status {status}"
            )
            raise RedactLocalError(
                message,
                code=(error.get("code") if isinstance(error, dict) else None) or "http_error",
                status=status,
                request_id=(parsed.get("requestId") if isinstance(parsed, dict) else None)
                or request_id_header,
                details=(error.get("details") if isinstance(error, dict) else None),
            )

        if raw:
            return parsed
        if not envelope:
            return parsed
        if not isinstance(parsed, dict) or parsed.get("success") is not True:
            raise RedactLocalError(
                "The server returned a response that is not a success envelope",
                code="bad_response",
                status=status,
                request_id=request_id_header,
            )
        return parsed

    def _data(self, method: str, path: str, **kwargs: Any) -> Any:
        return self._request(method, path, **kwargs)["data"]

    # ---- health and capabilities ----------------------------------------

    def health(self) -> Dict[str, Any]:
        """Liveness and version check. Unauthenticated; the only bare route."""
        return self._request("GET", "/healthz", envelope=False)

    def capabilities(self) -> Dict[str, Any]:
        return self._data("GET", "/v1/capabilities")

    # ---- bootstrap and keys ----------------------------------------------

    def register(self, name: str) -> Dict[str, Any]:
        """Self-service tenant creation; only works when enabled."""
        return self._data("POST", "/v1/orgs", body={"name": name})

    def list_keys(self) -> Any:
        return self._data("GET", "/v1/keys")

    def create_key(self, role: str = "analyst", label: str = "") -> Dict[str, Any]:
        return self._data("POST", "/v1/keys", body={"role": role, "label": label})

    def revoke_key(self, key_id: str) -> Dict[str, Any]:
        return self._data("DELETE", "/v1/keys/" + urllib.parse.quote(key_id, safe=""))

    # ---- sessions ----------------------------------------------------------

    def create_session(
        self, role: Optional[str] = None, ttl_ms: Optional[int] = None
    ) -> Dict[str, Any]:
        """Mint a short-lived session token.

        The returned ``token`` is a bearer credential with its own ``rls_``
        prefix and is interchangeable with an API key in ``Authorization``.
        It is returned once, so store it only for as long as the session
        lives. A requested role may never exceed the minting key's role.
        """
        body: Dict[str, Any] = {}
        if role is not None:
            body["role"] = role
        if ttl_ms is not None:
            body["ttlMs"] = ttl_ms
        return self._data("POST", "/v1/sessions", body=body)

    def list_sessions(self) -> Any:
        """List the organisation's sessions. Never returns a secret."""
        return self._data("GET", "/v1/sessions")

    def revoke_session(self, session_id: str) -> Dict[str, Any]:
        """End a session. A caller may always end its own."""
        return self._data(
            "DELETE", "/v1/sessions/" + urllib.parse.quote(session_id, safe="")
        )

    # ---- documents ---------------------------------------------------------

    def upload(self, content: bytes) -> Dict[str, Any]:
        """Upload a PDF. Returns ``{documentId, bytes}``; the id is its SHA-256."""
        return self._data("POST", "/v1/documents", body=content)

    def download(self, document_id: str) -> bytes:
        """Download a stored PDF by content id. Returns raw bytes."""
        return self._request(
            "GET",
            "/v1/documents/" + urllib.parse.quote(document_id, safe=""),
            raw=True,
        )

    def delete_document(self, document_id: str) -> Dict[str, Any]:
        """Delete a document by content id. 409 while an active job or open review references it."""
        return self._data(
            "DELETE", "/v1/documents/" + urllib.parse.quote(document_id, safe="")
        )

    # ---- redaction ---------------------------------------------------------

    def redact(
        self,
        document_id: str,
        *,
        terms: Optional[Iterable[str]] = None,
        patterns: Optional[Iterable[str]] = None,
        rects: Optional[Iterable[Dict[str, Any]]] = None,
        case_sensitive: Optional[bool] = None,
        pdfjs: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Enqueue a redaction. Returns the queued job; poll with ``wait_for_job``."""
        payload: Dict[str, Any] = {"documentId": document_id}
        if terms is not None:
            payload["terms"] = list(terms)
        if patterns is not None:
            payload["patterns"] = list(patterns)
        if rects is not None:
            payload["rects"] = list(rects)
        if case_sensitive is not None:
            payload["caseSensitive"] = case_sensitive
        if pdfjs is not None:
            payload["pdfjs"] = pdfjs
        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        return self._data("POST", "/v1/redactions", body=payload, headers=headers)

    def get_job(self, job_id: str) -> Dict[str, Any]:
        return self._data("GET", "/v1/jobs/" + urllib.parse.quote(job_id, safe=""))

    def list_jobs(
        self, *, limit: Optional[int] = None, status: Optional[str] = None
    ) -> Dict[str, Any]:
        payload = self._request("GET", "/v1/jobs", query={"limit": limit, "status": status})
        return {
            "items": payload["data"],
            "total": (payload.get("meta") or {}).get("total", len(payload["data"])),
        }

    def wait_for_job(
        self,
        job_id: str,
        *,
        interval: float = 0.25,
        max_interval: float = 5.0,
        max_wait: float = 300.0,
    ) -> Dict[str, Any]:
        """Poll until terminal. Resolves on succeeded, failed and refused alike."""
        deadline = time.monotonic() + max_wait
        delay = interval
        while True:
            job = self.get_job(job_id)
            if job["status"] in TERMINAL_STATUSES:
                return job
            if time.monotonic() + delay > deadline:
                raise RedactLocalError(
                    f"Job {job_id} did not finish within {max_wait}s",
                    code="timeout",
                    status=0,
                    details={"jobId": job_id, "lastStatus": job["status"]},
                )
            time.sleep(delay)
            delay = min(delay * 1.5, max_interval)

    def get_report(self, job_id: str) -> Dict[str, Any]:
        return self._data(
            "GET", f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}/report"
        )

    def get_report_text(self, job_id: str) -> str:
        return self._request(
            "GET",
            f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}/report",
            raw=True,
            query={"format": "text"},
        )

    def redact_pdf(
        self,
        content: bytes,
        *,
        terms: Optional[Iterable[str]] = None,
        patterns: Optional[Iterable[str]] = None,
        rects: Optional[Iterable[Dict[str, Any]]] = None,
        case_sensitive: Optional[bool] = None,
        pdfjs: Optional[bool] = None,
        poll: Optional[Dict[str, float]] = None,
    ) -> Dict[str, Any]:
        """Upload, redact, wait and download in one call.

        Refuses to hand back bytes for a job that did not succeed. A FAILED
        report means the engine could not prove the secrets are gone; returning
        the file anyway would defeat the product.
        """
        upload = self.upload(content)
        job = self.redact(
            upload["documentId"],
            terms=terms,
            patterns=patterns,
            rects=rects,
            case_sensitive=case_sensitive,
            pdfjs=pdfjs,
        )
        finished = self.wait_for_job(job["id"], **(poll or {}))
        if finished["status"] != "succeeded":
            err = finished.get("error") or {}
            msg = err.get("message") if isinstance(err, dict) and err.get("message") else "no output was produced"
            raise RedactLocalError(
                f"Redaction {finished['status']}: {msg}",
                code=finished["status"],
                status=0,
                details={"jobId": finished["id"]},
            )
        report = self.get_report(finished["id"])
        if report["status"] == "FAILED":
            raise RedactLocalError(
                "Verification failed; the output PDF must not be used",
                code="verification_failed",
                status=0,
                details={"jobId": finished["id"], "checks": report.get("checks")},
            )
        output = self.download(finished["result"]["outputId"])
        return {"job": finished, "report": report, "bytes": output}

    # ---- discovery ---------------------------------------------------------

    def discover(
        self, document_id: str, *, types: Optional[Iterable[str]] = None
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"documentId": document_id}
        if types is not None:
            payload["types"] = list(types)
        return self._data("POST", "/v1/discoveries", body=payload)

    # ---- review workflow ---------------------------------------------------

    def create_review(
        self, document_id: str, *, types: Optional[Iterable[str]] = None
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"documentId": document_id}
        if types is not None:
            payload["types"] = list(types)
        return self._data("POST", "/v1/reviews", body=payload)

    def list_reviews(
        self,
        *,
        limit: Optional[int] = None,
        status: Optional[str] = None,
        assigned_to: Optional[str] = None,
        unassigned: Optional[bool] = None,
        mine: Optional[bool] = None,
    ) -> Dict[str, Any]:
        payload = self._request(
            "GET",
            "/v1/reviews",
            query={
                "limit": limit,
                "status": status,
                "assignedTo": assigned_to,
                "unassigned": 1 if unassigned else None,
                "mine": 1 if mine else None,
            },
        )
        return {
            "items": payload["data"],
            "total": (payload.get("meta") or {}).get("total", len(payload["data"])),
        }

    def get_review(self, review_id: str) -> Dict[str, Any]:
        return self._data(
            "GET", "/v1/reviews/" + urllib.parse.quote(review_id, safe="")
        )

    def decide(self, review_id: str, decisions: Iterable[Dict[str, str]]) -> Dict[str, Any]:
        return self._data(
            "POST",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/decisions",
            body={"decisions": list(decisions)},
        )

    def decide_bulk(
        self,
        review_id: str,
        *,
        decision: str,
        types: Optional[Iterable[str]] = None,
        confidence: Optional[str] = None,
        candidate_ids: Optional[Iterable[str]] = None,
        only_pending: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Bulk decision. Requires an explicit selector — there is no implicit 'all'."""
        payload: Dict[str, Any] = {"decision": decision}
        if types is not None:
            payload["types"] = list(types)
        if confidence is not None:
            payload["confidence"] = confidence
        if candidate_ids is not None:
            payload["candidateIds"] = list(candidate_ids)
        if only_pending is not None:
            payload["onlyPending"] = only_pending
        return self._data(
            "POST",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/decisions/bulk",
            body=payload,
        )

    def assign_review(self, review_id: str, assigned_to: Optional[str]) -> Dict[str, Any]:
        """Assign to a key id, or pass None to return the review to the pool."""
        return self._data(
            "POST",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/assign",
            body={"assignedTo": assigned_to},
        )

    def add_comment(
        self, review_id: str, body: str, *, candidate_id: Optional[str] = None
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"body": body}
        if candidate_id is not None:
            payload["candidateId"] = candidate_id
        return self._data(
            "POST",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/comments",
            body=payload,
        )

    def list_comments(self, review_id: str) -> Any:
        return self._data(
            "GET",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/comments",
        )

    def delete_comment(self, review_id: str, comment_id: str) -> Dict[str, Any]:
        return self._data(
            "DELETE",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/comments/"
            f"{urllib.parse.quote(comment_id, safe='')}",
        )

    def apply_review(self, review_id: str) -> Dict[str, Any]:
        """Apply a review. Returns ``{review, job}``; await the job separately."""
        return self._data(
            "POST",
            f"/v1/reviews/{urllib.parse.quote(review_id, safe='')}/apply",
        )

    # ---- batches -----------------------------------------------------------

    def create_batch(
        self,
        document_ids: Iterable[str],
        *,
        terms: Optional[Iterable[str]] = None,
        patterns: Optional[Iterable[str]] = None,
        rects: Optional[Iterable[Dict[str, Any]]] = None,
        case_sensitive: Optional[bool] = None,
        pdfjs: Optional[bool] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"documentIds": list(document_ids)}
        if terms is not None:
            payload["terms"] = list(terms)
        if patterns is not None:
            payload["patterns"] = list(patterns)
        if rects is not None:
            payload["rects"] = list(rects)
        if case_sensitive is not None:
            payload["caseSensitive"] = case_sensitive
        if pdfjs is not None:
            payload["pdfjs"] = pdfjs
        return self._data("POST", "/v1/batches", body=payload)

    def get_batch(self, batch_id: str) -> Dict[str, Any]:
        return self._data("GET", "/v1/batches/" + urllib.parse.quote(batch_id, safe=""))

    def cancel_batch(self, batch_id: str) -> Dict[str, Any]:
        """Withdraw the batch's jobs that have not started.

        Partial by design: a running redaction cannot be stopped, so the
        response reports ``cancelled``, ``running`` and ``alreadySettled``
        counts rather than claiming the whole batch was withdrawn.
        """
        return self._data(
            "POST", "/v1/batches/" + urllib.parse.quote(batch_id, safe="") + "/cancel"
        )

    def retry_batch(
        self,
        batch_id: str,
        *,
        terms: Optional[Iterable[str]] = None,
        patterns: Optional[Iterable[str]] = None,
        rects: Optional[Iterable[Dict[str, Any]]] = None,
        case_sensitive: Optional[bool] = None,
        pdfjs: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Re-enqueue the batch's failed and cancelled jobs.

        The selection must be restated. A selection is the answer key for the
        document it unlocks and is never written to disk, so by the time a job
        has settled the original is gone; retrying with a guessed or empty
        selection would redact the wrong thing and report it clean. Omitting
        every selector is refused by the server rather than treated as "redo
        the last request".
        """
        payload: Dict[str, Any] = {}
        if terms is not None:
            payload["terms"] = list(terms)
        if patterns is not None:
            payload["patterns"] = list(patterns)
        if rects is not None:
            payload["rects"] = list(rects)
        if case_sensitive is not None:
            payload["caseSensitive"] = case_sensitive
        if pdfjs is not None:
            payload["pdfjs"] = pdfjs
        return self._data(
            "POST",
            "/v1/batches/" + urllib.parse.quote(batch_id, safe="") + "/retry",
            body=payload,
        )

    def get_batch_report(self, batch_id: str) -> Dict[str, Any]:
        """Fetch the per-batch manifest: statuses, verdicts and check outcomes.

        One entry per job. It carries ids, statuses, the named checks and
        content hashes, never a matched value or any document content.
        """
        return self._data(
            "GET", "/v1/batches/" + urllib.parse.quote(batch_id, safe="") + "/report"
        )

    # ---- account -----------------------------------------------------------

    def metrics(self) -> Dict[str, Any]:
        return self._data("GET", "/v1/metrics")

    def audit(
        self, *, limit: Optional[int] = None, offset: Optional[int] = None
    ) -> Dict[str, Any]:
        return self._data("GET", "/v1/audit", query={"limit": limit, "offset": offset})

    def usage(self) -> Dict[str, Any]:
        return self._data("GET", "/v1/usage")

    def pricing(self) -> Dict[str, Any]:
        return self._data("GET", "/v1/pricing")

    def billing(self) -> Dict[str, Any]:
        return self._data("GET", "/v1/billing")


__all__ = ["RedactLocalClient", "RedactLocalError"]
