// Runs once during the Docker build, right after `npm install`.
//
// When a message can't be decrypted, Baileys asks the phone to send it again
// ("placeholder resend"). It sends that request with push_priority high_force,
// which wakes the phone; on iPhone it shows "Syncing with WhatsApp on Google
// Chrome (Ubuntu)" every time. Baileys does this by itself in a few places, so
// switching it off in our own code is not enough.
//
// This adds one line at the top of Baileys' requestPlaceholderResend so it does
// nothing while globalThis.__WA_ASK_PHONE__ is false (session.js sets it from
// WA_ASK_PHONE). If the line can't be found, Baileys is left untouched.
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(process.argv[2] || 'node_modules/baileys')
const file = path.join(root, 'lib/Socket/messages-recv.js')
const GUARD = 'if (globalThis.__WA_ASK_PHONE__ === false) return;'

let src
try {
  src = fs.readFileSync(file, 'utf8')
} catch {
  console.log(`[quiet-phone] ${file} not found; Baileys left as-is`)
  process.exit(0)
}
if (src.includes(GUARD)) {
  console.log('[quiet-phone] already patched')
  process.exit(0)
}
const re = /(const requestPlaceholderResend = async \([^)]*\) => \{)/
if (!re.test(src)) {
  console.log('[quiet-phone] WARNING: requestPlaceholderResend not found; Baileys left as-is')
  process.exit(0)
}
fs.writeFileSync(file, src.replace(re, `$1 ${GUARD}`))
console.log('[quiet-phone] Baileys will only ask the phone for missing messages when WA_ASK_PHONE=1')
