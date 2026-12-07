import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PaymentStore } from '../src/core/store.js'

async function withStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'payment-sorter-'))
  try {
    const store = await new PaymentStore(dir).load()
    await fn(store, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function record(overrides = {}) {
  return {
    occurredAt: '2026-11-03 10:20:00',
    date: '2026-11-03',
    month: '2026-11',
    counterparty: '张三',
    note: '货款',
    amount: 5000,
    serial: 'WX001',
    direction: 'income',
    category: 'business',
    reason: '命中经营关键词：货款',
    keywords: ['货款'],
    ...overrides,
  }
}

test('upsert deduplicates by serial and persists classification', async () => {
  await withStore(async (store) => {
    const first = await store.upsertRecords([record()])
    assert.equal(first.added, 1)

    const second = await store.upsertRecords([record({ category: 'personal', reason: '人工修正' })])
    assert.equal(second.updated, 1)
    assert.equal(store.allRecords().length, 1)
    assert.equal(store.allRecords()[0].category, 'personal')

    const reloaded = await new PaymentStore(store.dataDir).load()
    assert.equal(reloaded.allRecords().length, 1)
    assert.equal(reloaded.allRecords()[0].reason, '人工修正')
  })
})

test('records without serial dedupe by content hash', async () => {
  await withStore(async (store) => {
    await store.upsertRecords([record({ serial: '' })])
    await store.upsertRecords([record({ serial: '' })])
    assert.equal(store.allRecords().length, 1)

    await store.upsertRecords([record({ serial: '', note: '尾款' })])
    assert.equal(store.allRecords().length, 2)
  })
})

test('loaded stores do not share the empty array', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'payment-sorter-'))
  try {
    const first = await new PaymentStore(dir).load()
    const second = await new PaymentStore(dir).load()
    await first.upsertRecords([record()])
    assert.equal(first.allRecords().length, 1)
    assert.equal(second.allRecords().length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('recordsForMonth filters and sorts, months lists available periods', async () => {
  await withStore(async (store) => {
    await store.upsertRecords([
      record({ serial: 'B', date: '2026-11-20', occurredAt: '2026-11-20 10:00:00' }),
      record({ serial: 'A', date: '2026-11-02', occurredAt: '2026-11-02 10:00:00' }),
      record({ serial: 'C', date: '2026-12-01', month: '2026-12', occurredAt: '2026-12-01 10:00:00' }),
    ])
    assert.deepEqual(store.months(), ['2026-11', '2026-12'])
    assert.deepEqual(store.recordsForMonth('2026-11').map((item) => item.serial), ['A', 'B'])
    assert.equal(store.recordsForMonth('2026-12').length, 1)
  })
})
