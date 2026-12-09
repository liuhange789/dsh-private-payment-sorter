import { paymentImportHelp, readPaymentSource } from '../core/importer.js'
import { formatMoneyPlain } from '../core/money.js'
import { resolveDataDir } from '../core/paths.js'
import {
  buildPaymentReport,
  isMonth,
  resolveMonth,
  writeBusinessExport,
} from '../core/report.js'
import { classifyPayment, DEFAULT_BUSINESS_AMOUNT_THRESHOLD } from '../core/rules.js'
import { PaymentStore } from '../core/store.js'

export const name = 'dsh-private-payment-sorter'
export const inject = ['tools', 'commands']

function tool(ctx, definition) {
  return ctx.tools.register({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      return definition.execute(args ?? {}, exec)
    },
  })
}

function command(ctx, definition) {
  if (!ctx.commands || typeof ctx.commands.register !== 'function') return () => {}
  return ctx.commands.register({
    name: definition.name,
    description: definition.description,
    input: definition.input ? { hint: definition.input } : undefined,
    async handler(invocation) {
      try {
        const text = await definition.handler(String(invocation?.rawInput ?? ''), invocation)
        return { kind: 'success', text }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

function workspaceOf(invocation) {
  return invocation?.agent?.workspace?.path ?? invocation?.agent?.cwd ?? process.cwd()
}

function stripQuotes(value) {
  return String(value ?? '').trim().replace(/^["']|["']$/g, '')
}

function parseImportInput(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (/^\d{4}-\d{2}$/.test(text)) return { source: '', month: text }
  const match = text.match(/^(.*?)\s+(\d{4}-\d{2})\s*$/)
  if (match && match[1].trim()) {
    return { source: stripQuotes(match[1]), month: match[2] }
  }
  return { source: stripQuotes(text), month: null }
}

function parseExportInput(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (!text) return { output: '', month: null }
  if (isMonth(text)) return { output: '', month: text }
  if (/^\d{4}-\d{2}$/.test(text)) return { output: '', month: text }
  const match = text.match(/^(.*?)\s+(\d{4}-\d{2})\s*$/)
  if (match && match[1].trim()) {
    return { output: stripQuotes(match[1]), month: match[2] }
  }
  return { output: stripQuotes(text), month: null }
}

function normalizeMonth(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (!text) return null
  if (!isMonth(text)) throw new Error(`月份格式应为 YYYY-MM，例如 2026-11。收到：${text}`)
  return text
}

function countByCategory(records) {
  const counts = { business: 0, personal: 0, pending: 0 }
  for (const record of records) {
    counts[record.category] = (counts[record.category] ?? 0) + 1
  }
  return counts
}

export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(name, config.dataDir)
  const configuredThreshold = Number(config.businessAmountThreshold)
  const businessAmountThreshold = Number.isFinite(configuredThreshold) && configuredThreshold > 0
    ? configuredThreshold
    : DEFAULT_BUSINESS_AMOUNT_THRESHOLD
  const store = new PaymentStore(dataDir)
  const ready = store.load().catch((error) => {
    ctx.log?.('error', `private-payment-sorter 读取数据失败：${error.message}`)
    return store
  })

  const importSource = async (source, baseDir, month) => {
    await ready
    if (month != null && String(month).trim() !== '' && !isMonth(month)) {
      throw new Error(`月份格式应为 YYYY-MM，例如 2026-11。收到：${month}`)
    }
    if (!String(source ?? '').trim()) return paymentImportHelp()

    const { records, stats, file, sourceType } = await readPaymentSource(source, baseDir)
    if (records.length === 0) {
      const detail = stats.expenseCount
        ? `只解析到 ${stats.expenseCount} 笔支出，没有收入流水。`
        : '没有解析到任何收入流水。'
      throw new Error(`${detail}${paymentImportHelp()}`)
    }

    const classified = records.map((record) => {
      const verdict = classifyPayment(record, { businessAmountThreshold })
      return {
        ...record,
        category: verdict.category,
        reason: verdict.reason,
        keywords: verdict.keywords,
      }
    })
    const result = await store.upsertRecords(classified)
    const total = classified.reduce((sum, record) => sum + Number(record.amount || 0), 0)
    const counts = countByCategory(classified)
    const targetMonth = resolveMonth(store, month)

    const lines = [
      `已导入 ${classified.length} 笔收入流水（新增 ${result.added}，更新 ${result.updated}），合计 ${formatMoneyPlain(total)} 元。`,
    ]
    if (file) lines.push(`来源文件：${file}`)
    if (sourceType === 'inline') lines.push('来源：粘贴文本')
    if (stats.expenseCount) {
      lines.push(`已跳过 ${stats.expenseCount} 笔支出，合计 ${formatMoneyPlain(stats.expenseAmount)} 元。`)
    }
    if (stats.invalidCount) lines.push(`跳过 ${stats.invalidCount} 行无法识别的数据。`)
    if (result.duplicates.length) lines.push(`跳过 ${result.duplicates.length} 行重复流水（交易单号相同）。`)
    lines.push(`分类结果：疑似经营收款 ${counts.business} 笔，个人往来 ${counts.personal} 笔，待确认 ${counts.pending} 笔。`)
    lines.push(`下一步：/payment-report ${targetMonth}`)
    return lines.join('\n')
  }

  const report = async (month) => {
    await ready
    return buildPaymentReport(store, { month }).text
  }

  const exportReceivables = async (output, month, baseDir) => {
    await ready
    if (month != null && String(month).trim() !== '' && !isMonth(month)) {
      throw new Error(`月份格式应为 YYYY-MM，例如 2026-11。收到：${month}`)
    }
    const result = await writeBusinessExport(store, {
      month,
      output,
      dataDir,
      baseDir,
    })
    return [
      `已导出 ${result.month} 的疑似经营收款 ${result.count} 笔，合计 ${formatMoneyPlain(result.amount)} 元。`,
      `文件：${result.file}`,
      '列格式为 客户,金额,到期日,单据号,备注，可直接用 /ar-import 导入 dsh-ar-chaser。',
    ].join('\n')
  }

  const disposers = []

  disposers.push(command(ctx, {
    name: 'payment-import',
    description: '导入微信/支付宝/银行收款流水 CSV，按备注和金额识别公私账混用',
    input: '<CSV路径> [YYYY-MM]',
    handler: async (rawInput, invocation) => {
      const { source, month } = parseImportInput(rawInput)
      return importSource(source, workspaceOf(invocation), month)
    },
  }))

  disposers.push(command(ctx, {
    name: 'payment-report',
    description: '查看经营收款、个人往来、待确认三张清单和月度汇总',
    input: '[YYYY-MM]',
    handler: async (rawInput) => report(normalizeMonth(rawInput)),
  }))

  disposers.push(command(ctx, {
    name: 'payment-export',
    description: '把疑似经营收款导出为应收明细 CSV',
    input: '[输出CSV路径] [YYYY-MM]',
    handler: async (rawInput, invocation) => {
      const { output, month } = parseExportInput(rawInput)
      return exportReceivables(output, month, workspaceOf(invocation))
    },
  }))

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(tool(ctx, {
      name: 'payment_import',
      description: '导入微信/支付宝/银行收款流水 CSV。按备注关键词和金额形态分为疑似经营收款、个人往来、待确认；支出方向跳过不分类。只做整理与提示，不判断税务/合规性。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string', description: 'CSV 文件绝对路径，或直接粘贴 CSV 文本' },
          month: { type: 'string', description: '可选，流水所属月份 YYYY-MM；省略时按交易日期归档' },
        },
        required: ['source'],
      },
      async execute(args, exec) {
        return importSource(
          String(args.source ?? ''),
          exec?.agent?.workspace?.path ?? process.cwd(),
          args.month ?? null,
        )
      },
    }))

    disposers.push(tool(ctx, {
      name: 'payment_report',
      description: '生成私户收款三张清单（疑似经营收款 / 个人往来 / 待确认）和月度汇总。只按备注与金额模式整理，不判断税务或合规定性，最终由企业主/财务/法务确认。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          month: { type: 'string', description: '月份 YYYY-MM；省略时用本月，本月无数据则用最近有数据的月份' },
        },
      },
      async execute(args) {
        return report(normalizeMonth(args.month))
      },
    }))

    disposers.push(tool(ctx, {
      name: 'payment_export',
      description: '把疑似经营收款导出为应收明细 CSV，列为 客户,金额,到期日,单据号,备注，可直接导入 dsh-ar-chaser。默认写到数据目录 exports/经营收款-YYYY-MM.csv。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          output: { type: 'string', description: '可选，输出 CSV 路径；省略时写到数据目录 exports/ 下' },
          month: { type: 'string', description: '月份 YYYY-MM；省略时用本月，本月无数据则用最近有数据的月份' },
        },
      },
      async execute(args, exec) {
        return exportReceivables(
          String(args.output ?? '').trim(),
          normalizeMonth(args.month),
          exec?.agent?.workspace?.path ?? process.cwd(),
        )
      },
    }))
  }

  return () => {
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {
        // 释放失败不影响主流程。
      }
    }
  }
}
