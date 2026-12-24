// These exact names only select copy for an already admitted operation.
const local = new Map(Object.entries({
  get_current_time: 'clock', calculate: 'math', add_days: 'date', days_between: 'date',
  list_reminders: 'reminder', create_reminder: 'reminder', reschedule_reminder: 'reminder', cancel_reminder: 'reminder',
  read_url: 'page',
}));
const external = new Map(Object.entries({
  geocode_location: 'location', get_weather_forecast: 'weather', get_air_quality: 'air_quality',
  web_search: 'web_search', web_search_exa: 'web_search',
}));
const labels = new Map(Object.entries({
  clock: '查询当前时间', math: '计算数值', date: '计算日期', reminder: '处理提醒', page: '读取网页',
  location: '查询地点', weather: '查询天气', air_quality: '查询空气质量', web_search: '搜索网页',
}));
const generic = new Map(Object.entries({ local_tool: '使用本地工具', external_tool: '查询外部工具', external_retry: '重试外部查询' }));
const failureLabels = new Map(Object.entries({
  timeout: '查询超时', no_data: '未找到可用数据', invalid_arguments: '参数无效', unavailable: '暂时无法查询',
}));

export const localDisplayHint = name => local.get(name);
export const externalDisplayHint = name => external.get(name);

export function progressHint(kind, hint) {
  if (kind === 'search') return { displayHint: 'web_search' };
  if (!generic.has(kind)) return {};
  return { displayHint: labels.has(hint) ? hint : 'generic' };
}

export function labelProgress(step) {
  if (!step.displayHint) return step;
  return { ...step, displayLabel: labels.get(step.displayHint) ?? generic.get(step.kind),
    ...(step.failureReason && { failureLabel: failureLabels.get(step.failureReason) }) };
}

export function progressReason(kind, status, reason) {
  return status === 'failed' && (generic.has(kind) || kind === 'search') && failureLabels.has(reason) ? { failureReason: reason } : {};
}
