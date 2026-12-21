import type { creditSummary } from '../../shared/codexCredits';

export function creditNote(cr: ReturnType<typeof creditSummary>): string {
  if (!cr?.skipped.length) return '';
  const models = cr.skipped.map(({model, issue}) =>
    model + (issue === 'missing-rate' ? '（缺少费率）' : '（明细不全）'));
  const suffix = cr.blocked ? '，暂不估算整期和剩余 Credits。' : cr.approximate ? '，估算可能偏低。' : '。';
  return 'Credits 未计入 ' + models.join('、') + suffix;
}
