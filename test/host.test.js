import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../src/index.js'
import { parseCsv } from '../src/core/csv.js'

const CSV = [
  '交易时间,交易类型,交易对方,商品,收/支,金额(元),交易单号,备注',
  '2026-11-03 10:20:00,转账,张三,货款,收入,5000.00,WX001,货款',
  '2026-11-05 09:00:00,转账,李四,微信转账,收入,200.00,WX002,',
  '2026-11-08 18:00:00,转账,王五,红包,收入,666.00,WX004,红包',
].join('\r\n')

const INLINE_CSV = [
  '交易日期,交易对方,摘要,金额,收/支',
  '2026-11-20,郑十一,预付款,1800,收入',
].join('\n')

function mockCtx() {
  const commands = new Map()
  const tools = new Map()
  return {
    commands,
    tools,
    log() {},
    commandsApi: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    toolsApi: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
}

test('plugin exposes DSH contract', () => {
  assert.equal(name, 'dsh-private-payment-sorter')
  assert.deepEqual([...inject], ['tools', 'commands'])
})

test('commands and tools import, report and export real files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'payment-sorter-host-'))
  try {
    const csvFile = path.join(dir, 'wechat.csv')
    await writeFile(csvFile, CSV, 'utf8')

    const state = mockCtx()
    const ctx = { ...state, commands: state.commandsApi, tools: state.toolsApi }
    const dispose = apply(ctx, { dataDir: path.join(dir, 'data') })

    assert.ok(state.commands.has('payment-import'))
    assert.ok(state.commands.has('payment-report'))
    assert.ok(state.commands.has('payment-export'))
    assert.ok(state.tools.has('payment_import'))
    assert.ok(state.tools.has('payment_report'))
    assert.ok(state.tools.has('payment_export'))

    const imported = await state.commands.get('payment-import').handler({
      rawInput: `${csvFile} 2026-11`,
      agent: { workspace: { path: dir } },
    })
    assert.equal(imported.kind, 'success')
    assert.match(imported.text, /新增 3/)
    assert.match(imported.text, /疑似经营收款 1 笔，个人往来 0 笔，待确认 2 笔/)

    const reported = await state.commands.get('payment-report').handler({ rawInput: '2026-11' })
    assert.equal(reported.kind, 'success')
    assert.match(reported.text, /私户收款整理 · 2026-11/)
    assert.match(reported.text, /本月私户收款中疑似经营款 1 笔，合计 5,000 元，建议清理/)
    assert.match(reported.text, /张三/)

    const outFile = path.join(dir, 'out.csv')
    const exported = await state.commands.get('payment-export').handler({
      rawInput: outFile,
      agent: { workspace: { path: dir } },
    })
    assert.equal(exported.kind, 'success')
    assert.match(exported.text, /已导出 2026-11 的疑似经营收款 1 笔/)
    const exportedRows = parseCsv(await readFile(outFile, 'utf8'))
    assert.deepEqual(exportedRows[0], ['客户', '金额', '到期日', '单据号', '备注'])
    assert.equal(exportedRows.length, 2)
    assert.equal(exportedRows[1][0], '张三')
    assert.equal(exportedRows[1][2], '2026-12-03')

    const toolImported = await state.tools.get('payment_import').execute({ source: INLINE_CSV, month: '2026-11' }, {})
    assert.match(toolImported, /新增 1/)
    assert.match(toolImported, /疑似经营收款 1 笔/)

    const toolReport = await state.tools.get('payment_report').execute({ month: '2026-11' }, {})
    assert.match(toolReport, /疑似经营收款 2 笔，合计 6,800 元/)
    assert.match(toolReport, /郑十一/)

    const toolOutFile = path.join(dir, 'tool-out.csv')
    const toolExported = await state.tools.get('payment_export').execute(
      { output: toolOutFile, month: '2026-11' },
      { agent: { workspace: { path: dir } } },
    )
    assert.match(toolExported, /已导出 2026-11 的疑似经营收款 2 笔/)
    const toolRows = parseCsv(await readFile(toolOutFile, 'utf8'))
    assert.equal(toolRows.length, 3)

    assert.equal(typeof dispose, 'function')
    dispose()
    assert.equal(state.commands.size, 0)
    assert.equal(state.tools.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('empty import returns help and invalid month returns an error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'payment-sorter-host-'))
  try {
    const state = mockCtx()
    const ctx = { ...state, commands: state.commandsApi, tools: state.toolsApi }
    apply(ctx, { dataDir: path.join(dir, 'data') })

    const help = await state.commands.get('payment-import').handler({ rawInput: '   ' })
    assert.equal(help.kind, 'success')
    assert.match(help.text, /收款流水导入格式/)

    const badMonth = await state.commands.get('payment-report').handler({ rawInput: '2026-13' })
    assert.equal(badMonth.kind, 'error')
    assert.match(badMonth.text, /YYYY-MM/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
