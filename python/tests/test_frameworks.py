"""
Each framework as an app would use it, in a process of its own: init() is the only line about Webalert, before or after
the framework is imported. Skipped where a framework is not installed (run.sh installs them all).
"""
import importlib.util
import os
import signal
import subprocess
import sys
import time

import pytest

from conftest import SRC


def needs(name):
    return pytest.mark.skipif(importlib.util.find_spec(name) is None, reason=name + " is not installed")


FLASK = """
    {first}
    from flask import Flask, abort, request
    {last}
    import logging
    app = Flask("shop")

    @app.route("/orders/<int:n>", methods=["GET", "POST"])
    def order(n):
        webalert.set_user(n)
        logging.getLogger("shop").warning("looking up %s", n)
        raise ValueError("order %s" % n)

    @app.route("/missing")
    def missing(): abort(404)

    @app.route("/stream")
    def stream():
        def rows():
            yield "a"
            raise KeyError("row")
        return app.response_class(rows())

    c = app.test_client()
    assert c.get("/orders/7?token=abc&page=2", headers={{"Authorization": "Bearer x", "Accept": "text/html"}}).status_code == 500
    assert c.get("/missing").status_code == 404
    try: c.get("/stream").data
    except KeyError: pass
    webalert.capture("after")
"""


@needs("flask")
@pytest.mark.parametrize("first", [True, False])
def test_flask(run, server, first):
    init = "import webalert; webalert.init({!r})".format(server.address)
    done = run(FLASK.format(first=init if first else "", last="" if first else init), init=False)
    assert done.returncode == 0, done.stderr
    assert "order 7" in done.stderr                         # Flask's own log of it is still there
    e, stream, after = server.wait(3)
    assert e["action"] == "GET /orders/<int:n>" and e["handled"] is False and e["user"] == {"id": "7"}
    assert e["request"]["method"] == "GET" and e["request"]["url"] == "http://localhost/orders/7"
    assert e["request"]["query"] == "token=[hidden]&page=2"
    assert e["request"]["headers"]["Authorization"] == "[hidden]" and e["request"]["headers"]["Accept"] == "text/html"
    assert [b["message"] for b in e["breadcrumbs"]] == ["looking up 7"]
    assert stream["errors"][0]["type"] == "KeyError" and stream["action"] == "GET /stream"
    # Nothing of a request stays behind
    assert "user" not in after and "action" not in after and "request" not in after
    assert len(server.events) == 3


DJANGO = """
import os, sys, types, asyncio
settings = types.ModuleType("shop_settings")
sys.modules["shop_settings"] = settings
exec('''
import webalert
webalert.init({address!r})
SECRET_KEY = "x"
DEBUG = False
ALLOWED_HOSTS = ["*"]
ROOT_URLCONF = "shop_urls"
MIDDLEWARE = ["django.middleware.common.CommonMiddleware"]
LOGGING_CONFIG = "logging.config.dictConfig"
''', settings.__dict__)
urls = types.ModuleType("shop_urls")
sys.modules["shop_urls"] = urls
exec('''
from django.http import Http404, HttpResponse
from django.urls import path, re_path
def order(request, pk):
    class Person: pk = 12
    request._cached_user = Person()
    raise ValueError("order %s" % pk)
async def later(request): raise KeyError("later")
def missing(request): raise Http404()
urlpatterns = [path("orders/<int:pk>/", order), re_path(r"^later/$", later), path("missing/", missing)]
''', urls.__dict__)
os.environ["DJANGO_SETTINGS_MODULE"] = "shop_settings"
import io
from django.core.wsgi import get_wsgi_application
from django.core.asgi import get_asgi_application
app = get_wsgi_application()
def get(path):
    out = []
    env = {{"REQUEST_METHOD": "GET", "PATH_INFO": path, "SERVER_NAME": "shop.example", "SERVER_PORT": "80",
           "wsgi.input": io.BytesIO(), "wsgi.url_scheme": "http", "wsgi.errors": sys.stderr, "HTTP_COOKIE": "sessionid=1"}}
    body = app(env, lambda status, headers, exc=None: out.append(status))
    b"".join(body); body.close()
    return out[0]
print(get("/orders/4/"), get("/missing/"), get("/later/"), sep="|")
async def ask():
    sent, asked = [], []
    async def receive():
        asked.append(1)
        if len(asked) > 1: await asyncio.sleep(60)
        return {{"type": "http.request", "body": b"", "more_body": False}}
    async def send(m): sent.append(m)
    await get_asgi_application()({{"type": "http", "method": "GET", "path": "/orders/5/", "query_string": b"a=1", "headers": [(b"host", b"shop.example")],
        "scheme": "https", "http_version": "1.1", "asgi": {{"version": "3.0"}}}}, receive, send)
    return sent[0]["status"]
print(asyncio.run(ask()))
"""


@needs("django")
def test_django(run, server):
    done = run(DJANGO.format(address=server.address), init=False)
    assert done.returncode == 0, done.stderr
    assert done.stdout.split("\n")[0] == ("500 Internal Server Error|404 Not Found|500 Internal Server Error")
    assert done.stdout.split("\n")[1] == "500"
    a, b, c = server.wait(3)
    assert a["action"] == "GET /orders/<int:pk>/" and a["user"] == {"id": "12"} and a["handled"] is False
    assert a["request"]["url"] == "http://shop.example/orders/4/" and a["request"]["headers"]["Cookie"] == "[hidden]"
    assert b["action"] == "GET /later/$" and b["errors"][0]["type"] == "KeyError"
    assert c["request"] == {"method": "GET", "url": "https://shop.example/orders/5/", "query": "a=1",
                            "headers": {"Host": "shop.example"}}
    assert len(server.events) == 3


FASTAPI = """
    {first}
    from fastapi import APIRouter, FastAPI, HTTPException
    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.testclient import TestClient
    {last}
    app = FastAPI()
    router = APIRouter(prefix="/v1")

    @app.middleware("http")
    async def timing(request, call_next): return await call_next(request)

    @router.get("/orders/{{n}}")
    def order(n: int):
        webalert.set_tag("order", n)
        raise ValueError("order %s" % n)

    @router.get("/later")
    async def later(): raise KeyError("later")

    @app.get("/missing")
    def missing(): raise HTTPException(404)

    app.include_router(router)
    c = TestClient(app, raise_server_exceptions=False)
    print(c.get("/v1/orders/7").status_code, c.get("/missing").status_code, c.get("/v1/later").status_code, c.get("/v1/orders/x").status_code)
"""


@needs("fastapi")
@pytest.mark.parametrize("first", [True, False])
def test_fastapi(run, server, first):
    init = "import webalert; webalert.init({!r})".format(server.address)
    done = run(FASTAPI.format(first=init if first else "", last="" if first else init), init=False)
    assert done.stdout == "500 404 500 422\n", done.stderr
    a, b = server.wait(2)
    assert a["action"] == "GET /v1/orders/{n}" and a["tags"] == {"order": "7"} and a["handled"] is False
    assert a["errors"][-1]["frames"][-1]["function"] == "order"
    assert b["action"] == "GET /v1/later" and "tags" not in b
    assert len(server.events) == 2


@needs("starlette")
def test_starlette(run, server):
    done = run("""
        from starlette.applications import Starlette
        from starlette.routing import Route
        from starlette.testclient import TestClient
        async def order(request): raise ValueError("order")
        app = Starlette(routes=[Route("/orders/{n}", order)])
        print(TestClient(app, raise_server_exceptions=False).get("/orders/7").status_code)
    """)
    assert done.stdout == "500\n", done.stderr
    assert server.wait()[0]["action"] == "GET /orders/{n}"


CELERY = """
import os, webalert
webalert.init({address!r})
from celery import Celery
here = {here!r}
app = Celery("shop", broker="filesystem://", backend="file://" + here + "/results")
app.conf.update(broker_transport_options={{"data_folder_in": here + "/q", "data_folder_out": here + "/q",
                                           "processed_folder": here + "/done"}}, task_default_queue="shop",
                worker_max_tasks_per_child={per_child!r}, broker_connection_retry_on_startup=True)

class Expected(Exception): pass

@app.task(name="shop.charge")
def charge(n):
    webalert.set_tag("order", n)
    raise ValueError("order %s" % n)

@app.task(name="shop.fine")
def fine(): return 1

@app.task(name="shop.expected", throws=(Expected,))
def expected(): raise Expected("known")

@app.task(name="shop.retried", bind=True, max_retries=1, default_retry_delay=0)
def retried(self):
    try: raise KeyError("flaky")
    except KeyError as exc: raise self.retry(exc=exc)

@app.task(name="shop.logged")
def logged():
    webalert.capture("from a good task")
"""


@needs("celery")
@pytest.mark.skipif(sys.platform == "win32", reason="Celery does not run on Windows")
@pytest.mark.parametrize("pool,per_child", [("prefork", None), ("prefork", 1), ("solo", None), ("threads", None)])
def test_celery(server, tmp_path, pool, per_child):
    for d in ("q", "done", "results"):
        (tmp_path / d).mkdir()
    (tmp_path / "shopapp.py").write_text(CELERY.format(address=server.address, here=str(tmp_path), per_child=per_child))
    env = dict(os.environ, PYTHONPATH=SRC + os.pathsep + str(tmp_path))
    ask = ("import shopapp as s; [s.charge.delay(n) for n in (1, 2)]; s.fine.delay(); s.expected.delay(); "
           "s.retried.delay(); s.logged.delay()")
    subprocess.run([sys.executable, "-c", ask], env=env, cwd=str(tmp_path), check=True, timeout=60)
    with open(str(tmp_path / "log"), "w") as log:
        worker = subprocess.Popen([sys.executable, "-m", "celery", "-A", "shopapp", "worker", "-P", pool, "-c", "2", "-l", "info",
                                   "--without-gossip", "--without-mingle"],
                                  env=env, cwd=str(tmp_path), stdout=log, stderr=log)
        try:
            server.wait(4, seconds=40)
            time.sleep(1)
        finally:
            worker.send_signal(signal.SIGTERM)
            try:
                worker.wait(10)
            except subprocess.TimeoutExpired:
                # Celery now and then never stops with max_tasks_per_child=1, also without Webalert in it
                worker.kill()
                worker.wait()
    said = (tmp_path / "log").read_text()
    found = sorted((e.get("action"), e["errors"][0]["type"] if e.get("errors") else e["message"],
                    (e.get("tags") or {}).get("order")) for e in server.events)
    assert found == [("shop.charge", "ValueError", "1"), ("shop.charge", "ValueError", "2"),
                     ("shop.logged", "from a good task", None), ("shop.retried", "KeyError", None)], said
    charge = next(e for e in server.events if e["action"] == "shop.charge")
    assert charge["handled"] is False and charge["extra"]["task_id"] and "args" not in charge["extra"]
    assert charge["errors"][0]["frames"][-1]["function"] == "charge"
    assert "raised unexpected: ValueError" in said          # Celery's own log of it is still there


def test_any_wsgi_and_asgi_app(sdk, server):
    import asyncio

    def app(environ, start_response):
        raise ValueError("wsgi")

    async def aapp(scope, receive, send):
        raise ValueError("asgi")

    with pytest.raises(ValueError):
        sdk.wsgi(app)({"REQUEST_METHOD": "POST", "PATH_INFO": "/a", "HTTP_HOST": "x"}, None)
    with pytest.raises(ValueError):
        asyncio.run(sdk.asgi(aapp)({"type": "http", "method": "PUT", "path": "/b", "headers": []}, None, None))
    a, b = server.wait(2)
    assert (a["action"], b["action"]) == ("POST /a", "PUT /b")


def test_a_file_response_stays_the_servers(sdk):
    class FileWrapper:
        def __iter__(self):
            return iter([b"x"])
    body = FileWrapper()
    out = sdk.wsgi(lambda e, s: body)({"wsgi.file_wrapper": FileWrapper}, None)
    assert out is body


@needs("gevent")
def test_gevent(run, server):
    done = run("""
        from gevent import monkey; monkey.patch_all()
        import gevent, webalert
        webalert.init(%r)
        def work(n):
            with webalert.scope("job %%d" %% n):
                gevent.sleep(0.01)
                webalert.capture("in %%d" %% n)
        gevent.joinall([gevent.spawn(work, n) for n in range(5)])
    """ % server.address, init=False)
    assert done.returncode == 0, done.stderr
    assert sorted((e["action"], e["message"]) for e in server.wait(5)) == [("job %d" % n, "in %d" % n) for n in range(5)]
