"""
Sending, in a thread of its own. Nothing here ever makes the app wait or raises into it.

- The thread starts with the first error, so an app that forks before that (gunicorn, Celery) has none to lose. After
  a fork the child starts clean; what the parent had queued is the parent's to send.
- At most QUEUE_MAX events wait. Past that new ones are dropped and counted, and the app's log says so.
- What could not be sent is tried again for RETRY_FOR_S. The same body is sent again, so nothing is counted twice.
"""
import gzip
import json
import logging
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from typing import Any, Callable, List, Optional

from . import _scrub
from ._version import __version__

logger = logging.getLogger("webalert")

QUEUE_MAX = 100
BATCH_MAX = 50
BATCH_BYTES = 2 * 1024 * 1024       # before compression; Webalert takes 5 MB
EVENT_BYTES = 900 * 1024            # ... and 1 MB for one event
LINGER_S = 0.3                      # so errors that come together go together
TIMEOUT_S = 10
RETRY_FOR_S = 300
BACKOFF_S, BACKOFF_MAX_S = 1, 30
REFUSED_FOR_S = 3600
EXTRAS = ("extra", "breadcrumbs", "request", "tags")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key is never sent on to another address."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class Sender:
    def __init__(self, url: str, key: str, keep: frozenset, due: Callable[[bool], "tuple"],
                 waiting: Callable[[], bool]):
        self.url, self.key, self.keep = url, key, keep
        self.due = due                          # (held repeats to send now, seconds until the next are due)
        self.waiting = waiting                  # are there held repeats
        self.opener = urllib.request.build_opener(
            # From the environment only: asking macOS for its proxies after a fork crashes the process
            urllib.request.ProxyHandler(urllib.request.getproxies_environment()), _NoRedirect())
        self.last_answer = None  # type: Optional[int]
        self._clean()
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(after_in_child=self._clean)

    def _clean(self) -> None:
        self.lock = threading.Condition()
        self.queue = deque()  # type: deque
        self.thread = None  # type: Optional[threading.Thread]
        self.busy = False                       # a batch is out of the queue and not done
        self.hurry = 0                          # how many wait in flush()
        self.not_before = 0.0                   # monotonic
        self.told_to_wait = False               # ... because Webalert said so
        self.refused_until = 0.0
        self.dropped = 0
        self.said = {}  # type: dict
        self.closed = False

    # --- The app's side ---

    def put(self, event: dict) -> bool:
        with self.lock:
            if self.closed or time.monotonic() < self.refused_until:
                return False
            if len(self.queue) >= QUEUE_MAX:
                self.dropped += 1
                return False
            self.queue.append(event)
            self._start()
            self.lock.notify_all()
            return True

    def wake(self) -> None:
        with self.lock:
            self._start()
            self.lock.notify_all()

    def _start(self) -> None:
        if self.thread is not None and self.thread.is_alive():
            return
        if "gevent" in sys.modules:
            # gevent looks up names in a pool that needs this, and Python does not load it any more once it stops: the
            # errors of an app that fails and exits at once would be lost
            try:
                import concurrent.futures.thread  # noqa: F401
            except RuntimeError:
                pass
        thread = threading.Thread(target=self._run, name="webalert", daemon=True)
        try:
            thread.start()
            self.thread = thread
        except RuntimeError:
            # Python is shutting down or is out of threads: flush() sends what is queued itself
            self.thread = None

    def flush(self, timeout: float) -> bool:
        """Wait until everything is sent. False when it could not be in time."""
        until = time.monotonic() + timeout
        with self.lock:
            if not (self.queue or self.busy or self.waiting()):
                return True
            self.hurry += 1
            try:
                self._start()
                self.lock.notify_all()
                if self.thread is None:
                    return self._send_here(until)
                while self.queue or self.busy or self.waiting():
                    left = until - time.monotonic()
                    if left <= 0:
                        return False
                    self.lock.wait(min(left, 0.1))
                return True
            finally:
                self.hurry -= 1

    def _send_here(self, until: float) -> bool:
        self.queue.extend(self.due(True)[0])
        while self.queue:
            left = until - time.monotonic()
            if left <= 0:
                return False
            batch = [self.queue.popleft() for _ in range(min(len(self.queue), BATCH_MAX))]
            for body, _ in self._bodies(batch):
                self._post(body, left)
        return True

    def close(self) -> None:
        with self.lock:
            self.closed = True
            self.lock.notify_all()

    # --- The thread ---

    def _run(self) -> None:
        mine = self.lock
        while True:
            try:
                batch = self._next()
            except Exception:
                logger.debug("webalert: the queue failed", exc_info=True)
                time.sleep(1)
                continue
            if batch is None:
                return
            try:
                for body, events in self._bodies(batch):
                    self._deliver(body, events)
            except Exception:
                logger.debug("webalert: could not send", exc_info=True)
            finally:
                with mine:
                    self.busy = False
                    mine.notify_all()

    def _next(self) -> Optional[List[dict]]:
        with self.lock:
            while True:
                held, wait = self.due(self.hurry > 0)
                self.queue.extend(held)
                if self.queue:
                    break
                if self.closed:
                    return None
                self.lock.wait(wait)
            # More may come with it: an error is often several
            until = time.monotonic() + LINGER_S
            while not self.hurry and not self.closed and len(self.queue) < BATCH_MAX:
                left = until - time.monotonic()
                if left <= 0:
                    break
                self.lock.wait(left)
            batch = [self.queue.popleft() for _ in range(min(len(self.queue), BATCH_MAX))]
            self.busy = True
            dropped, self.dropped = self.dropped, 0
        if dropped:
            self._say("dropped", "webalert: %d errors were not sent, too many came at once", dropped)
        return batch

    def _bodies(self, events: List[dict]) -> List[tuple]:
        """[(compressed body, its events)]: scrubbed, each small enough to be taken."""
        out, part, size = [], [], 0  # type: ignore
        for event in events:
            try:
                clean = _scrub.event(event, self.keep)
                text = _json(clean)
                if len(text) > EVENT_BYTES:
                    clean = without_extras(clean)
                    text = _json(clean)
                    if len(text) > EVENT_BYTES:
                        continue
            except Exception:
                logger.debug("webalert: an event could not be read", exc_info=True)
                continue
            if part and size + len(text) > BATCH_BYTES:
                out.append(_body(part))
                part, size = [], 0
            part.append((clean, text))
            size += len(text)
        if part:
            out.append(_body(part))
        return out

    def _deliver(self, body: bytes, events: List[dict]) -> None:
        """Until it is taken, refused for good, or RETRY_FOR_S have passed."""
        give_up = time.monotonic() + RETRY_FOR_S
        pause = float(BACKOFF_S)
        tried, may_hurry = False, True
        while True:
            # Someone waits in flush(), most often because the app is stopping: try once now rather than later
            if self._pause(self.not_before, may_hurry and not self.told_to_wait):
                may_hurry = False
            if self.closed and tried or time.monotonic() > give_up:
                self._say("unreachable", "webalert: errors could not be sent to %s and were dropped", self.url)
                return
            status, retry_after, said = self._post(body, TIMEOUT_S)
            tried = True
            self.last_answer = status
            if status is not None and 200 <= status < 300:
                return
            if status == 403 or status == 401:
                with self.lock:
                    self.refused_until = time.monotonic() + REFUSED_FOR_S
                    self.queue.clear()
                self._say("refused", "webalert: errors are not sent. %s", said or "The key was refused.")
                return
            if status == 413:
                if len(events) > 1:
                    for event in events:
                        self._deliver(*_body([(event, _json(event))]))
                elif any(k in events[0] for k in EXTRAS):
                    small = without_extras(events[0])
                    self._deliver(*_body([(small, _json(small))]))
                return
            # 404 is not Webalert's answer but that of what stands in front of it, while it restarts
            if status is not None and status not in (404, 408, 429) and status < 500:
                self._say("wrong", "webalert: an error was not taken (%s). %s", status, said or "")
                return
            self.told_to_wait = retry_after is not None
            if retry_after is not None:
                self.not_before = time.monotonic() + min(retry_after, REFUSED_FOR_S)
                give_up = max(give_up, self.not_before + 30)
            else:
                self.not_before = time.monotonic() + pause
                pause = min(pause * 2, BACKOFF_MAX_S)

    def _pause(self, until: float, may_hurry: bool) -> bool:
        """Wait until then. True when it was cut short for flush()."""
        with self.lock:
            while True:
                left = until - time.monotonic()
                if left <= 0 or self.closed:
                    return False
                if self.hurry and may_hurry:
                    return True
                self.lock.wait(left)

    def _post(self, body: bytes, timeout: float) -> tuple:
        """(status or None when there was no answer, seconds to wait or None, what it said)"""
        request = urllib.request.Request(self.url, data=body, method="POST", headers={
            "Authorization": "Bearer " + self.key, "Content-Type": "application/json", "Content-Encoding": "gzip",
            "User-Agent": "webalert-python/" + __version__})
        try:
            with self.opener.open(request, timeout=timeout) as answer:
                answer.read()
                return answer.status, None, None
        except urllib.error.HTTPError as exc:
            with exc:
                wait = exc.headers.get("Retry-After", "")
                try:
                    said = str(json.loads(exc.read(10_000))["error"])[:300]
                except Exception:
                    said = None
                return exc.code, float(wait) if wait.isdigit() else None, said
        except Exception as exc:
            logger.debug("webalert: no answer: %r", exc)
            return None, None, None

    def _say(self, kind: str, text: str, *args: Any) -> None:
        """In the app's log, the same thing at most once an hour."""
        now = time.monotonic()
        if now - self.said.get(kind, -REFUSED_FOR_S) >= REFUSED_FOR_S:
            self.said[kind] = now
            logger.warning(text, *args)


def without_extras(event: dict) -> dict:
    out = {k: v for k, v in event.items() if k not in EXTRAS}
    out["errors"] = [dict(e, frames=[{k: v for k, v in f.items() if k not in ("vars", "before", "after")}
                                     for f in e.get("frames") or []]) for e in event.get("errors") or []]
    return {k: v for k, v in out.items() if v}


def _json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True)


def _body(part: List[tuple]) -> tuple:
    text = '{"events":[' + ",".join(t for _, t in part) + "]}"
    return gzip.compress(text.encode("ascii"), 5), [e for e, _ in part]


def runtime() -> str:
    return "{} {}".format({"cpython": "CPython", "pypy": "PyPy"}.get(sys.implementation.name, sys.implementation.name),
                          sys.version.split()[0])
