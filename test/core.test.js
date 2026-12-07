import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCsv, pickAlias, rowsToObjects } from '../src/core/csv.js'
import { parsePaymentRecords } from '../src/core/importer.js'
import { parseMoney } from '../src/core/money.js'
import { buildPaymentReport, buildReceivableRows, EXPORT_HEADER, toReceivableCsv } from '../src/core/report.js'
import { classifyPayment } from '../src/core/rules.js'

const WECHAT_CSV = [
  '交易时间,交易类型,交易对方,商品,收/支,金额(元),交易单号,备注',
  '2026-11-03 10:20:00,转账,张三,货款,收入,5000.00,WX001,货款',
  '2026-11-05 09:00:00,转账,李四,微信转账,收入,200.00,WX002,',
  '2026-11-06 12:00:00,商户消费,某超市,购物,支出,88.00,WX003,',
  '2026-11-08 18:00:00,转账,王五,红包,收入,666.00,WX004,红包',
].join('\r\n')

const ALIPAY_CSV = [
  '交易号,交易创建时间,交易对方,商品名称,金额（元）,收/支,备注',
  'AL001,2026-11-10 08:30:00,赵六,项目款,12000.00,收入,',
  'AL002,2026-11-11 09:00:00,钱七,转账,3000.00,收入,',
  'AL003,2026-11-12 10:00:00,某店,消费,50.00,支出,',
].join('\n')

const BANK_CSV = [
  '交易日期,交易时间,交易金额,交易后余额,摘要,对方户名,对方账号,交易流水号,借贷标志',
  '2026-11-15,10:00:00,"￥2,500.00",10000.00,材料款,孙八,6222001,BK001,贷',
  '2026-11-16,11:00:00,-800.00,9200.00,转账,周九,6222002,BK002,借',
  '2026-11-17,12:00:00,"2,555.00",11755.00,无备注,吴十,6222003,BK003,贷',
].join('\n')

test('money parses currency, commas, sign and parentheses', () => {
  assert.equal(parseMoney('￥1,200.50'), 1200.5)
  assert.equal(parseMoney('2,500.00元'), 2500)
  assert.equal(parseMoney('-800.00'), -800)
  assert.equal(parseMoney('(300.00)'), -300)
})

test('wechat export headers parse and expenses are skipped', () => {
  const { records, stats } = parsePaymentRecords(WECHAT_CSV)
  assert.equal(records.length, 3)
  assert.equal(stats.expenseCount, 1)
  assert.equal(stats.expenseAmount, 88)
  assert.deepEqual(
    records.map((record) => [record.date, record.counterparty, record.note, record.amount, record.serial]),
    [
      ['2026-11-03', '张三', '货款', 5000, 'WX001'],
      ['2026-11-05', '李四', '微信转账', 200, 'WX002'],
      ['2026-11-08', '王五', '红包', 666, 'WX004'],
    ],
  )
  assert.equal(records[0].month, '2026-11')
})

test('alipay headers parse with full-width amount column', () => {
  const { records, stats } = parsePaymentRecords(ALIPAY_CSV)
  assert.equal(records.length, 2)
  assert.equal(stats.expenseCount, 1)
  assert.equal(records[0].counterparty, '赵六')
  assert.equal(records[0].note, '项目款')
  assert.equal(records[0].amount, 12000)
  assert.equal(records[1].note, '转账')
})

test('bank headers combine date column and signed amounts', () => {
  const { records, stats } = parsePaymentRecords(BANK_CSV)
  assert.equal(records.length, 2)
  assert.equal(stats.expenseCount, 1)
  assert.deepEqual(
    records.map((record) => [record.date, record.counterparty, record.note, record.amount]),
    [
      ['2026-11-15', '孙八', '材料款', 2500],
      ['2026-11-17', '吴十', '无备注', 2555],
    ],
  )
})

test('rule engine prioritizes business keywords over personal ones', () => {
  const business = classifyPayment({ note: '客户货款', amount: 500 })
  assert.equal(business.category, 'business')
  assert.match(business.reason, /货款/)

  const mixed = classifyPayment({ note: '货款还款', amount: 500 })
  assert.equal(mixed.category, 'business')

  const pendingRepay = classifyPayment({ note: '同事还款', amount: 500 })
  assert.equal(pendingRepay.category, 'pending')
  assert.match(pendingRepay.reason, /还款/)

  const pendingTransfer = classifyPayment({ note: '转账给我', amount: 500 })
  assert.equal(pendingTransfer.category, 'pending')

  const personal = classifyPayment({ note: '朋友借款', amount: 500 })
  assert.equal(personal.category, 'personal')
  assert.match(personal.reason, /借款/)
})

test('empty and generic transfer notes stay pending', () => {
  const empty = classifyPayment({ note: '   ', amount: 5000 })
  assert.equal(empty.category, 'pending')
  assert.match(empty.reason, /备注为空/)

  for (const note of ['转账', '微信转账', '支付宝转账']) {
    const verdict = classifyPayment({ note, amount: 5000 })
    assert.equal(verdict.category, 'pending', note)
  }
})

test('large round amounts become business, non-round stays pending', () => {
  const round = classifyPayment({ note: '其他', amount: 2500 })
  assert.equal(round.category, 'business')
  assert.equal(round.reason, '大额整笔且无个人特征')

  const threshold = classifyPayment({ note: '其他', amount: 1000 }, { businessAmountThreshold: 500 })
  assert.equal(threshold.category, 'business')

  assert.equal(classifyPayment({ note: '其他', amount: 2555 }).category, 'pending')
  assert.equal(classifyPayment({ note: '其他', amount: 800 }).category, 'pending')
  assert.equal(classifyPayment({ note: '其他', amount: 2000.5 }).category, 'pending')
})

function fakeStore(records) {
  return {
    allRecords: () => records.slice(),
    recordsForMonth: (month) => records.filter((record) => record.month === month),
    months: () => [...new Set(records.map((record) => record.month))].sort(),
  }
}

const REPORT_RECORDS = [
  { date: '2026-11-03', month: '2026-11', counterparty: '张三', amount: 5000, note: '货款', category: 'business', reason: '命中经营关键词：货款' },
  { date: '2026-11-04', month: '2026-11', counterparty: '李四', amount: 6000, note: '', category: 'business', reason: '大额整笔且无个人特征' },
  { date: '2026-11-05', month: '2026-11', counterparty: '王五', amount: 666, note: '红包', category: 'pending', reason: '备注含「红包」，需人工确认用途' },
  { date: '2026-11-06', month: '2026-11', counterparty: '赵六', amount: 3000, note: '转账', category: 'pending', reason: '备注仅为「转账」，无法判断用途' },
  { date: '2026-11-07', month: '2026-11', counterparty: '钱七', amount: 800, note: '其他', category: 'pending', reason: '无经营或个人特征，需人工确认' },
]

test('monthly report builds three lists and the required summary line', () => {
  const report = buildPaymentReport(fakeStore(REPORT_RECORDS), { month: '2026-11' })
  assert.equal(report.month, '2026-11')
  assert.match(report.text, /收入流水 5 笔，合计 15,466 元/)
  assert.match(report.text, /疑似经营收款 2 笔，合计 11,000 元/)
  assert.match(report.text, /【疑似经营收款】/)
  assert.match(report.text, /【个人往来】/)
  assert.match(report.text, /【待确认】/)
  assert.match(report.text, /本月私户收款中疑似经营款 2 笔，合计 11,000 元，建议清理/)
  assert.match(report.text, /不判断税务或合规定性/)
})

test('monthly report handles an empty month', () => {
  const report = buildPaymentReport(fakeStore(REPORT_RECORDS), { month: '2026-10' })
  assert.equal(report.counts.all, 0)
  assert.match(report.text, /本月没有导入的收入流水/)
  assert.match(report.text, /本月私户收款中疑似经营款 0 笔，合计 0 元，建议清理/)
})

test('exported CSV keeps the ar-chaser receivable columns', () => {
  const rows = buildReceivableRows(REPORT_RECORDS.slice(0, 2), '2026-11')
  assert.deepEqual(Object.keys(rows[0]), ['customer', 'amount', 'dueDate', 'invoiceNo', 'note'])
  assert.equal(rows[0].customer, '张三')
  assert.equal(rows[0].amount, 5000)
  assert.equal(rows[0].dueDate, '2026-12-03')
  assert.equal(rows[1].invoiceNo, 'PS-202611-0002')

  const parsed = parseCsv(toReceivableCsv(rows))
  assert.deepEqual(parsed[0], EXPORT_HEADER)
  const objects = rowsToObjects(parsed)
  assert.equal(pickAlias(objects[0], ['客户', '客户名称']), '张三')
  assert.equal(parseMoney(pickAlias(objects[0], ['金额', '应收金额'])), 5000)
  assert.equal(pickAlias(objects[0], ['到期日', '到期日期']), '2026-12-03')
  assert.equal(pickAlias(objects[0], ['单据号', '单号']), 'PS-202611-0001')
  assert.match(pickAlias(objects[0], ['备注']), /识别理由/)
})
