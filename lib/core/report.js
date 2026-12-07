import path from 'node:path'
import { addDays, formatDate, parseDate } from './dates.js'
import { writeTextAtomic } from './jsonStore.js'
import { formatMoneyPlain } from './money.js'
import { resolveUserPath } from './paths.js'

export const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

export const EXPORT_HEADER = ['客户', '金额', '到期日', '单据号', '备注']

export function isMonth(value) {
  return MONTH_PATTERN.test(String(value ?? '').trim())
}

export function currentMonth(now = new Date()) {
  return formatDate(now).slice(0, 7)
}

/** 未指定月份时：优先本月，本月无数据则回退到最近有数据的月份。 */
export function resolveMonth(store, requested) {
  if (isMonth(requested)) return String(requested).trim()
  const records = store.allRecords()
  const current = currentMonth()
  if (records.some((record) => record.month === current)) return current
  const months = [...new Set(records.map((record) => record.month).filter(Boolean))].sort()
  return months.length ? months[months.length - 1] : current
}

function sumAmount(records) {
  return records.reduce((sum, record) => sum + Number(record.amount || 0), 0)
}

function shortNote(value, length = 40) {
  const text = String(value ?? '').trim()
  if (!text) return '（无备注）'
  return text.length > length ? `${text.slice(0, length)}…` : text
}

function formatRow(record) {
  return `  ${String(record.date).slice(5)} · ${record.counterparty} · ${formatMoneyPlain(record.amount)} 元 · ${shortNote(record.note)}（${record.reason}）`
}

function section(title, records) {
  const lines = [`【${title}】`]
  if (records.length === 0) {
    lines.push('  （无）')
  } else {
    for (const record of records) lines.push(formatRow(record))
  }
  return lines
}

/**
 * 三张清单 + 月度汇总。只做整理和提示，不做税务/合规定性。
 */
export function buildPaymentReport(store, options = {}) {
  const month = resolveMonth(store, options.month)
  const records = store.recordsForMonth(month)
  const groups = { business: [], personal: [], pending: [] }
  for (const record of records) {
    const bucket = groups[record.category] ?? groups.pending
    bucket.push(record)
  }

  const totals = {
    all: sumAmount(records),
    business: sumAmount(groups.business),
    personal: sumAmount(groups.personal),
    pending: sumAmount(groups.pending),
  }
  const counts = {
    all: records.length,
    business: groups.business.length,
    personal: groups.personal.length,
    pending: groups.pending.length,
  }

  const lines = [`私户收款整理 · ${month}`, '']
  if (records.length === 0) {
    lines.push('本月没有导入的收入流水。可用 /payment-import <CSV路径> 导入。')
    const months = store.months ? store.months() : []
    if (months.length) lines.push(`已有数据月份：${months.join('、')}`)
  } else {
    lines.push(`收入流水 ${counts.all} 笔，合计 ${formatMoneyPlain(totals.all)} 元。`)
    lines.push(`疑似经营收款 ${counts.business} 笔，合计 ${formatMoneyPlain(totals.business)} 元。`)
    lines.push(`个人往来 ${counts.personal} 笔，合计 ${formatMoneyPlain(totals.personal)} 元。`)
    lines.push(`待确认 ${counts.pending} 笔，合计 ${formatMoneyPlain(totals.pending)} 元。`)
    lines.push('')
    lines.push(...section('疑似经营收款', groups.business))
    lines.push('')
    lines.push(...section('个人往来', groups.personal))
    lines.push('')
    lines.push(...section('待确认', groups.pending))
  }

  lines.push('')
  lines.push(`本月私户收款中疑似经营款 ${counts.business} 笔，合计 ${formatMoneyPlain(totals.business)} 元，建议清理`)
  lines.push('提示：按备注与金额模式整理，不判断税务或合规定性；参考建议，不构成专业意见，最终决策由企业主/财务/法务确认。')

  return { text: lines.join('\n'), month, counts, totals, groups }
}

export function businessRecords(store, month) {
  return store.recordsForMonth(month).filter((record) => record.category === 'business')
}

/** 经营收款 → ar-chaser 可复用的应收列：客户,金额,到期日,单据号,备注。 */
export function buildReceivableRows(records, month) {
  return records.map((record, index) => {
    const date = parseDate(record.date)
    return {
      customer: String(record.counterparty ?? '').trim() || '未填写',
      amount: Number(Number(record.amount || 0).toFixed(2)),
      dueDate: date ? formatDate(addDays(date, 30)) : '',
      invoiceNo: String(record.serial ?? '').trim() || `PS-${String(month).replace('-', '')}-${String(index + 1).padStart(4, '0')}`,
      note: [String(record.note ?? '').trim(), `识别理由：${record.reason}`].filter(Boolean).join('；'),
    }
  })
}

function csvCell(value) {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toReceivableCsv(rows) {
  const lines = [EXPORT_HEADER, ...rows.map((row) => [
    row.customer,
    row.amount,
    row.dueDate,
    row.invoiceNo,
    row.note,
  ])]
  return `\uFEFF${lines.map((cells) => cells.map(csvCell).join(',')).join('\r\n')}\r\n`
}

export async function writeBusinessExport(store, options = {}) {
  const month = resolveMonth(store, options.month)
  const records = businessRecords(store, month)
  if (records.length === 0) {
    throw new Error(`${month} 没有疑似经营收款，未生成导出文件。可先用 /payment-report ${month} 查看明细。`)
  }
  const rows = buildReceivableRows(records, month)
  const file = options.output
    ? resolveUserPath(options.output, options.baseDir ?? process.cwd())
    : path.join(options.dataDir, 'exports', `经营收款-${month}.csv`)
  await writeTextAtomic(file, toReceivableCsv(rows))
  return { file, month, count: rows.length, amount: sumAmount(records) }
}
