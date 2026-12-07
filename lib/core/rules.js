/**
 * 规则引擎：只按备注关键词和金额形态做归类，不做税务或合规定性。
 * 优先级从高到低：经营关键词 → 空/泛化转账/红包/还款 → 个人关键词 → 大额整笔 → 待确认。
 */
export const BUSINESS_KEYWORDS = [
  '货款',
  '订金',
  '定金',
  '尾款',
  '材料款',
  '加工费',
  '服务费',
  '项目款',
  '结算',
  '预付款',
  '回款',
  '应收',
  '运费',
  '安装费',
]

export const PERSONAL_KEYWORDS = [
  '借款',
  '生活费',
  '工资',
  '报销',
  '份子钱',
  '转账给我',
  '私人',
]

/** 这些词只说明「像转账」，不足以认定个人往来，交给人工确认。 */
export const PENDING_KEYWORDS = ['转账', '红包', '还款']

export const DEFAULT_BUSINESS_AMOUNT_THRESHOLD = 2000

function normalizeNote(value) {
  return String(value ?? '').replace(/\s+/g, '').trim()
}

function hitsOf(note, keywords) {
  return keywords.filter((keyword) => note.includes(keyword))
}

export function classifyPayment(record, options = {}) {
  const configured = Number(options.businessAmountThreshold)
  const threshold = Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_BUSINESS_AMOUNT_THRESHOLD
  const note = normalizeNote(record?.note)

  const businessHits = hitsOf(note, BUSINESS_KEYWORDS)
  if (businessHits.length) {
    return {
      category: 'business',
      reason: `命中经营关键词：${businessHits.join('、')}`,
      keywords: businessHits,
    }
  }

  if (!note) {
    return { category: 'pending', reason: '备注为空，无法判断用途', keywords: [] }
  }

  const pendingHits = hitsOf(note, PENDING_KEYWORDS)
  if (pendingHits.length) {
    return {
      category: 'pending',
      reason: `备注含「${pendingHits.join('、')}」，需人工确认用途`,
      keywords: pendingHits,
    }
  }

  const personalHits = hitsOf(note, PERSONAL_KEYWORDS)
  if (personalHits.length) {
    return {
      category: 'personal',
      reason: `命中个人往来关键词：${personalHits.join('、')}`,
      keywords: personalHits,
    }
  }

  const amount = Math.abs(Number(record?.amount))
  if (Number.isFinite(amount) && amount >= threshold && Number.isInteger(amount) && amount % 100 === 0) {
    return { category: 'business', reason: '大额整笔且无个人特征', keywords: [] }
  }

  return { category: 'pending', reason: '无经营或个人特征，需人工确认', keywords: [] }
}
