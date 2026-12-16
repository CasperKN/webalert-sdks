"""
Sends your app's errors to Webalert.

    import webalert
    webalert.init("https://<key>@errors.web-alert.io/<app id>")

That is the whole setup. From then on unhandled errors, errors in threads and everything logged with
logging.exception() are sent, and those of Django, Flask, FastAPI, Starlette and Celery.

Nothing here raises an error into your app, and nothing here makes it wait: sending happens in the background.
"""
from ._client import (
    add_breadcrumb, capture, flush, init, scope, set_tag, set_user,
)
from ._version import __version__
from ._web import asgi, wsgi

__all__ = ["init", "capture", "set_user", "set_tag", "add_breadcrumb", "scope", "flush", "wsgi", "asgi", "__version__"]
