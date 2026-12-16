"""
What is taken out of an event before it leaves the process. Webalert does the same again when it arrives.

Always: values whose name or look says secret (passwords, tokens, keys, card numbers). Unless init(keep=...) names
them: cookies, IP addresses, local variables ("vars"), and e-mail addresses in text ("user"). Private addresses
(10.0.0.5) stay: they say which server did not answer, not who a person is.

Webalert has the same rules, and shared/scrub.json holds the cases every one of them must pass.
"""
import ipaddress
import re
from typing import Any, FrozenSet

HIDDEN = "[hidden]"
KEEP = ("cookies", "ip", "vars", "user")

_SECRET_NAME = re.compile(
    r"pass(?:word|wd|phrase|code)?$|^pwd$|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|encryption[_-]?key|"
    r"auth(?:orization)?$|credential|^session|session(?:id|_id|key)$|signature|^sig$|csrf|xsrf|jwt|^pin$|^otp$|"
    r"card[_-]?(?:number|no)|^cvv|^cvc|iban|^ssn$|dsn$|connection[_-]?string", re.I)
# Names that match above and hold no secret
_HARMLESS = re.compile(r"(?:max|min|num|total|prompt|completion|input|output)_?tokens$|^tokens(?:_used)?$", re.I)
_COOKIE_NAME = re.compile(r"cookie", re.I)
_IP_NAME = re.compile(r"^(?:ip|ip[_-]?addr(?:ess)?|remote[_-]?addr|client[_-]?ip|x-forwarded-for|x-real-ip|forwarded|"
                      r"cf-connecting-ip|true-client-ip)$", re.I)

# (what a text must have for the pattern to be worth trying, the pattern, what to put): most text has none of it
_TEXT = [
    (("-----BEGIN",), re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)", re.S),
     HIDDEN),
    (("://",), re.compile(r"\b([a-zA-Z][a-zA-Z0-9+.-]{0,30}://)[^\s/@'\"]{1,300}@"), r"\1" + HIDDEN + "@"),
    (("earer ", "EARER ", "asic ", "ASIC "), re.compile(r"\b(bearer|basic)\s+[a-z0-9\-._~+/]{8,}=*", re.I),
     r"\1 " + HIDDEN),
    (("eyJ",), re.compile(r"\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?"), HIDDEN),
    (("AKIA", "ASIA", "_live_", "_test_", "sk-", "gh", "glpat-", "xox", "wae_", "AIza"), re.compile(
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:sk|pk|rk)_(?:live|test)_\w{10,}|\bsk-[\w-]{20,}|\bgh[pousr]_\w{20,}|"
        r"\bgithub_pat_\w{20,}|\bglpat-[\w-]{15,}|\bxox[abprs]-[\w-]{10,}|\bwae_\w{10,}|\bAIza[\w-]{30,}"), HIDDEN),
    # password=..., "api_key": "...", token: ...
    ((":", "="), re.compile(
        r"(?i)\b([\w.-]{0,40}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|"
        r"private[_-]?key|session[_-]?id)[\w.-]{0,40}[\"']?\s{0,4}[=:]\s{0,4})"
        r"(\"[^\"]*\"?|'[^']*'?|[^\s,;&\"'()\[\]{}]+)"), None),
]
_CARD = re.compile(r"(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])")
_EMAIL = re.compile(r"\b[a-z0-9._%+-]{1,64}@(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\b", re.I)
_IPV4 = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)")
_IPV6 = re.compile(r"(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])", re.I)


def _is_card(digits: str) -> bool:
    digits = re.sub(r"\D", "", digits)
    if len(set(digits)) < 2 or digits[0] not in "23456":
        return False
    total = 0
    for i, d in enumerate(reversed(digits)):
        n = int(d) * (2 if i % 2 else 1)
        total += n - 9 if n > 9 else n
    return total % 10 == 0


def _public(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_global
    except ValueError:
        return False


def _value(m: "re.Match") -> str:
    """`token=abc` hides the value; `token: unexpected end` in a parser's message is words, not a value."""
    name, value = m.group(1), m.group(2)
    if value[:1] not in "\"'" and ":" in name[-3:] and name[-1:] == " " and value.isalpha() and value.islower():
        return m.group(0)
    return name + HIDDEN


def text(value: str, keep: FrozenSet[str] = frozenset()) -> str:
    """Text without the secrets in it."""
    if value.isalpha():
        return value
    for signs, pattern, put in _TEXT:
        if any(sign in value for sign in signs):
            value = pattern.sub(put if put is not None else _value, value)
    if len(value) >= 13:
        value = _CARD.sub(lambda m: HIDDEN if _is_card(m.group(0)) else m.group(0), value)
    if "user" not in keep and "@" in value:
        value = _EMAIL.sub("[e-mail]", value)
    if "ip" not in keep and len(value) >= 4:
        value = _IPV4.sub(lambda m: "[ip]" if _public(m.group(0)) else m.group(0), value)
        if value.count(":") > 1:
            value = _IPV6.sub(lambda m: "[ip]" if _public(m.group(0)) else m.group(0), value)
    return value


def _hidden_name(name: str, keep: FrozenSet[str]) -> bool:
    if _SECRET_NAME.search(name) and not _HARMLESS.search(name):
        return True
    if "cookies" not in keep and _COOKIE_NAME.search(name):
        return True
    return "ip" not in keep and bool(_IP_NAME.match(name))


def _any(value: Any, keep: FrozenSet[str]) -> Any:
    if isinstance(value, str):
        return text(value, keep)
    if isinstance(value, list):
        # [["authorization", "Bearer x"], ...]: headers as pairs
        if len(value) == 2 and isinstance(value[0], str) and _hidden_name(value[0], keep):
            return [value[0], HIDDEN]
        return [_any(v, keep) for v in value]
    if isinstance(value, dict):
        return {text(k, keep): HIDDEN if _hidden_name(k, keep) and v not in (None, "", [], {}) else _any(v, keep)
                for k, v in value.items()}
    # A card number sent as a number
    if isinstance(value, int) and not isinstance(value, bool) and value > 10**12 and _is_card(str(value)):
        return HIDDEN
    return value


def event(raw: dict, keep: FrozenSet[str] = frozenset()) -> dict:
    """An event as it may be sent."""
    # What names the event, and whom it happened to, which the app said itself: Webalert keeps only a hash of it
    as_is = ("id", "time", "platform", "level", "commit", "user", "handled", "count", "sdk", "runtime")
    out = {k: v if k in as_is else _any(v, keep) for k, v in raw.items()}
    if "ip" not in keep and isinstance(out.get("user"), dict):
        out["user"] = {k: v for k, v in out["user"].items() if k != "ip"}
    return out
