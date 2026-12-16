"""An exception as the event format has it: its causes first, what was caught last."""
import linecache
import os
import sys
import sysconfig
import traceback
from typing import Any, Iterable, List, Optional, Tuple

ERRORS_MAX = 10
FRAMES_HALF = 50
LINES = 5
MESSAGE_MAX = 8_000
VARS_MAX, VAR_CHARS = 40, 300

_HERE = os.path.dirname(os.path.abspath(__file__)) + os.sep


def _libraries() -> Tuple[str, ...]:
    paths = set()
    for name in ("stdlib", "platstdlib", "purelib", "platlib"):
        path = sysconfig.get_paths().get(name)
        if path:
            paths.add(os.path.normcase(path).rstrip(os.sep) + os.sep)
    return tuple(sorted(paths))


_LIBRARIES = _libraries()


def type_of(error: BaseException) -> str:
    """The name as Python prints it in a traceback, so the same error in a log is the same issue."""
    kind = type(error)
    module = getattr(kind, "__module__", None)
    name = getattr(kind, "__qualname__", kind.__name__)
    return name if module in (None, "builtins", "__main__") else "{}.{}".format(module, name)


def message_of(error: BaseException) -> str:
    try:
        # A SyntaxError's own text names the file again
        text = error.msg if isinstance(error, SyntaxError) and error.msg else str(error)
        notes = getattr(error, "__notes__", None)
        if isinstance(notes, (list, tuple)):
            text = "\n".join([text, *(str(n) for n in notes)])
        return text[:MESSAGE_MAX]
    except Exception:
        return "<its text could not be read>"


def chain(error: BaseException) -> List[BaseException]:
    """
    What caused it and what was caught, in the order a traceback prints them. What an ExceptionGroup holds comes after
    the group: a task group's own error only says that one of its tasks failed.
    """
    out, seen = [], set()  # type: ignore

    def follow(at: BaseException, depth: int) -> None:
        line = []
        inside = set()  # what the groups of this line hold: told with its group, also when it is the group's context
        one = at  # type: Optional[BaseException]
        while one is not None and id(one) not in seen and id(one) not in inside and len(line) < ERRORS_MAX:
            line.append(one)
            seen.add(id(one))
            held = getattr(one, "exceptions", None)
            if isinstance(held, tuple):
                inside.update(id(x) for x in held[:ERRORS_MAX])
            one = one.__cause__ if one.__cause__ is not None or one.__suppress_context__ else one.__context__
        for one in reversed(line):
            out.append(one)
            held = getattr(one, "exceptions", None)
            if isinstance(held, tuple) and depth < 5:
                for inner in held[:ERRORS_MAX]:
                    if isinstance(inner, BaseException) and id(inner) not in seen:
                        follow(inner, depth + 1)

    follow(error, 0)
    return out[-ERRORS_MAX:]


def errors(error: BaseException, with_vars: bool) -> List[dict]:
    out = []
    for e in chain(error):
        if e.__traceback__ is not None:
            frames = list(traceback.walk_tb(e.__traceback__))
        elif e is error:
            frames = _here()          # made and never raised: where capture() was called says the most
        else:
            frames = []
        listed = [_frame(f, line, with_vars) for f, line in _ends(frames)]
        if isinstance(e, SyntaxError) and e.filename and e.lineno:
            listed.append({"file": e.filename, "line": e.lineno, "code": (e.text or "").strip() or None})
        out.append({"type": type_of(e), "message": message_of(e), "frames": listed})
    return out


def key(error: BaseException) -> tuple:
    """The same for an error that happens again at the same place. Cheap: it runs for every one of a storm."""
    parts = []  # type: List[Any]
    for e in chain(error):
        parts.append(type(e))
        tb = e.__traceback__
        if tb is None:
            parts.append(message_of(e)[:200])
        n = 0
        while tb is not None and n < 200:
            parts.append((tb.tb_frame.f_code, tb.tb_lineno))
            tb = tb.tb_next
            n += 1
    return tuple(parts)


def _here() -> List[tuple]:
    frames = []
    f = sys._getframe(1)  # type: Any
    while f is not None and len(frames) < 4 * FRAMES_HALF:
        if not f.f_code.co_filename.startswith(_HERE):
            frames.append((f, f.f_lineno))
        f = f.f_back
    frames.reverse()
    return frames


def _ends(frames: List[tuple]) -> Iterable[tuple]:
    return frames if len(frames) <= 2 * FRAMES_HALF else frames[:FRAMES_HALF] + frames[-FRAMES_HALF:]


def _frame(frame: Any, line: int, with_vars: bool) -> dict:
    code = frame.f_code
    path = code.co_filename
    out = {"file": path, "line": line, "function": code.co_name}
    # Only said when it is sure. Otherwise Webalert decides from the path, as it does for a trace in a log
    if os.path.normcase(path).startswith(_LIBRARIES) or path.startswith("<frozen "):
        out["in_app"] = False
    if not path.startswith("<") or "__loader__" in frame.f_globals:
        linecache.checkcache(path)
        linecache.lazycache(path, frame.f_globals)
        lines = linecache.getlines(path, frame.f_globals)
        if 0 < line <= len(lines):
            out["code"] = lines[line - 1].rstrip()[:400]
            if out.get("in_app") is not False:
                out["before"] = [x.rstrip("\r\n")[:400] for x in lines[max(0, line - 1 - LINES):line - 1]]
                out["after"] = [x.rstrip("\r\n")[:400] for x in lines[line:line + LINES]]
    if with_vars and out.get("in_app") is not False:
        out["vars"] = {str(k)[:100]: short(v) for k, v in list(frame.f_locals.items())[:VARS_MAX]
                       if not (k.startswith("__") and k.endswith("__"))}
    return out


def short(value: Any) -> Any:
    """A local variable as text. A secret in a dict is still found by its name, so small ones stay dicts."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:VAR_CHARS]
    if type(value) is dict and len(value) <= 20:
        return {str(k)[:100]: _repr(v) for k, v in list(value.items())}
    return _repr(value)


def _repr(value: Any) -> str:
    try:
        if isinstance(value, (bytes, bytearray)):
            return "<{} bytes>".format(len(value))
        if isinstance(value, (list, tuple, set, frozenset, dict)) and len(value) > 50:
            return "<{} of {}>".format(type(value).__name__, len(value))
        return repr(value)[:VAR_CHARS]
    except Exception:
        return "<{}>".format(type(value).__name__)
