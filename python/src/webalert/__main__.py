"""python -m webalert <address>: send a test error and say what happened."""
import os
import sys

from . import _client


class WebalertTestError(Exception):
    pass


def _fail() -> None:
    raise WebalertTestError("This is a test from python -m webalert")


def main() -> int:
    if len(sys.argv) > 2 or sys.argv[1:2] in (["-h"], ["--help"]):
        print(__doc__)
        return 2
    _client.init(sys.argv[1] if len(sys.argv) > 1 else None)
    client = _client.client()
    if client is None:
        if len(sys.argv) < 2 and not os.environ.get("WEBALERT_ERRORS"):     # a wrong one was said by init()
            print("Give the address Webalert showed when you added your app, or set WEBALERT_ERRORS.\n"
                  "It looks like https://<key>@errors.web-alert.io/<app id>")
        return 2
    try:
        _fail()
    except WebalertTestError as exc:
        _client.capture(exc)
    _client.flush(10)
    if client.sender.last_answer == 202:
        print("Sent. It shows up in Webalert within a few seconds.")
        return 0
    answer = client.sender.last_answer
    if not answer:
        print("There was no answer from {}.".format(client.sender.url))
    elif answer in (404, 408, 429) or answer >= 500:     # the rest were said, with why, when the answer came
        print("Webalert answered {}. Try again in a moment.".format(answer))
    return 1


if __name__ == "__main__":
    sys.exit(main())
