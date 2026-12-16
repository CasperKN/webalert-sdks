# webalert-sdk

Sends your Python app's errors to [Webalert](https://web-alert.io). One line to set up, no dependencies, Python 3.8 and
later.

```sh
pip install webalert-sdk
```

```python
import webalert

webalert.init("https://<key>@errors.web-alert.io/<app id>")
```

Webalert shows the address when you add your app under Errors. You can also leave it out of your code and set
`WEBALERT_ERRORS`. With no address nothing is sent, so leave it unset on your own machine.

To see that it works:

```sh
python -m webalert "https://<key>@errors.web-alert.io/<app id>"
```

## What is sent

Every error nothing caught, errors in threads, and everything you log with `logger.exception()` or `exc_info=True`.
Django, Flask, FastAPI, Starlette and Celery are found by themselves, whether you import them before or after. An error
comes with its trace, the lines of code around it, the request or task, and the log lines just before it.

Answers your app means to give, such as a 404 or a Celery `Retry`, are not errors and are not sent.

For another framework, wrap the app: `application = webalert.wsgi(application)` or `app = webalert.asgi(app)`.

## Saying more

```python
webalert.capture(error)                    # one you caught; with no argument, the one being handled
webalert.capture("Stock is negative", level="warning", extra={"sku": sku})
webalert.set_user(user.id)                 # for this request or task
webalert.set_tag("plan", "business")       # a short value shown with the error
webalert.add_breadcrumb("cart was emptied")

with webalert.scope("import-prices"):      # work that is neither a request nor a Celery task
    ...

webalert.flush()                           # before the process is frozen, as at the end of an AWS Lambda call
```

## Options

| `init(...)` | From the environment | |
|---|---|---|
| `address` | `WEBALERT_ERRORS` | Empty: nothing is sent |
| `release` | `WEBALERT_RELEASE` | The version that runs |
| `commit` | `WEBALERT_COMMIT`, and the names most hosts and CI systems use | Its full git commit |
| `environment` | `WEBALERT_ENVIRONMENT`, `ENVIRONMENT`, `APP_ENV` | `production` |
| `server` | `WEBALERT_SERVER` | The host name, when you leave it out |
| `tags` | | Short values on every error |
| `keep` | | What not to take out (below) |
| `before_send` | | `f(event, error)`: change the event and return it, or return `None` to not send it |

## What is never sent

Passwords, tokens, keys, card numbers and sign-in headers are taken out before anything leaves your app. So are
cookies, IP addresses, e-mail addresses in text and local variables, unless you keep them:
`keep=["cookies", "ip", "user", "vars"]`. Request bodies are never read.

## What it does to your app

- It never raises an error into your app, and never makes a request wait: sending happens in a thread of its own.
- At most 100 errors wait to be sent. More than that are dropped, and your log says how many.
- The same error is sent five times a minute. After that it is counted, and the count is sent.
- When Webalert cannot be reached it tries again for five minutes.
- When your app ends it waits at most two seconds for what is left.

MIT license.
