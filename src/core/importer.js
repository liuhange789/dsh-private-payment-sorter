import { readFile, stat } from 'node:fs/promises'
import { normalizeHeader, parseCsv } from './csv.js'
import { formatDate, parseDate } from './dates.js'
import { parseMoney } from './money.js'
import { resolveUserPath } from './paths.js'

/**
 * 列别名按优先级排列：备注优先于商品名，避免微信导出的「商品=转账」盖掉真实备注。
 */
const COLUMNS = {
  date: [
    '交易日期', '记账日期', '入账日期', '交易时间', '付款时间', '交易创建时间',
    '发生时间', '时间', '日期', 'date', 'time',
  ],
  counterparty: [
    '交易对方', '对方户名', '对方名称', '对方', '商户名称', '商家名称',
    '付款方', '收款方', '交易商户', 'counterparty', 'payer', 'payee',
  ],
  note: [
    '备注', '交易备注', '摘要', '用途', '商品说明', '商品名称', '商品',
    '说明', '附言', 'note', 'remark', 'memo', 'description',
  ],
  amount: [
    '金额', '交易金额', '收入金额', '发生额', '金额元', '发生额元',
    '交易金额元', 'amount',
  ],
  direction: [
    '收/支', '收支', '交易类型', '收付标志', '借贷标志', '资金方向',
    '方向', 'direction', 'type',
  ],
  serial: [
    '交易单号', '交易流水号', '流水号', '订单号', '商户单号', '交易号',
    '银行流水号', '凭证号', '业务流水号', 'serial', 'transactionid', 'id',
  ],
}

function headerHit(cells) {
  const headers = cells.map(normalizeHeader)
  const hit = { count: 0 }
  for (const [name, aliases] of Object.entries(COLUMNS)) {
    const wanted = new Set(aliases.map(normalizeHeader))
    if (headers.some((header) => wanted.has(header))) {
      hit[name] = true
      hit.count += 1
    }
  }
  return hit
}

function findHeaderIndex(rows) {
  const limit = Math.min(rows.length, 40)
  for (let index = 0; index < limit; index += 1) {
    const hit = headerHit(rows[index])
    if (hit.amount && hit.count >= 2) return index
  }
  return -1
}

function rowsToObjects(rows, headerIndex) {
  const headers = rows[headerIndex].map((cell) => String(cell ?? '').trim())
  return rows.slice(headerIndex + 1).map((cells) => {
    const object = {}
    headers.forEach((header, index) => {
      if (header) object[header] = String(cells[index] ?? '').trim()
    })
    return object
  })
}

function pickOrdered(object, aliases) {
  const entries = Object.entries(object ?? {})
  for (const alias of aliases) {
    const wanted = normalizeHeader(alias)
    for (const [key, value] of entries) {
      if (normalizeHeader(key) !== wanted) continue
      const text = String(value ?? '').trim()
      if (text) return text
    }
  }
  return ''
}

function parseTransactionDate(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const direct = parseDate(text)
  if (direct) return direct
  const datePart = text.split(/[ T]/)[0]
  if (datePart && datePart !== text) return parseDate(datePart)
  return null
}

function resolveDirection(raw, amount) {
  const text = String(raw ?? '').trim()
  if (/支出|付款|转出|消费/.test(text) || text === '支' || text === '借') return 'expense'
  if (/收入|收款|转入/.test(text) || text === '收' || text === '贷') return 'income'
  if (Number.isFinite(amount)) return amount < 0 ? 'expense' : amount > 0 ? 'income' : 'unknown'
  return 'unknown'
}

/**
 * 解析微信 / 支付宝 / 银行导出的收款流水。
 * 支出方向只累计统计，不进入分类；只有收入方向返回给上层。
 */
export function parsePaymentRecords(text) {
  const rows = parseCsv(text)
  const stats = {
    rowCount: rows.length,
    incomeCount: 0,
    expenseCount: 0,
    expenseAmount: 0,
    invalidCount: 0,
    skipped: [],
  }
  if (rows.length === 0) return { records: [], stats }

  const headerIndex = findHeaderIndex(rows)
  if (headerIndex < 0) throw new Error(`没有识别到收款流水表头。${paymentImportHelp()}`)

  const records = []
  for (const object of rowsToObjects(rows, headerIndex)) {
    const amountCell = pickOrdered(object, COLUMNS.amount)
    const dateCell = pickOrdered(object, COLUMNS.date)
    if (!amountCell && !dateCell) continue

    const amount = parseMoney(amountCell)
    const date = parseTransactionDate(dateCell)
    if (!Number.isFinite(amount) || amount === 0 || !date) {
      stats.invalidCount += 1
      if (stats.skipped.length < 8) {
        stats.skipped.push({
          reason: !Number.isFinite(amount) ? '金额无法识别' : amount === 0 ? '金额为 0' : '日期无法识别',
          row: object,
        })
      }
      continue
    }

    const direction = resolveDirection(pickOrdered(object, COLUMNS.direction), amount)
    if (direction === 'expense') {
      stats.expenseCount += 1
      stats.expenseAmount += Math.abs(amount)
      continue
    }
    if (direction !== 'income') {
      stats.invalidCount += 1
      continue
    }

    const day = formatDate(date)
    records.push({
      occurredAt: dateCell,
      date: day,
      month: day.slice(0, 7),
      counterparty: pickOrdered(object, COLUMNS.counterparty) || '未填写',
      note: pickOrdered(object, COLUMNS.note),
      amount: Math.round(Math.abs(amount) * 100) / 100,
      serial: pickOrdered(object, COLUMNS.serial),
      direction: 'income',
    })
  }

  stats.incomeCount = records.length
  return { records, stats }
}

/** Decode a CSV buffer: UTF-8 first, then GBK (bank exports on Chinese Windows). */
function decodeText(buffer) {
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buffer)
  } catch {
    return utf8
  }
}

export async function readPaymentSource(source, baseDir = process.cwd()) {
  let text = String(source ?? '').trim()
  if (!text) throw new Error(`没有提供收款流水。${paymentImportHelp()}`)
  // Strip quotes pasted by Windows "copy as path".
  if (/^["'].*["']$/.test(text)) text = text.slice(1, -1).trim()
  const candidate = resolveUserPath(text, baseDir)
  // Inline CSV contains commas and slashes (收/支, 2026/11/20), so only treat
  // a single-line, comma-free value as a path.
  const looksLikePath = /^[A-Za-z]:[\\/]/.test(text)
    || /^~?[\\/]/.test(text)
    || (!/[\r\n]/.test(text) && !text.includes(',') && (/[\\]/.test(text) || /\.(csv|tsv|txt)$/i.test(text)))
  let info = null
  try {
    info = await stat(candidate)
  } catch (error) {
    if (looksLikePath) {
      const detail = error && error.code === 'ENOENT' ? '文件不存在' : `无法读取文件（${error?.code ?? '未知错误'}）`
      throw new Error(`${detail}：${candidate}\n请检查路径，或直接粘贴 CSV 文本。`)
    }
  }
  if (info) {
    if (info.isDirectory()) throw new Error(`这是一个文件夹，不是 CSV 文件：${candidate}`)
    if (info.isFile()) {
      const content = decodeText(await readFile(candidate))
      return { ...parsePaymentRecords(content), file: candidate, sourceType: 'csv' }
    }
  }
  return { ...parsePaymentRecords(text), file: null, sourceType: 'inline' }
}

export function paymentImportHelp() {
  return [
    '收款流水导入格式：',
    '  /payment-import D:\\账目\\微信收款.csv',
    '  /payment-import D:\\账目\\银行流水.csv 2026-11',
    '',
    '支持微信、支付宝、银行导出的 CSV，表头需包含：',
    '- 日期：交易时间 / 交易日期 / 日期',
    '- 金额：金额 / 交易金额 / 收入金额 / 发生额（支持 ￥、元、逗号、括号负数）',
    '- 对方：交易对方 / 对方 / 商户名称 / 付款方',
    '- 备注：商品说明 / 备注 / 交易备注 / 摘要 / 用途',
    '- 方向：收/支 / 收支 / 交易类型（写明支出的行会被跳过并单独统计）',
    '',
    '也可以直接粘贴 CSV 文本。',
  ].join('\n')
}
