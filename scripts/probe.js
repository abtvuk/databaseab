const cfg  = require('../config')
const { stampFeed } = require('./lifecycle')
const { execFile } = require('child_process')

const TIMEOUT_S  = cfg.probe.timeoutSeconds
const UA         = 'abtv-probe/1.0'
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const ORIGIN     = 'https://abtv.uk'

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function hardTimeout(promise, ms, fallback) {
  let timer
  const guard = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms) })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

async function corsCheckCore(url, referrer, userAgent) {
  try {
    const ctrl  = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 8000)
    const reqHeaders = {
      'Origin':     ORIGIN,
      'User-Agent': userAgent || BROWSER_UA,
      ...(referrer ? { 'Referer': referrer, 'Origin': new URL(referrer).origin } : {}),
    }
    let res = await fetch(url, { method: 'HEAD', signal: ctrl.signal, headers: reqHeaders })

    if ([405, 403, 404, 410, 451].includes(res.status)) {
      res.body?.cancel()
      res = await fetch(url, { method: 'GET', signal: ctrl.signal, headers: { ...reqHeaders, 'Range': 'bytes=0-1023' } })
    }
    res.body?.cancel()
    clearTimeout(timer)

    if (res.status === 403 || res.status === 404 || res.status === 410 || res.status === 451) {
      return { browserOk: false, needsProxy: false, hardBlocked: true, failReason: `cors_http_${res.status}`, status: res.status }
    }

    const acao = res.headers.get('access-control-allow-origin') || null

    if (!res.ok) return { browserOk: false, needsProxy: true, status: res.status, acao }

    return { browserOk: true, needsProxy: false, status: res.status, acao }
  } catch {
    return { browserOk: false, needsProxy: false, corsTimedOut: true }
  }
}

function corsCheck(url, referrer, userAgent) {
  return hardTimeout(
    corsCheckCore(url, referrer, userAgent),
    12000,
    { browserOk: false, needsProxy: false, corsTimedOut: true, failReason: 'cors_hard_timeout' }
  )
}

function isNameBlocked(name) {
  if (!name) return false
  const lc = name.toLowerCase()
  return (cfg.nameBlocklist || []).some(b => lc.includes(b.toLowerCase()))
}

function isManualBlocked(id) {
  return (cfg.manualBlocklist || []).includes(id)
}

function isUnplayableDomain(url) {
  const blocked = cfg.unplayableDomains || []
  if (!blocked.length) return false
  try {
    const hostname = new URL(url).hostname
    return blocked.some(d => hostname === d || hostname.endsWith('.' + d))
  } catch {
    return false
  }
}

function stripUnplayableLinks(ch) {
  const urls = ch.streamUrls || []
  const meta = ch.streamMeta || []
  const keepUrls = [], keepMeta = [], blocked = []
  urls.forEach((u, i) => {
    if (isUnplayableDomain(u)) blocked.push({ url: u, blockedAt: new Date().toISOString() })
    else { keepUrls.push(u); keepMeta.push(meta[i] || {}) }
  })
  return { keepUrls, keepMeta, blocked }
}

function mergeBlockedLinks(existing, incoming) {
  const list = [...(existing || [])]
  const idxByUrl = new Map(list.map((b, i) => [b.url, i]))
  for (const b of incoming) {
    const i = idxByUrl.get(b.url)
    if (i === undefined) { idxByUrl.set(b.url, list.length); list.push(b) }
    else list[i] = { ...list[i], blockedAt: b.blockedAt }
  }
  return list
}

function restoreUnplayableLinks(ch) {
  const blocked = ch.domainBlockedLinks || []
  const stillBlocked = [], restored = []
  for (const b of blocked) {
    if (isUnplayableDomain(b.url)) stillBlocked.push(b)
    else restored.push(b.url)
  }
  return { stillBlocked, restored }
}

function checkVideoCodec(url, referrer, userAgent) {
  return new Promise(resolve => {
    const bad = (cfg.unsupportedVideoCodecs || []).map(c => c.toLowerCase())
    if (!bad.length) return resolve(false)
    const isHttp = /^https?:\/\//i.test(url)
    const args = [
      '-v',          'error',
      '-timeout',    String(TIMEOUT_S * 1_000_000),
      ...(isHttp ? ['-user_agent', userAgent || UA] : []),
      ...(isHttp && referrer ? ['-headers', `Referer: ${referrer}\r\nOrigin: ${(() => { try { return new URL(referrer).origin } catch { return referrer } })()}\r\n`] : []),
      '-select_streams', 'v:0',
      '-show_entries',   'stream=codec_name',
      '-of',              'csv=p=0',
      url,
    ]
    let killer, hardStop
    const child = execFile('ffprobe', args, { timeout: (TIMEOUT_S + 5) * 1000 }, (err, stdout) => {
      clearTimeout(killer)
      clearTimeout(hardStop)
      if (err) return resolve(false)
      const codec = stdout.trim().toLowerCase()
      resolve(bad.includes(codec))
    })
    killer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, (TIMEOUT_S + 6) * 1000)
    hardStop = setTimeout(() => resolve(false), (TIMEOUT_S + 15) * 1000)
  })
}

const SEGMENT_CONCURRENCY = cfg.probe.segmentConcurrency || 8
let _segmentActive = 0
const _segmentQueue = []
function acquireSegmentSlot() {
  const acquire = new Promise(resolve => {
    if (_segmentActive < SEGMENT_CONCURRENCY) { _segmentActive++; resolve() }
    else _segmentQueue.push(resolve)
  })
  return hardTimeout(acquire, 300000, undefined)
}
function releaseSegmentSlot() {
  if (_segmentQueue.length) { _segmentQueue.shift()() }
  else _segmentActive--
}

async function resolveStreamUrl(url, body) {
  const trimmed = body.trim()
  if (/^https?:\/\//i.test(trimmed) && !trimmed.includes('\n')) return trimmed
  const m3u8 = body.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i)
  if (m3u8) return m3u8[0]
  const seg = body.match(/https?:\/\/[^\s"'<>]+\.(ts|mp4|aac|mp2t)[^\s"'<>]*/i)
  if (seg)  return seg[0]
  return null
}

function resolveAgainst(candidate, baseUrl) {
  try { return new URL(candidate).href } catch {}
  try { return new URL(candidate, baseUrl).href } catch { return null }
}

function isMasterPlaylist(lines) {
  return lines.some(l => l.startsWith('#EXT-X-STREAM-INF'))
}

function extractVariants(lines) {
  const variants = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      variants.push(lines[i + 1])
    }
  }
  return variants
}

async function fetchManifestCore(url, referrer, userAgent) {
  const ctrl  = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  try {
    const res = await fetch(url, {
      signal:   ctrl.signal,
      headers:  { 'User-Agent': userAgent || BROWSER_UA, 'Origin': ORIGIN, ...(referrer ? { 'Referer': referrer } : {}) },
      redirect: 'follow',
    })
    clearTimeout(timer)
    if (!res.ok) { res.body?.cancel(); return { ok: false, transient: res.status >= 500, failReason: `manifest_http_${res.status}` } }
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (ct.startsWith('video/') || ct.startsWith('audio/')) { res.body?.cancel(); return { ok: true, direct: true } }
    const text = await res.text()
    return { ok: true, text, contentType: ct, finalUrl: res.url }
  } catch (e) {
    clearTimeout(timer)
    const timedOut = e.name === 'AbortError'
    return { ok: false, transient: timedOut, failReason: timedOut ? 'manifest_timeout' : 'manifest_error' }
  }
}

function fetchManifest(url, referrer, userAgent) {
  return hardTimeout(
    fetchManifestCore(url, referrer, userAgent),
    15000,
    { ok: false, transient: true, failReason: 'manifest_hard_timeout' }
  )
}

async function fetchSegmentBytesCore(segmentUrl, referrer) {
  const ctrl  = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  try {
    const res = await fetch(segmentUrl, {
      method:   'GET',
      signal:   ctrl.signal,
      headers:  { 'User-Agent': UA, 'Range': 'bytes=0-1023', ...(referrer ? { 'Referer': referrer } : {}) },
      redirect: 'follow',
    })
    clearTimeout(timer)
    res.body?.cancel()
    if (res.ok || res.status === 206) return { ok: true }
    if (res.status >= 500) return { ok: false, transient: true, failReason: 'segment_5xx' }
    return { ok: false, failReason: `segment_http_${res.status}` }
  } catch (e) {
    clearTimeout(timer)
    const timedOut = e.name === 'AbortError'
    return { ok: false, transient: timedOut, failReason: timedOut ? 'segment_timeout' : 'segment_error' }
  }
}

function fetchSegmentBytes(segmentUrl, referrer) {
  return hardTimeout(
    fetchSegmentBytesCore(segmentUrl, referrer),
    15000,
    { ok: false, transient: true, failReason: 'segment_hard_timeout' }
  )
}

async function segmentProbeOnce(url, referrer, userAgent, depth = 0, maxVariants = 2) {
  if (depth > 3) return { playable: false, failReason: 'manifest_too_deep' }

  const manifest = await fetchManifest(url, referrer, userAgent)
  if (!manifest.ok) return { playable: false, failReason: manifest.failReason, transient: manifest.transient }
  if (manifest.direct) return { playable: true }

  const isHls = manifest.contentType.includes('mpegurl') || /\.m3u8?(\?|$)/i.test(url)
  if (!isHls) {
    const resolved = await resolveStreamUrl(url, manifest.text)
    if (resolved && resolved !== url) return segmentProbeOnce(resolved, referrer, userAgent, depth + 1, maxVariants)
    return { playable: false, failReason: 'unrecognized_manifest' }
  }

  const lines = manifest.text.split('\n').map(l => l.trim()).filter(Boolean)

  if (isMasterPlaylist(lines)) {
    const variants = extractVariants(lines)
    if (!variants.length) return { playable: false, failReason: 'master_no_variants' }
    let lastReason = 'master_variant_unreachable', lastTransient = false
    for (const v of variants.slice(0, maxVariants)) {
      const variantUrl = resolveAgainst(v, manifest.finalUrl)
      if (!variantUrl) continue
      const r = await segmentProbeOnce(variantUrl, referrer, userAgent, depth + 1, maxVariants)
      if (r.playable) return r
      lastReason    = r.failReason || lastReason
      lastTransient = !!r.transient
    }
    return { playable: false, failReason: lastReason, transient: lastTransient }
  }

  const firstSegment = lines.find(l => !l.startsWith('#'))
  if (!firstSegment) return { playable: false, failReason: 'media_no_segments' }

  const segmentUrl = resolveAgainst(firstSegment, manifest.finalUrl)
  if (!segmentUrl) return { playable: false, failReason: 'segment_url_unresolvable' }

  const seg = await fetchSegmentBytes(segmentUrl, referrer)
  return { playable: seg.ok, failReason: seg.ok ? undefined : seg.failReason, transient: seg.transient }
}

async function segmentProbe(url, referrer, userAgent, { thorough = true } = {}) {
  await acquireSegmentSlot()
  try {
    const maxVariants = thorough ? 2 : 1
    const first = await segmentProbeOnce(url, referrer, userAgent, 0, maxVariants)
    if (!thorough || first.playable || !first.transient) return { playable: first.playable, failReason: first.failReason }
    const retry = await segmentProbeOnce(url, referrer, userAgent, 0, maxVariants)
    return { playable: retry.playable, failReason: retry.failReason }
  } finally {
    releaseSegmentSlot()
  }
}

function classifyFailure(timedOut, err, stderr) {
  if (timedOut || err?.killed) return 'timeout'
  const s = ((stderr || '') + ' ' + (err?.message || '')).toLowerCase()
  if (s.includes('name or service not known') || s.includes('temporary failure in name resolution') || s.includes('nodename nor servname provided')) return 'dns'
  if (s.includes('connection refused'))  return 'refused'
  if (s.includes('connection timed out') || s.includes('operation timed out')) return 'timeout'
  if (s.includes('http error 403') || s.includes('403 forbidden'))  return 'http_403'
  if (s.includes('http error 404') || s.includes('404 not found'))  return 'http_404'
  if (s.includes('http error 401'))                                  return 'http_401'
  if (/http error 5\d\d/.test(s))                                    return 'http_5xx'
  if (s.includes('http error 4'))                                    return 'http_4xx'
  if (s.includes('5xx server error'))                                return 'http_5xx'
  if (s.includes('4xx client error'))                                return 'http_4xx'
  if (s.includes('error in the pull function'))                      return 'tls_error'
  if (s.includes('invalid data') || s.includes('no such file') || s.includes('moov atom not found')) return 'invalid'
  return 'other'
}

function probeOnce(url, referrer, userAgent, streamType = 'v:0') {
  return new Promise(resolve => {
    const t0   = Date.now()
    const isHttp = /^https?:\/\//i.test(url)
    const streamArgs = streamType !== null
      ? ['-select_streams', streamType, '-read_intervals', '%+3', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames', '-of', 'csv=p=0']
      : ['-show_entries', 'format=nb_streams', '-of', 'csv=p=0']
    const args = [
      '-v',          'error',
      '-timeout',    String(TIMEOUT_S * 1_000_000),
      ...(isHttp ? ['-user_agent', userAgent || UA] : []),
      ...(isHttp && referrer ? ['-headers', `Referer: ${referrer}\r\nOrigin: ${(() => { try { return new URL(referrer).origin } catch { return referrer } })()}\r\n`] : []),
      ...streamArgs,
      url,
    ]

    let killer, hardStop
    const child = execFile('ffprobe', args, { timeout: (TIMEOUT_S + 5) * 1000 }, (err, stdout, stderr) => {
      clearTimeout(killer)
      clearTimeout(hardStop)
      const responseMs = Date.now() - t0
      if (err) {
        const timedOut = responseMs >= (TIMEOUT_S + 4) * 1000
        const failReason = classifyFailure(timedOut, err, stderr)
        return resolve({ alive: false, responseMs, timedOut, failReason, rawError: (stderr || err.message || '').trim() })
      }
      const out = stdout.trim()
      if (streamType !== null) {
        const [codecType, frameCount] = out.split(',')
        const hasStream = codecType === 'video' || codecType === 'audio'
        const nFrames   = parseInt(frameCount, 10) || 0
        const hasFrames = nFrames > 0
        const alive = hasStream && hasFrames
        return resolve({ alive, responseMs, timedOut: false, frameCount: nFrames, failReason: alive ? undefined : (hasStream ? 'no_frames' : 'no_stream') })
      }
      const alive = parseInt(out, 10) > 0
      resolve({ alive, responseMs, timedOut: false, failReason: alive ? undefined : 'no_stream' })
    })

    killer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, (TIMEOUT_S + 6) * 1000)
    hardStop = setTimeout(() => {
      resolve({ alive: false, responseMs: Date.now() - t0, timedOut: true, failReason: 'ffprobe_hard_timeout' })
    }, (TIMEOUT_S + 15) * 1000)
  })
}

const UA_INSENSITIVE_REASONS = new Set(['dns', 'refused', 'timeout', 'invalid', 'http_5xx', 'ffprobe_hard_timeout'])

async function probeWithFallback(url, referrer, userAgent) {
  const r1 = await probeOnce(url, referrer, userAgent, 'v:0')
  if (r1.alive) return r1

  if (userAgent === BROWSER_UA || UA_INSENSITIVE_REASONS.has(r1.failReason)) {
    return { alive: false, responseMs: r1.responseMs, timedOut: r1.timedOut, failReason: r1.failReason, rawError: r1.rawError }
  }

  const r2 = await probeOnce(url, referrer, BROWSER_UA, 'v:0')
  return r2
}

function isCriticalChannel(id, url) {
  const list = cfg.criticalChannels || []
  if (!list.length) return false
  return list.some(entry => id === entry || (url && url.includes(entry)))
}

async function evaluateUrl(url, referrer, userAgent) {
  if (isUnplayableDomain(url)) {
    return { ffAlive: true, responseMs: 0, browserUnplayable: true, failReason: 'unplayable_domain' }
  }

  const ff = await probeWithFallback(url, referrer, userAgent)
  if (!ff.alive) return { ffAlive: false, responseMs: ff.responseMs, failReason: ff.failReason, rawError: ff.rawError }

  const badCodec = await checkVideoCodec(url, referrer, userAgent)
  if (badCodec) {
    return { ffAlive: true, responseMs: ff.responseMs, frameCount: ff.frameCount, browserUnplayable: true, failReason: 'unsupported_codec' }
  }
  if (!/^https?:\/\//i.test(url)) {
    return { ffAlive: true, responseMs: ff.responseMs, frameCount: ff.frameCount, nonHttp: true }
  }

  const cors = await corsCheck(url, referrer, userAgent)
  if (cors.hardBlocked) {
    return { ffAlive: true, responseMs: ff.responseMs, frameCount: ff.frameCount, browserUnplayable: true, failReason: cors.failReason }
  }
  if (cors.browserOk) {
    return { ffAlive: true, responseMs: ff.responseMs, frameCount: ff.frameCount, browserOk: true }
  }
  return { ffAlive: true, responseMs: ff.responseMs, frameCount: ff.frameCount, browserOk: false, needsProxy: true, corsStatus: cors.status, corsAcao: cors.acao }
}

async function probeUrl(url, referrer, userAgent) {
  let last = { alive: false, needsProxy: false, responseMs: 0 }

  for (let i = 0; i <= cfg.probe.retries; i++) {
    if (i > 0) await sleep(cfg.probe.retryDelaySeconds * 1000)

    const ev = await evaluateUrl(url, referrer, userAgent)

    if (ev.ffAlive) {
      if (ev.browserUnplayable) return { alive: true, needsProxy: false, browserUnplayable: true, responseMs: ev.responseMs, frameCount: ev.frameCount }
      if (ev.nonHttp || ev.browserOk) return { alive: true, needsProxy: false, responseMs: ev.responseMs, frameCount: ev.frameCount }

      const seg = await segmentProbe(url, referrer, userAgent, { thorough: false })
      return { alive: true, needsProxy: true, browserUnplayable: false, responseMs: ev.responseMs, frameCount: ev.frameCount, segmentFailReason: seg.playable ? undefined : seg.failReason, corsStatus: ev.corsStatus, corsAcao: ev.corsAcao }
    }

    last = { alive: false, needsProxy: false, responseMs: ev.responseMs, failReason: ev.failReason, rawError: ev.rawError }
  }

  return last
}

async function probeUrlThorough(url, referrer, userAgent) {
  let last = { alive: false, needsProxy: false, responseMs: 0 }

  for (let i = 0; i <= cfg.probe.retries; i++) {
    if (i > 0) await sleep(cfg.probe.retryDelaySeconds * 1000)

    const ev = await evaluateUrl(url, referrer, userAgent)

    if (!ev.ffAlive) {
      last = { alive: false, needsProxy: false, responseMs: ev.responseMs, failReason: ev.failReason, rawError: ev.rawError }
      continue
    }
    if (ev.browserUnplayable) return { alive: false, needsProxy: false, responseMs: ev.responseMs, failReason: ev.failReason }
    if (ev.nonHttp || ev.browserOk) return { alive: true, needsProxy: false, responseMs: ev.responseMs, frameCount: ev.frameCount }

    const seg = await segmentProbe(url, referrer, userAgent)
    if (seg.playable) return { alive: true, needsProxy: true, responseMs: ev.responseMs, frameCount: ev.frameCount, corsStatus: ev.corsStatus, corsAcao: ev.corsAcao }
    return { alive: false, needsProxy: false, responseMs: ev.responseMs, failReason: seg.failReason || 'segment_unplayable' }
  }

  return last
}

async function runWithConcurrency(tasks, limit, deadlineMs) {
  let i = 0
  const results = new Array(tasks.length)
  const deadline = deadlineMs ? Date.now() + deadlineMs : Infinity
  let stoppedEarly = false
  async function worker() {
    while (i < tasks.length) {
      if (Date.now() >= deadline) { stoppedEarly = true; return }
      const idx = i++
      results[idx] = await tasks[idx]()
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  if (stoppedEarly) console.log(`[deadline] stopped early after ${(deadlineMs / 60000).toFixed(0)} min - ${tasks.length - i} candidates left for next run`)
  return results
}

function computeScore(uptime) {
  const { aliveCount, totalCount } = uptime
  if (!totalCount) return null
  const recent = (uptime.recentResults || []).slice(-10)
  if (!recent.length) return Math.round((aliveCount / totalCount) * 100)
  const alive  = recent.reduce((s, v) => s + v, 0)
  return Math.round((alive / recent.length) * 100)
}

function recordAlive(uptime) {
  const u = uptime || { aliveCount: 0, totalCount: 0, consecutiveAlive: 0, consecutiveFailures: 0, lastSeen: null, lastProbed: null, score: null }
  u.aliveCount++
  u.totalCount++
  u.consecutiveAlive++
  u.consecutiveFailures = 0
  u.lastSeen   = new Date().toISOString()
  u.lastProbed = new Date().toISOString()
  const w = cfg.scoreRecencyWindow || 0
  if (w) { u.recentResults = u.recentResults || []; u.recentResults.push(1); if (u.recentResults.length > w) u.recentResults.shift() }
  u.score = computeScore(u)
  return u
}

function recordDead(uptime) {
  const u = uptime || { aliveCount: 0, totalCount: 0, consecutiveAlive: 0, consecutiveFailures: 0, lastSeen: null, lastProbed: null, score: null }
  u.totalCount++
  u.consecutiveAlive = 0
  u.consecutiveFailures = (u.consecutiveFailures || 0) + 1
  u.lastProbed = new Date().toISOString()
  const w = cfg.scoreRecencyWindow || 0
  if (w) { u.recentResults = u.recentResults || []; u.recentResults.push(0); if (u.recentResults.length > w) u.recentResults.shift() }
  u.score = computeScore(u)
  return u
}

function isDueForProbe(uptime) {
  const pf = cfg.probeFrequency
  const score = uptime?.score ?? null
  const lastProbed = uptime?.lastProbed ? new Date(uptime.lastProbed) : null
  const hoursSince = lastProbed ? (Date.now() - lastProbed.getTime()) / 3600000 : Infinity

  if (score === null || uptime?.totalCount === 0) return true

  let minHours
  if      (score >= 85) minHours = pf.above85
  else if (score >= 80) minHours = pf.from80to85
  else if (score >= 70) minHours = pf.from70to80
  else                  minHours = pf.below70

  return hoursSince >= minHours
}

function isDueForResurrect(uptime) {
  const rf = cfg.resurrectFrequency
  const score      = uptime?.score ?? null
  const total      = uptime?.totalCount ?? 0
  const lastProbed = uptime?.lastProbed ? new Date(uptime.lastProbed) : null
  const hoursSince = lastProbed ? (Date.now() - lastProbed.getTime()) / 3600000 : Infinity

  if (score === null || total === 0) return true

  let minHours
  if (score === 0) {
    minHours = total > 10 ? rf.scoreZeroManyData : rf.scoreZeroFewData
  } else if (score >= 50) {
    minHours = rf.scoreAbove50
  } else if (score >= 20) {
    minHours = rf.scoreAbove20
  } else {
    minHours = rf.scoreAbove0
  }

  return hoursSince >= minHours
}

const CHANNEL_KEY_ORDER = [
  'id', 'name', 'country', 'categories', 'languages', 'showLanguage', 'channelLogo', 'probeLogo', 'website',
  'tv', 'radio', 'ytId',
  'alive', 'probe', 'hide', 'needsProxy', 'geoBlocked',
  'editName', 'editCountry', 'editChannelLogo',
  'source', 'replaced_by', 'addedAt', 'modifiedAt', 'changed',
  'streamUrls', 'removedLinks', 'streamMeta', 'referrer', 'userAgent',
  'uptime', 'profileCheck', 'logoCheck',
]
const UPTIME_KEY_ORDER = [
  'score', 'aliveCount', 'totalCount',
  'consecutiveAlive', 'consecutiveFailures', 'consecutiveGeoFailures',
  'lastSeen', 'lastProbed', 'recentResults',
]
const PROFILE_CHECK_KEY_ORDER = ['valid', 'lastChecked']
const LOGO_CHECK_KEY_ORDER = ['lastChecked']
const STREAM_META_KEY_ORDER = ['source', 'referrer', 'userAgent', 'linkTotalCount', 'linkAliveCount']

function orderKeys(obj, order) {
  if (obj == null || typeof obj !== 'object') return obj
  const out = {}
  for (const k of order) if (k in obj) out[k] = obj[k]
  for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k]
  return out
}

function hasLanguages(c) {
  return Array.isArray(c?.languages) && c.languages.some(l => typeof l === 'string' && l.trim() !== '')
}

function withShowLanguage(c) {
  if (c == null || typeof c !== 'object' || !('id' in c)) return c
  if (typeof c.showLanguage === 'boolean') return c
  return { ...c, showLanguage: hasLanguages(c) }
}

function formatChannel(c) {
  const ordered = orderKeys(withShowLanguage(c), CHANNEL_KEY_ORDER)
  if (ordered.uptime) ordered.uptime = orderKeys(ordered.uptime, UPTIME_KEY_ORDER)
  if (ordered.profileCheck) ordered.profileCheck = orderKeys(ordered.profileCheck, PROFILE_CHECK_KEY_ORDER)
  if (ordered.logoCheck) ordered.logoCheck = orderKeys(ordered.logoCheck, LOGO_CHECK_KEY_ORDER)
  if (Array.isArray(ordered.streamMeta)) ordered.streamMeta = ordered.streamMeta.map(m => orderKeys(m, STREAM_META_KEY_ORDER))
  return ordered
}

function stringifyPretty(value, depth = 0) {
  const pad  = '  '.repeat(depth)
  const pad1 = '  '.repeat(depth + 1)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const allPrimitive = value.every(v => typeof v === 'number' || typeof v === 'boolean' || v === null)
    if (allPrimitive) return '[' + value.map(v => JSON.stringify(v)).join(', ') + ']'
    return '[\n' + value.map(v => pad1 + stringifyPretty(v, depth + 1)).join(',\n') + '\n' + pad + ']'
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 0) return '{}'
    return '{\n' + keys.map(k => pad1 + JSON.stringify(k) + ': ' + stringifyPretty(value[k], depth + 1)).join(',\n') + '\n' + pad + '}'
  }
  return JSON.stringify(value)
}

function stringifyFeed(payload) {
  const ordered = { ...payload, channels: (payload.channels || []).map(formatChannel) }
  return stringifyPretty(ordered)
}

function saveFeedFormatted(outputPath, payload) {
  stampFeed(outputPath, payload)
  require('fs').mkdirSync(require('path').dirname(require('path').resolve(outputPath)), { recursive: true })
  require('fs').writeFileSync(outputPath, stringifyFeed(payload))
}

function checkpoint(data, channels, channelMap, outputPath, label, done, total) {
  const { execSync } = require('child_process')
  const GIT_TIMEOUT_MS = 60000
  const run = (cmd, opts = {}) => execSync(cmd, { stdio: 'ignore', timeout: GIT_TIMEOUT_MS, ...opts })

  data.channels = channels.map(c => channelMap.get(c.id) || c)
  stampFeed(outputPath, data)
  const json = stringifyFeed({ ...data, generated: new Date().toISOString() })
  require('fs').writeFileSync(outputPath, json)
  try {
    run('git config user.name "github-actions[bot]"')
    run('git config user.email "github-actions[bot]@users.noreply.github.com"')
    run(`git add ${outputPath}`)
    for (const extra of [cfg.output.archive, cfg.output.dead, cfg.output.deadLinks, cfg.output.blocked, cfg.output.registry]) {
      if (extra && require('fs').existsSync(extra)) run(`git add ${extra}`)
    }
    run(`git diff --staged --quiet || git commit -m "chore: ${label} checkpoint [$(date -u '+%Y-%m-%d %H:%M UTC')]"`, { shell: true })
    try {
      run('git pull --rebase --autostash')
    } catch (e) {
      try { run('git rebase --abort') } catch {}
      throw e
    }
    run('git push')
  } catch (e) {
    console.warn(`  [checkpoint] git error (non-fatal): ${e.message}`)
  }
}

function progressBar(done, total) {
  if (done % 100 !== 0 && done !== total) return
  const pct = Math.round((done / total) * 100)
  const filled = Math.round(pct / 4)
  const bar = '█'.repeat(filled) + '░'.repeat(25 - filled)
  process.stdout.write(`\r  [${bar}] ${pct}%`)
  if (done === total) process.stdout.write('\n')
}

function classifyFailSource(failReason) {
  if (!failReason) return 'unknown'
  if (['http_403', 'http_404', 'http_401', 'http_4xx', 'http_5xx', 'no_stream', 'invalid', 'dns'].includes(failReason)) return 'stream'
  if (['timeout', 'refused'].includes(failReason)) return 'runner'
  return 'unknown'
}

function isDueForRetirement(uptime) {
  const ret = cfg.retirement
  if (!ret?.enabled) return false
  const score = uptime?.score ?? null
  if (score !== 0) return false
  const total = uptime?.totalCount ?? 0
  if (total < 10) return false
  const lastSeen = uptime?.lastSeen ? new Date(uptime.lastSeen) : null
  if (!lastSeen) {
    const lastProbed = uptime?.lastProbed ? new Date(uptime.lastProbed) : null
    if (!lastProbed) return false
    const daysSinceProbed = (Date.now() - lastProbed.getTime()) / 86400000
    return daysSinceProbed >= (ret.score0DaysMin || 180)
  }
  const daysDead = (Date.now() - lastSeen.getTime()) / 86400000
  return daysDead >= (ret.score0DaysMin || 180)
}

function isChannelDeadForever(uptime) {
  const prun = cfg.pruning
  if (!prun?.enabled) return false
  const total = uptime?.totalCount || 0
  if (total < prun.minProbes) return false
  return (uptime?.aliveCount || 0) === 0
}

function recordLinkResult(meta, alive) {
  meta.linkTotalCount = (meta.linkTotalCount || 0) + 1
  if (alive) meta.linkAliveCount = (meta.linkAliveCount || 0) + 1
  return meta
}

function isDueForLinkRemoval(meta) {
  const lp = cfg.linkPruning
  if (!lp?.enabled) return false
  const total = meta?.linkTotalCount || 0
  if (total < lp.minProbes) return false
  const alive = meta?.linkAliveCount || 0
  return alive === 0
}

function pruneChannelLinks(entry, removedLinks) {
  const urls = entry.streamUrls || []
  if (urls.length <= 1) return
  const metaArr = entry.streamMeta || []
  const keepIdx = []
  urls.forEach((u, i) => {
    if (isDueForLinkRemoval(metaArr[i])) {
      removedLinks.push({ channelId: entry.id, url: u, removedAt: new Date().toISOString() })
    } else {
      keepIdx.push(i)
    }
  })
  if (keepIdx.length === urls.length) return
  entry.streamUrls  = keepIdx.map(i => urls[i])
  entry.streamMeta  = keepIdx.map(i => metaArr[i] || {})
}

function saveDeadLinks(removedLinks) {
  if (!removedLinks.length) return
  const existing = loadFeed(cfg.output.deadLinks)
  const seen = new Set((existing.channels || []).map(l => `${l.channelId}|${l.url}`))
  const merged = [...(existing.channels || []), ...removedLinks.filter(l => !seen.has(`${l.channelId}|${l.url}`))]
  saveFeed(cfg.output.deadLinks, merged)
}

function loadFeed(outputPath) {
  const p = require('path').resolve(outputPath)
  try {
    return JSON.parse(require('fs').readFileSync(p, 'utf8'))
  } catch {
    return { generated: null, total: 0, channels: [] }
  }
}

function saveFeed(outputPath, channels) {
  saveFeedFormatted(outputPath, {
    generated: new Date().toISOString(),
    total: channels.length,
    channels,
  })
}

function applyRetirementAndPruning(channels) {
  const retireCfg = cfg.retirement
  const prunCfg   = cfg.pruning

  const toRetire = []
  const toPrune  = []
  const toKeep   = []

  for (const ch of channels) {
    const urls = ch.streamUrls || []
    if (retireCfg?.enabled && isDueForRetirement(ch.uptime)) {
      toRetire.push({ ...ch, retiredAt: new Date().toISOString() })
    } else if (prunCfg?.enabled && ch.alive === false && urls.length === 0) {
      toPrune.push({ ...ch, prunedAt: new Date().toISOString() })
    } else if (prunCfg?.enabled && ch.alive === false && urls.length === 1 && isChannelDeadForever(ch.uptime)) {
      toPrune.push({ ...ch, prunedAt: new Date().toISOString() })
    } else {
      toKeep.push(ch)
    }
  }

  if (toRetire.length) {
    const archivePath = retireCfg.output || cfg.output.archive
    const existing = loadFeed(archivePath)
    const existingIds = new Set(existing.channels.map(c => c.id))
    const newEntries = toRetire.filter(c => !existingIds.has(c.id))
    saveFeed(archivePath, [...existing.channels, ...newEntries])
  }

  if (toPrune.length) {
    const deadPath = prunCfg.output || cfg.output.dead
    const existing = loadFeed(deadPath)
    const existingIds = new Set(existing.channels.map(c => c.id))
    const newEntries = toPrune.filter(c => !existingIds.has(c.id))
    saveFeed(deadPath, [...existing.channels, ...newEntries])
  }

  channels.length = 0
  for (const ch of toKeep) channels.push(ch)

  return { retired: toRetire.length, pruned: toPrune.length }
}

module.exports = { probeUrl, probeUrlThorough, isCriticalChannel, runWithConcurrency, recordAlive, recordDead, isDueForProbe, isDueForResurrect, checkpoint, progressBar, classifyFailSource, isDueForRetirement, isChannelDeadForever, applyRetirementAndPruning, isUnplayableDomain, stripUnplayableLinks, restoreUnplayableLinks, mergeBlockedLinks, isNameBlocked, isManualBlocked, loadFeed, saveFeed, recordLinkResult, pruneChannelLinks, saveDeadLinks, saveFeedFormatted, stringifyFeed, formatChannel, hasLanguages, withShowLanguage }
