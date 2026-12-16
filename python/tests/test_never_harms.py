"""What an SDK in a customer's production process must and must never do."""
import logging
import os
import sys
import threading
import time

import pytest

import webalert
from webalert import _client, _send


def fail(n=0):
    raise ValueError("bad {}".format(n))


def send(sdk, n):
    """Different errors: each from a place of its own."""
    for i in range(n):
        try:
            exec(compile("raise ValueError({})".format(i), "/app/shop/e{}.py".format(i), "exec"), {})
        except ValueError as exc:
            sdk.capture(exc)


# --- It never breaks the app ---

@pytest.mark.parametrize("address", ["", None, "nonsense", "https://errors.web-alert.io/no-key", "ftp://k@x/y", "https://",
                                     "http://k@[::1/x"])
def test_a_wrong_address(address, monkeypatch):
    monkeypatch.delenv("WEBALERT_ERRORS", raising=False)
    webalert.init(address)
    assert webalert.capture(ValueError("x")) is None
    webalert.set_user(1), webalert.set_tag("a", 1), webalert.add_breadcrumb("x")
    assert webalert.flush() is True


def test_hostile_values(sdk, server):
    class Nasty(Exception):
        def __str__(self):
            raise RuntimeError("no text")

        __repr__ = __str__

    loop = {}
    loop["self"] = loop
    sdk.start(keep=["vars"])
    try:
        nasty = Nasty()
        raise nasty
    except Nasty as exc:
        sdk.capture(exc, tags={1: nasty}, extra={"loop": loop, "nan": float("nan"), "bytes": b"\xff", "lone": "\ud800"})
        sdk.capture(exc, tags={1: 2}, extra={"loop": loop, "nan": float("nan"), "bytes": b"\xff", "lone": "\ud800"})
    sdk.capture(RuntimeError("after"), user={"id": "ok"}, extra={"loop": loop, "nan": float("nan"), "bytes": b"\xff",
                                                                 "lone": "\ud800"})
    assert server.wait()[-1]["errors"][-1]["message"] == "after"


def test_nobody_answers(sdk):
    sdk.init("http://k@127.0.0.1:9/app")
    began = time.time()
    send(sdk, 20)
    assert time.time() - began < 1
    assert sdk.flush(0.5) is False and time.time() - began < 2


# --- It never slows a request ---

def test_a_slow_webalert_costs_the_app_nothing(sdk, server):
    server.delay = 3
    began = time.time()
    send(sdk, 50)
    assert time.time() - began < 1


def test_a_full_queue_drops_and_says_so(sdk, server, caplog, monkeypatch):
    server.answers = [(503, {"Retry-After": "1"})]
    send(sdk, 1)
    time.sleep(0.6)                     # it is out of the queue, waiting to be sent again
    send(sdk, 130)
    sdk.flush(10)
    assert len(server.events) <= 1 + _send.QUEUE_MAX
    assert len(server.events) >= _send.QUEUE_MAX - 1
    assert any("too many came at once" in r.getMessage() for r in caplog.records)


# --- It repeats little ---

def test_the_same_error_over_and_over_is_counted(sdk, server):
    began = time.time()
    for i in range(20_000):
        try:
            fail(i)
        except ValueError as exc:
            sdk.capture(exc)
    each = (time.time() - began) / 20_000
    assert sdk.flush(5)
    assert len(server.events) < 10
    assert sum(e.get("count", 1) for e in server.events) == 20_000
    assert max(e.get("count", 1) for e in server.events) <= 10_000
    assert len({e["id"] for e in server.events}) == len(server.events)
    assert each < 0.0005, "{:.6f} s for each of a storm".format(each)


def test_the_count_comes_after_its_minute(sdk, server, monkeypatch):
    monkeypatch.setattr(_client, "REPEAT_S", 1)
    for i in range(8):
        try:
            fail()
        except ValueError as exc:
            sdk.capture(exc)
    events = server.wait(6)
    assert [e.get("count", 1) for e in events] == [1, 1, 1, 1, 1, 3]


# --- What Webalert answers ---

def test_a_retry_is_the_same_request(sdk, server):
    server.answers = [(404, {}), (500, {}), (202, {})]
    send(sdk, 2)
    server.wait(2)
    first = [events[0]["id"] for _, events, _, _ in server.requests]
    assert len(first) == 3 and len(set(first)) == 1


def test_told_to_wait_it_waits(sdk, server):
    server.answers = [(429, {"Retry-After": "2"})]
    send(sdk, 1)
    began = time.time()
    server.wait(1)
    assert time.time() - began > 1.5


def test_too_large_is_sent_smaller(sdk, server):
    server.answers = [(413, {}), (413, {}), (202, {}), (202, {})]
    sdk.capture("big", extra={"a": "x"})
    sdk.capture("small")
    events = server.wait(2)
    assert "extra" not in events[0] and events[0]["message"] == "big" and events[1]["message"] == "small"


def test_a_refused_key_stops_and_says_so_once(sdk, server, caplog):
    server.answers = [(403, {})] * 5
    send(sdk, 1)
    sdk.flush(5)
    send(sdk, 5)
    sdk.flush(1)
    assert len(server.requests) == 1
    assert [r.getMessage() for r in caplog.records if r.name == "webalert"] == ["webalert: errors are not sent. said why"]


def test_the_key_does_not_follow_a_redirect(sdk, server):
    server.answers = [(302, {"Location": server.address.replace("wep_key@", "") + "/elsewhere"})]
    send(sdk, 1)
    sdk.flush(3)
    assert len(server.requests) == 1


# --- It stays out of the way ---

def test_earlier_handlers_still_run(run, server):
    done = run("""
        import sys
        def mine(kind, error, trace): print("mine", error)
        sys.excepthook = mine
        import webalert
        webalert.init(%r)
        raise ValueError("x")
    """ % server.address, init=False)
    assert done.stdout == "mine x\n" and done.returncode == 1
    assert server.wait()[0]["level"] == "fatal"


def test_logging_that_is_set_up_later_still_works(run, server):
    done = run("""
        import logging, logging.config
        logging.config.dictConfig({"version": 1, "handlers": {"c": {"class": "logging.StreamHandler"}},
                                   "root": {"handlers": ["c"], "level": "INFO"}})
        try: 1 / 0
        except ZeroDivisionError: logging.exception("later")
    """)
    assert "later" in done.stderr and "ZeroDivisionError" in done.stderr
    assert server.wait()[0]["message"] == "later"


def test_nothing_is_imported_that_the_app_does_not_use(run):
    done = run("import sys; print(sorted(m for m in ('django', 'flask', 'starlette', 'celery') if m in sys.modules))")
    assert done.stdout.strip() == "[]", done.stderr


# --- A normal exit sends what is queued, and waits at most two seconds ---

def test_an_error_that_ends_the_process(run, server):
    done = run("raise ValueError('the end')")
    assert "ValueError: the end" in done.stderr
    e = server.wait()[0]
    assert e["handled"] is False and e["level"] == "fatal"


def test_repeats_are_sent_at_the_exit(run, server):
    run("""
        for i in range(50):
            try: raise ValueError(i)
            except ValueError as exc: webalert.capture(exc)
    """)
    assert sum(e.get("count", 1) for e in server.events) == 50


def test_an_exit_is_not_held_up(run, server):
    server.delay = 30
    began = time.time()
    run("webalert.capture('x')")
    assert 1.5 < time.time() - began < 6


def test_an_exit_without_errors_is_quick(run, server):
    quick = run("import time; b = time.time(); webalert.flush(); print(time.time() - b)")
    assert float(quick.stdout) < 0.05


def test_an_error_in_an_exit_handler(run, server):
    run("""
        import atexit
        def last():
            try: 1 / 0
            except ZeroDivisionError as exc: webalert.capture(exc)
        atexit.register(last)
    """)
    assert server.wait()[0]["errors"][0]["type"] == "ZeroDivisionError"


# --- After a fork, in threads and in async code ---

@pytest.mark.skipif(not hasattr(os, "fork"), reason="no fork here")
def test_after_a_fork(run, server):
    done = run("""
        import os, sys, warnings
        warnings.simplefilter("ignore")
        webalert.capture("before the fork")
        children = []
        for i in range(3):
            pid = os.fork()
            if pid == 0:
                webalert.capture("in child %d" % i)
                sys.exit(0)
            children.append(pid)
        for pid in children: os.waitpid(pid, 0)
    """)
    assert done.returncode == 0, done.stderr
    assert sorted(e["message"] for e in server.wait(4)) == ["before the fork", "in child 0", "in child 1", "in child 2"]
    assert len(server.events) == 4


def test_multiprocessing(run, server):
    run("""
        import multiprocessing
        def work(n): webalert.capture("in process %d" % n)
        if __name__ == "__main__":
            how = "fork" if "fork" in multiprocessing.get_all_start_methods() else "spawn"
            ps = [multiprocessing.get_context(how).Process(target=work, args=(i,)) for i in range(2)]
            [p.start() for p in ps]; [p.join() for p in ps]
    """)
    assert sorted(e["message"] for e in server.wait(2)) == ["in process 0", "in process 1"]


def test_many_threads(sdk, server):
    def work(n):
        with sdk.scope("job {}".format(n)):
            sdk.set_tag("n", n)
            time.sleep(0.01)
            sdk.capture("thread {}".format(n))
    threads = [threading.Thread(target=work, args=(n,)) for n in range(40)]
    [t.start() for t in threads], [t.join() for t in threads]
    for e in server.wait(40):
        assert e["action"] == "job " + e["tags"]["n"] and e["message"] == "thread " + e["tags"]["n"]


def test_async_tasks_do_not_mix(sdk, server):
    import asyncio

    async def work(n):
        with sdk.scope("task {}".format(n)):
            sdk.set_tag("n", n)
            await asyncio.sleep(0.01)
            sdk.capture("async {}".format(n))

    async def forgotten():
        raise ValueError("nobody awaited this")

    async def main():
        await asyncio.gather(*(work(n) for n in range(20)))
        asyncio.ensure_future(forgotten())
        await asyncio.sleep(0.01)
        import gc
        gc.collect()

    asyncio.run(main())
    events = server.wait(21)
    for e in events:
        if "tags" in e:
            assert e["action"] == "task " + e["tags"]["n"] and e["message"] == "async " + e["tags"]["n"]
    assert [e for e in events if e.get("errors")][0]["errors"][0]["message"] == "nobody awaited this"


def test_capture_inside_before_send_does_not_loop(sdk, server):
    def change(event, error):
        logging.getLogger("shop").exception("inside")
        webalert.capture(ValueError("inside"))
        return event
    sdk.start(before_send=change)
    sdk.capture("once")
    sdk.flush()
    assert len(server.events) == 1


def test_the_test_command(server):
    import subprocess

    def ask(*args):
        env = dict(os.environ, PYTHONPATH=os.path.join(os.path.dirname(__file__), "..", "src"), WEBALERT_ERRORS="")
        done = subprocess.run([sys.executable, "-m", "webalert"] + list(args), stdout=subprocess.PIPE, env=env,
                              stderr=subprocess.STDOUT, universal_newlines=True, timeout=60)
        return done.returncode, done.stdout.strip()
    assert ask(server.address) == (0, "Sent. It shows up in Webalert within a few seconds.")
    assert server.wait()[0]["errors"][0]["type"].endswith("WebalertTestError")
    server.answers = [(403, {})]
    assert ask(server.address) == (1, "webalert: errors are not sent. said why")
    code, said = ask("nonsense")            # said once, not twice
    assert code == 2 and "address is wrong" in said and len(said.splitlines()) == 1, said
    code, said = ask()
    assert code == 2 and said.startswith("Give the address")
