const pricingSource = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
const quotedOn = '2026-12-18';
const pricingVerifiedAt = Date.parse(quotedOn + 'T00:00:00+08:00');
const rates = { off_peak: { cacheHit: 0.02, cacheMiss: 1, output: 4 }, peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 } };
const calendarSources = {
  2026: 'https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html',
  2027: 'https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml',
};
const holidays = {
  2026: [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]],
  2027: [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]],
};
const flashNames = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
const hour = 3600000;
const day = 24 * hour;
const beijingOffset = 8 * hour;
const windows = [[9 * hour, 12 * hour], [14 * hour, 18 * hour]];

export const isOfficialFlash = (base, model) => URL.parse(base)?.origin === 'https://api.deepseek.com' && flashNames.has(model);
export const matchesFlash = model => model == null || (typeof model === 'string' &&
  (flashNames.has(model.toLowerCase()) || model.toLowerCase() === 'deepseek-v4.1-flash-1214'));

function billingWindow(startedAt, durationMs) {
  const start = startedAt + beijingOffset;
  const firstDay = Math.floor(start / day) * day;
  const date = new Date(firstDay);
  const year = date.getUTCFullYear(), weekday = date.getUTCDay(), monthDay = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  const calendarSource = calendarSources[year] ?? null;
  const from = start - firstDay, until = from + durationMs;
  if (until >= day) return { tier: from >= 18 * hour && until < day + 9 * hour ? 'off_peak' : 'range', calendarSource: null };
  const opensDuringCall = windows.some(([open, close]) => until >= open && from < close);
  const isHoliday = holidays[year]?.some(([first, last]) => monthDay >= first && monthDay <= last);
  if (!opensDuringCall || weekday === 0 || weekday === 6 || isHoliday) return { tier: 'off_peak', calendarSource };
  const entirelyPeak = windows.some(([open, close]) => from >= open && until < close);
  return { tier: calendarSource && entirelyPeak ? 'peak' : 'range', calendarSource };
}

export function estimateFlashCny(tokens, startedAt, durationMs) {
  const { input_tokens: input, output_tokens: output, cache_hit_tokens: hit, cache_miss_tokens: miss } = tokens ?? {};
  if (![input, output, hit, miss].every(value => Number.isSafeInteger(value) && value >= 0) || hit + miss !== input ||
      tokens.cache_write_tokens > 0 || !Number.isSafeInteger(startedAt) || startedAt < pricingVerifiedAt ||
      !Number.isFinite(new Date(startedAt + beijingOffset).getTime()) ||
      !Number.isFinite(durationMs) || durationMs < 0 || durationMs >= day) return null;
  const { tier, calendarSource } = billingWindow(startedAt, durationMs);
  const price = rate => (hit * rate.cacheHit + miss * rate.cacheMiss + output * rate.output) / 1000000;
  return {
    currency: 'CNY', tier, min: price(tier === 'peak' ? rates.peak : rates.off_peak),
    max: price(tier === 'off_peak' ? rates.off_peak : rates.peak),
    provenance: { source: pricingSource, quotedOn, startedAt, calendarSource, rates },
  };
}

export function publicCnyEstimate(estimate) {
  const { tier, min, max, provenance } = estimate ?? {};
  const validAmount = value => Number.isFinite(value) && value >= 0;
  if (estimate?.currency !== 'CNY' || !['peak', 'off_peak', 'range'].includes(tier) || !validAmount(min) ||
      !validAmount(max) || max < min || (tier !== 'range' && min !== max) || provenance?.source !== pricingSource ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(provenance.quotedOn) || !Number.isSafeInteger(provenance.startedAt)) return null;
  const copyRates = {};
  for (const band of ['off_peak', 'peak']) {
    const { cacheHit, cacheMiss, output } = provenance.rates?.[band] ?? {};
    if (![cacheHit, cacheMiss, output].every(validAmount)) return null;
    copyRates[band] = { cacheHit, cacheMiss, output };
  }
  const calendarSource = Object.values(calendarSources).includes(provenance.calendarSource) ? provenance.calendarSource : null;
  return { currency: 'CNY', tier, min, max,
    provenance: { source: pricingSource, quotedOn: provenance.quotedOn, startedAt: provenance.startedAt, calendarSource, rates: copyRates } };
}
