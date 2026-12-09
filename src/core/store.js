import path from 'node:path'
import { readJson, writeJsonAtomic } from './jsonStore.js'

const EMPTY = { version: 1, records: [] }

function hashKey(text) {
  let hash = 0x811c9dc5
  const source = String(text ?? '')
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export function paymentRecordId(record) {
  const serial = String(record?.serial ?? '').trim()
  if (serial) return `serial:${serial}`
  return `hash:${hashKey([
    record?.occurredAt,
    record?.date,
    record?.counterparty,
    record?.amount,
    record?.note,
  ].join('|'))}`
}

export class PaymentStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.file = path.join(dataDir, 'payments.json')
    this.data = { version: 1, records: [] }
  }

  async load() {
    const loaded = await readJson(this.file, EMPTY)
    this.data = {
      version: 1,
      records: Array.isArray(loaded?.records) ? loaded.records.slice() : [],
    }
    return this
  }

  async save() {
    await writeJsonAtomic(this.file, this.data)
  }

  allRecords() {
    return this.data.records.slice()
  }

  recordsForMonth(month) {
    const key = String(month ?? '').trim()
    return this.data.records
      .filter((record) => !key || record.month === key)
      .slice()
      .sort((a, b) => {
        const byDate = String(a.date).localeCompare(String(b.date))
        return byDate !== 0 ? byDate : String(a.counterparty).localeCompare(String(b.counterparty))
      })
  }

  months() {
    return [...new Set(this.data.records.map((record) => record.month).filter(Boolean))].sort()
  }

  async upsertRecords(rows) {
    let added = 0
    let updated = 0
    const duplicates = []
    const now = new Date().toISOString()
    const byId = new Map(this.data.records.map((record) => [record.id, record]))
    const batchSeen = new Set()
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row?.id ?? '').trim() || paymentRecordId(row)
      // Two rows with the same transaction number in one file are the same
      // payment exported twice; keep the first instead of overwriting it.
      if (batchSeen.has(id)) {
        duplicates.push(row)
        continue
      }
      batchSeen.add(id)
      const existing = byId.get(id)
      const next = {
        ...row,
        id,
        updatedAt: now,
      }
      if (existing) {
        Object.assign(existing, next)
        updated += 1
      } else {
        const created = { ...next, createdAt: now }
        this.data.records.push(created)
        byId.set(id, created)
        added += 1
      }
    }
    await this.save()
    return { added, updated, duplicates }
  }
}
