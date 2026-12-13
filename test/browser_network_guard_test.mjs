import assert from 'node:assert/strict'
import { isAllowedRequestUrl } from './helpers/requestOrigin.mjs'

const origin = 'http://127.0.0.1:8123'
const cases = [
  ['exact loopback origin is allowed', `${origin}/assets/app.js`, true],
  ['a different port is blocked', 'http://127.0.0.1:9999/assets/app.js', false],
  ['a different scheme is blocked', 'https://127.0.0.1:8123/assets/app.js', false],
  ['an origin prefix with userinfo cannot escape', `${origin}@attacker.example/path`, false],
  ['an origin-looking path on another host is blocked', `https://attacker.example/?next=${origin}`, false],
  ['malformed URLs are blocked', 'not a valid URL', false],
  ['about and data URLs do not need network', 'about:blank', true],
  ['data URLs do not need network', 'data:text/plain,local', true],
]

const userinfoBypass = `${origin}@attacker.example/path`
assert.equal(userinfoBypass.startsWith(origin), true, 'the regression fixture must defeat the old prefix check')
assert.equal(isAllowedRequestUrl(userinfoBypass, origin), false, 'the parsed-origin check must close the old bypass')

let checks = 0
for (const [name, url, expected] of cases) {
  assert.equal(isAllowedRequestUrl(url, origin), expected, name)
  checks += 1
  console.log(`ok ${checks} - ${name}`)
}
console.log(`\nBROWSER NETWORK GUARD TEST: ${checks} passed, 0 failed`)
