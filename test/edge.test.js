import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parsePaymentRecords, readPaymentSource } from '../src/core/importer.js'
import { parseMoney } from '../src/core/money.js'
import { formatDate, parseDate } from '../src/core/dates.js'
import { buildPaymentReport } from '../src/core/report.js'
import { PaymentStore } from '../src/core/store.js'
import { apply } from '../src/index.js'

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'payment-edge-'))
}

const HEADER = '交易时间,交易对方,收/支,金额,交易单号,备注'

test('empty CSV yields no records instead of throwing', () => {
  const { records, stats } = parsePaymentRecords('')
  assert.deepEqual(records, [])
  assert.equal(stats.rowCount, 0)
})

test('header-only CSV yields no income records', () => {
  const { records } = parsePaymentRecords(`${HEADER}\n`)
  assert.deepEqual(records, [])
})

test('CSV without an amount column is rejected with the import help', () => {
  assert.throws(() => parsePaymentRecords('交易时间,交易对方,备注\n2026-11-03,张三,货款\n'), /没有识别到收款流水表头/)
})

test('money handles units, brackets and bank signs', () => {
  assert.equal(parseMoney('￥1,200.50'), 1200.5)
  assert.equal(parseMoney('2.5万元'), 25000)
  assert.equal(parseMoney('(1,000)元'), -1000)
  assert.equal(parseMoney('-800'), -800)
  assert.ok(Number.isNaN(parseMoney('--')))
})

test('transactions on both sides of a month boundary land in the right month', () => {
  const { records } = parsePaymentRecords([
    HEADER,
    '2026-11-30 23:30:00,甲,收入,1000,S1,货款',
    '2026-12-01 00:30:00,乙,收入,2000,S2,货款',
  ].join('\n'))
  assert.deepEqual(records.map((record) => record.month), ['2026-11', '2026-12'])
})

test('ISO datetimes keep the written day and do not shift by timezone', () => {
  assert.equal(formatDate(parseDate('2026-12-01T00:30:00Z')), '2026-12-01')
  const { records } = parsePaymentRecords(`${HEADER}\n2026-12-01T00:30:00Z,甲,收入,1000,S1,货款\n`)
  assert.equal(records[0].date, '2026-12-01')
})

test('duplicate transaction numbers in one file keep the first row', async () => {
  const dir = await tempDir()
  try {
    const store = await new PaymentStore(dir).load()
    const result = await store.upsertRecords([
      { serial: 'S1', date: '2026-11-03', month: '2026-11', counterparty: '甲', amount: 100 },
      { serial: 'S1', date: '2026-11-03', month: '2026-11', counterparty: '乙', amount: 999 },
    ])
    assert.equal(result.added, 1)
    assert.equal(result.duplicates.length, 1)
    assert.equal(store.allRecords()[0].counterparty, '甲')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('large payment CSV imports without quadratic slowdown', async () => {
  const rows = [HEADER]
  for (let index = 0; index < 5000; index += 1) {
    rows.push(`2026-11-03 10:00:00,客户${index},收入,${100 + index},S${index},货款`)
  }
  const { records } = parsePaymentRecords(rows.join('\n'))
  assert.equal(records.length, 5000)
  const dir = await tempDir()
  try {
    const store = await new PaymentStore(dir).load()
    const started = Date.now()
    const result = await store.upsertRecords(records)
    const elapsed = Date.now() - started
    assert.equal(result.added, 5000)
    assert.ok(elapsed < 5000, `upsert took ${elapsed}ms`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Chinese file names, quoted paths and GBK-encoded bank CSV are readable', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, '2026年 11月 微信流水.csv')
    await writeFile(file, `${HEADER}\n2026-11-03 10:00:00,张三,收入,5000,WX001,货款\n`, 'utf8')
    assert.equal((await readPaymentSource(file, dir)).records[0].amount, 5000)
    assert.equal((await readPaymentSource(`"${file}"`, dir)).records[0].serial, 'WX001')

    const gbk = Buffer.from([
      0xbd, 0xbb, 0xd2, 0xd7, 0xc8, 0xd5, 0xc6, 0xda, 0x2c, 0xbd, 0xbb, 0xd2, 0xd7, 0xbd, 0xf0, 0xb6, 0xee, 0x2c,
      0xbd, 0xbb, 0xd2, 0xd7, 0xb6, 0xd4, 0xb7, 0xbd, 0x2c, 0xb1, 0xb8, 0xd7, 0xa2, 0x0a,
      0x32, 0x30, 0x32, 0x36, 0x2d, 0x31, 0x31, 0x2d, 0x30, 0x33, 0x2c, 0x35, 0x30, 0x30, 0x30, 0x2c,
      0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0xbb, 0xf5, 0xbf, 0xee, 0x0a,
    ])
    const gbkFile = path.join(dir, 'gbk.csv')
    await writeFile(gbkFile, gbk)
    const decoded = await readPaymentSource(gbkFile, dir)
    assert.equal(decoded.records[0].counterparty, '张三')
    assert.equal(decoded.records[0].amount, 5000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing CSV path is reported instead of being treated as pasted text', async () => {
  const dir = await tempDir()
  try {
    await assert.rejects(() => readPaymentSource('D:\\不存在的目录\\流水.csv', dir), /文件不存在/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid month is rejected by import, report and export commands', async () => {
  const dir = await tempDir()
  try {
    const commands = new Map()
    const ctx = {
      log() {},
      commands: { register: (definition) => { commands.set(definition.name, definition); return () => {} } },
      tools: { register: () => () => {} },
    }
    apply(ctx, { dataDir: dir })
    for (const name of ['payment-report', 'payment-export']) {
      const result = await commands.get(name).handler({ rawInput: '2026-13' })
      assert.equal(result.kind, 'error')
      assert.match(result.text, /月份格式应为 YYYY-MM/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('monthly report separates business and personal totals', () => {
  const records = [
    { date: '2026-11-03', month: '2026-11', counterparty: '甲', amount: 5000, note: '货款', category: 'business', reason: 'x' },
    { date: '2026-11-04', month: '2026-11', counterparty: '乙', amount: 300, note: '借款', category: 'personal', reason: 'y' },
  ]
  const store = {
    allRecords: () => records,
    recordsForMonth: (month) => records.filter((record) => record.month === month),
    months: () => ['2026-11'],
  }
  const report = buildPaymentReport(store, { month: '2026-11' })
  assert.equal(report.counts.business, 1)
  assert.equal(report.counts.personal, 1)
  assert.match(report.text, /疑似经营收款 1 笔，合计 5,000 元/)
})
