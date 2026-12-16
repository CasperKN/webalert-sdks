"""A scope for every request, and what escapes the app: for WSGI and ASGI apps of any kind."""
import sys
from typing import Any, Callable, Optional
from urllib.parse import quote

from ._client import Scope, capture_error, client, current, enter, leave


def environ_request(environ: dict) -> dict:
    headers = {k[5:].replace("_", "-").title(): v for k, v in environ.items()
               if k.startswith("HTTP_") and isinstance(v, str)}
    for k in ("CONTENT_TYPE", "CONTENT_LENGTH"):
        if environ.get(k):
            headers[k.replace("_", "-").title()] = environ[k]
    host = environ.get("HTTP_HOST") or environ.get("SERVER_NAME", "")
    path = quote((environ.get("SCRIPT_NAME", "") + environ.get("PATH_INFO", "")).encode("latin-1", "replace"))
    return {"method": environ.get("REQUEST_METHOD"), "url": "{}://{}{}".format(
        environ.get("wsgi.url_scheme", "http"), host, path), "query": environ.get("QUERY_STRING") or None,
        "headers": headers}


def scope_request(scope: dict) -> dict:
    headers = {}  # type: dict
    for k, v in scope.get("headers") or []:
        headers[k.decode("latin-1").title()] = v.decode("latin-1")
    host = headers.get("Host") or ":".join(str(x) for x in scope.get("server") or () if x)
    return {"method": scope.get("method") or scope.get("type"), "url": "{}://{}{}".format(
        scope.get("scheme", "http"), host, quote(scope.get("path", ""))),
        "query": (scope.get("query_string") or b"").decode("latin-1") or None, "headers": headers}


class _Body:
    """A response that is made while it is sent: an error in it is still this request's."""

    def __init__(self, body: Any, mine: Scope):
        self.body, self.iterator, self.mine = body, None, mine  # type: Any

    def __iter__(self) -> "_Body":
        return self

    def _run(self, fn: Callable) -> Any:
        token = enter(self.mine)
        try:
            return fn()
        except StopIteration:
            raise
        except Exception as exc:
            capture_error(exc, handled=False)
            raise
        finally:
            leave(token)

    def __next__(self) -> Any:
        if self.iterator is None:
            self.iterator = self._run(lambda: iter(self.body))
        return self._run(lambda: next(self.iterator))

    def close(self) -> None:
        if hasattr(self.body, "close"):
            self._run(self.body.close)


def call_wsgi(app: Callable, environ: dict, start_response: Callable, action: Optional[Callable] = None) -> Any:
    if client() is None or environ.get("webalert.scope"):
        return app(environ, start_response)
    mine = Scope(action=None, request=lambda: environ_request(environ))
    mine.action = action or (lambda: "{} {}".format(environ.get("REQUEST_METHOD"), environ.get("PATH_INFO") or "/"))
    environ["webalert.scope"] = mine
    token = enter(mine)
    try:
        body = app(environ, start_response)
    except Exception as exc:
        capture_error(exc, handled=False)
        raise
    finally:
        leave(token)
    # A finished body, and a file the server sends by itself, stay what they are
    if isinstance(body, (list, tuple)) or type(body) is environ.get("wsgi.file_wrapper"):
        return body
    return _Body(body, mine)


async def call_asgi(app: Callable, scope: dict, receive: Callable, send: Callable,
                    action: Optional[Callable] = None) -> Any:
    if client() is None or scope.get("type") not in ("http", "websocket") or "webalert.scope" in scope:
        return await app(scope, receive, send)
    mine = Scope(request=lambda: scope_request(scope))
    mine.action = action or (lambda: "{} {}".format(scope.get("method") or "WEBSOCKET", scope.get("path")))
    scope["webalert.scope"] = mine
    token = enter(mine)
    try:
        return await app(scope, receive, send)
    except Exception as exc:
        capture_error(exc, handled=False)
        raise
    finally:
        leave(token)


def wsgi(app: Callable) -> Callable:
    """Wrap a WSGI app of a framework Webalert does not know: application = webalert.wsgi(application)"""
    def wrapped(environ: dict, start_response: Callable) -> Any:
        return call_wsgi(app, environ, start_response)
    return wrapped


def asgi(app: Callable) -> Callable:
    """Wrap an ASGI app of a framework Webalert does not know: app = webalert.asgi(app)"""
    async def wrapped(scope: dict, receive: Callable, send: Callable) -> Any:
        return await call_asgi(app, scope, receive, send)
    return wrapped


# --- Frameworks: called by _hooks once the module is there ---

def django(module: Any) -> None:
    """django.core.handlers.wsgi or .asgi"""
    from django.core import signals

    signals.got_request_exception.connect(_django_error, weak=False, dispatch_uid="webalert")
    wsgi_handler, asgi_handler = getattr(module, "WSGIHandler", None), getattr(module, "ASGIHandler", None)
    if wsgi_handler is not None and module.__name__.endswith(".wsgi"):
        call = wsgi_handler.__call__

        def __call__(self: Any, environ: dict, start_response: Callable) -> Any:
            return call_wsgi(lambda e, s: call(self, e, s), environ, start_response)
        wsgi_handler.__call__ = __call__
    if asgi_handler is not None and module.__name__.endswith(".asgi"):
        call_async = asgi_handler.__call__

        async def __acall__(self: Any, scope: dict, receive: Callable, send: Callable) -> Any:
            return await call_asgi(lambda s, r, w: call_async(self, s, r, w), scope, receive, send)
        asgi_handler.__call__ = __acall__


def _django_error(sender: Any = None, request: Any = None, **_: Any) -> None:
    error = sys.exc_info()[1]
    if error is None or client() is None:
        return
    action = user = None
    try:
        match = getattr(request, "resolver_match", None)
        route = getattr(match, "route", None)
        if route is not None:
            action = "{} /{}".format(request.method, str(route).lstrip("/^"))
        # Only when the app looked the person up itself: asking here could cost a query
        person = getattr(request, "_cached_user", None)
        if person is not None and current().user is None and getattr(person, "pk", None) is not None:
            user = {"id": person.pk}
    except Exception:
        pass
    capture_error(error, handled=False, action=action, user=user)


def flask(module: Any) -> None:
    Flask = module.Flask
    call, handle = Flask.__call__, Flask.handle_exception

    def __call__(self: Any, environ: dict, start_response: Callable) -> Any:
        return call_wsgi(lambda e, s: call(self, e, s), environ, start_response)

    def handle_exception(self: Any, e: Exception) -> Any:
        action = None
        try:
            from flask import request

            if request.url_rule is not None:
                action = "{} {}".format(request.method, request.url_rule.rule)
        except Exception:
            pass
        capture_error(e, handled=False, action=action)
        return handle(self, e)

    Flask.__call__, Flask.handle_exception = __call__, handle_exception


def starlette(module: Any) -> None:
    """FastAPI too: it is a Starlette."""
    Starlette = module.Starlette
    call = Starlette.__call__

    async def __call__(self: Any, scope: dict, receive: Callable, send: Callable) -> Any:
        await call_asgi(lambda s, r, w: call(self, s, r, w), scope, receive, send, lambda: _route(self, scope))

    Starlette.__call__ = __call__


def _route(app: Any, scope: dict) -> str:
    """The route as it was written, /orders/{id}: the router puts what it found in the scope."""
    path = getattr(scope.get("route"), "path", None)
    if path is None and scope.get("endpoint") is not None:
        path = next((r.path for r in app.routes if getattr(r, "endpoint", None) is scope["endpoint"]), None)
    return "{} {}".format(scope.get("method") or "WEBSOCKET", path or scope.get("path"))
