// What is taken out of an event before it leaves the process or the page. Webalert does the same again when it
// arrives, by the same rules: shared/scrub.json holds the cases every one of them must pass.

export type Keep = 'cookies' | 'ip' | 'vars' | 'user'

const HIDDEN = '[hidden]'

const SECRET_NAME = /pass(?:word|wd|phrase|code)?$|^pwd$|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|encryption[_-]?key|auth(?:orization)?$|credential|^session|session(?:id|_id|key)$|signature|^sig$|csrf|xsrf|jwt|^pin$|^otp$|card[_-]?(?:number|no)|^cvv|^cvc|iban|^ssn$|dsn$|connection[_-]?string/i
// Names that match above and hold no secret
const HARMLESS = /(?:max|min|num|total|prompt|completion|input|output)_?tokens$|^tokens(?:_used)?$/i
const IP_NAME = /^(?:ip|ip[_-]?addr(?:ess)?|remote[_-]?addr|client[_-]?ip|x-forwarded-for|x-real-ip|forwarded|cf-connecting-ip|true-client-ip)$/i

const TEXT: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@'"]{1,300}@/gi, '$1' + HIDDEN + '@'],
  [/\b(bearer|basic)\s+[a-z0-9\-._~+/]{8,}=*/gi, '$1 ' + HIDDEN],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, HIDDEN],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:sk|pk|rk)_(?:live|test)_\w{10,}|\bsk-[\w-]{20,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{15,}|\bxox[abprs]-[\w-]{10,}|\bwae_\w{10,}|\bAIza[\w-]{30,}/g, HIDDEN],
]
const NAMED = /\b([\w.-]{0,40}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|private[_-]?key|session[_-]?id)[\w.-]{0,40}["']?\s{0,4}[=:]\s{0,4})("[^"]*"?|'[^']*'?|[^\s,;&"'()[\]{}]+)/gi
const CARD = /(^|[^\w.-])(\d(?:[ -]?\d){12,18})(?![\w-])/g
const EMAIL = /\b[a-z0-9._%+-]{1,64}@(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\b/gi
const IPV4 = /(^|[^\w.])((?:\d{1,3}\.){3}\d{1,3})(?!\w|\.\d)/g
const IPV6 = /(^|[^\w:.])((?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4})(?![\w:])/gi

function isCard(text: string): boolean {
  const digits = text.replace(/\D/g, '')
  if (/^(\d)\1*$/.test(digits) || !/^[2-6]/.test(digits)) return false
  let total = 0
  for (let i = 0; i < digits.length; i++) {
    const n = +digits[digits.length - 1 - i] * (i % 2 ? 2 : 1)
    total += n > 9 ? n - 9 : n
  }
  return total % 10 === 0
}

// Private addresses (10.0.0.5) stay: they say which server did not answer, not who a person is
function isPublic4(address: string): boolean {
  const [a, b, c, d] = address.split('.').map(Number)
  if ([a, b, c, d].some((n) => n > 255) || /(^|\.)0\d/.test(address)) return false
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b > 63 && b < 128) || (a === 169 && b === 254) ||
    (a === 172 && b > 15 && b < 32) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
}

function isPublic6(address: string): boolean {
  // Public addresses start with 2 or 3; 2001:db8 is for examples. "12:30:45" and "a::b::c" are none
  if (!/^[23][0-9a-f]{3}:/i.test(address) || /^2001:0?db8:/i.test(address)) return false
  return /^[^:]+(?::[^:]+){7}$/.test(address) || /^(?!.*::.*::).*::/.test(address)
}

export function scrubText(value: string, keep: Set<Keep>): string {
  if (/^[a-z]*$/i.test(value)) return value
  for (const [pattern, put] of TEXT) value = value.replace(pattern, put)
  value = value.replace(NAMED, (all, name: string, said: string) =>
    // `token=abc` hides the value; `token: unexpected end` in a parser's message is words, not a value
    /:\s*$/.test(name.slice(-3)) && name.endsWith(' ') && /^[a-z]+$/.test(said) ? all : name + HIDDEN)
  value = value.replace(CARD, (all, before, number) => (isCard(number) ? before + HIDDEN : all))
  if (!keep.has('user')) value = value.replace(EMAIL, '[e-mail]')
  if (!keep.has('ip')) {
    value = value.replace(IPV4, (all, before, ip) => (isPublic4(ip) ? before + '[ip]' : all))
      .replace(IPV6, (all, before, ip) => (isPublic6(ip) ? before + '[ip]' : all))
  }
  return value
}

function hiddenName(name: string, keep: Set<Keep>): boolean {
  return (SECRET_NAME.test(name) && !HARMLESS.test(name)) || (!keep.has('cookies') && /cookie/i.test(name)) ||
    (!keep.has('ip') && IP_NAME.test(name))
}

function isEmpty(value: unknown): boolean {
  return value == null || value === '' || (typeof value === 'object' && !Object.keys(value as object).length)
}

export function scrubValue(value: any, keep: Set<Keep>): any {
  if (typeof value === 'string') return scrubText(value, keep)
  if (Array.isArray(value)) {
    // [["authorization", "Bearer x"], ...]: headers as pairs
    if (value.length === 2 && typeof value[0] === 'string' && hiddenName(value[0], keep)) return [value[0], HIDDEN]
    return value.map((v) => scrubValue(v, keep))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {}
    for (const k of Object.keys(value)) {
      out[scrubText(k, keep)] = hiddenName(k, keep) && !isEmpty(value[k]) ? HIDDEN : scrubValue(value[k], keep)
    }
    return out
  }
  return typeof value === 'number' && value > 1e12 && Number.isInteger(value) && isCard(String(value)) ? HIDDEN : value
}

// What names the event, and whom it happened to, which the app said itself: Webalert keeps only a hash of it
const AS_IS = /^(?:id|time|platform|level|commit|user|handled|count|sdk|runtime)$/

export function scrubEvent(event: Record<string, any>, keep: Set<Keep>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const k of Object.keys(event)) out[k] = AS_IS.test(k) ? event[k] : scrubValue(event[k], keep)
  if (out.user && !keep.has('ip')) out.user = { ...out.user, ip: undefined }
  return out
}
