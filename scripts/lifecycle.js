const fs = require('fs')
const path = require('path')
const cfg = require('../config')

const NON_CONTENT = new Set(['uptime', 'profileCheck', 'logoCheck', 'addedAt', 'modifiedAt', 'changed', 'retiredAt', 'prunedAt', 'unplayableArchived'])
const LINK_COUNTERS = new Set(['linkTotalCount', 'linkAliveCount'])

function isChannel(c) {
  return c !== null && typeof c === 'object' && !Array.isArray(c) && typeof c.id === 'string'
}

function validTime(s) {
  return typeof s === 'string' && !Number.isNaN(Date.parse(s)) ? s : null
}

function earliest(a, b) {
  if (!a) return b || null
  if (!b) return a
  return Date.parse(a) <= Date.parse(b) ? a : b
}

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']'
  if (v !== null && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  }
  return JSON.stringify(v === undefined ? null : v)
}

function contentOf(c) {
  const out = {}
  for (const k of Object.keys(c)) {
    if (NON_CONTENT.has(k)) continue
    if (k === 'streamMeta' && Array.isArray(c[k])) {
      out[k] = c[k].map(m => {
        if (m === null || typeof m !== 'object') return m
        const o = {}
        for (const mk of Object.keys(m)) if (!LINK_COUNTERS.has(mk)) o[mk] = m[mk]
        return o
      })
    } else {
      out[k] = c[k]
    }
  }
  return out
}

function changedFields(before, after) {
  const a = contentOf(before)
  const b = contentOf(after)
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const out = []
  for (const k of keys) if (canon(a[k]) !== canon(b[k])) out.push(k)
  return out.sort()
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'))
  } catch {
    return null
  }
}

function loadRegistry() {
  const data = readJson(cfg.output.registry)
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
}

function saveRegistry(registry) {
  const sorted = {}
  for (const k of Object.keys(registry).sort()) sorted[k] = registry[k]
  const file = path.resolve(cfg.output.registry)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(sorted, null, 2) + '\n')
}

function stampFeed(outputPath, payload) {
  const channels = (payload && payload.channels) || []
  if (!channels.some(isChannel)) return payload

  const previous = new Map()
  const before = readJson(outputPath)
  for (const c of (before && before.channels) || []) if (isChannel(c)) previous.set(c.id, c)

  const registry = loadRegistry()
  let registryDirty = false
  const now = new Date().toISOString()

  for (const c of channels) {
    if (!isChannel(c)) continue
    const key = c.id.toLowerCase()
    const known = validTime(registry[key])
    const own = validTime(c.addedAt)
    const born = earliest(own, known)
    const prior = previous.get(c.id)

    if (!born) {
      c.addedAt = now
      c.modifiedAt = now
      c.changed = ['added']
      registry[key] = now
      registryDirty = true
      continue
    }

    if (c.addedAt !== born) c.addedAt = born
    if (registry[key] !== born) {
      registry[key] = born
      registryDirty = true
    }

    if (prior) {
      const fields = changedFields(prior, c)
      if (fields.length) {
        c.modifiedAt = now
        c.changed = fields
      } else {
        if (!c.modifiedAt && prior.modifiedAt) c.modifiedAt = prior.modifiedAt
        if (!c.changed && prior.changed) c.changed = prior.changed
      }
    } else if (known) {
      c.modifiedAt = now
      c.changed = ['moved']
    }

    if (!c.modifiedAt) c.modifiedAt = born
    if (!Array.isArray(c.changed)) c.changed = ['added']
  }

  if (registryDirty) saveRegistry(registry)
  return payload
}

module.exports = { stampFeed, changedFields, contentOf, loadRegistry, saveRegistry }
