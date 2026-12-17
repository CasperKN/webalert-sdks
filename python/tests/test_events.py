"""What an event holds."""
import json
import logging
import os
import pickle
import threading

import pytest

from webalert import _client, _frames, _scrub

SHARED = os.path.join(os.path.dirname(__file__), "..", "..", "shared")


def price(sku):
    prices = {"a": 1}
    return prices[sku]


class Shop:
    class PaymentFailed(Exception):
        pass


def test_an_error_its_cause_and_its_code(sdk, server):
    try:
        try:
            price("b")
        except KeyError as exc:
            raise Shop.PaymentFailed("no price for b") from exc
    except Shop.PaymentFailed as exc:
        id_ = sdk.capture(exc, tags={"shop": "dk", "none": None}, extra={"n": 1, "o": object(), "deep": [[[[[[[1]]]]]]]})
    e = server.wait()[0]
    assert e["id"] == id_ and e["platform"] == "python" and e["handled"] is True and e["level"] == "error"
    assert [x["type"] for x in e["errors"]] == ["KeyError", "test_events.Shop.PaymentFailed"]
    assert e["errors"][0]["message"] == "'b'"
    last = e["errors"][0]["frames"][-1]
    assert last["function"] == "price" and last["code"].strip() == "return prices[sku]"
    assert last["before"][-1] == '    prices = {"a": 1}' and "vars" not in last and "in_app" not in last
    assert e["tags"] == {"shop": "dk"} and e["extra"]["n"] == 1 and "object" in e["extra"]["o"]
    assert e["runtime"].split()[0] in ("CPython", "PyPy") and e["sdk"].startswith("webalert-python ") and e["server"]
    _, _, headers, path = server.requests[0]
    assert path == "/v1/events" and headers["Authorization"] == "Bearer wep_key"


def test_what_an_app_adds(sdk, server):
    sdk.set_user({"id": 7, "email": "a@b.dk", "ip": "8.8.8.8", "other": 1})
    sdk.set_tag("shop", "dk")
    for i in range(150):
        sdk.add_breadcrumb("step {}".format(i), data={"i": i})
    with sdk.scope("import-prices"):
        sdk.set_tag("shop", "se")
        sdk.set_user(8)
        sdk.add_breadcrumb("inside")
        sdk.capture("the file is empty", level="warning")
    sdk.capture("again outside")
    inside, outside = server.wait(2)
    assert (inside["action"], inside["tags"], inside["user"]) == ("import-prices", {"shop": "se"}, {"id": "8"})
    assert inside["message"] == "the file is empty" and inside["level"] == "warning" and "errors" not in inside
    assert [b["message"] for b in inside["breadcrumbs"]] == ["inside"]
    assert outside["tags"] == {"shop": "dk"} and outside["user"] == {"id": "7", "email": "a@b.dk"}
    assert len(outside["breadcrumbs"]) == 100 and outside["breadcrumbs"][-1]["data"] == {"i": 149}


def test_an_error_that_leaves_a_scope_keeps_its_name(sdk, server):
    sdk.set_tag("shop", "dk")
    sdk.add_breadcrumb("before")
    for outer in (False, True):
        try:
            with sdk.scope("nightly"):
                with sdk.scope("import-prices"):
                    sdk.set_tag("shop", "se")
                    sdk.set_user(8)
                    sdk.add_breadcrumb("inside")
                    fail_at(outer)
        except (ValueError, KeyError) as exc:
            # The app may send its errors on to another process
            again = pickle.loads(pickle.dumps(exc))
            json.dumps(exc.__dict__), json.dumps(again.__dict__)
            sdk.add_breadcrumb("after")
            assert sdk.capture(exc, tags={"mine": 1})
            assert "__webalert_left__" not in exc.__dict__
    for e in server.wait(2):
        assert (e["action"], e["tags"], e["user"]) == ("import-prices", {"shop": "se", "mine": "1"}, {"id": "8"})
    assert [b["message"] for b in server.events[0]["breadcrumbs"]] == ["before", "inside", "after"]


def fail_at(outer):
    if outer:
        raise KeyError("a")
    raise ValueError("b")


def test_an_error_raised_again_elsewhere_is_not_the_first_scopes(sdk, server):
    same = ValueError("one for all")
    for name in ("first", "second"):
        with pytest.raises(ValueError):
            with sdk.scope(name):
                raise same
    sdk.capture(same)
    same.__dict__.clear()
    sdk.capture(same)
    assert [e.get("action") for e in server.wait(2)] == ["second", None]


def test_an_uncaught_error_in_a_scope(server, run):
    done = run("""
        with webalert.scope("import-prices"):
            webalert.set_tag("n", 1)
            raise ValueError("the end")
    """)
    assert done.returncode == 1 and "ValueError: the end" in done.stderr
    e = server.wait()[0]
    assert (e["action"], e["tags"], e["handled"], e["level"]) == ("import-prices", {"n": "1"}, False, "fatal")


def test_capture_without_an_error_takes_the_one_being_handled(sdk, server):
    try:
        price("c")
    except KeyError:
        sdk.capture()
    assert sdk.capture() is None
    assert server.wait()[0]["errors"][0]["type"] == "KeyError"


def test_an_error_that_was_never_raised_says_where_it_was_sent_from(sdk, server):
    sdk.capture(ValueError("made here"))
    frames = server.wait()[0]["errors"][0]["frames"]
    assert frames[-1]["function"] == "test_an_error_that_was_never_raised_says_where_it_was_sent_from"


def test_logging(sdk, server):
    log = logging.getLogger("shop")
    log.setLevel(logging.INFO)
    log.info("started %s", 1)
    log.error("no error here")
    try:
        price("d")
    except KeyError:
        log.exception("could not price %s", "d")
    e = server.wait()[0]
    assert e["message"] == "could not price d" and e["extra"] == {"logger": "shop"}
    assert [(b["message"], b["level"]) for b in e["breadcrumbs"]] == [("started 1", "info"), ("no error here", "error")]
    sdk.flush()
    assert len(server.events) == 1


def test_one_error_seen_in_many_places_is_sent_once(sdk, server):
    log = logging.getLogger("shop")
    try:
        try:
            price("e")
        except KeyError as exc:
            sdk.capture(exc)
            log.exception("logged")
            raise
    except KeyError:
        log.exception("logged again")
    sdk.flush()
    assert len(server.events) == 1


def test_an_error_in_a_thread(sdk, server):
    t = threading.Thread(target=price, args=("f",), name="pricer")
    t.start()
    t.join()
    e = server.wait()[0]
    assert e["handled"] is False and e["extra"] == {"thread": "pricer"}


def test_a_recursion_and_a_syntax_error(sdk, server):
    def deep():
        return deep()
    try:
        deep()
    except RecursionError as exc:
        sdk.capture(exc)
    try:
        compile("a = = 1", "/app/shop/rules.py", "exec")
    except SyntaxError as exc:
        sdk.capture(exc)
    a, b = server.wait(2)
    assert len(a["errors"][0]["frames"]) == 100
    assert b["errors"][0]["frames"][-1] == {"file": "/app/shop/rules.py", "line": 1, "code": "a = = 1"}


def test_an_exception_group_is_about_what_it_holds(sdk, server):
    class Group(Exception):                 # ExceptionGroup itself is in Python since 3.11
        exceptions = ()
    try:
        try:
            price("g")
        except KeyError as exc:
            group = Group("unhandled errors in a TaskGroup (1 sub-exception)")
            group.exceptions = (exc,)
            raise group                     # the KeyError is its context too, as in anyio
    except Group as exc:
        sdk.capture(exc)
    assert [e["type"] for e in server.wait()[0]["errors"]] == ["test_events.test_an_exception_group_is_about_what_it_holds.<locals>.Group", "KeyError"]


def test_before_send(sdk, server):
    def change(event, error):
        if isinstance(error, KeyError):
            return None
        event["tags"] = {"changed": "yes"}
        return event
    sdk.start(before_send=change)
    for error in (KeyError("x"), ValueError("y")):
        sdk.capture(error)
    assert [e["tags"] for e in server.wait()] == [{"changed": "yes"}]

    sdk.start(before_send=lambda event, error: 1 / 0)
    assert sdk.capture(ValueError("not sent unseen")) is None


def test_secrets_never_leave(sdk, server):
    sdk.capture("login with token=abc123 failed for jo@shop.dk from 8.8.8.8", extra={
        "password": "hunter22", "note": "Bearer abcdefghijkl", "card": "4242 4242 4242 4242"})
    sent = json.dumps(server.wait()[0])
    for secret in ("hunter22", "abc123", "jo@shop.dk", "8.8.8.8", "abcdefghijkl", "4242 4242"):
        assert secret not in sent, secret
    assert "login with" in sent
    sdk.start(keep=["vars", "user", "ip"])
    try:
        shop, api_key = {"id": 4, "token": "t0k"}, "k3y"
        raise ValueError("jo@shop.dk from 8.8.8.8 {}".format(len(api_key) + len(shop)))
    except ValueError as exc:
        sdk.capture(exc)
    e = server.wait(2)[1]
    variables = e["errors"][0]["frames"][-1]["vars"]
    assert variables["shop"] == {"id": "4", "token": "[hidden]"} and variables["api_key"] == "[hidden]"
    assert e["errors"][0]["message"].startswith("jo@shop.dk from 8.8.8.8")


@pytest.mark.skipif(not os.path.exists(SHARED), reason="not in the repository")
def test_the_scrubbing_every_sdk_must_do():
    with open(os.path.join(SHARED, "scrub.json"), encoding="utf-8") as f:
        cases = json.load(f)
    for case in cases["text"]:
        assert _scrub.text(case["in"], frozenset(case.get("keep", ()))) == case["out"], case["in"]
    for case in cases["value"]:
        assert _scrub._any(case["in"], frozenset(case.get("keep", ()))) == case["out"], case["in"]


def test_release_and_environment_come_from_the_environment(monkeypatch):
    for name in _client._COMMIT + _client._RELEASE + _client._ENVIRONMENT:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("GIT_SHA", "0123456789abcdef0123456789abcdef01234567")
    monkeypatch.setenv("APP_ENV", "staging")
    always = _client.Client("https://k@errors.example/a", None, None, None, "web-1", (), None).always
    assert (always["release"], always["commit"][:4], always["environment"], always["server"]) == (
        "0123456789ab", "0123", "staging", "web-1")
    monkeypatch.delenv("APP_ENV")
    assert _client.Client("https://k@errors.example/a", None, None, None, "web-1", (), None).always["environment"] == "production"


def test_types_are_named_as_python_prints_them():
    class Local(Exception):
        pass
    assert _frames.type_of(ValueError()) == "ValueError"
    assert _frames.type_of(Local()).startswith("test_events.test_types_are")
    assert _frames.type_of(json.JSONDecodeError("a", "b", 0)) == "json.decoder.JSONDecodeError"
