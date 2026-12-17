import atexit
import contextvars
import functools
import os
import socket
import sys
import threading
import time
import uuid
from collections import OrderedDict, deque
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Tuple, Union
from urllib.parse import urlsplit

from . import _frames, _scrub
from ._send import Sender, logger, runtime
from ._version import __version__

BREADCRUMBS_MAX = 100
EXIT_WAIT_S = 2.0
# The same error over and over: sent this many times in REPEAT_S, then counted and sent as one with its count
REPEAT_SENT, REPEAT_S, REPEATS_MAX, COUNT_MAX = 5, 60, 500, 10_000
SEEN_S = 10
LEFT_MAX = 200
TEXT_MAX, DEPTH_MAX, ITEMS_MAX = 2_000, 5, 100
LEVELS = ("fatal", "error", "warning", "info")

BeforeSend = Callable[[dict, Optional[BaseException]], Optional[dict]]

_COMMIT = ("WEBALERT_COMMIT", "GIT_COMMIT", "GIT_SHA", "COMMIT_SHA", "SOURCE_COMMIT", "SOURCE_VERSION", "GITHUB_SHA",
           "CI_COMMIT_SHA", "RENDER_GIT_COMMIT", "RAILWAY_GIT_COMMIT_SHA", "VERCEL_GIT_COMMIT_SHA", "HEROKU_SLUG_COMMIT")
_RELEASE = ("WEBALERT_RELEASE", "HEROKU_RELEASE_VERSION", "K_REVISION")
_ENVIRONMENT = ("WEBALERT_ENVIRONMENT", "ENVIRONMENT", "APP_ENV", "VERCEL_ENV")


class Scope:
    """What is known of what the app is doing now: a request, a task, or the process."""

    def __init__(self, parent: "Optional[Scope]" = None, action: Optional[str] = None, request: Any = None):
        self.user = parent.user if parent else None  # type: Optional[dict]
        self.tags = dict(parent.tags) if parent else {}  # type: Dict[str, Any]
        self.breadcrumbs = deque(maxlen=BREADCRUMBS_MAX)  # type: deque
        self.action = action                    # a text, or a function that says it when an error happens
        self.request = request                  # a dict, or a function that makes it


_process = Scope()
_scope = contextvars.ContextVar("webalert_scope", default=None)  # type: contextvars.ContextVar
_busy = threading.local()
# The scopes that errors left, and the scope around each. The error itself holds only the key: the app may pickle, copy
# or show it, and it must not bring more along
_left = OrderedDict()  # type: OrderedDict


def current() -> Scope:
    return _scope.get() or _process


def quiet(fn: Callable) -> Callable:
    """Whatever goes wrong in here is never the app's problem."""
    @functools.wraps(fn)
    def wrapped(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except Exception:
            try:
                logger.debug("webalert: %s failed", fn.__name__, exc_info=True)
            except Exception:
                pass
            return None
    return wrapped


class _Repeat:
    __slots__ = ("since", "sent", "held", "last", "at")

    def __init__(self, since: float):
        self.since, self.sent, self.held, self.at = since, 0, 0, 0.0
        self.last = None  # type: Optional[dict]


class Client:
    def __init__(self, address: str, release: Optional[str], commit: Optional[str], environment: Optional[str],
                 server: Optional[str], keep: Iterable[str], before_send: Optional[BeforeSend]):
        url, key = read_address(address)
        self.keep = frozenset(keep)
        self.before_send = before_send
        commit = commit or _from_env(_COMMIT)
        self.always = {k: v for k, v in {
            "platform": "python", "runtime": runtime(), "sdk": "webalert-python " + __version__,
            "release": release or _from_env(_RELEASE) or (commit[:12] if commit else None), "commit": commit,
            "environment": environment or _from_env(_ENVIRONMENT) or "production",
            "server": server or os.environ.get("WEBALERT_SERVER") or socket.gethostname()}.items() if v}
        self.repeats = OrderedDict()  # type: OrderedDict
        self.repeats_lock = threading.RLock()
        self.sender = Sender(url, key, self.keep, self.due, self.waiting)
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(after_in_child=self._after_fork)

    def _after_fork(self) -> None:
        self.repeats_lock = threading.RLock()
        self.repeats = OrderedDict()

    # --- Repeats ---

    def again(self, key: tuple) -> Optional[_Repeat]:
        """None when this one was only counted; else where to put it once it is built."""
        now = time.monotonic()
        with self.repeats_lock:
            r = self.repeats.get(key)
            if r is None or (now - r.since >= REPEAT_S and not r.held):
                r = self.repeats[key] = _Repeat(now)
                if len(self.repeats) > REPEATS_MAX:
                    old = next((k for k, v in self.repeats.items() if not v.held), None)
                    if old is not None:
                        del self.repeats[old]
            if r.sent < REPEAT_SENT or r.last is None or len(self.repeats) > REPEATS_MAX:
                return r
            r.held += 1
            r.at = time.time()
            first = r.held == 1
        if first:
            self.sender.wake()                  # so it knows when this one is due
        return None

    def due(self, all_of_them: bool) -> tuple:
        """(events that stand for the repeats whose minute is over, seconds until the next one is)"""
        now, out, wait = time.monotonic(), [], None  # type: ignore
        with self.repeats_lock:
            for key, r in list(self.repeats.items()):
                left = r.since + REPEAT_S - now
                if not r.held:
                    if left <= 0:
                        del self.repeats[key]
                    continue
                if left > 0 and not all_of_them:
                    wait = left if wait is None else min(wait, left)
                    continue
                while r.held:
                    n = min(r.held, COUNT_MAX)
                    out.append(dict(r.last, id=str(uuid.uuid4()), time=r.at, count=n))
                    r.held -= n
                if left <= 0:
                    del self.repeats[key]
        return out, wait

    def waiting(self) -> bool:
        with self.repeats_lock:
            return any(r.held for r in self.repeats.values())

    # --- One event ---

    def capture(self, error: Optional[BaseException], message: Optional[str], level: str, handled: Optional[bool],
                fields: dict) -> Optional[str]:
        repeat = self.again(_frames.key(error) if error is not None else ("", message, level))
        if repeat is None:
            return None
        scope = current()
        left = came_from(error)
        event = dict(self.always)
        event.update(id=str(uuid.uuid4()), time=time.time(), level=level if level in LEVELS else "error")
        if handled is not None:
            event["handled"] = handled
        if error is not None:
            event["errors"] = _frames.errors(error, "vars" in self.keep)
        if message:
            event["message"] = str(message)[:_frames.MESSAGE_MAX]
        user = fields.pop("user", None) or (left and left.user) or scope.user or _process.user
        if user:
            event["user"] = _user(user)
        action = fields.pop("action", None)
        event["action"] = (left and _asked(left.action)) or action or _asked(scope.action)
        event["request"] = plain(_asked((left and left.request) or scope.request))
        tags = dict(_process.tags, **scope.tags)
        tags.update(left.tags if left else {})
        tags.update(fields.pop("tags", None) or {})
        event["tags"] = {str(k)[:64]: str(v)[:200] for k, v in tags.items() if v is not None}
        crumbs = list(scope.breadcrumbs)
        if left:
            crumbs = sorted(crumbs + list(left.breadcrumbs), key=lambda c: c["time"])[-BREADCRUMBS_MAX:]
        event["breadcrumbs"] = crumbs
        event["extra"] = plain(fields.pop("extra", None))
        if fields.get("fingerprint"):
            event["fingerprint"] = fields["fingerprint"]
        event = {k: v for k, v in event.items() if v not in (None, "", [], {})}
        if self.before_send is not None:
            try:
                changed = self.before_send(event, error)
            except Exception:
                # It may have been there to take something out
                logger.warning("webalert: before_send failed, the error is not sent", exc_info=True)
                return None
            if not changed:
                return None
            event = plain(changed, depth=-6)
        with self.repeats_lock:
            repeat.sent += 1
            repeat.last = event
        return event.get("id") if self.sender.put(event) else None


_client = None  # type: Optional[Client]


def client() -> Optional[Client]:
    return _client


def read_address(address: str) -> tuple:
    """(where events are sent, the key) of https://<key>@errors.web-alert.io/<app id>"""
    parts = urlsplit(address.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname or not parts.username:
        raise ValueError("it should look like https://<key>@errors.web-alert.io/<app id>")
    return "{}://{}/v1/events".format(parts.scheme, parts.netloc.rpartition("@")[2]), parts.username


def _from_env(names: Iterable[str]) -> Optional[str]:
    return next((v for v in (os.environ.get(n, "").strip() for n in names) if v), None)


def _asked(value: Any) -> Any:
    if not callable(value):
        return value
    try:
        return value()
    except Exception:
        return None


def _user(user: Any) -> dict:
    if not isinstance(user, dict):
        user = {"id": user}
    return {k: str(v)[:200] for k, v in user.items() if k in ("id", "email", "name", "ip") and v not in (None, "")}


def plain(value: Any, depth: int = 0) -> Any:
    """What JSON can hold, of any value, cut to size."""
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if value == value and value not in (float("inf"), float("-inf")) else str(value)
    if isinstance(value, str):
        return value if depth < 0 else value[:TEXT_MAX]
    if depth >= DEPTH_MAX:
        return "…"
    if isinstance(value, dict):
        return {str(k)[:200]: plain(v, depth + 1) for k, v in list(value.items())[:ITEMS_MAX]}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [plain(v, depth + 1) for v in list(value)[:ITEMS_MAX]]
    return _frames._repr(value)


def seen(error: BaseException) -> bool:
    """
    True the second time within a moment. One error passes several places that would each send it: it is logged, then
    raised to the framework, which logs it too.
    """
    now = time.monotonic()
    try:
        at = error.__dict__.get("__webalert_sent__")
        if at is not None and now - at < SEEN_S:
            return True
        error.__dict__["__webalert_sent__"] = now
    except Exception:
        pass
    return False


@quiet
def leaving(error: BaseException, scope: Scope, around: Scope) -> None:
    """An error that leaves a scope is most often caught outside it, and is still about what the scope was."""
    if _client is None:
        return
    known = _left.get(error.__dict__.get("__webalert_left__"))  # type: Optional[Tuple[Scope, Scope]]
    if known is not None and known[1] is scope:
        scope = known[0]                # out of one scope into the one around it: the inner one says more
    key = error.__dict__["__webalert_left__"] = uuid.uuid4().hex
    _left[key] = (scope, around)
    while len(_left) > LEFT_MAX:
        _left.popitem(last=False)


@quiet
def came_from(error: Optional[BaseException]) -> Optional[Scope]:
    """The scope an error has left, once: the same error can be raised again somewhere else."""
    known = _left.pop(error.__dict__.pop("__webalert_left__", None), None) if error is not None else None
    return known[0] if known else None


@quiet
def capture_error(error: BaseException, handled: Optional[bool] = True, level: str = "error",
                  message: Optional[str] = None, **fields: Any) -> Optional[str]:
    """What every hook calls: once for an error, whoever sees it first."""
    if _client is None or getattr(_busy, "on", False) or seen(error):
        return None
    _busy.on = True
    try:
        return _client.capture(error, message, level, handled, fields)
    finally:
        _busy.on = False


# --- What an app uses ---

def init(address: Optional[str] = None, *, release: Optional[str] = None, commit: Optional[str] = None,
         environment: Optional[str] = None, server: Optional[str] = None, tags: Optional[Dict[str, Any]] = None,
         keep: Iterable[str] = (), before_send: Optional[BeforeSend] = None) -> None:
    """
    Start sending errors. Call it once, as early as you can.

    address       Webalert shows it when you add your app. Without it, WEBALERT_ERRORS is read from the environment, and
                  when that is empty too nothing is sent: leave it out on your own machine.
    release       The version that runs. Read from the environment when you leave it out, as are commit and
                  environment.
    server        The host's name, as Webalert's agent reports it.
    tags          Short values shown with every error.
    keep          What not to take out before sending: "cookies", "ip", "vars" (local variables) and "user" (e-mail
                  addresses in text). Passwords, tokens, keys and card numbers are always taken out.
    before_send   Called with the event and the error. Change the event and return it, or return None to not send it.
    """
    global _client
    address = (address or os.environ.get("WEBALERT_ERRORS") or "").strip()
    old, _client = _client, None
    if old is not None:
        old.sender.close()
    if not address:
        logger.debug("webalert: no address, errors are not sent")
        return
    try:
        if isinstance(keep, str):
            keep = (keep,)
        keep = tuple(keep)
        unknown = [k for k in keep if k not in _scrub.KEEP]
        if unknown:
            logger.warning("webalert: keep takes %s, not %s", ", ".join(_scrub.KEEP), ", ".join(map(str, unknown)))
        if tags:
            _process.tags.update(tags)
        _client = Client(address, release, commit, environment, server, keep, before_send)
        from . import _hooks

        _hooks.install()
    except ValueError as exc:
        logger.warning("webalert: errors are not sent, the address is wrong: %s", exc)
    except Exception:
        logger.warning("webalert: could not start, errors are not sent", exc_info=True)


def capture(error: Union[BaseException, str, None] = None, *, level: str = "error", message: Optional[str] = None,
            user: Any = None, tags: Optional[Dict[str, Any]] = None, extra: Optional[Dict[str, Any]] = None,
            fingerprint: Union[str, List[str], None] = None) -> Optional[str]:
    """
    Send an error you caught, or a text. Without an error it sends the one being handled.

    Returns the event's id, or None when nothing was sent by itself: there is no address, it was sent just before, or
    it repeats one and is counted with it.
    """
    if isinstance(error, str):
        error, message = None, error
    elif error is None and message is None:
        error = sys.exc_info()[1]
    fields = {"user": user, "tags": tags, "extra": extra, "fingerprint": fingerprint}
    if isinstance(error, BaseException):
        return capture_error(error, True, level, message, **fields)
    return _capture_text(message, level, fields) if message else None


@quiet
def _capture_text(message: str, level: str, fields: dict) -> Optional[str]:
    if _client is None or getattr(_busy, "on", False):
        return None
    _busy.on = True
    try:
        return _client.capture(None, message, level, None, fields)
    finally:
        _busy.on = False


@quiet
def set_user(user: Any) -> None:
    """
    Who the app is working for: an id, or {"id", "email", "name"}. For this request or task; None forgets it.
    Webalert keeps a hash of it, to count how many people an error reached.
    """
    current().user = _user(user) if user is not None else None


@quiet
def set_tag(name: str, value: Any) -> None:
    """A short value shown with an error. For this request or task, or outside of one for the whole process."""
    current().tags[str(name)] = value


@quiet
def add_breadcrumb(message: str, kind: str = "app", data: Optional[Dict[str, Any]] = None, level: str = "info") -> None:
    """What the app just did. The last 100 of this request or task are sent with an error."""
    if _client is None:
        return
    crumb = {"time": time.time(), "kind": kind, "message": str(message)[:1000], "level": level}
    if data:
        crumb["data"] = plain(data, 2)
    current().breadcrumbs.append(crumb)


@contextmanager
def scope(action: Optional[str] = None) -> Iterator[None]:
    """
    A piece of work of its own, for what is neither a request nor a Celery task:

        with webalert.scope("import-prices"):
            webalert.set_tag("shop", shop.id)
            ...
    """
    around = current()
    mine = Scope(around, action)
    token = enter(mine)
    try:
        yield
    except Exception as error:
        leaving(error, mine, around)
        raise
    finally:
        leave(token)


def enter(new: Scope) -> Any:
    return _scope.set(new)


def leave(token: Any) -> None:
    try:
        _scope.reset(token)
    except (ValueError, RuntimeError):
        _scope.set(None)            # it ended in another context than it began in


@quiet
def _flush(timeout: float) -> bool:
    return _client is None or _client.sender.flush(timeout)


def flush(timeout: float = EXIT_WAIT_S) -> bool:
    """
    Wait until what is queued is sent, at most `timeout` seconds. Only needed where the process is frozen or killed
    without a normal exit, such as at the end of an AWS Lambda call.
    """
    return bool(_flush(timeout))


atexit.register(flush)
