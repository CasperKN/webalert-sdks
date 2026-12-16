"""
Where errors are found without the app doing anything: what Python itself reports, logging, and the frameworks.

Whatever was there before still runs, and runs the same. A framework is hooked when the app imports it, so nothing is
imported that the app does not use.
"""
import importlib.machinery
import logging
import sys
import threading
from typing import Any, Callable, Dict, Optional

from . import _web
from ._client import Scope, add_breadcrumb, capture_error, client, current, enter, flush, leave, quiet
from ._send import logger

_installed = False


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True
    for step in (_exceptions, _threads, _logging, _frameworks, _uwsgi):
        try:
            step()
        except Exception:
            logger.debug("webalert: %s could not be hooked", step.__name__, exc_info=True)


def _exceptions() -> None:
    before = sys.excepthook

    def excepthook(kind: Any, error: Any, trace: Any) -> None:
        if isinstance(error, Exception):
            if error.__traceback__ is None:
                error.__traceback__ = trace
            capture_error(error, handled=False, level="fatal")
        before(kind, error, trace)

    sys.excepthook = excepthook


def _threads() -> None:
    before = threading.excepthook

    def excepthook(args: Any) -> None:
        if isinstance(args.exc_value, Exception):
            capture_error(args.exc_value, handled=False, extra={"thread": getattr(args.thread, "name", None)})
        before(args)

    threading.excepthook = excepthook


def _logging() -> None:
    """Not a handler: an app that configures its logging after init() would remove it."""
    before = logging.Logger.callHandlers

    def callHandlers(self: logging.Logger, record: logging.LogRecord) -> None:
        if client() is not None and record.name != "webalert":
            _record(record)
        before(self, record)

    logging.Logger.callHandlers = callHandlers  # type: ignore


@quiet
def _record(record: logging.LogRecord) -> None:
    error = record.exc_info[1] if isinstance(record.exc_info, tuple) else None
    if record.levelno >= logging.ERROR and isinstance(error, Exception):
        capture_error(error, handled=True, level="fatal" if record.levelno >= logging.CRITICAL else "error",
                      message=record.getMessage(), extra={"logger": record.name})
    elif record.levelno >= logging.INFO:
        level = "error" if record.levelno >= logging.ERROR else "warning" if record.levelno >= logging.WARNING else "info"
        add_breadcrumb(record.getMessage(), kind="log", data={"logger": record.name}, level=level)


# --- Frameworks ---

def _frameworks() -> None:
    _when_imported({
        "django.core.handlers.wsgi": _web.django,
        "django.core.handlers.asgi": _web.django,
        "flask.app": _web.flask,
        "starlette.applications": _web.starlette,
        "celery.signals": _celery,
        "multiprocessing.util": _multiprocessing,
    })


def _when_imported(hooks: Dict[str, Callable[[Any], None]]) -> None:
    later = {}
    for name, hook in hooks.items():
        module = sys.modules.get(name)
        if module is not None:
            _hook(name, hook, module)
        else:
            later[name] = hook
    if later:
        sys.meta_path.insert(0, _Finder(later))  # type: ignore


def _hook(name: str, hook: Callable[[Any], None], module: Any) -> None:
    try:
        hook(module)
    except Exception:
        logger.debug("webalert: %s could not be hooked", name, exc_info=True)


class _Finder:
    """Finds nothing itself. When one of its modules is imported, it runs the hook after the module has loaded."""

    def __init__(self, hooks: Dict[str, Callable[[Any], None]]):
        self.hooks = hooks

    def find_spec(self, name: str, path: Any = None, target: Any = None) -> Optional[importlib.machinery.ModuleSpec]:
        hook = self.hooks.pop(name, None)
        if hook is None:
            return None
        for finder in list(sys.meta_path):
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                break
        else:
            return None
        loader = spec.loader
        try:
            execute = loader.exec_module  # type: ignore

            def exec_module(module: Any) -> None:
                try:
                    del loader.exec_module  # type: ignore
                except AttributeError:
                    pass
                execute(module)
                _hook(name, hook, module)  # type: ignore

            loader.exec_module = exec_module  # type: ignore
        except Exception:
            logger.debug("webalert: %s could not be watched", name, exc_info=True)
        return spec


def _celery(signals: Any) -> None:
    tokens = {}  # type: Dict[str, list]

    @quiet
    def begin(task_id: Any = None, task: Any = None, **_: Any) -> None:
        tokens.setdefault(task_id, []).append(enter(Scope(current(), action=getattr(task, "name", None))))

    @quiet
    def end(task_id: Any = None, **_: Any) -> None:
        mine = tokens.get(task_id)
        if mine:
            leave(mine.pop())
            if not mine:
                del tokens[task_id]

    @quiet
    def failed(sender: Any = None, task_id: Any = None, exception: Any = None, args: Any = None, kwargs: Any = None,
               **_: Any) -> None:
        if not isinstance(exception, BaseException) or isinstance(exception, tuple(getattr(sender, "throws", ()) or ())):
            return
        extra = {"task_id": task_id, "retries": getattr(getattr(sender, "request", None), "retries", None)}
        c = client()
        if c is not None and "vars" in c.keep:
            extra.update(args=args, kwargs=kwargs)
        capture_error(exception, handled=False, action=getattr(sender, "name", None), extra=extra)

    signals.task_prerun.connect(begin, weak=False)
    signals.task_postrun.connect(end, weak=False)
    signals.task_failure.connect(failed, weak=False)
    # A pool's process ends without Python's normal exit
    signals.worker_process_shutdown.connect(lambda **_: flush(), weak=False)


def _multiprocessing(util: Any) -> None:
    """Its child processes end without Python's normal exit too."""
    def child(_: Any) -> None:
        util.Finalize(None, flush, exitpriority=0)

    util.register_after_fork(_multiprocessing, child)


def _uwsgi() -> None:
    uwsgi = sys.modules.get("uwsgi")
    if uwsgi is not None and not (uwsgi.opt.get("enable-threads") or uwsgi.opt.get(b"enable-threads")
                                  or uwsgi.opt.get("threads") or uwsgi.opt.get(b"threads")):
        logger.warning("webalert: uWSGI runs without threads, so errors are only sent when a worker stops. "
                       "Add enable-threads = true to its configuration.")
