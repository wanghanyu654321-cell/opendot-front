import { sealDraftAmounts, formatYuan } from './amount-guard.js';
import { validateModelChain } from './model-classify.js';
import type { Person } from './performance-store.js';
import { nonClosingReportReason } from './report-extract.js';
import { classifyStandardRemark, interpretStandardTail, normalizeReportText } from './standard-line.js';

function extractAllowedModelRemark(text: string, customer: string | undefined, amountText: string | undefined, actorName: string): string {
  const normalized = normalizeReportText(text).trim();
  const candidates: string[] = [];
  if (amountText) {
    const idx = normalized.indexOf(amountText);
    if (idx >= 0) {
      const after = normalized.slice(idx + amountText.length).trim();
      const withoutLeadingUnit = after
        .replace(/^(?:元整|块整|块钱|元|块|整)\s*/, '')
        .replace(/^[（(]\s*[^（）()]{1,16}\s*[）)]\s*/, '')
        .trim();
      if (withoutLeadingUnit) candidates.push(withoutLeadingUnit);
      if (customer) {
        const custIdx = normalized.indexOf(customer);
        if (custIdx >= 0 && custIdx + customer.length < idx) {
          const middle = normalized
            .slice(custIdx + customer.length, idx)
            .replace(/^[\s：:，,]+/, '')
            .replace(/^(?:今天|今日|刚才|刚刚|刚)?(?:做了|做个|做了一次|做过|做的|做|消费了|消费|买了|开了|办了)\s*/, '')
            .replace(/(?:花了|收了|付了|一共|共)?\s*$/, '')
            .trim();
          if (middle) candidates.push(middle);
        }
      }
    }
  }
  for (const rawCandidate of candidates) {
    const cleaned = rawCandidate.replace(actorName, '').trim();
    if (!cleaned || /\d/.test(cleaned)) continue;
    const tail = interpretStandardTail(cleaned);
    if (tail.remark && classifyStandardRemark(tail.remark) === 'allow') {
      return tail.remark;
    }
  }
  return '';
}

/** Extraction only: the resulting line still needs the standard draft gate and employee confirmation. */
export function modelReportCandidate(text: string, output: unknown, actor: Person, today: string): string | null {
  if (nonClosingReportReason(text)) return null;
  const chain = validateModelChain({ text, output });
  if (!chain.ok || chain.classification.intent !== 'report' || chain.classification.action !== 'report' || chain.amountCents === undefined) return null;
  const c = chain.classification;
  if (c.object !== 'performance' || (c.slots.employee && c.slots.employee !== actor.displayName)
    || (c.slots.store && c.slots.store !== actor.storeName) || (c.slots.period && !['今天', today].includes(c.slots.period))) return null;
  if (c.slots.customer && !text.includes(c.slots.customer)) return null;
  try { sealDraftAmounts({ utterance: text, items: [{ amount: chain.amountCents }], context: 'free' }); } catch { return null; }
  const remark = extractAllowedModelRemark(text, c.slots.customer, c.slots.amountText, actor.displayName);
  return `${c.slots.customer ? c.slots.customer + ' ' : ''}${formatYuan(chain.amountCents)}（${actor.displayName}）${remark ? ` ${remark}` : ''}`;
}
