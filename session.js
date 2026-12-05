import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import QRCode from 'qrcode'
import { Store, historyCutoff, bare, isGroup, isLid, isPn, phoneOf, toPn } from './store.js'
import { POLL_KEYS, MAX_OPTIONS, toBuf, encryptVote, openVote, pickedOptions } from './poll.js'
import { pipeline } from 'node:stream/promises'
import { spoolFile, spoolDir, drop, idleGuard } from './spool.js'

// Asking the phone for the full backlog at pairing time is the biggest memory spike there is: the whole
// backlog is unpacked in one go, and anything older than HISTORY_DAYS is thrown away afterwards. So it
// is off unless FULL_HISTORY=1. The recent slice still comes through, and every history type is still accepted.
const FULL_HISTORY = process.env.FULL_HISTORY === '1'

// Asking the phone to resend a message we couldn't read wakes the phone with a
// "Syncing with WhatsApp on Google Chrome (Ubuntu)" notification (on iPhone at least),
// and we used to keep asking for hours. Off unless WA_ASK_PHONE=1. WhatsApp's own
// retry with the sender still runs, so most such messages still come through.
// quiet-phone.mjs makes Baileys' own requests follow this switch too.
const ASK_PHONE = process.env.WA_ASK_PHONE === '1'
globalThis.__WA_ASK_PHONE__ = ASK_PHONE

// Baileys wants a pino-shaped logger. This one prints compact lines to the
// Railway logs without pulling pino into the image.
const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: 99 }
function makeLogger(prefix, level) {
  const min = LEVELS[level] ?? LEVELS.warn
  const emit = (lvl) => (a, b) => {
    if (LEVELS[lvl] < min) return
    const msg = typeof a === 'string' ? a : typeof b === 'string' ? b : ''
    let extra = ''
    if (a && typeof a === 'object') {
      try {
        const o = { ...a }
        delete o.class
        if (o.trace) {
          extra += ' | ' + String(o.trace).split('\n')[0]
          delete o.trace
        }
        if (o.err) {
          extra += ' | ' + (o.err.message || String(o.err))
          delete o.err
        }
        const j = JSON.stringify(o, (k, v) =>
          v && v.type === 'Buffer' ? '<bytes>' : typeof v === 'string' && v.length > 160 ? v.slice(0, 160) + '…' : v
        )
        if (j && j !== '{}') extra += ' ' + j.slice(0, 500)
      } catch {
        extra += ' [unprintable]'
      }
    }
    console.log(`${prefix} wa.${lvl}: ${msg}${extra}`)
  }
  const l = { level }
  for (const k of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) l[k] = emit(k)
  l.child = () => l
  return l
}
const silent = makeLogger('', 'silent')

// ---------------------------------------------------------- video notes
// Browsers record WebM (Chrome, Firefox) or MP4 (Safari, newer Chrome), any shape. Phones
// want a square H.264/AAC MP4, so ffmpeg (in the Docker image) turns it into one, with a
// thumbnail and the length. Without ffmpeg an MP4 goes as it is; a WebM can't.
const VIDEO_NOTE_MAX_S = 60
const exec = (cmd, args, opts = {}) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: 90000, maxBuffer: 4 * 1024 * 1024, ...opts }, (e, stdout, stderr) => (e ? reject(Object.assign(e, { stderr })) : resolve(stdout))))
let ffmpegOk = null
export async function hasFfmpeg() {
  if (ffmpegOk === null) ffmpegOk = await exec(process.env.FFMPEG || 'ffmpeg', ['-version']).then(() => true, () => false)
  return ffmpegOk
}
// ffmpeg is heavy, so it runs one job at a time: a few people recording at once wait their turn instead of
// each taking a few hundred MB at the same moment.
/** A queue that runs one job at a time, in order; a job that fails does not stop the ones after it. */
export function serial() {
  let tail = Promise.resolve()
  return (job) => {
    const run = tail.then(() => job())
    tail = run.catch(() => {})
    return run
  }
}
export const oneAtATime = serial()
// Asking WhatsApp for every group an account is in is a big answer; with a few dozen accounts connecting
// together, those answers are taken one after the other rather than all at once.
const oneGroupLoadAtATime = serial()
const GROUP_LOAD_WAIT_MS = 75000
const ABOUT_TTL_MS = 3600e3
const HISTORY_SETTLE_MS = 2 * 60e3
const HISTORY_BATCH_WAIT_MS = 15 * 60e3

/**
 * `file` is the recording, on disk. Returns { file, seconds, thumb, cleanup }: the phone-friendly MP4 (a file,
 * not a buffer in memory) and `cleanup()`, to call once it has been sent.
 */
export async function makeVideoNote(file, mime = '') {
  if (!(await hasFfmpeg())) {
    if (/mp4|quicktime/.test(mime)) return { file, seconds: null, thumb: null, cleanup() {} }
    throw Object.assign(new Error('Video messages from this browser need ffmpeg on the server (it’s in the Docker image).'), { status: 415 })
  }
  return oneAtATime(async () => {
    const dir = spoolDir('ptv-')
    const cleanup = () => drop(dir)
    try {
      const out = path.join(dir, 'out.mp4'), jpg = path.join(dir, 'thumb.jpg')
      const ff = process.env.FFMPEG || 'ffmpeg'
      await exec(ff, ['-y', '-v', 'error', '-filter_threads', '1', '-threads', '1', '-i', file, '-t', String(VIDEO_NOTE_MAX_S),
        // centre square, 480×480, like WhatsApp's own video notes
        '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=480:480,setsar=1,fps=30",
        '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '26',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-ar', '44100', '-threads', '2', '-movflags', '+faststart', out])
      let seconds = null
      try {
        const d = await exec(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out])
        seconds = Math.max(1, Math.round(Number(String(d).trim()) || 0)) || null
      } catch {}
      let thumb = null
      try {
        await exec(ff, ['-y', '-v', 'error', '-filter_threads', '1', '-ss', '0.3', '-threads', '1', '-i', out, '-frames:v', '1', '-vf', 'scale=96:96', '-q:v', '5', jpg])
        thumb = fs.readFileSync(jpg)
      } catch {}
      return { file: out, seconds, thumb, cleanup }
    } catch (e) {
      cleanup()
      if (e.status) throw e
      throw Object.assign(new Error('Couldn’t process that video'), { status: 400, detail: String(e.stderr || e.message).slice(0, 300) })
    }
  })
}

/** WhatsApp's own voice-note limit is far longer; this keeps uploads sensible. */
export const VOICE_NOTE_MAX_S = 15 * 60
/**
 * A voice message recorded in the browser (webm/opus or mp4/aac) → what WhatsApp's apps send:
 * Ogg/Opus, mono, 48 kHz, plus its length and a 64-bar waveform (0–100) for the bubble.
 */
export async function makeVoiceNote(file, mime = '') {
  if (!(await hasFfmpeg())) {
    if (/ogg/.test(mime)) return { file, seconds: null, waveform: null, cleanup() {} }
    throw Object.assign(new Error('Voice messages from this browser need ffmpeg on the server (it’s in the Docker image).'), { status: 415 })
  }
  return oneAtATime(async () => {
    const dir = spoolDir('ptt-')
    const cleanup = () => drop(dir)
    try {
      const out = path.join(dir, 'out.ogg'), pcm = path.join(dir, 'wave.raw')
      const ff = process.env.FFMPEG || 'ffmpeg'
      await exec(ff, ['-y', '-v', 'error', '-i', file, '-t', String(VOICE_NOTE_MAX_S), '-vn', '-c:a', 'libopus', '-b:a', '32k', '-ac', '1', '-ar', '48000', '-application', 'voip', '-threads', '1', out])
      let seconds = null
      try {
        const d = await exec(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out])
        seconds = Math.max(1, Math.round(Number(String(d).trim()) || 0)) || null
      } catch {}
      let waveform = null
      try {
        await exec(ff, ['-y', '-v', 'error', '-i', out, '-ac', '1', '-ar', '8000', '-f', 's16le', pcm])
        waveform = waveOfFile(pcm)
      } catch {}
      return { file: out, seconds, waveform, cleanup }
    } catch (e) {
      cleanup()
      if (e.status) throw e
      throw Object.assign(new Error('Couldn’t process that recording'), { status: 400, detail: String(e.stderr || e.message).slice(0, 300) })
    }
  })
}

/** 64 bars, 0–100: the loudness (RMS) of each slice of 16-bit mono PCM, scaled to the loudest. */
export function waveOf(pcm, bars = 64) {
  const n = Math.floor(pcm.length / 2)
  if (!n) return null
  const out = new Array(bars).fill(0)
  const per = Math.max(1, Math.floor(n / bars))
  for (let b = 0; b < bars; b++) {
    let sum = 0, c = 0
    for (let i = b * per; i < Math.min(n, (b + 1) * per); i++) { const v = pcm.readInt16LE(i * 2) / 32768; sum += v * v; c++ }
    out[b] = c ? Math.sqrt(sum / c) : 0
  }
  const max = Math.max(...out) || 1
  return Buffer.from(out.map((v) => Math.round((v / max) * 100)))
}
/** The same 64 bars as waveOf, read from the 16-bit PCM file piece by piece (a long recording is many MB of samples). */
export function waveOfFile(file, bars = 64) {
  const n = Math.floor(fs.statSync(file).size / 2)
  if (!n) return null
  const per = Math.max(1, Math.floor(n / bars))
  const sum = new Array(bars).fill(0)
  const cnt = new Array(bars).fill(0)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(1 << 16)
    let sample = 0
    for (;;) {
      let got = 0
      while (got < buf.length) {
        const r = fs.readSync(fd, buf, got, buf.length - got, null)
        if (!r) break
        got += r
      }
      for (let o = 0; o + 1 < got; o += 2, sample++) {
        const b = Math.floor(sample / per)
        if (b >= bars) break
        const v = buf.readInt16LE(o) / 32768
        sum[b] += v * v
        cnt[b]++
      }
      if (got < buf.length || sample >= bars * per) break
    }
  } finally {
    fs.closeSync(fd)
  }
  const out = sum.map((s, b) => (cnt[b] ? Math.sqrt(s / cnt[b]) : 0))
  const max = Math.max(...out) || 1
  return Buffer.from(out.map((v) => Math.round((v / max) * 100)))
}
const waveList = (w) => { const x = toBuf(w); return x?.length ? [...x].slice(0, 64).map((v) => Math.min(100, v)) : undefined }

let cached = null
async function loadBaileys() {
  if (cached) return cached
  let mod
  try {
    mod = await import('baileys')
  } catch {
    mod = await import('@whiskeysockets/baileys')
  }
  const d = mod.default
  const pick = (k) => mod[k] ?? d?.[k]
  cached = {
    makeWASocket: typeof d === 'function' ? d : pick('makeWASocket') ?? d?.default,
    useMultiFileAuthState: pick('useMultiFileAuthState'),
    DisconnectReason: pick('DisconnectReason') || {},
    downloadMediaMessage: pick('downloadMediaMessage'),
    fetchLatestBaileysVersion: pick('fetchLatestBaileysVersion'),
    fetchLatestWaWebVersion: pick('fetchLatestWaWebVersion'),
    Browsers: pick('Browsers'),
  }
  return cached
}

// ------------------------------------------------------------------------
// WhatsApp Web version. WhatsApp rejects connections from client versions
// it considers too old (close code 405, *before* any QR is shown), and
// fetchLatestBaileysVersion() has been returning a stale version while
// claiming it's current. So: ask web.whatsapp.com directly, fall back to
// Baileys' list, never go backwards, and share one answer across sessions.
// WA_VERSION=2.3000.xxxxxxxxxx overrides everything if you ever need it.
// ------------------------------------------------------------------------
const VERSION_TTL = 6 * 3600 * 1000
let versionBest = null // [a, b, c]
let versionAt = 0
let versionInflight = null

const cmpVersion = (a, b) => {
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0)
  return 0
}
const isVersion = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0)
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const mediaAttemptsEnv = Number(process.env.MEDIA_DOWNLOAD_ATTEMPTS || 3)
const MEDIA_DOWNLOAD_ATTEMPTS = Number.isFinite(mediaAttemptsEnv) && mediaAttemptsEnv > 0 ? Math.floor(mediaAttemptsEnv) : 3
// a download that has brought nothing for this long has stopped (the connection reset half way, say): try again
const mediaIdleEnv = Number(process.env.MEDIA_IDLE_MS)
const MEDIA_IDLE_MS = Number.isFinite(mediaIdleEnv) && mediaIdleEnv >= 50 ? mediaIdleEnv : 30000

// While someone is using the site their WhatsApp shows them online, like WhatsApp
// Web. Every open tab checks in about every 30 s; a tab that goes quiet this long
// counts as gone. (SELF_PRESENCE_TTL_MS is only there for tests.)
const selfTtlEnv = Number(process.env.SELF_PRESENCE_TTL_MS)
const SELF_TTL = Number.isFinite(selfTtlEnv) && selfTtlEnv >= 1000 ? selfTtlEnv : 70000

// What can be forwarded. Contacts aren't (we only keep their name, not the card),
// and neither is view-once media, same as on WhatsApp.
const FORWARD_TYPES = new Set(['text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'ptv'])
const forwardable = (m) =>
  !!m && !m.deleted && FORWARD_TYPES.has(m.type) &&
  (m.type === 'text' || m.type === 'location' ? !!m.text : !!m.rm && !Object.values(m.rm.message || {})[0]?.viewOnce)

// Baileys WebMessageInfo.Status values: ERROR=0, PENDING=1, SERVER_ACK=2,
// DELIVERY_ACK=3, READ=4, PLAYED=5. Keep only the monotonic delivery/read
// state we need for the WhatsApp-style ticks in the UI.
function messageStatusValue(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, Math.min(5, n)) : null
}

export function forgetVersion() {
  versionAt = 0 // force a re-check next time, but keep versionBest as a floor
}

async function resolveVersion(B) {
  const manual = String(process.env.WA_VERSION || '').split('.').map(Number)
  if (isVersion(manual)) return manual
  if (versionBest && Date.now() - versionAt < VERSION_TTL) return versionBest
  if (versionInflight) return versionInflight
  versionInflight = (async () => {
    const found = []
    const attempt = async (src, fn) => {
      if (typeof fn !== 'function') return
      try {
        const r = await timeout(fn({ timeout: 10000 }), 12000)
        if (isVersion(r?.version)) found.push({ src, v: r.version })
      } catch {}
    }
    await Promise.all([
      attempt('web.whatsapp.com', B.fetchLatestWaWebVersion),
      attempt('baileys', B.fetchLatestBaileysVersion),
    ])
    if (versionBest) found.push({ src: 'previous', v: versionBest })
    found.sort((a, b) => cmpVersion(b.v, a.v))
    const pick = found[0]
    if (pick) {
      if (!versionBest || cmpVersion(pick.v, versionBest) !== 0) {
        console.log(`  using WhatsApp Web version ${pick.v.join('.')} (from ${pick.src})`)
      }
      versionBest = pick.v
      versionAt = Date.now()
    } else {
      console.log('  could not look up the WhatsApp Web version; using the one bundled with Baileys')
    }
    return versionBest || undefined
  })()
  try {
    return await versionInflight
  } finally {
    versionInflight = null
  }
}

// WhatsApp currently rejects Baileys desktop sub-platforms (DARWIN/WIN32)
// during the pre-QR registration handshake with close code 428. The canonical
// web-browser identity advertises WEB_BROWSER and still supports full history
// syncing with syncFullHistory=true, so use that for pairing.
//
// Keep this identity stable across reconnects: changing the advertised client
// between attempts can invalidate the handshake/session on WhatsApp's side.
function browserIdentity(B) {
  return B.Browsers?.ubuntu ? B.Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4']
}

// Plain-language reasons for the codes WhatsApp closes connections with.
const REASONS = {
  405: 'WhatsApp refused this client version — fetching a newer one and retrying',
  408: 'The connection timed out',
  428: 'WhatsApp closed the connection',
  440: 'This WhatsApp session was opened by another copy of this server',
  403: 'WhatsApp refused this account (403)',
  500: "WhatsApp didn't accept the saved login",
  503: 'WhatsApp is temporarily unavailable',
}

// Buffers <-> JSON, so media keys survive in the JSON snapshot on disk.
const toJsonSafe = (obj) =>
  JSON.parse(
    JSON.stringify(obj, function (k, v) {
      const raw = this[k]
      if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) return { $b: Buffer.from(raw).toString('base64') }
      if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) {
        return { $b: Buffer.from(v.data).toString('base64') }
      }
      if (raw && typeof raw === 'object' && typeof raw.toNumber === 'function' && 'low' in raw) {
        return raw.toNumber()
      }
      return v
    })
  )
const fromJsonSafe = (obj) =>
  JSON.parse(JSON.stringify(obj), (k, v) => (v && typeof v === 'object' && typeof v.$b === 'string' ? Buffer.from(v.$b, 'base64') : v))

const safeJson = (v) => {
  try {
    return JSON.stringify(v).slice(0, 200)
  } catch {
    return String(v)
  }
}

// A message that couldn't be decrypted (or came as an empty placeholder): when to ask the phone
// for it, in seconds after it first showed up. WhatsApp's own retry gets the first 8 s; then we
// keep asking, further apart, for about 2½ hours. WA_RESEND_PLAN="8,30,120" overrides it.
const RESEND_PLAN = String(process.env.WA_RESEND_PLAN || '8,30,120,600,1800,7200')
  .split(',').map((x) => Number(x) * 1000).filter((x) => x > 0)
// after the last ask, how long the phone gets to answer before we say it couldn't be loaded
const RESEND_GRACE = Number(process.env.WA_RESEND_GRACE_MS) || 30 * 60e3
const PENDING_MAX = 300 // never track more than this many at once
const PENDING_TTL = 24 * 3600e3 // and forget any after a day

const num = (t) => (t == null ? 0 : typeof t === 'object' && t.toNumber ? t.toNumber() : Number(t) || 0)
/**
 * Who wrote a group message. Live messages carry it on the key; copies WhatsApp re-sends
 * (history, catching up after a reconnect) often only have it on the message itself,
 * or only the other form of the address.
 */
const senderOf = (m) =>
  m?.key?.participant || m?.participant || m?.key?.participantAlt || m?.key?.participantPn || m?.key?.participantLid || undefined

export class Session extends EventEmitter {
  constructor({ key, label, dir }) {
    super()
    this.setMaxListeners(0) // one listener per open browser tab
    this.key = key
    this.label = label
    this.dir = dir
    this.authDir = path.join(dir, 'auth')
    this.store = new Store(path.join(dir, 'store.json'))
    this.store.onNames = () => this.namesChanged()
    this.groupCache = this.store.groups // member lists live in the database, a few in memory
    this.recipientSets = new WeakMap() // group metadata -> the people who get its messages (see groupRecipients)
    this.lidTried = new Map() // lid -> when we last asked for its number
    this.readPending = new Set() // chats whose blue ticks still need sending
    this.status = 'starting'
    this.qr = null
    this.me = null
    this.attempts = 0
    this.failures = 0 // consecutive failed connects, reset when we get online
    this.lastError = null
    this.registered = false
    this.gen = 0
    this.presence = new Map() // chat jid -> { lastKnownPresence, lastSeen, at }
    this.metrics = { messagesIn: 0, messagesOut: 0, reactionsIn: 0, reactionsOut: 0, lastInboundAt: 0, lastOutboundAt: 0, lastPresenceAt: 0, lastEventAt: Date.now(), lastMediaError: null, historyProgress: null }
    this.stopped = false
    fs.mkdirSync(this.authDir, { recursive: true })
    this.pendingFile = path.join(dir, 'pending-messages.json')
    this.pending = new Map() // message id -> { key, jid, first, tries, ts, gaveUp }
    this.loadPending()
  }

  log(...a) {
    console.log(`[${this.key}]`, ...a)
  }

  setStatus(status) {
    this.status = status
    this.metrics.lastEventAt = Date.now()
    this.emit('event', { type: 'status', ...this.info() })
  }

  info() {
    return {
      status: this.status,
      qr: this.qr,
      me: this.me,
      label: this.label,
      error: this.status === 'connected' ? null : this.lastError,
      failures: this.failures,
      linked: this.registered,
      sid: this.gen, // changes whenever a new connection starts (pairing codes die with it)
    }
  }

  health() {
    const storeBytes = this.store.bytes()
    const mem = process.memoryUsage()
    const ws = this.diag?.ws || null
    return {
      key: this.key,
      label: this.label,
      status: this.status,
      linked: this.registered,
      failures: this.failures,
      error: this.status === 'connected' ? null : this.lastError,
      me: this.me,
      viewers: this.viewers(),
      generation: this.gen,
      sessionStartedAt: this.diag?.at || null,
      socket: {
        active: !!this.sock && this.status !== 'idle' && this.status !== 'logged-out',
        lastClose: ws,
        lastNetworkError: this.diag?.net || null,
      },
      metrics: { ...this.metrics },
      presence: this.presence.size,
      store: {
        bytes: storeBytes,
        chats: this.store.chats.size,
        messages: this.store.count(),
        dirty: !!this.store.pending,
      },
      runtime: {
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
      },
    }
  }

  /** What we know about a chat's presence. `age` (ms) lets the page judge staleness by its own clock. */
  publicPresence(jid) {
    jid = this.store.canon(jid)
    const now = Date.now()
    if (isGroup(jid)) {
      // who's typing in the group right now (WhatsApp only tells us while it lasts)
      const typers = [...(this.groupTyping?.get(jid) || [])]
        .filter(([, p]) => now - p.at < 15000)
        .map(([who, p]) => ({ jid: who, name: this.store.displayName(who), state: p.lastKnownPresence, age: now - p.at }))
      return { jid, group: true, state: 'unknown', online: false, typing: false, typers, lastSeen: null, at: null }
    }
    const p = this.presence.get(jid)
    if (!p) return { jid, state: 'unknown', online: false, typing: false, lastSeen: null, at: null }
    const typing = p.lastKnownPresence === 'composing' || p.lastKnownPresence === 'recording'
    const online = typing || p.lastKnownPresence === 'available'
    return { jid, state: p.lastKnownPresence || 'unknown', online, typing, recording: p.lastKnownPresence === 'recording', lastSeen: p.lastSeen || null, at: p.at || null, age: now - p.at }
  }

  viewers() {
    return this.listenerCount('event')
  }

  memoryBusy(now) {
    const progress = this.metrics.historyProgress
    const historyWait = Number.isFinite(progress) && progress < 100 ? HISTORY_BATCH_WAIT_MS : HISTORY_SETTLE_MS
    return !!this.selfWanted || this.mediaJobs?.size > 0 || this.groupLoads > 0 ||
      this.status === 'starting' || this.status === 'qr' ||
      now - (this.connectedAt || 0) < HISTORY_SETTLE_MS ||
      now - (this.lastHistoryAt || 0) < historyWait
  }

  trimCaches(now, idleMs) {
    for (const [jid, entry] of this.aboutCache || []) {
      if (now - entry.at >= ABOUT_TTL_MS) this.aboutCache.delete(jid)
    }
    this.groupCache.evictBefore(now - idleMs)
  }

  /** Someone opened the page: start an idle (never-linked) session. */
  wake() {
    this.wokeAt = Date.now()
    if (!this.stopped && this.status === 'idle') this.start(true).catch((e) => this.log('start failed:', e.message))
  }

  /** Someone is looking, or just opened the page and is still connecting. */
  watched() {
    return this.viewers() > 0 || Date.now() - (this.wokeAt || 0) < 30000
  }

  schedule(ms, force = false) {
    clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => this.start(force).catch((e) => this.log('start failed:', e.message)), ms)
  }

  // ------------------------------------------------------------ lifecycle
  async start(force = false) {
    if (this.stopped) return
    clearTimeout(this.retryTimer)
    const gen = ++this.gen
    // never leave an old socket running next to the new one
    try { this.sock?.end?.(undefined) } catch {}
    this.sock = null
    this.resendVia = null // would otherwise keep the previous socket alive

    const B = await loadBaileys()
    const { state, saveCreds } = await B.useMultiFileAuthState(this.authDir)
    if (this.stopped || gen !== this.gen) return
    // Linked if WhatsApp gave us an identity. QR-linked devices keep
    // creds.registered false (that flag belongs to the pairing-code flow),
    // so creds.me is the reliable sign; checking only `registered` left every
    // QR-linked account idle after a redeploy until its owner opened the page.
    this.registered = !!(state.creds?.registered || state.creds?.me?.id)

    // Not linked and nobody looking at the page: don't sit on WhatsApp's
    // servers generating QR codes for no one. Opening the page wakes it.
    if (!this.registered && !force && !this.watched()) {
      this.qr = null
      this.setStatus('idle')
      return
    }

    if (this.status !== 'reconnecting') this.setStatus('starting')
    const version = await resolveVersion(B)
    if (this.stopped || gen !== this.gen) return

    // While pairing, let Baileys explain itself in the logs; once linked,
    // only warnings. WA_LOG=info|debug|warn|silent overrides.
    const level = process.env.WA_LOG || (this.registered ? 'warn' : 'info')
    const browser = browserIdentity(B)
    this.log(`connecting (${this.registered ? 'linked' : 'not linked yet'}, as ${browser.slice(0, 2).join(' ')} / WEB_BROWSER)`)
    this.diag = { at: Date.now(), qr: false, ws: null, net: null }
    const sock = B.makeWASocket({
      auth: state,
      version,
      logger: makeLogger(`[${this.key}]`, level),
      // A desktop identity is what makes WhatsApp send the proper backlog.
      browser,
      syncFullHistory: FULL_HISTORY,
      // Accept every history type. Leaving this out while syncFullHistory is
      // false makes some 7.x builds reject *all* history, including recent.
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false, // keeps notifications on the phone working
      generateHighQualityLinkPreview: false,
      qrTimeout: 60_000, // each QR lives a minute: time to find your phone
      getMessage: async (key) => {
        const m = this.store.findMessage(key.remoteJid, key.id)
        if (m?.rm) return fromJsonSafe(m.rm).message
        if (m?.prm) return fromJsonSafe(m.prm).message // a poll, with its secret
        return m?.text && m.type === 'text' ? { conversation: m.text } : undefined
      },
      cachedGroupMetadata: async (jid) => this.groupCache.get(jid),
    })
    this.sock = sock
    const live = () => gen === this.gen && !this.stopped
    const diag = this.diag

    // The raw socket knows *why* it closed; Baileys flattens that to "428".
    const ws = sock.ws
    if (ws?.on) {
      ws.on('close', (code, reason) => { diag.ws = { code, reason: reason ? String(reason).slice(0, 120) : '' } })
      ws.on('error', (e) => { diag.net = e?.code || e?.message || String(e) })
      ws.on('unexpected-response', (req, res) => { diag.net = `HTTP ${res?.statusCode} from WhatsApp during connect` })
    }

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (u) => {
      if (!live()) return
      if (u.qr) {
        diag.qr = true
        this.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 })
        if (!live()) return
        this.lastError = null
        this.setStatus('qr')
      }
      if (u.connection === 'open') {
        this.qr = null
        this.attempts = 0
        this.failures = 0
        this.lastError = null
        this.registered = true
        const uid = sock.user?.id
        const pn = uid ? bare(uid) : null
        if (sock.user?.lid && pn) this.store.link(sock.user.lid, pn)
        this.me = {
          jid: pn,
          lid: sock.user?.lid ? bare(sock.user.lid) : null,
          phone: phoneOf(pn),
          name: sock.user?.name || sock.user?.verifiedName || sock.user?.notify || '',
        }
        this.connectedAt = Date.now()
        this.setStatus('connected')
        this.log('connected as', this.me.phone || pn)
        // messages that hadn't come through before the connection dropped (or the server restarted)
        setTimeout(() => { if (live()) this.askAllMissing() }, 3000).unref?.()
        this.loadGroups(sock)
        this.scheduleLidResolve()
        setTimeout(() => this.flushReadPending(), 1500)
        // Baileys has just told WhatsApp we're offline (markOnlineOnConnect: false).
        // If someone is using the site right now, say we're back.
        this.selfSent = 'unavailable'
        setTimeout(() => { if (live()) this.syncSelfPresence().catch(() => {}) }, 1500)
      }
      if (u.connection === 'close') {
        try {
          await this.onClose(B, u, sock)
        } catch (e) {
          if (live()) this.log('connection close handler failed:', e?.message || e)
        }
      }
    })

    // --- history: arrives in batches right after pairing (and on demand) ---
    sock.ev.on('messaging-history.set', (h) => {
      if (!live()) return
      try {
        const { chats = [], contacts = [], messages = [], syncType, progress } = h
        for (const m of h.lidPnMappings || h.lidMappings || []) {
          try {
            this.store.link(m.lid, m.pn ?? m.phoneNumber)
          } catch (e) {
            this.log('history LID mapping failed:', e?.message || e)
          }
        }
        for (const c of contacts) {
          try { this.onContact(c) } catch (e) { this.log('history contact failed:', e?.message || e) }
        }
        for (const c of chats) {
          try { this.onChat(c, 'history') } catch (e) { this.log('history chat failed:', e?.message || e) }
        }
        let n = 0
        let failed = 0
        for (const m of messages) {
          try {
            if (this.ingest(m, { bumpUnread: false })) n++
          } catch (e) {
            failed++
            this.log('history message failed:', m?.key?.id || '?', e?.message || e)
          }
        }
        this.log(
          `history batch: type=${syncType ?? '?'} chats=${chats.length} contacts=${contacts.length} messages=${n}` +
            (failed ? ` failed=${failed}` : '') +
            (progress != null ? ` progress=${progress}%` : '')
        )
        this.metrics.historyProgress = progress == null ? this.metrics.historyProgress : Number(progress)
        this.metrics.lastEventAt = Date.now()
        this.emit('event', { type: 'history', chats: chats.length, messages: n, progress })
        this.emit('event', { type: 'chats' })
        this.scheduleLidResolve()
      } catch (e) {
        this.log('history batch failed:', e?.message || e)
      } finally {
        this.lastHistoryAt = Date.now()
      }
    })

    sock.ev.on('contacts.upsert', (cs) => {
      if (!live()) return
      for (const c of cs) this.onContact(c)
      this.emit('event', { type: 'chats' })
    })
    sock.ev.on('contacts.update', (cs) => {
      if (!live()) return
      for (const c of cs) this.onContact(c)
    })

    sock.ev.on('chats.upsert', (cs) => {
      if (!live()) return
      for (const c of cs) this.onChat(c, 'upsert')
      this.emit('event', { type: 'chats' })
    })
    sock.ev.on('chats.update', (cs) => {
      if (!live()) return
      for (const c of cs) this.onChat(c, 'update')
      this.emit('event', { type: 'chats' })
    })

    const onGroups = (gs) => {
      if (!live()) return
      for (const g of gs) {
        if (!g?.id) continue
        if (g.subject) this.store.setGroup(g.id, g.subject)
        if (g.participants) {
          this.groupCache.set(g.id, { ...(this.groupCache.get(g.id) || {}), ...g })
          this.learnParticipants(g.participants)
        }
      }
      this.emit('event', { type: 'chats' })
    }
    sock.ev.on('groups.upsert', onGroups)
    sock.ev.on('groups.update', onGroups)

    sock.ev.on('lid-mapping.update', (p) => {
      if (!live()) return
      const list = Array.isArray(p) ? p : p?.mappings || [p]
      let changed = false
      for (const m of list) changed = this.store.link(m?.lid, m?.pn ?? m?.phoneNumber) || changed
      if (changed) this.emit('event', { type: 'chats' })
    })

    // Contact/group online state and typing. Baileys sends these through
    // presence.update after we subscribe to a chat's presence feed.
    sock.ev.on('presence.update', (u) => {
      if (!live()) return
      try { this.onPresence(u) } catch (e) { this.log('presence update failed:', e?.message || e) }
    })

    // Dedicated reaction events are emitted by Baileys for reactionMessage
    // updates. Keep support for history/upsert too via applyReaction().
    sock.ev.on('messages.reaction', (updates = []) => {
      if (!live()) return
      for (const entry of updates) {
        try { this.applyReactionEvent(entry) } catch (e) { this.log('reaction event failed:', e?.message || e) }
      }
    })

    sock.ev.on('messages.upsert', (up) => {
      if (!live()) return
      this.onUpsert(up, sock, live)
    })

    // WhatsApp delivery/read receipts for messages we sent. In 1:1 chats,
    // Baileys emits these as messages.update status changes.
    sock.ev.on('messages.update', (updates = []) => {
      if (!live()) return
      for (const entry of updates) {
        try {
          const up = entry?.update || {}
          if (entry?.key?.id && (up.messageStubType === 1 || up.messageStubType === 'REVOKE')) {
            this.applyRemoteDelete(entry.key, entry.key)
            continue
          }
          if (entry?.key?.id && Array.isArray(up.pollUpdates) && up.pollUpdates.length) {
            for (const pu of up.pollUpdates) this.applyOpenedVote(entry.key, pu)
            continue
          }
          const um = up.message
          if (entry?.key?.id && um && (um.editedMessage || um.protocolMessage?.type === 14 || um.protocolMessage?.type === 'MESSAGE_EDIT')) {
            const inn = inner(um)
            const edited = inn?.protocolMessage?.editedMessage || inn
            this.applyRemoteEdit(entry.key, entry.key, edited)
            continue
          }
          const id = entry?.key?.id
          const status = messageStatusValue(entry?.update?.status)
          if (!id || status == null) continue
          // Only our own messages need outgoing tick state.
          const rj = entry.key.remoteJid
          const jid = rj ? this.store.canon(rj) : null
          if (jid && status >= 4 && !entry.key.fromMe) { this.readElsewhere(jid, [id]); continue }
          // In groups one person's receipt must not tick the whole message;
          // per-member receipts (below) decide delivered/read there.
          if (jid && isGroup(jid) && status >= 3) continue
          const existing = jid ? this.store.findMessage(jid, id) : null
          if (!existing?.fromMe) continue
          const next = Math.max(messageStatusValue(existing.status) ?? 2, status)
          if (next === (messageStatusValue(existing.status) ?? 2)) continue
          existing.status = next
          this.store.saveMessage(existing)
          this.emit('event', { type: 'message-status', jid, id, status: next })
        } catch (e) {
          this.log('message status update failed:', e?.message || e)
        }
      }
    })

    // Group chats use per-recipient receipt updates. Keep the highest receipt
    // state we have seen so the sender still gets useful ticks in the UI.
    sock.ev.on('message-receipt.update', (updates = []) => {
      if (!live()) return
      for (const entry of updates) {
        try {
          const id = entry?.key?.id
          const receipt = entry?.receipt || {}
          if (!id) continue
          const rj = entry?.key?.remoteJid
          const jid = rj ? this.store.canon(rj) : null
          const existing = jid ? this.store.findMessage(jid, id) : null
          if (existing && !existing.fromMe) {
            if (receipt.readTimestamp || receipt.readTimestampMs || receipt.playedTimestamp) this.readElsewhere(jid, [id])
            continue
          }
          if (!existing?.fromMe) continue
          let status = null
          if (receipt.readTimestamp || receipt.readTimestampMs || receipt.playedTimestamp) status = 4
          else if (receipt.receiptTimestamp || receipt.receiptTimestampMs) status = 3
          if (status == null) continue
          if (isGroup(jid)) {
            const who = receipt.userJid || entry?.key?.participant
            if (who) this.recordGroupReceipt(jid, existing, who, status)
            continue
          }
          const next = Math.max(messageStatusValue(existing.status) ?? 2, status)
          if (next === (messageStatusValue(existing.status) ?? 2)) continue
          existing.status = next
          this.store.saveMessage(existing)
          this.emit('event', { type: 'message-status', jid, id, status: next })
        } catch (e) {
          this.log('message receipt update failed:', e?.message || e)
        }
      }
    })
  }

  async onClose(B, u, sock) {
    this.connectedAt = null
    this.selfSent = null // a new connection starts offline again
    this.reconnects = (this.reconnects || 0) + 1
    const DR = B.DisconnectReason || {}
    const err = u.lastDisconnect?.error
    const code = err?.output?.statusCode
    const d = this.diag || {}
    const secs = d.at ? ((Date.now() - d.at) / 1000).toFixed(1) : '?'
    let text = REASONS[code] || `Disconnected (${code ?? err?.message ?? 'unknown'})`
    if (code === 428 && !d.qr && !this.registered) text += ' before sending a QR code'
    const detail = [
      `after ${secs}s`,
      d.qr ? 'QR had been shown' : this.registered ? null : 'no QR yet',
      d.ws ? `socket close ${d.ws.code}${d.ws.reason ? ' "' + d.ws.reason + '"' : ''}` : null,
      d.net ? `network: ${d.net}` : null,
      err?.message && err.message !== err?.output?.payload?.error ? `baileys: ${err.message}` : null,
      err?.data ? `data: ${safeJson(err.data)}` : null,
    ]
      .filter(Boolean)
      .join(' · ')
    this.lastError = { code: code ?? null, text, detail }
    this.qr = null

    if (code === (DR.loggedOut ?? 401)) {
      this.log('logged out from the phone: clearing credentials')
      await this.wipeAuth()
      this.me = null
      this.registered = false
      this.failures = 0
      this.lastError = { code, text: 'This device was unlinked. Scan a new QR code to link again.' }
      this.setStatus('logged-out')
      return this.schedule(1500)
    }
    if (code === (DR.restartRequired ?? 515)) {
      // normal right after scanning a QR: WhatsApp asks for a fresh connection
      this.lastError = null
      this.setStatus('reconnecting')
      return this.schedule(200, true)
    }

    this.failures++
    this.attempts++
    if (code === 405) forgetVersion()

    // A saved login WhatsApp won't take (or one that never finished pairing)
    // can't recover by retrying. Start over with a fresh QR.
    const unusable = code === (DR.badSession ?? 500) || code === (DR.multideviceMismatch ?? 411)
    if (unusable && this.failures >= 2) {
      this.log(`saved login rejected (${code}); clearing it so a new QR can be shown`)
      await this.wipeAuth()
      this.registered = false
      this.me = null
    }

    // Not linked and nobody watching: stop until someone opens the page.
    if (!this.registered && !this.watched()) {
      this.log(`connection closed (${code}) [${detail}]; idle until someone opens the page`)
      this.setStatus('idle')
      return
    }

    let wait = Math.min(60000, 1000 * 2 ** Math.min(this.attempts, 6))
    if (code === 440) wait = Math.max(wait, 30000) // let the other copy finish shutting down
    this.setStatus('reconnecting')
    this.log(`connection closed (${code}): ${text} [${detail}]; retry ${this.failures} in ${Math.round(wait / 1000)}s`)
    this.schedule(wait, true)
  }

  /** For people using this page on the same phone that has WhatsApp. */
  async pairingCode(phone) {
    if (this.status !== 'qr' || !this.sock?.requestPairingCode) {
      const e = new Error('Wait until the QR code is showing, then try again')
      e.status = 409
      throw e
    }
    const digits = String(phone || '').replace(/\D/g, '')
    if (digits.length < 7 || digits.length > 15) {
      const e = new Error('Enter your full number with country code, e.g. 6591234567')
      e.status = 400
      throw e
    }
    const raw = await this.sock.requestPairingCode(digits)
    const code = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    this.log('pairing code issued')
    return { code: code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code, sid: this.gen }
  }

  // ---------------------------------------------------------- ingestion
  onContact(c) {
    if (!c?.id) return
    const ids = [c.id, c.lid, c.phoneNumber, c.jid].filter(Boolean)
    const lid = ids.find(isLid)
    const pn = ids.map(toPn).find(Boolean)
    if (lid && pn) this.linkAndNotify(lid, pn)
    this.store.setContact(pn || lid || c.id, {
      name: c.name,
      notify: c.notify,
      verified: c.verifiedName,
    })
    // a contact saved under WhatsApp's hidden id only: ask for the number behind it now,
    // so the name lands on the chat with that number instead of on a chat nobody sees
    if (lid && !pn && !this.store.alias.has(bare(lid))) {
      this.lidTried.delete(bare(lid))
      this.scheduleLidResolve()
    }
  }

  /** `from`: 'history' (a full snapshot), 'upsert' (a chat appeared) or 'update' (a live change). */
  onChat(c, from = 'history') {
    const isUpdate = from === 'update'
    if (!c?.id) return
    for (const alt of [c.pnJid, c.lidJid, c.accountLid]) if (alt) this.linkAndNotify(c.id, alt)
    const jid = this.store.canon(c.id)
    if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return
    if (isGroup(jid)) {
      if (c.name || c.subject) this.store.setGroup(jid, c.name || c.subject)
    } else if (c.name || c.displayName) {
      this.store.setContact(jid, { name: c.name || c.displayName })
    }
    const patch = {}
    // muted on the phone: WhatsApp sends an end time (ms or s), -1 for "always", null/0 when unmuted
    if ('muteEndTime' in c) {
      const v = c.muteEndTime == null ? 0 : num(c.muteEndTime)
      patch.waMute = v < 0 ? -1 : v > 1e12 ? v : v > 0 ? v * 1000 : 0
    }
    const t = num(c.conversationTimestamp || c.lastMessageRecvTimestamp)
    if (t) patch.t = t
    if (c.unreadCount != null) {
      const cur = this.store.chats.get(jid)?.unread || 0
      // Only the history snapshot gives the real total. Live, Baileys sends +1 per new message
      // (which ingest() already counts, once per message id), 0 when the chat was read on
      // another device, and -1 when it was marked unread. Taking that +1 as the total is what
      // kept every badge stuck at 2.
      if (c.unreadCount < 0) patch.unread = Math.max(1, cur)
      else if (from === 'history') patch.unread = c.unreadCount
      else if (c.unreadCount === 0) patch.unread = 0
    }
    if (!isUpdate || Object.keys(patch).length) this.store.touchChat(jid, patch)
  }

  linkAndNotify(a, b) {
    const before = this.store.canon(a)
    if (this.store.linkPair(a, b)) {
      const after = this.store.canon(a)
      if (before !== after) this.emit('event', { type: 'merged', from: before, to: after })
    }
  }

  /**
   * New messages from WhatsApp. A message that couldn't be decrypted yet comes as an empty
   * placeholder ("Waiting for this message" on the phone): WhatsApp retries by itself, and if
   * the real one still hasn't come a few seconds later we ask the phone to send it over.
   */
  onUpsert({ messages = [], type } = {}, sock = this.sock, live = () => true) {
    let received = 0, failed = 0, placeholders = 0, waiting = 0
    for (const m of messages) {
      try {
        const k = m?.key
        const stub = m?.messageStubType
        const cipher = !m?.message && k?.id && (stub === 2 || stub === 'CIPHERTEXT')
        if (k?.id && !m?.message && (!stub || cipher) && typeof sock?.requestPlaceholderResend === 'function') {
          this.rememberName(m)
          this.rememberSender(m)
          this.resendVia = sock
          if (cipher) {
            waiting++
            this.noteUndecrypted(m)
          } else {
            placeholders++
            if (ASK_PHONE) Promise.resolve(sock.requestPlaceholderResend(k)).catch((e) => { if (live()) this.log('placeholder resend failed:', k.id, e?.message || e) })
          }
          // keep asking until it comes (WhatsApp's own retry usually brings it within seconds)
          this.trackMissing(m)
          continue
        }
        const msg = this.ingest(m, { bumpUnread: type === 'notify' })
        if (msg && this.pending.has(msg.id)) this.missingArrived(msg.id)
        if (msg) {
          received++
          this.metrics.messagesIn++
          this.metrics.lastInboundAt = Date.now()
          this.metrics.lastEventAt = Date.now()
          try {
            const pub = this.publicMsg(msg)
            this.emit('event', { type: 'message', message: pub })
            // the Todolist's WhatsApp Buddy listens here (a separate event name, so it
            // never counts as someone looking at the page)
            if (type === 'notify' || type === 'append') this.emit('wa:new', pub)
          } catch (e) {
            this.log('message event delivery failed:', e?.message || e)
          }
        }
      } catch (e) {
        failed++
        this.log('incoming message failed:', m?.key?.id || '?', e?.message || e)
      }
    }
    if (received || failed || placeholders || waiting) {
      this.log(
        `messages.upsert type=${type ?? '?'} received=${received}` +
          (placeholders ? ` placeholders=${placeholders}` : '') +
          (waiting ? ` undecrypted=${waiting}` : '') +
          (failed ? ` failed=${failed}` : '')
      )
    }
    try { this.emit('event', { type: 'chats' }) } catch (e) { this.log('chat event delivery failed:', e?.message || e) }
    return { received, failed, placeholders, waiting }
  }
  // ------------------------------------------------ messages that haven't come through yet
  loadPending() {
    try {
      const list = JSON.parse(fs.readFileSync(this.pendingFile, 'utf8'))
      for (const e of Array.isArray(list) ? list : []) {
        if (!e?.key?.id || Date.now() - (e.first || 0) > PENDING_TTL || e.gaveUp) continue
        this.pending.set(e.key.id, e)
      }
    } catch {}
    // after a restart: carry on where each one was
    for (const e of this.pending.values()) this.scheduleMissing(e, 5000)
  }
  savePending() {
    try { fs.writeFileSync(this.pendingFile, JSON.stringify([...this.pending.values()].map(({ timer, ...e }) => e))) } catch (e) { this.log('saving pending messages failed:', e?.message || e) }
  }
  /** A message we were told about but couldn't read: keep asking the phone for it on RESEND_PLAN. */
  trackMissing(m) {
    const k = m.key
    if (this.pending.has(k.id)) return
    if (this.pending.size >= PENDING_MAX) {
      const oldest = [...this.pending.values()].sort((a, b) => a.first - b.first)[0]
      if (oldest) this.dropMissing(oldest.key.id)
    }
    const key = { remoteJid: k.remoteJid, id: k.id, fromMe: !!k.fromMe, participant: senderOf(m) || this.knownSender(k.remoteJid, k.id) || undefined }
    const e = { key, jid: this.store.canon(k.remoteJid), first: Date.now(), tries: 0, ts: num(m.messageTimestamp) || Math.floor(Date.now() / 1000) }
    this.pending.set(k.id, e)
    this.savePending()
    this.scheduleMissing(e)
  }
  scheduleMissing(e, delay) {
    clearTimeout(e.timer)
    if (this.stopped) return
    const plan = RESEND_PLAN[e.tries]
    if (plan === undefined) {
      // asked as many times as planned: give the last ask time to be answered, then say so
      e.lastAskAt ||= Date.now()
      e.timer = setTimeout(() => this.giveUpMissing(e), Math.max(0, e.lastAskAt + RESEND_GRACE - Date.now()))
      e.timer.unref?.()
      return
    }
    // the plan counts from when it first showed up
    const wait = delay ?? Math.max(200, e.first + plan - Date.now())
    e.timer = setTimeout(() => this.askAgain(e), wait)
    e.timer.unref?.()
  }
  async askAgain(e) {
    if (this.stopped || !this.pending.has(e.key.id)) return
    const have = this.store.findMessage(e.jid, e.key.id)
    if (have && !have.waiting) return this.missingArrived(e.key.id)
    const sock = typeof this.sock?.requestPlaceholderResend === 'function' ? this.sock : this.resendVia
    // not connected right now: try again in a minute without using up a try (reconnecting asks for all of them anyway)
    if (this.status !== 'connected' || typeof sock?.requestPlaceholderResend !== 'function') return this.scheduleMissing(e, 60e3)
    e.tries++
    // after the first try, a "waiting for this message" bubble holds its place, like on the phone
    if (e.tries === 1) this.showWaiting(e)
    if (ASK_PHONE) this.metrics.resendAsked = (this.metrics.resendAsked || 0) + 1
    e.lastAskAt = Date.now()
    if (ASK_PHONE) try { await sock.requestPlaceholderResend(e.key) } catch (x) { this.log('asking the phone again failed:', e.key.id, x?.message || x) }
    this.savePending()
    this.scheduleMissing(e)
  }
  /** WhatsApp just reconnected: ask for everything still missing straight away (the timers carry on as planned). */
  askAllMissing() {
    const sock = this.sock
    if (!ASK_PHONE || !this.pending.size || typeof sock?.requestPlaceholderResend !== 'function') return
    this.log(`asking the phone again for ${this.pending.size} message${this.pending.size === 1 ? '' : 's'} that haven't come through`)
    for (const e of this.pending.values()) Promise.resolve(sock.requestPlaceholderResend(e.key)).catch(() => {})
  }
  showWaiting(e) {
    if (this.store.findMessage(e.jid, e.key.id)) return
    const msg = this.store.addMessage({
      id: e.key.id, jid: e.jid, fromMe: e.key.fromMe, ts: e.ts, type: 'waiting', waiting: true,
      text: 'Waiting for this message. It can take a while.',
      sender: e.key.participant ? this.store.canon(e.key.participant) : undefined,
      rj: e.key.remoteJid !== e.jid ? e.key.remoteJid : undefined, rp: e.key.participant,
    })
    if (msg) { try { this.emit('event', { type: 'message', message: this.publicMsg(msg) }); this.emit('event', { type: 'chats' }) } catch {} }
  }
  giveUpMissing(e) {
    if (!this.pending.has(e.key.id)) return
    const have = this.store.findMessage(e.jid, e.key.id)
    this.pending.delete(e.key.id)
    this.savePending()
    if (have && !have.waiting) return
    this.metrics.gaveUp = (this.metrics.gaveUp || 0) + 1
    this.log(`a message never came through after ${e.tries} tries (${isGroup(e.jid) ? 'group' : 'chat'})`)
    if (!have) this.showWaiting(e)
    const m = this.store.findMessage(e.jid, e.key.id)
    if (m?.waiting) {
      m.text = 'Couldn’t load this message. Open WhatsApp on your phone to see it.'
      m.gaveUp = true
      this.store.saveMessage(m)
      try { this.emit('event', { type: 'message', message: this.publicMsg(m) }) } catch {}
    }
  }
  missingArrived(id) {
    const e = this.pending.get(id)
    if (!e) return
    clearTimeout(e.timer)
    this.pending.delete(id)
    this.savePending()
    if (e.tries) this.log(`a missing message came through after ${e.tries} ${e.tries === 1 ? 'try' : 'tries'}`)
  }
  dropMissing(id) { const e = this.pending.get(id); if (e) { clearTimeout(e.timer); this.pending.delete(id) } }

  /** Counted (and the reason logged, now and then) so Connection & status can show it. */
  noteUndecrypted(m) {
    this.metrics.undecrypted = (this.metrics.undecrypted || 0) + 1
    const why = String(m?.messageStubParameters?.[0] || 'unknown').slice(0, 80)
    const now = Date.now()
    if (!this.lastUndecryptedLog || now - this.lastUndecryptedLog > 60e3) {
      this.lastUndecryptedLog = now
      this.log(`couldn't decrypt a message yet in ${isGroup(m?.key?.remoteJid || '') ? 'a group' : 'a chat'} (${why}); WhatsApp retries, then we ask the phone`)
    }
  }

  /** Raw Baileys message -> our slim shape, stored under the canonical chat. */
  ingest(m, opts) {
    const k = m?.key
    const rj = k?.remoteJid
    if (!rj || rj.endsWith('@broadcast') || rj.endsWith('@newsletter')) return null

    // every alternate address WhatsApp hands us is a free LID->phone mapping
    this.linkAndNotify(rj, k.remoteJidAlt || k.senderPn || k.senderLid)
    // the copy the phone re-sends for a message we couldn't read yet often has no sender: the placeholder had it
    const part = senderOf(m) || this.knownSender(rj, k.id)
    if (part) this.linkAndNotify(part, k.participantAlt || k.participantPn || k.participantLid)

    // Grab the sender's WhatsApp name before anything below can skip this
    // message (reactions, unsupported types, old history all carry it too).
    this.rememberName(m)

    const c = inner(m.message)
    if (!c) return null
    if (num(m.messageTimestamp) && num(m.messageTimestamp) < historyCutoff()) return null // outside the history window
    if (c.reactionMessage) {
      this.applyReactionEvent({
        key: c.reactionMessage.key || k,
        reaction: c.reactionMessage,
        reactorKey: k,
      })
      return null
    }
    const pm = c.protocolMessage
    if (pm?.key?.id) {
      const t = pm.type
      if (t === 0 || t === 'REVOKE') { this.applyRemoteDelete(pm.key, k); return null }
      if (t === 14 || t === 'MESSAGE_EDIT') { this.applyRemoteEdit(pm.key, k, pm.editedMessage); return null }
    }
    // In groups, a sender's first message after a key change carries the key hand-out
    // (senderKeyDistributionMessage) next to the real content: keep the content. Skip only
    // when the hand-out (or other bookkeeping) is all there is.
    const kinds = Object.keys(c).filter((x) => c[x] != null && !META_KEYS.has(x))
    if (!kinds.length) return null
    if (c.pollUpdateMessage) { this.applyPollVote(k, c.pollUpdateMessage); return null }

    let type = 'text'
    let text = ''
    let mediaKey = null
    let fileName
    let poll, prm, ptt, wf
    const pollKey = POLL_KEYS.find((x) => c[x])
    if (c.conversation) text = c.conversation
    else if (c.extendedTextMessage?.text) text = c.extendedTextMessage.text
    else if (c.imageMessage) { type = 'image'; text = c.imageMessage.caption || ''; mediaKey = 'imageMessage' }
    else if (c.ptvMessage) { type = 'ptv'; mediaKey = 'ptvMessage' } // a video note (the round one)
    else if (c.videoMessage) { type = 'video'; text = c.videoMessage.caption || ''; mediaKey = 'videoMessage' }
    else if (c.audioMessage) { type = 'audio'; mediaKey = 'audioMessage'; ptt = !!c.audioMessage.ptt || undefined; wf = waveList(c.audioMessage.waveform) }
    else if (pollKey) {
      const pc = c[pollKey]
      const secret = toBuf(m.message?.messageContextInfo?.messageSecret || c.messageContextInfo?.messageSecret)
      type = 'poll'
      text = String(pc.name || 'Poll').slice(0, 300)
      poll = { options: (pc.options || []).map((o) => String(o?.optionName || '')).slice(0, MAX_OPTIONS), multi: Number(pc.selectableOptionsCount || 0) !== 1, secret: secret ? secret.toString('base64') : undefined }
      // kept so Baileys can open votes (getMessage) and so can we
      prm = toJsonSafe({ key: { remoteJid: rj, id: k.id, fromMe: !!k.fromMe, participant: part }, message: { [pollKey]: { ...pc, contextInfo: undefined }, ...(secret ? { messageContextInfo: { messageSecret: secret } } : {}) } })
    }
    else if (c.stickerMessage) { type = 'sticker'; mediaKey = 'stickerMessage' }
    else if (c.documentMessage) {
      type = 'document'
      fileName = c.documentMessage.fileName || 'Document'
      text = c.documentMessage.caption || ''
      mediaKey = 'documentMessage'
    } else if (c.locationMessage) {
      type = 'location'
      text = `${c.locationMessage.degreesLatitude}, ${c.locationMessage.degreesLongitude}`
    } else if (c.contactMessage) {
      type = 'contact'
      text = c.contactMessage.displayName || 'Contact'
    } else if (c.contactsArrayMessage) {
      type = 'contact'
      const n = (c.contactsArrayMessage.contacts || []).length
      text = c.contactsArrayMessage.displayName || `${n || 'Some'} contact${n === 1 ? '' : 's'}`
    } else if (c.liveLocationMessage) {
      type = 'location'
      text = `${c.liveLocationMessage.degreesLatitude}, ${c.liveLocationMessage.degreesLongitude}`
    } else if ((text = otherText(c))) {
      // invites, events, business buttons and lists, picked answers…: their words, as a message
    } else if (kinds.some((x) => !QUIET_KEYS.has(x))) {
      // a kind we don't show yet: say so (like WhatsApp Web) rather than lose it without a trace
      type = 'unsupported'
      text = 'This message isn’t supported here yet. Open WhatsApp on your phone to see it.'
      this.unsupportedSeen ??= new Set()
      const kind = kinds.find((x) => !QUIET_KEYS.has(x))
      if (!this.unsupportedSeen.has(kind) && this.unsupportedSeen.size < 30) { this.unsupportedSeen.add(kind); this.log(`message kind not shown yet: ${kind}`) }
    } else {
      return null
    }

    const jid = this.store.canon(rj)
    const group = isGroup(jid)
    const sender = part ? this.store.canon(part) : undefined
    if (group && !k.fromMe && !part) {
      // shouldn't happen any more; if it does, the log says what WhatsApp sent (field names only, no content)
      this.noSender ??= new Set()
      if (!this.noSender.has(jid) && this.noSender.size < 50) {
        this.noSender.add(jid)
        this.log(`group message without a sender in ${jid}: key fields [${Object.keys(k).join(', ')}], message fields [${Object.keys(m).filter((x) => x !== 'message').join(', ')}]`)
      }
    }
    // a group member we only know by their hidden id (LID): the group's member list has their number
    if (group && sender && isLid(sender) && !this.store.alias.has(sender)) {
      this.learnGroup(jid, sender)
      this.scheduleLidResolve()
    }

    let rm
    if (mediaKey) {
      const sub = { ...c[mediaKey] }
      delete sub.jpegThumbnail // big, and we fetch the real thing on demand
      delete sub.contextInfo
      rm = toJsonSafe({
        key: { remoteJid: rj, id: k.id, fromMe: !!k.fromMe, participant: part },
        // a video note downloads like any video (same keys); kept as one so every Baileys version can fetch it
        message: { [mediaKey === 'ptvMessage' ? 'videoMessage' : mediaKey]: sub },
      })
    }

    // what this message is replying to, if anything
    const ctx = Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo?.stanzaId)?.contextInfo
    let quote
    if (ctx?.stanzaId) {
      const q = inner(ctx.quotedMessage) || {}
      const qText =
        q.conversation || q.extendedTextMessage?.text || q.imageMessage?.caption || q.videoMessage?.caption ||
        (q.imageMessage ? '📷 Photo' : q.videoMessage ? '🎥 Video' : q.audioMessage ? '🎤 Voice message' :
         q.documentMessage ? '📄 ' + (q.documentMessage.fileName || 'Document') : q.stickerMessage ? 'Sticker' :
         q.ptvMessage ? '📹 Video message' : '')
      const qSender = ctx.participant ? this.store.canon(ctx.participant) : null
      quote = {
        id: ctx.stanzaId,
        text: String(qText).slice(0, 300),
        sender: qSender || undefined,
        fromMe: !!(qSender && this.me?.jid && qSender === this.store.canon(this.me.jid)),
      }
    }

    // who this message @mentions (text holds "@<number>", WhatsApp lists the people)
    const mctx = Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo?.mentionedJid?.length)?.contextInfo
    const mentions = (mctx?.mentionedJid || []).slice(0, 50).map((j) => ({ t: String(j).split('@')[0].split(':')[0], j: this.store.canon(j) }))

    // forwarded? WhatsApp counts the hops (5+ shows as "Forwarded many times")
    const fctx = Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo?.isForwarded)?.contextInfo
    const fwd = fctx ? Math.max(1, num(fctx.forwardingScore)) : undefined

    const msg = {
      mentions: mentions.length ? mentions : undefined,
      quote,
      fwd,
      id: k.id,
      jid,
      fromMe: !!k.fromMe,
      // Outgoing messages start as sent/pending until WhatsApp sends a receipt.
      status: k.fromMe ? (messageStatusValue(m.status) ?? 2) : undefined,
      ts: num(m.messageTimestamp) || Math.floor(Date.now() / 1000),
      type,
      text,
      fileName,
      dur: mediaKey && num(c[mediaKey]?.seconds) ? num(c[mediaKey].seconds) : undefined, // video / voice length (s)
      ptt, // a voice message (recorded, not a sent audio file)
      wf, // its waveform: 64 bars, 0–100
      poll, // { options, multi, secret }; the votes arrive separately (votes: { who: [option indexes] })
      prm,
      sender,
      rj: rj !== jid ? rj : undefined, // original address, needed for receipts
      rp: part || undefined,
      rm,
    }
    return this.store.addMessage(msg, opts)
  }

  /** Who sent a message we couldn't decrypt yet (the phone's re-sent copy may not say). */
  rememberSender(m) {
    const k = m?.key
    const who = senderOf(m)
    if (!k?.id || !who || !isGroup(this.store.canon(k.remoteJid || ''))) return
    const map = (this.senders ??= new Map())
    map.set(k.id, who)
    if (map.size > 5000) map.delete(map.keys().next().value)
  }
  knownSender(rj, id) {
    if (!id || !isGroup(this.store.canon(rj || ''))) return undefined
    return this.senders?.get(id) || this.store.findMessage(rj, id)?.rp || undefined
  }

  /** Save the sender's WhatsApp profile name (and business name) if present. */
  rememberName(m) {
    const k = m?.key
    if (!k?.remoteJid || k.fromMe) return
    const who = isGroup(this.store.canon(k.remoteJid)) ? senderOf(m) || this.knownSender(k.remoteJid, k.id) : k.remoteJid
    if (!who) return
    const info = {}
    if (m.pushName && m.pushName.trim()) info.notify = m.pushName.trim()
    if (m.verifiedBizName) info.verified = m.verifiedBizName
    if (!info.notify && !info.verified) {
      this.noteMissingName(who)
      return
    }
    const had = this.store.profileName(who)
    this.store.setContact(who, info)
    if (!had && info.notify) this.log(`WhatsApp name for ${phoneOf(this.store.canon(who)) || this.store.canon(who)}: ${info.notify}`)
  }

  /** Log once per contact when their messages arrive without a WhatsApp name. */
  noteMissingName(who) {
    const jid = this.store.canon(who)
    this.nameless ??= new Set()
    if (this.nameless.has(jid) || this.store.profileName(jid) || this.nameless.size > 500) return
    this.nameless.add(jid)
    this.log(`no WhatsApp name included in messages from ${phoneOf(jid) || jid}`)
  }

  // ---------------------------------------------------- delete & edit
  applyRemoteDelete(targetKey, envelopeKey) {
    const jid = this.store.canon(targetKey.remoteJid || envelopeKey?.remoteJid || '')
    if (!jid) return
    const m = this.store.markDeleted(jid, targetKey.id)
    if (m) {
      this.emit('event', { type: 'message', message: this.publicMsg(m) })
      this.emit('event', { type: 'chats' })
    }
  }

  applyRemoteEdit(targetKey, envelopeKey, content) {
    const jid = this.store.canon(targetKey.remoteJid || envelopeKey?.remoteJid || '')
    const text = textOf(inner(content) || content)
    if (!jid || text == null) return
    const m = this.store.markEdited(jid, targetKey.id, text)
    if (m) {
      this.emit('event', { type: 'message', message: this.publicMsg(m) })
      this.emit('event', { type: 'chats' })
    }
  }

  keyFor(m, fallbackJid) {
    return { remoteJid: m.rj || fallbackJid, id: m.id, fromMe: !!m.fromMe, participant: m.rp || undefined }
  }

  /** Delete for everyone (your own messages, ~2.5 days) or just for you. */
  async deleteMessage(jid, id, everyone) {
    jid = this.store.canon(jid)
    const m = this.store.findMessage(jid, id)
    if (!m) throw Object.assign(new Error('Message not found'), { status: 404 })
    if (everyone) {
      if (!m.fromMe) throw Object.assign(new Error('You can only delete your own messages for everyone'), { status: 403 })
      if (m.deleted) return this.publicMsg(m)
      if (Date.now() / 1000 - m.ts > 60 * 3600) {
        throw Object.assign(new Error('Too old to delete for everyone. WhatsApp only allows it for about 2½ days.'), { status: 400 })
      }
      this.ensureConnected()
      const target = await this.sendJid(jid)
      await this.sock.sendMessage(target, { delete: this.keyFor(m, target) })
      const u = this.store.markDeleted(jid, id)
      this.emit('event', { type: 'message', message: this.publicMsg(u) })
      this.emit('event', { type: 'chats' })
      return this.publicMsg(u)
    }
    // for me: also remove it from your phone, like WhatsApp Web does
    let synced = false
    try {
      if (this.sock?.chatModify && this.status === 'connected') {
        const key = this.keyFor(m, jid)
        await this.sock.chatModify({ deleteForMe: { deleteMedia: false, key, timestamp: m.ts } }, key.remoteJid)
        synced = true
      }
    } catch (e) {
      this.log('delete-for-me sync failed (removed on this site only):', e?.message || e)
    }
    this.store.removeMessage(jid, id)
    this.emit('event', { type: 'message-removed', jid, id })
    this.emit('event', { type: 'chats' })
    return { removed: true, synced }
  }

  /** Edit your own text message (WhatsApp allows 15 minutes). */
  async editMessage(jid, id, text) {
    jid = this.store.canon(jid)
    text = String(text || '').trim()
    const m = this.store.findMessage(jid, id)
    if (!m) throw Object.assign(new Error('Message not found'), { status: 404 })
    if (!m.fromMe) throw Object.assign(new Error('You can only edit your own messages'), { status: 403 })
    if (m.deleted) throw Object.assign(new Error('That message was deleted'), { status: 400 })
    if (m.type !== 'text') throw Object.assign(new Error('Only text messages can be edited'), { status: 400 })
    if (!text) throw Object.assign(new Error('The message cannot be empty'), { status: 400 })
    if (text.length > 65000) throw Object.assign(new Error('Message too long'), { status: 400 })
    if (Date.now() / 1000 - m.ts > 15 * 60) {
      throw Object.assign(new Error('WhatsApp only lets you edit a message within 15 minutes of sending it'), { status: 400 })
    }
    if (text === m.text) return this.publicMsg(m)
    this.ensureConnected()
    const target = await this.sendJid(jid)
    await this.sock.sendMessage(target, { text, edit: this.keyFor(m, target) })
    const u = this.store.markEdited(jid, id, text)
    this.emit('event', { type: 'message', message: this.publicMsg(u) })
    this.emit('event', { type: 'chats' })
    return this.publicMsg(u)
  }

  publicMsg(m) {
    return {
      id: m.id,
      jid: m.jid,
      fromMe: m.fromMe,
      status: m.fromMe ? (messageStatusValue(m.status) ?? 2) : undefined,
      rsum: m.fromMe && m.rsum ? m.rsum : undefined,
      ts: m.ts,
      type: m.type,
      text: m.text,
      gaveUp: m.gaveUp || undefined,
      media: !!m.rm,
      fileName: m.fileName,
      dur: m.dur || undefined,
      ptt: m.ptt || undefined,
      wf: m.wf,
      poll: this.store.pollView(m, this.me?.jid),
      quote: this.store.quoteView(m.quote),
      deleted: !!m.deleted,
      edited: !!m.edited,
      hist: this.store.histOn?.() && m.hist?.length ? m.hist.length : undefined,
      fwd: m.fwd && !m.deleted ? m.fwd : undefined,
      senderName: isGroup(m.jid) && !m.fromMe && m.sender ? this.store.displayName(m.sender) : '',
      sender: isGroup(m.jid) && !m.fromMe ? m.sender : undefined,
      reactions: this.store.reactionView(m, this.me?.jid),
      mentions: this.store.mentionView(m, this.me?.jid),
    }
  }

  applyReactionEvent(entry = {}) {
    const targetKey = entry?.key || entry?.reaction?.key || {}
    const reaction = entry?.reaction || {}
    const reactorKey = entry?.reactorKey || reaction?.key || {}
    const targetId = targetKey?.id
    const rawJid = targetKey?.remoteJid
    if (!targetId || !rawJid) return null
    const jid = this.store.canon(rawJid)
    if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return null
    const reactorRaw = reactorKey?.fromMe ? this.me?.jid || reactorKey?.remoteJid : (isGroup(jid) ? reactorKey?.participant || reactorKey?.participantAlt : reactorKey?.remoteJid)
    const reactor = reactorRaw ? this.store.canon(reactorRaw) : null
    if (!reactor) return null
    const m = this.store.setReaction(jid, targetId, reactor, reaction?.text || '')
    if (!m) return null
    this.metrics.reactionsIn++
    this.metrics.lastInboundAt = Date.now()
    this.metrics.lastEventAt = Date.now()
    const payload = { type: 'reaction', jid, id: targetId, reactions: this.store.reactionView(m, this.me?.jid) }
    this.emit('event', payload)
    // Buddy listens for 👍 on its messages (a separate event name: never counts as someone using the page)
    try { this.emit('wa:react', { jid, id: targetId, emoji: reaction?.text || '', who: reactor, fromMe: !!reactorKey?.fromMe }) } catch {}
    return payload
  }

  async presenceSubscribe(jid) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    // remembered so we can ask again when we come back online or reconnect
    const watching = (this.watching ??= new Map())
    watching.delete(jid)
    watching.set(jid, Date.now())
    if (watching.size > 20) watching.delete(watching.keys().next().value)
    const target = await this.sendJid(jid)
    try {
      if (typeof this.sock.presenceSubscribe === 'function') await this.sock.presenceSubscribe(target)
    } catch (e) { this.log('presence subscribe failed:', e?.message || e) }
    return this.publicPresence(jid)
  }

  /** Chats someone had open in the last few minutes: subscribe again (after going online). */
  async resubscribe() {
    if (!this.watching || !this.sock || this.status !== 'connected' || typeof this.sock.presenceSubscribe !== 'function') return
    const now = Date.now()
    for (const [jid, at] of this.watching) if (now - at > 10 * 60e3) this.watching.delete(jid)
    for (const jid of [...this.watching.keys()].slice(-5)) {
      try { await this.sock.presenceSubscribe(await this.sendJid(jid)) } catch (e) { this.log('presence subscribe failed:', e?.message || e) }
    }
  }

  /** presence.update from Baileys: online / last seen, or typing in a chat. */
  onPresence({ id, presences = {} } = {}) {
    if (!id) return
    const chatJid = this.store.canon(id)
    const group = isGroup(chatJid)
    for (const [participant, raw] of Object.entries(presences || {})) {
      const who = this.store.canon(participant || id)
      const state = {
        lastKnownPresence: raw?.lastKnownPresence || 'unknown',
        lastSeen: raw?.lastSeen ? Number(raw.lastSeen) : null,
        at: Date.now(),
      }
      if (group) {
        // typing in a group says nothing about their own chat with you, so it's kept apart
        const all = (this.groupTyping ??= new Map())
        const g = all.get(chatJid) || new Map()
        if (state.lastKnownPresence === 'composing' || state.lastKnownPresence === 'recording') g.set(who, state)
        else g.delete(who)
        if (g.size) all.set(chatJid, g)
        else all.delete(chatJid)
      } else {
        this.presence.set(chatJid, state)
      }
      this.metrics.lastPresenceAt = state.at
      this.metrics.lastEventAt = state.at
      this.emit('event', {
        type: 'presence',
        jid: chatJid,
        participant: who,
        name: group ? this.store.displayName(who) : undefined,
        ...state,
      })
    }
  }

  // ------------------------------------------------ you, online on WhatsApp
  // Each open tab says whether its person is using it (tab visible, touched in the
  // last couple of minutes). Any tab in use: online. All quiet or closed: offline,
  // so the phone gets its notifications again and "last seen" is right.
  reportActive(tab, active) {
    const tabs = (this.selfTabs ??= new Map())
    tabs.delete(tab)
    if (active) tabs.set(tab, Date.now() + SELF_TTL)
    while (tabs.size > 20) tabs.delete(tabs.keys().next().value)
    this.settleSelf()
    return { online: !!this.selfWanted, ttl: SELF_TTL }
  }

  settleSelf() {
    const tabs = (this.selfTabs ??= new Map())
    const now = Date.now()
    let next = Infinity
    for (const [t, until] of tabs) {
      if (until <= now) tabs.delete(t)
      else next = Math.min(next, until)
    }
    clearTimeout(this.selfTimer)
    if (tabs.size) {
      this.selfTimer = setTimeout(() => this.settleSelf(), next - now + 50)
      this.selfTimer.unref?.()
    }
    const want = tabs.size > 0
    if (want !== !!this.selfWanted) {
      this.selfWanted = want
      this.syncSelfPresence().catch(() => {})
    }
  }

  /** Tell WhatsApp, but only when it changes (and only while connected). */
  async syncSelfPresence() {
    const want = this.selfWanted ? 'available' : 'unavailable'
    if (!this.sock || this.status !== 'connected' || this.selfSent === want) return false
    if (typeof this.sock.sendPresenceUpdate !== 'function') return false
    this.selfSent = want
    try {
      await this.sock.sendPresenceUpdate(want)
    } catch (e) {
      if (this.selfSent === want) this.selfSent = null
      this.log('could not update online status:', e?.message || e)
      return false
    }
    this.emit('event', { type: 'self-presence', state: want })
    // WhatsApp only sends presence to clients that are online: catch up on the open chats
    if (want === 'available') this.resubscribe().catch(() => {})
    return true
  }

  async typing(jid, state) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    const target = await this.sendJid(jid)
    const next = ['composing', 'recording', 'paused'].includes(state) ? state : 'paused'
    if (typeof this.sock.sendPresenceUpdate === 'function') await this.sock.sendPresenceUpdate(next, target)
    return { ok: true, state: next }
  }

  // ------------------------------------------------------------ forwarding
  /**
   * Forward messages to up to 5 chats, oldest first, like WhatsApp: marked
   * "Forwarded" (unless you wrote them) with the hop count carried on. Media
   * is fetched once and uploaded fresh for the first chat; the rest get a
   * forward of that copy, so nothing is uploaded twice.
   */
  async forward(jid, ids, targets) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    const list = []
    for (const id of new Set(ids)) {
      const m = this.store.findMessage(jid, id)
      if (!m) throw Object.assign(new Error('Message not found'), { status: 404 })
      if (!forwardable(m)) {
        throw Object.assign(new Error(m.deleted ? "Deleted messages can't be forwarded" : "That message can't be forwarded"), { status: 400 })
      }
      list.push(m)
    }
    const order = this.store.orderIds(jid, list.map((m) => m.id))
    list.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
    const firstCopy = new Map() // message id -> what we sent to the first chat
    const media = new Map() // message id -> download (once)
    let sent = 0
    let failed = 0
    let error = null
    try {
    for (const to of [...new Set(targets.map((t) => this.store.canon(t)))]) {
      const target = await this.sendJid(to)
      for (const m of list) {
        try {
          const prev = firstCopy.get(m.id)
          const content = prev ? { forward: prev } : await this.forwardContent(m, media)
          const out = await this.sock.sendMessage(target, content)
          if (!prev && out?.message) {
            // keep only the message itself (no extra context keys) for the next chats
            const k = Object.keys(out.message).find((x) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(x))
            if (k) firstCopy.set(m.id, { key: out.key, message: { [k]: out.message[k] } })
          }
          sent++
          this.metrics.messagesOut++
          this.metrics.lastOutboundAt = Date.now()
          this.metrics.lastEventAt = Date.now()
          const msg = out ? this.ingest(out, { bumpUnread: false }) : null
          if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
        } catch (e) {
          failed++
          error ??= e?.message || String(e)
          this.log('forward failed:', m.id, '->', to, e?.message || e)
        }
        if (list.length * targets.length > 1) await sleep(120) // easy on WhatsApp
      }
    }
    } finally {
      // the downloaded files are not needed any more
      for (const p of media.values()) p.then((f) => f?.release?.(), () => {})
    }
    this.emit('event', { type: 'chats' })
    return { sent, failed, error }
  }

  /** What to send for a forwarded copy of a stored message. */
  async forwardContent(m, cache = new Map()) {
    const score = (m.fwd || 0) + (m.fromMe ? 0 : 1)
    const contextInfo = score > 0 ? { isForwarded: true, forwardingScore: score } : undefined
    if (m.type === 'text') return { text: m.text, contextInfo }
    if (m.type === 'location') {
      const [lat, lng] = String(m.text).split(',').map((x) => Number(x.trim()))
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('That location can\'t be forwarded')
      return { location: { degreesLatitude: lat, degreesLongitude: lng }, contextInfo }
    }
    if (!cache.has(m.id)) cache.set(m.id, this.media(m.jid, m.id))
    const file = await cache.get(m.id)
    if (!file?.path) throw new Error('Media not available')
    const sub = Object.values(fromJsonSafe(m.rm).message || {})[0] || {}
    const mimetype = file.mime || sub.mimetype || undefined
    const caption = m.text || undefined
    if (m.type === 'image') return { image: { url: file.path }, mimetype, caption, contextInfo }
    if (m.type === 'ptv') return { video: { url: file.path }, mimetype: mimetype || 'video/mp4', ptv: true, seconds: m.dur || undefined, contextInfo }
    if (m.type === 'video') return { video: { url: file.path }, mimetype, caption, gifPlayback: !!sub.gifPlayback || undefined, contextInfo }
    if (m.type === 'audio') return { audio: { url: file.path }, mimetype, ptt: !!sub.ptt, contextInfo }
    if (m.type === 'sticker') return { sticker: { url: file.path }, mimetype: mimetype || 'image/webp', contextInfo }
    return { document: { url: file.path }, mimetype: mimetype || 'application/octet-stream', fileName: m.fileName || file.fileName || 'file', caption, contextInfo }
  }

  async react(jid, messageId, emoji) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    const target = await this.sendJid(jid)
    const m = this.store.findMessage(jid, messageId)
    if (!m) { const e = new Error('Message not found'); e.status = 404; throw e }
    const key = { remoteJid: m.rj || jid, id: m.id, fromMe: !!m.fromMe, participant: m.rp }
    await this.sock.sendMessage(target, { react: { text: emoji || '', key } })
    const mine = this.me?.jid || this.store.canon(this.sock.user?.id || '')
    const updated = this.store.setReaction(jid, messageId, this.store.canon(mine), emoji || '')
    this.metrics.reactionsOut++
    this.metrics.lastOutboundAt = Date.now()
    this.metrics.lastEventAt = Date.now()
    if (updated) this.emit('event', { type: 'reaction', jid, id: messageId, reactions: this.store.reactionView(updated, this.me?.jid) })
    return { id: messageId, reactions: updated ? this.store.reactionView(updated, this.me?.jid) : [] }
  }

  /** Load this account's groups (one account at a time; see oneGroupLoadAtATime). */
  loadGroups(sock) {
    this.groupLoads = (this.groupLoads || 0) + 1
    return oneGroupLoadAtATime(() => {
      if (this.sock !== sock || this.stopped) return // it connected again, or was removed, while waiting its turn
      return Promise.race([
        this.loadGroupsNow(sock),
        new Promise((resolve) => setTimeout(resolve, GROUP_LOAD_WAIT_MS).unref?.()), // a stuck answer must not hold up the others
      ])
    }).finally(() => { this.groupLoads-- })
  }
  async loadGroupsNow(sock) {
    try {
      const all = await sock.groupFetchAllParticipating()
      if (this.sock !== sock || this.stopped) return
      let linked = false
      for (const g of Object.values(all || {})) {
        this.groupCache.set(g.id, g)
        if (g.subject) this.store.setGroup(g.id, g.subject)
        linked = this.learnParticipants(g.participants) || linked
      }
      if (linked) this.scheduleLidResolve()
      this.emit('event', { type: 'chats' })
    } catch (e) {
      this.log('could not list groups:', e.message)
    }
  }

  /** Group members come with their hidden id (LID) and, usually, their number: remember which is which. */
  learnParticipants(list) {
    let changed = false
    for (const p of list || []) {
      const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean)
      const lid = ids.find(isLid), pn = ids.map(toPn).find(Boolean)
      if (lid && pn) {
        const before = this.store.canon(lid)
        if (this.store.link(lid, pn)) {
          changed = true
          if (before !== this.store.canon(lid)) this.emit('event', { type: 'merged', from: before, to: this.store.canon(lid) })
        }
      }
    }
    return changed
  }

  /** Someone in a group we can't name yet: fetch the member list (at most every 10 minutes per group). */
  learnGroup(jid, lid) {
    // the member list we already have may know them
    const cached = this.groupCache.get(jid)
    if (cached?.participants) this.learnParticipants(cached.participants)
    if (lid && this.store.alias.has(bare(lid))) return
    const now = Date.now()
    this.groupLearnAt ??= new Map()
    if (!this.sock?.groupMetadata || now - (this.groupLearnAt.get(jid) || 0) < 10 * 60e3) return
    this.groupLearnAt.set(jid, now)
    ;(this.groupQueue ??= []).push(jid)
    this.pumpGroups()
  }

  /** One member-list request at a time: a new account syncing dozens of groups would otherwise hit WhatsApp's rate limit. */
  async pumpGroups() {
    if (this.groupPumping) return
    this.groupPumping = true
    try {
      while (this.groupQueue?.length && this.sock?.groupMetadata) {
        const jid = this.groupQueue.shift()
        try {
          const md = await this.sock.groupMetadata(jid)
          if (md?.participants) {
            this.groupCache.set(jid, { ...(this.groupCache.get(jid) || {}), ...md })
            this.learnParticipants(md.participants)
          }
        } catch (e) {
          this.groupLearnAt?.set(jid, Date.now() - 9 * 60e3) // try again in about a minute
          this.log('group member list failed:', jid, e?.message || e)
        }
        if (this.groupQueue.length) await sleep(350)
      }
    } finally {
      this.groupPumping = false
    }
    this.scheduleLidResolve()
  }

  /** Names changed (a hidden id got its number): open pages re-draw, once things settle. */
  namesChanged() {
    clearTimeout(this.namesTimer)
    this.namesTimer = setTimeout(() => this.emit('event', { type: 'names' }), 1500)
    this.namesTimer.unref?.()
  }

  /** Ask Baileys' own LID store about chats we still only know by LID. */
  scheduleLidResolve() {
    clearTimeout(this.lidTimer)
    this.lidTimer = setTimeout(() => this.resolveLids().catch(() => {}), 3000)
  }

  async resolveLids() {
    const repo = this.sock?.signalRepository?.lidMapping
    if (!repo?.getPNForLID) return
    let changed = false
    for (const lid of this.store.pendingLids()) {
      // try each one again after 2 minutes (the number often turns up later, e.g. after history sync)
      if (this.store.alias.has(lid) || Date.now() - (this.lidTried.get(lid) || 0) < 2 * 60e3) continue
      this.lidTried.set(lid, Date.now())
      try {
        const pn = await repo.getPNForLID(lid)
        if (pn) {
          const before = this.store.canon(lid)
          if (this.store.link(lid, pn)) {
            changed = true
            this.emit('event', { type: 'merged', from: before, to: this.store.canon(lid) })
          }
        }
      } catch {
        /* unknown to the local store; will resolve when a message carries it */
      }
    }
    if (changed) this.emit('event', { type: 'chats' })
    const left = this.store.pendingLids().length
    if (left !== this.lidsLeft) {
      this.lidsLeft = left
      if (left) this.log(`${left} people known only by WhatsApp's hidden id so far (no number yet); will keep asking`)
    }
    // Baileys learns numbers in the background (history, contacts, groups): look again in a bit
    clearTimeout(this.lidRetry)
    if (left && this.sock) {
      this.lidRetry = setTimeout(() => this.resolveLids().catch(() => {}), 150e3)
      this.lidRetry.unref?.()
    }
  }

  // ------------------------------------------------------------- actions
  ensureConnected() {
    if (!this.sock || this.status !== 'connected') {
      const e = new Error('WhatsApp is not connected yet')
      e.status = 409
      throw e
    }
  }

  // WhatsApp is migrating personal contacts from PN JIDs (@s.whatsapp.net)
  // to LID JIDs (@lid). Baileys rc14 can still enter assertSessions with the
  // PN address and WhatsApp may answer 406/not-acceptable. Resolve a PN to its
  // LID immediately before sending so the encryption-session lookup uses the
  // address WhatsApp expects. Groups are left untouched.
  async sendJid(jid) {
    const target = this.store.canon(jid)
    if (!isPn(target) || isGroup(target)) return target

    const mapping = this.sock?.signalRepository?.lidMapping
    try {
      if (mapping?.getLIDsForPNs) {
        const rows = await mapping.getLIDsForPNs([target])
        const lid = Array.isArray(rows) ? rows.find((x) => x?.pn === target)?.lid || rows.find((x) => x?.lid)?.lid : null
        if (lid) {
          this.store.link(lid, target)
          this.log(`resolved send target ${target} -> ${lid}`)
          return lid
        }
      }
    } catch (e) {
      this.log(`send target LID lookup failed for ${target}: ${e?.message || e}`)
    }

    // The local store may already know the LID from an incoming/history event
    // even when Baileys' live mapping cache does not. Use that as a fallback.
    for (const [lid, pn] of this.store.alias) {
      if (pn === target && isLid(lid)) {
        this.log(`using stored send target ${target} -> ${lid}`)
        return lid
      }
    }
    return target
  }

  /** Rebuild a stored message into the shape Baileys needs for `quoted`. */
  quotedFor(jid, replyTo) {
    const m = replyTo && this.store.findMessage(jid, replyTo)
    if (!m) return undefined
    const key = { remoteJid: m.rj || m.jid, id: m.id, fromMe: m.fromMe, participant: m.rp }
    const message = m.rm ? fromJsonSafe(m.rm).message : { conversation: m.text || '' }
    return { key, message }
  }

  async send(jid, text, replyTo, mentions) {
    this.ensureConnected()
    const target = await this.sendJid(jid)
    const quoted = this.quotedFor(jid, replyTo)
    const content = { text }
    const ms = [...new Set((Array.isArray(mentions) ? mentions : []).map(String))]
      .filter((j) => /^\d+(:\d+)?@(s\.whatsapp\.net|lid)$/.test(j) && text.includes('@' + j.split('@')[0].split(':')[0]))
      .slice(0, 50)
    if (ms.length) content.mentions = ms
    const sent = await this.sock.sendMessage(target, content, quoted ? { quoted } : undefined)
    const msg = this.ingest(sent, { bumpUnread: false })
    this.metrics.messagesOut++
    this.metrics.lastOutboundAt = Date.now()
    this.metrics.lastEventAt = Date.now()
    if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
    if (msg) this.emit('wa:new', this.publicMsg(msg)) // typed here: Buddy's commands work from this site too
    this.emit('event', { type: 'chats' })
    return msg ? this.publicMsg(msg) : null
  }

  async sendMedia(jid, file, { mime, name, caption, thumb, replyTo }) {
    this.ensureConnected()
    const target = await this.sendJid(jid)
    let content
    if (mime === 'image/jpeg') {
      content = { image: { url: file }, mimetype: 'image/jpeg', caption: caption || undefined }
      // A client-made thumbnail means we don't need sharp/jimp on the server.
      if (thumb) content.jpegThumbnail = thumb
    } else {
      content = {
        document: { url: file },
        mimetype: mime || 'application/octet-stream',
        fileName: name || 'file',
        caption: caption || undefined,
      }
    }
    const quoted = this.quotedFor(jid, replyTo)
    const sent = await this.sock.sendMessage(target, content, quoted ? { quoted } : undefined)
    const msg = this.ingest(sent, { bumpUnread: false })
    this.metrics.messagesOut++
    this.metrics.lastOutboundAt = Date.now()
    this.metrics.lastEventAt = Date.now()
    if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
    this.emit('event', { type: 'chats' })
    return msg ? this.publicMsg(msg) : null
  }

  /** A video note (the round one): recorded in the browser (`file` is on disk), made phone-friendly here. */
  async sendVideoNote(jid, file, { mime, seconds, replyTo } = {}) {
    this.ensureConnected()
    const note = await makeVideoNote(file, mime)
    try {
      const target = await this.sendJid(jid)
      const content = { video: { url: note.file }, ptv: true, mimetype: 'video/mp4' }
      const secs = note.seconds || Math.round(Number(seconds) || 0)
      if (secs > 0) content.seconds = Math.min(VIDEO_NOTE_MAX_S, secs)
      if (note.thumb) content.jpegThumbnail = note.thumb
      const quoted = this.quotedFor(jid, replyTo)
      const sent = await this.sock.sendMessage(target, content, quoted ? { quoted } : undefined)
      const msg = this.ingest(sent, { bumpUnread: false })
      this.metrics.messagesOut++
      this.metrics.lastOutboundAt = Date.now()
      this.metrics.lastEventAt = Date.now()
      if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
      this.emit('event', { type: 'chats' })
      return msg ? this.publicMsg(msg) : null
    } finally {
      note.cleanup()
    }
  }

  // ------------------------------------------------------------------ polls
  /** Every way a person might be written in a vote's signature: as given, by number, by hidden id. */
  idsOf(j) {
    if (!j) return []
    const c = this.store.canon(j)
    const lids = [...this.store.alias].filter(([, pn]) => pn === c).map(([lid]) => lid)
    return [j, bare(j), c, ...lids]
  }
  myIds() { return [this.me?.jid, this.me?.lid, ...this.idsOf(this.me?.jid)].filter(Boolean) }
  /** A phone-number id's hidden id (LID), if we know it. */
  lidOf(j) {
    if (!j || isLid(j)) return j ? bare(j) : null
    const pn = this.store.canon(j)
    if (pn === this.me?.jid && this.me?.lid) return this.me.lid
    for (const [lid, p] of this.store.alias) if (p === pn && isLid(lid)) return lid
    return null
  }
  /**
   * Does this poll's chat sign votes with hidden ids (LIDs) or phone numbers? A vote that
   * already opened tells us for sure; otherwise it follows how the vote is addressed (we
   * send 1:1 messages to the LID when we know it, and the phone then reads us as our LID).
   */
  lidChat(poll, target) {
    if (typeof poll.poll?.lid === 'boolean') return poll.poll.lid && !!this.me?.lid
    if (!this.me?.lid) return false
    if (isGroup(poll.jid)) {
      const mode = this.groupCache?.get?.(poll.jid)?.addressingMode
      return mode ? mode === 'lid' : isLid(poll.rp || '')
    }
    return isLid(target || '') || isLid(poll.rj || '')
  }
  /** Who made the poll, who's voting, and the poll's key, all written the way WhatsApp signs them. */
  pollIds(poll, target) {
    const lid = this.lidChat(poll, target)
    const as = (j) => (lid ? this.lidOf(j) || bare(j) : this.store.canon(j))
    const me = poll.poll?.meAs && isLid(poll.poll.meAs) === lid ? poll.poll.meAs : lid ? this.me.lid : this.me?.jid
    const group = isGroup(poll.jid)
    const them = group ? poll.rp : lid && isLid(target || '') ? target : poll.rj || poll.jid
    const creator = poll.fromMe ? me : as(them)
    const key = { remoteJid: group ? poll.jid : lid && isLid(target || '') ? target : as(poll.rj || poll.jid), fromMe: !!poll.fromMe, id: poll.id }
    if (group && !poll.fromMe && poll.rp) key.participant = as(poll.rp)
    return { creator, voter: me, key }
  }
  setVotes(poll, who, picks) {
    poll.votes = { ...(poll.votes || {}) }
    if (picks.length) poll.votes[who] = picks
    else delete poll.votes[who]
    this.store.saveMessage(poll)
    this.emit('event', { type: 'message', message: this.publicMsg(poll) })
    // Buddy's tap menus listen here (a separate event name: never counts as someone using the page)
    try {
      const me = this.me?.jid ? this.store.canon(this.me.jid) : null
      this.emit('wa:vote', { jid: poll.jid, pollId: poll.id, pollFromMe: !!poll.fromMe, who, fromMe: !!me && who === me, picks: picks.map((i) => poll.poll.options[i]).filter(Boolean) })
    } catch (e) { this.log('vote event failed:', e?.message || e) }
  }
  /** A vote (encrypted) arriving as a message: open it with the poll's secret. */
  applyPollVote(k, pu) {
    const ck = pu?.pollCreationMessageKey
    if (!ck?.id || !pu.vote) return
    const poll = this.store.findMessage(ck.remoteJid || k.remoteJid, ck.id)
    if (!poll?.poll) return
    if (!poll.poll.secret) { this.log(`a vote on a poll without its secret (${poll.id}): can't count it`); return }
    const creators = poll.fromMe ? this.myIds() : [poll.rp, poll.rj, poll.sender, ...this.idsOf(poll.rp || poll.rj || poll.jid)]
    const voterRaw = k.fromMe ? null : (k.participant || k.remoteJid)
    const voters = k.fromMe ? this.myIds() : [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt, ...this.idsOf(voterRaw)]
    const o = openVote(pu.vote, { secret: poll.poll.secret, pollId: poll.id, creators, voters })
    if (!o) { this.log(`a poll vote (${poll.id}) didn't open`); return }
    // remember how this chat signs votes, so ours are signed the same way
    const lid = isLid(o.creator)
    if (poll.poll.lid !== lid || (k.fromMe && poll.poll.meAs !== bare(o.voter))) {
      poll.poll.lid = lid
      if (k.fromMe) poll.poll.meAs = bare(o.voter)
    } // (saved with the votes, just below)
    const who = this.store.canon(k.fromMe ? this.me.jid : voterRaw)
    this.setVotes(poll, who, pickedOptions(o.hashes, poll.poll.options))
  }
  /** A vote Baileys already opened (messages.update → pollUpdates). */
  applyOpenedVote(pollKey, pu) {
    const poll = this.store.findMessage(pollKey.remoteJid, pollKey.id)
    const vk = pu?.pollUpdateMessageKey
    if (!poll?.poll || !vk) return
    const who = this.store.canon(vk.fromMe ? this.me?.jid : vk.participant || vk.remoteJid)
    if (!who) return
    this.setVotes(poll, who, pickedOptions((pu.vote?.selectedOptions || []).map(toBuf).filter(Boolean), poll.poll.options))
  }
  /** Send a poll: a question and 2–12 answers; one answer each, or as many as people like. */
  async sendPoll(jid, { name, options, multi = false } = {}) {
    this.ensureConnected()
    const q = String(name || '').trim().slice(0, 255)
    const opts = [...new Set((Array.isArray(options) ? options : []).map((o) => String(o || '').trim().slice(0, 100)).filter(Boolean))]
    if (!q) throw Object.assign(new Error('Ask a question'), { status: 400 })
    if (opts.length < 2) throw Object.assign(new Error('A poll needs at least 2 different answers'), { status: 400 })
    if (opts.length > MAX_OPTIONS) throw Object.assign(new Error(`At most ${MAX_OPTIONS} answers`), { status: 400 })
    const target = await this.sendJid(jid)
    const secret = crypto.randomBytes(32)
    const sent = await this.sock.sendMessage(target, { poll: { name: q, values: opts, selectableCount: multi ? 0 : 1, messageSecret: secret } })
    const msg = this.ingest(sent, { bumpUnread: false })
    if (msg?.poll && !msg.poll.secret) {
      // the saved copy gets the secret too (the one in hand is only what was just sent)
      msg.poll.secret = secret.toString('base64')
      const saved = this.store.findMessage(msg.jid, msg.id)
      if (saved?.poll) {
        saved.poll.secret = msg.poll.secret
        this.store.saveMessage(saved)
      }
    }
    this.metrics.messagesOut++
    this.metrics.lastOutboundAt = Date.now()
    if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
    this.emit('event', { type: 'chats' })
    return msg ? this.publicMsg(msg) : null
  }
  /** Vote on a poll (picks are option numbers; none takes your vote back). */
  async votePoll(jid, id, picks = []) {
    this.ensureConnected()
    const poll = this.store.findMessage(jid, id)
    if (!poll?.poll || poll.deleted) throw Object.assign(new Error('That poll isn’t here any more'), { status: 404 })
    if (!poll.poll.secret) throw Object.assign(new Error('Can’t vote on this poll from here (it arrived before this site could read polls). Vote on your phone.'), { status: 409 })
    const n = poll.poll.options.length
    const chosen = [...new Set((Array.isArray(picks) ? picks : []).map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < n))].sort((a, b) => a - b)
    if (!poll.poll.multi && chosen.length > 1) throw Object.assign(new Error('This poll takes one answer'), { status: 400 })
    const target = await this.sendJid(poll.jid)
    const { creator, voter, key } = this.pollIds(poll, target)
    this.log(`vote on ${poll.id}: signed as ${voter}, poll by ${creator}`)
    const vote = encryptVote(chosen.map((i) => poll.poll.options[i]), { secret: poll.poll.secret, pollId: poll.id, creator, voter })
    const message = { pollUpdateMessage: { pollCreationMessageKey: key, vote, senderTimestampMs: Date.now() } }
    await this.sock.relayMessage(target, message, { messageId: '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase() })
    // read it again: it may have changed while the vote was on its way
    const fresh = this.store.findMessage(poll.jid, poll.id)
    if (!fresh?.poll || fresh.deleted) return null
    this.setVotes(fresh, this.store.canon(this.me.jid), chosen)
    return this.publicMsg(fresh)
  }

  // -------------------------------------------------------- voice messages
  async sendVoiceNote(jid, file, { mime, seconds, replyTo } = {}) {
    this.ensureConnected()
    const note = await makeVoiceNote(file, mime)
    try {
      const target = await this.sendJid(jid)
      const content = { audio: { url: note.file }, mimetype: 'audio/ogg; codecs=opus', ptt: true }
      const secs = note.seconds || Math.round(Number(seconds) || 0)
      if (secs > 0) content.seconds = Math.min(VOICE_NOTE_MAX_S, secs)
      if (note.waveform) content.waveform = new Uint8Array(note.waveform)
      const quoted = this.quotedFor(jid, replyTo)
      const sent = await this.sock.sendMessage(target, content, quoted ? { quoted } : undefined)
      const msg = this.ingest(sent, { bumpUnread: false })
      this.metrics.messagesOut++
      this.metrics.lastOutboundAt = Date.now()
      this.metrics.lastEventAt = Date.now()
      if (msg) this.emit('event', { type: 'message', message: this.publicMsg(msg) })
      this.emit('event', { type: 'chats' })
      return msg ? this.publicMsg(msg) : null
    } finally {
      note.cleanup()
    }
  }

  // ---------------------------------------------------------- contact info
  /** What the contact panel shows: name, number, their "About", and how much media the chat has. */
  async contactInfo(jid) {
    const c = this.store.canon(jid)
    const group = isGroup(c)
    const out = { jid: c, group, name: this.store.displayName(c), phone: phoneOf(c) || null, notify: this.store.profileName?.(c) || null }
    if (!group && this.sock && this.status === 'connected') {
      this.aboutCache ??= new Map()
      const hit = this.aboutCache.get(c)
      if (hit && Date.now() - hit.at < ABOUT_TTL_MS) Object.assign(out, hit.v)
      else {
        try {
          const r = await Promise.race([this.sock.fetchStatus(c), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 6000))])
          const x = Array.isArray(r) ? r[0] : r
          const st = x?.status && typeof x.status === 'object' ? x.status : x
          const text = typeof st?.status === 'string' ? st.status : typeof st === 'string' ? st : null
          const at = st?.setAt ? new Date(st.setAt).getTime() : null
          const v = { about: text || null, aboutAt: Number.isFinite(at) ? at : null }
          this.aboutCache.set(c, { at: Date.now(), v })
          Object.assign(out, v)
        } catch {}
      }
    }
    const media = this.chatMedia(c)
    out.counts = { media: media.media.length, docs: media.docs.length, links: media.links.length }
    out.recent = media.media.slice(0, 6)
    return out
  }
  /** The chat's photos and videos, documents and links, newest first. */
  chatMedia(jid) {
    return this.store.chatMedia(jid)
  }

  /** Validate a phone number against WhatsApp and return its chat JID. */
  // ------------------------------------------------ group read receipts
  // WhatsApp: ✓✓ once EVERY member has received it, blue once EVERY member read it.
  recordGroupReceipt(jid, msg, who, status) {
    const p = this.store.canon(who)
    if (!p || p === this.store.canon(this.me?.jid || '')) return
    msg.rcpt ??= {}
    if ((msg.rcpt[p] || 0) >= status) return
    msg.rcpt[p] = status
    this.store.saveMessage(msg)
    this.updateGroupTick(jid, msg)
  }

  groupRecipients(jid) {
    const md = this.groupCache.get(jid)
    if (!md?.participants) return null
    const me = this.store.canon(this.me?.jid || '')
    // worked out once per member list: it is asked for with every receipt, and a big group sends hundreds
    const memo = this.recipientSets.get(md)
    if (memo && memo.me === me && memo.aliasVersion === this.store.aliasVersion) return memo.set
    const set = new Set()
    for (const p of md.participants) {
      const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean)
      const lid = ids.find(isLid), pn = ids.map(toPn).find(Boolean)
      if (lid && pn) this.store.link(lid, pn)
      const c = this.store.canon(pn || p.id)
      if (c !== me) set.add(c)
    }
    this.recipientSets.set(md, { me, aliasVersion: this.store.aliasVersion, set })
    return set
  }

  updateGroupTick(jid, msg) {
    const members = this.groupRecipients(jid)
    if (!members) {
      // don't know who's in the group yet: fetch once, then recount
      if (!this.gmFetching?.has(jid) && this.sock?.groupMetadata) {
        (this.gmFetching ??= new Set()).add(jid)
        this.sock.groupMetadata(jid)
          .then((md) => {
            this.groupCache.set(jid, md)
            // the message may have changed while the list was on its way: count from what is saved now
            const fresh = this.store.findMessage(jid, msg.id)
            if (fresh) this.updateGroupTick(jid, fresh)
          })
          .catch(() => {})
          .finally(() => this.gmFetching.delete(jid))
      }
      return
    }
    const total = members.size
    let delivered = 0, read = 0
    for (const m of members) {
      const r = msg.rcpt?.[this.store.canon(m)] || 0
      if (r >= 3) delivered++
      if (r >= 4) read++
    }
    msg.rsum = { total, delivered, read }
    const status = total && read >= total ? 4 : total && delivered >= total ? 3 : 2
    // always tell the page, so the "Read by x of y" counts stay current
    msg.status = status
    this.store.saveMessage(msg)
    this.emit('event', { type: 'message-status', jid, id: msg.id, status, rsum: msg.rsum })
  }

  // --------------------------------------------------------- group members
  async groupMembers(jid) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    if (!isGroup(jid)) throw Object.assign(new Error('Not a group'), { status: 400 })
    const md = await this.sock.groupMetadata(jid)
    this.groupCache.set(jid, md)
    if (md.subject) this.store.setGroup(jid, md.subject)
    const meJid = this.store.canon(this.me?.jid || '')
    const members = (md.participants || []).map((p) => {
      const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean)
      const lid = ids.find(isLid)
      const pn = ids.map(toPn).find(Boolean)
      if (lid && pn) this.store.link(lid, pn)
      const c = this.store.canon(pn || p.id)
      return { id: p.id, jid: c, name: this.store.displayName(c), phone: phoneOf(c), admin: p.admin || null, me: c === meJid }
    })
    const rank = (m) => (m.me ? 0 : m.admin === 'superadmin' ? 1 : m.admin ? 2 : 3)
    members.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    const mine = members.find((m) => m.me)
    return { jid, subject: md.subject || this.store.displayName(jid), members, amAdmin: !!mine?.admin }
  }

  /** Add or remove people. WhatsApp only allows this for group admins. */
  async groupParticipants(jid, action, ids) {
    this.ensureConnected()
    jid = this.store.canon(jid)
    if (!isGroup(jid)) throw Object.assign(new Error('Not a group'), { status: 400 })
    if (!['add', 'remove'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 })
    ids = [...new Set((ids || []).map(String).filter(Boolean))].slice(0, 20)
    if (!ids.length) throw Object.assign(new Error('Nobody selected'), { status: 400 })
    const res = await this.sock.groupParticipantsUpdate(jid, ids, action)
    const text = {
      200: action === 'add' ? 'Added' : 'Removed',
      403: "Can't add them: their privacy settings don't allow it. Send them the invite link instead.",
      408: 'They left recently, so WhatsApp won\'t re-add them yet. Send them the invite link.',
      409: action === 'add' ? 'Already in the group' : 'Not in the group',
      401: 'Only group admins can do that',
      500: 'The group is full',
    }
    this.groupCache.delete(jid)
    return (res || []).map((r) => {
      const code = Number(r.status)
      return { id: r.jid || r.id, status: code, ok: code === 200, text: text[code] || `WhatsApp said no (${r.status})` }
    })
  }

  async groupInvite(jid) {
    this.ensureConnected()
    const code = await this.sock.groupInviteCode(this.store.canon(jid))
    return { link: `https://chat.whatsapp.com/${code}` }
  }

  async resolveNumber(input) {
    this.ensureConnected()
    const digits = String(input || '').replace(/\D/g, '')
    if (digits.length < 7 || digits.length > 15) {
      const e = new Error('Enter the full number with country code, e.g. 6591234567')
      e.status = 400
      throw e
    }
    let jid = `${digits}@s.whatsapp.net`
    if (typeof this.sock.onWhatsApp === 'function') {
      const [r] = (await this.sock.onWhatsApp(digits)) || []
      if (!r?.exists) {
        const e = new Error(`+${digits} is not on WhatsApp`)
        e.status = 404
        throw e
      }
      jid = bare(r.jid) || jid
      if (r.lid) this.store.link(r.lid, jid)
    }
    return { jid: this.store.canon(jid), name: this.store.displayName(jid), phone: phoneOf(jid) }
  }

  /** Ask the phone for older messages in a chat. They arrive via history.set. */
  async fetchOlder(jid, count = 200) {
    this.ensureConnected()
    const oldest = this.store.oldest(jid)
    if (!oldest) return { requested: false, reason: 'no messages to page back from' }
    if (typeof this.sock.fetchMessageHistory !== 'function') {
      return { requested: false, reason: 'not supported by this Baileys version' }
    }
    this.store.raiseCap(jid, count + 10)
    await this.sock.fetchMessageHistory(
      count,
      { remoteJid: oldest.rj || jid, id: oldest.id, fromMe: oldest.fromMe, participant: oldest.rp },
      oldest.ts
    )
    this.lastHistoryAt = Date.now()
    return { requested: true }
  }

  // ------------------------------------------------------ profile pictures
  // Fetched only when a picture is actually shown, cached on the volume for a
  // day, and at most two lookups at a time so long chat lists don't trip
  // WhatsApp's rate limits.
  async avatar(jid) {
    jid = this.store.canon(jid || this.me?.jid || '')
    if (!jid) return null
    const dir = path.join(this.dir, 'avatars')
    const key = crypto.createHash('sha1').update(jid).digest('hex').slice(0, 16)
    const file = path.join(dir, key + '.jpg')
    const none = path.join(dir, key + '.none')
    const age = (f) => { try { return Date.now() - fs.statSync(f).mtimeMs } catch { return Infinity } }
    const read = () => { try { return fs.readFileSync(file) } catch { return null } }
    if (age(file) < 24 * 3600e3) return read()
    if (age(none) < 6 * 3600e3) return null
    if (!this.sock || this.status !== 'connected') return read() // offline: serve a stale copy if we have one

    this.avatarInflight ??= new Map()
    if (this.avatarInflight.has(jid)) return this.avatarInflight.get(jid)
    const job = this.avatarQueue(async () => {
      // try the phone address first, then any LID we know for it
      const tries = [jid, ...[...this.store.alias].filter(([, pn]) => pn === jid).map(([lid]) => lid)]
      let url = null
      let hidden = false
      for (const j of tries) {
        try {
          url = await this.sock.profilePictureUrl(j, 'preview')
          if (url) break
        } catch (e) {
          const code = e?.output?.statusCode ?? e?.data?.code
          if ([401, 403, 404].includes(Number(code))) hidden = true // no picture, or privacy
          else throw e // rate limit / network: don't cache, try again later
        }
      }
      fs.mkdirSync(dir, { recursive: true })
      if (!url) {
        if (hidden || tries.length) fs.writeFileSync(none, '')
        fs.rmSync(file, { force: true })
        return null
      }
      const r = await fetch(url)
      if (!r.ok) throw new Error(`picture download failed (${r.status})`)
      const buf = Buffer.from(await r.arrayBuffer())
      fs.writeFileSync(file, buf)
      fs.rmSync(none, { force: true })
      return buf
    })
    this.avatarInflight.set(jid, job)
    try {
      return await job
    } catch (e) {
      return read()
    } finally {
      this.avatarInflight.delete(jid)
    }
  }

  avatarQueue(fn) {
    const q = (this.aq ??= { active: 0, waiting: [] })
    return new Promise((resolve, reject) => {
      const run = async () => {
        q.active++
        try { resolve(await fn()) } catch (e) { reject(e) } finally { q.active--; q.waiting.shift()?.() }
      }
      if (q.active < 2) run()
      else q.waiting.push(run)
    })
  }

  /** Archive / unarchive on this site only. WhatsApp is never told. */
  async setArchived(jid, archived) {
    jid = this.store.canon(jid)
    // like WhatsApp: an archived chat can't stay pinned
    this.store.touchChat(jid, archived ? { localArchived: true, localPinned: false } : { localArchived: false })
    this.emit('event', { type: 'chats' })
    return { archived: !!archived }
  }

  /** Mute notifications for a chat on this site: until (ms), -1 for always, 0 to unmute. WhatsApp isn't told. */
  async setMuted(jid, until) {
    jid = this.store.canon(jid)
    const v = Number(until)
    const val = v === -1 ? -1 : v > Date.now() ? Math.round(v) : 0
    // unmuting here also lifts a mute that came from the phone (for this site's notifications)
    this.store.touchChat(jid, { localMute: val, ...(val ? {} : { waMute: 0 }) })
    this.emit('event', { type: 'chats' })
    return { muted: this.store.mutedUntil(jid) }
  }

  /** Pin / unpin on this site only. Pinning brings a chat out of the archive. */
  async setPinned(jid, pinned) {
    jid = this.store.canon(jid)
    this.store.touchChat(jid, pinned ? { localPinned: true, localArchived: false } : { localPinned: false })
    this.emit('event', { type: 'chats' })
    return { pinned: !!pinned }
  }

  /** The user read this chat on their phone or another linked device. */
  readElsewhere(jid, ids) {
    const chat = this.store.chats.get(jid)
    if (!chat?.unread) return
    const left = this.store.unreadAfter(jid, ids)
    if (left < 0 || left >= chat.unread) return
    chat.unread = left
    this.store.dirty = true
    this.emit('event', { type: 'chats' })
  }

  /**
   * You've seen this chat: clear its badge and send blue ticks.
   *
   * Receipts go out for every incoming message not acknowledged yet, not just the newest:
   * WhatsApp acknowledges per message (and per sender in groups), so ticking only the last
   * one left the rest grey. If WhatsApp isn't connected right now, or sending fails, the
   * chat is remembered and tried again on reconnect.
   */
  async markRead(jid) {
    jid = this.store.canon(jid)
    this.metrics.lastEventAt = Date.now()
    const chat = this.store.chats.get(jid)
    const had = chat?.unread || 0
    this.store.markRead(jid)
    if (had) this.emit('event', { type: 'chats' })
    const batch = this.store.receiptBatch(jid, Math.min(Math.max(had, 30), 300))
    if (!batch.length) return
    if (!this.sock || this.status !== 'connected') {
      this.readPending.add(jid)
      return
    }
    try {
      await this.sock.readMessages(batch.map((m) => ({ remoteJid: m.rj || jid, id: m.id, participant: m.rp, fromMe: false })))
      this.store.markReceipts(jid, batch.map((m) => m.id)) // receipt sent
      this.readPending.delete(jid)
    } catch (e) {
      this.readPending.add(jid)
      this.log('read receipt failed:', jid, e?.message || e)
    }
  }

  /** Receipts that couldn't go out while WhatsApp was disconnected. */
  flushReadPending() {
    const jids = [...this.readPending]
    this.readPending.clear()
    for (const j of jids) this.markRead(j).catch(() => {})
  }

  /**
   * A message's picture, video, voice message or document, downloaded to a temporary file as it arrives (it is
   * never held in memory). Returns { path, size, mime, fileName, release } or null (nothing to download); call
   * release() when done with the file, which deletes it. People asking for the same one at the same time
   * share a single download.
   */
  async media(jid, id, { version } = {}) {
    const key = `${this.store.canon(jid)}|${id}|${version ?? ''}`
    this.mediaJobs ??= new Map()
    let job = this.mediaJobs.get(key)
    if (!job) {
      job = { refs: 0, promise: this.downloadMedia(jid, id, { version }) }
      this.mediaJobs.set(key, job)
      const forget = () => { if (this.mediaJobs.get(key) === job) this.mediaJobs.delete(key) }
      job.promise.then((got) => { if (!got) forget() }, forget) // nothing to share if it failed
    }
    job.refs++
    let got
    try {
      got = await job.promise
    } catch (e) {
      job.refs--
      throw e
    }
    if (!got) {
      job.refs--
      return null
    }
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--job.refs > 0) return // somebody else is still using the file
      if (this.mediaJobs.get(key) === job) this.mediaJobs.delete(key)
      drop(got.path)
    }
    return { ...got, release }
  }

  async downloadMedia(jid, id, { version } = {}) {
    const m = this.store.findMessage(jid, id)
    const rm = version != null ? (this.store.histOn?.() ? m?.hist?.[version]?.rm : null) : m?.rm
    if (!rm) return null
    const B = await loadBaileys()
    let raw = fromJsonSafe(rm)
    let lastError

    for (let attempt = 1; attempt <= MEDIA_DOWNLOAD_ATTEMPTS; attempt++) {
      const file = spoolFile()
      try {
        const stream = await B.downloadMediaMessage(raw, 'stream', {}, {
          logger: silent,
          reuploadRequest: this.sock?.updateMediaMessage,
        })
        // to disk as it comes; one that stops half way fails the attempt instead of waiting for ever
        await pipeline(stream, idleGuard(MEDIA_IDLE_MS), fs.createWriteStream(file))
        const sub = Object.values(raw.message || {})[0] || {}
        return { path: file, size: fs.statSync(file).size, mime: sub.mimetype || 'application/octet-stream', fileName: sub.fileName }
      } catch (e) {
        drop(file)
        lastError = e
        if (attempt === MEDIA_DOWNLOAD_ATTEMPTS) break

        // Media URLs can fail independently of the WhatsApp websocket.
        // Retry the request first; on the final retry before backing off,
        // ask WhatsApp for a fresh media URL when the socket supports it.
        if (attempt === MEDIA_DOWNLOAD_ATTEMPTS - 1 && typeof this.sock?.updateMediaMessage === 'function') {
          try {
            const refreshed = await this.sock.updateMediaMessage(raw)
            if (refreshed?.message) raw = refreshed
          } catch (refreshError) {
            this.log('media reupload refresh failed:', refreshError?.message || refreshError)
          }
        }
        await sleep(350 * 2 ** (attempt - 1))
      }
    }

    const e = lastError instanceof Error ? lastError : new Error(String(lastError || 'Media download failed'))
    this.metrics.lastMediaError = { at: Date.now(), jid: this.store.canon(jid), id, error: e.message }
    this.metrics.lastEventAt = Date.now()
    this.log(`media download failed ${jid}/${id} after ${MEDIA_DOWNLOAD_ATTEMPTS} attempts:`, e.message)
    throw e
  }

  async wipeAuth() {
    try {
      fs.rmSync(this.authDir, { recursive: true, force: true })
      fs.mkdirSync(this.authDir, { recursive: true })
    } catch (e) {
      console.error('wipeAuth:', e.message)
    }
  }

  /** Unlink from the phone and show a fresh QR. Chat snapshot is kept. */
  async relink() {
    const sock = this.sock
    this.gen++ // ignore whatever the old socket does from here on
    this.selfSent = null
    clearTimeout(this.retryTimer)
    try { await timeout(sock?.logout?.() ?? Promise.resolve(), 5000) } catch {}
    try { sock?.end?.(undefined) } catch {}
    this.sock = null
    await this.wipeAuth()
    this.me = null
    this.qr = null
    this.registered = false
    this.failures = 0
    this.attempts = 0
    this.lastError = null
    this.setStatus('logged-out')
    this.schedule(500) // shows a QR if someone is on the page, otherwise idles
  }

  /** Permanently remove: unlink from the phone and delete everything. */
  async destroy() {
    this.stopped = true
    for (const e of this.pending.values()) clearTimeout(e.timer)
    this.gen++
    clearTimeout(this.lidTimer)
    clearTimeout(this.retryTimer)
    clearTimeout(this.selfTimer)
    try { await timeout(this.sock?.logout?.() ?? Promise.resolve(), 5000) } catch {}
    try { this.sock?.end?.(undefined) } catch {}
    this.store.close()
    fs.rmSync(this.dir, { recursive: true, force: true })
    this.removeAllListeners()
  }

  shutdown() {
    clearTimeout(this.retryTimer)
    clearTimeout(this.selfTimer)
    this.store.close()
  }
}

function textOf(c) {
  if (!c) return null
  if (typeof c.conversation === 'string') return c.conversation
  return c.extendedTextMessage?.text ?? c.imageMessage?.caption ?? c.videoMessage?.caption ?? c.documentMessage?.caption ?? null
}

function inner(message) {
  let m = message
  for (let i = 0; i < 6 && m; i++) {
    const next =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.viewOnceMessageV2Extension?.message ??
      m.documentWithCaptionMessage?.message ??
      m.editedMessage?.message ??
      m.deviceSentMessage?.message ?? // sent from your phone, as your other devices see it
      m.associatedChildMessage?.message ?? // one photo or video of an album
      m.groupMentionedMessage?.message ??
      m.botInvokeMessage?.message ??
      m.lottieStickerMessage?.message ??
      m.groupStatusMessage?.message ??
      m.groupStatusMessageV2?.message
    if (!next) break
    m = next
  }
  return m
}

/** Bookkeeping that rides along with messages, never something to show by itself. */
const META_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage', 'protocolMessage'])
/** Kinds we deliberately keep out of the chat (they act on other messages, or are WhatsApp housekeeping). */
const QUIET_KEYS = new Set([
  'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage', 'encCommentMessage',
  'call', 'callLogMesssage', 'callLogMessage', 'albumMessage', 'messageHistoryBundle', 'messageHistoryNotice', 'placeholderMessage',
  'peerDataOperationRequestMessage', 'peerDataOperationRequestResponseMessage', 'appStateSyncKeyShare', 'chat', 'statusMentionMessage',
  'pollResultSnapshotMessage', 'encEventResponseMessage', 'secretEncryptedMessage', 'stickerSyncRmrMessage', 'botFeedbackMessage',
])
/** The words of a message kind we don't otherwise draw (invites, events, business buttons and lists, picked replies). */
function otherText(c) {
  const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
  const join = (...xs) => xs.map(s).filter(Boolean).join('\n')
  if (c.groupInviteMessage) return join(`👥 Group invite: ${s(c.groupInviteMessage.groupName) || 'a group'}`, c.groupInviteMessage.caption)
  if (c.eventMessage) return join(`📅 Event: ${s(c.eventMessage.name) || 'untitled'}`, c.eventMessage.description, c.eventMessage.location?.name)
  if (c.scheduledCallCreationMessage) return `📞 Scheduled call: ${s(c.scheduledCallCreationMessage.title) || 'call'}`
  if (c.buttonsMessage) return join(c.buttonsMessage.contentText, c.buttonsMessage.footerText)
  if (c.templateMessage) { const t = c.templateMessage.hydratedTemplate || c.templateMessage.hydratedFourRowTemplate || c.templateMessage.fourRowTemplate || {}; return join(t.hydratedTitleText, t.hydratedContentText || t.content?.namespace, t.hydratedFooterText) }
  if (c.listMessage) return join(c.listMessage.title, c.listMessage.description, c.listMessage.footerText)
  if (c.interactiveMessage) return join(c.interactiveMessage.header?.title, c.interactiveMessage.body?.text, c.interactiveMessage.footer?.text)
  if (c.buttonsResponseMessage) return s(c.buttonsResponseMessage.selectedDisplayText)
  if (c.listResponseMessage) return join(c.listResponseMessage.title, c.listResponseMessage.description)
  if (c.templateButtonReplyMessage) return s(c.templateButtonReplyMessage.selectedDisplayText)
  if (c.interactiveResponseMessage) return s(c.interactiveResponseMessage.body?.text)
  if (c.requestPhoneNumberMessage) return '📱 Asked for your phone number'
  if (c.extendedTextMessage && !s(c.extendedTextMessage.text)) return s(c.extendedTextMessage.matchedText) || s(c.extendedTextMessage.canonicalUrl)
  return ''
}
