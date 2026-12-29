import { ToolError, toolFailure, toolSuccess } from './tool-result.mjs';

const dayMs = 86_400_000;
const decimalToken = /^(?:\d+(?:\.\d*)?|\.\d+)$/u;
const dateField = { type: 'string', description: '公历日期 YYYY-MM-DD。涉及今天时先调用 get_current_time。' };
export const calculateToolName = 'calculate';
const output = (fields, optional) => ({ type: 'object', properties: { ...fields, ...optional },
  required: Object.keys(fields), additionalProperties: false });
const string = { type: 'string' };
export const calculatorResultSchemas = {
  [calculateToolName]: output({ expression: string, result: { type: ['number', 'string'] }, rounded: { type: 'boolean' } },
    { formattedResult: string }),
  add_days: output({ date: string, weekday: string }),
  days_between: output({ days: { type: 'integer' } }),
};

function definition(name, description, properties, required) {
  return { type: 'function', name, description, strict: false,
    parameters: { type: 'object', properties, required, additionalProperties: false } };
}

export const calculatorTools = [
  definition(calculateToolName, '计算十进制四则表达式，支持括号和后缀百分号。按指定小数位四舍五入，金额按分取两位。'
    + '结果可能是数字或为保留精度的十进制字符串；若有 formattedResult，显示时使用它。',
    { expression: { type: 'string', description: '例如 268 * 85% / 3。百分号表示除以 100。' },
      decimalPlaces: { type: 'integer', minimum: 0, maximum: 12, description: '保留小数位数。默认最多 12 位。' } }, ['expression']),
  definition('add_days', '从起始日期加减自然日并返回日期和星期。当天加零天仍是当天。',
    { date: dateField, days: { type: 'integer', description: '自然日偏移，可为负数。' } }, ['date', 'days']),
  definition('days_between', '计算两个公历日期相差的自然日数，终点减起点；同日为 0，逆序为负。',
    { startDate: dateField, endDate: dateField }, ['startDate', 'endDate']),
];

// Fractions preserve all decimal digits until the final rounding step.
function combine(left, op, right) {
  const [a, b] = left;
  const [c, d] = right;
  switch (op) {
    case '+': return [a * d + c * b, b * d];
    case '-': return [a * d - c * b, b * d];
    case '*': return [a * c, b * d];
    case '/':
      if (c === 0n) throw new ToolError('DIVISION_BY_ZERO', '除数不能为零。');
      return [a * d, b * c];
  }
}

export function normalizeNumericText(text) {
  // Width variants and decimal digits can normalize. Compatibility numerals such as ² retain their meaning.
  return text.replace(/[\u3000\uFF01-\uFF5E\p{Nd}−]/gu, char => char === '−' ? '-' : char.normalize('NFKC'));
}

export function calculationOperands(expression) {
  const literals = [];
  try {
    evaluate(expression, literals);
  } catch (error) {
    if (error instanceof ToolError) return [];
    throw error;
  }
  return literals.map(({ decimal, negative, percent }) =>
    percent > 1 ? null : (negative ? '-' : '') + decimal + (percent ? '%' : ''));
}

function evaluate(expression, literals) {
  if (typeof expression !== 'string' || expression.length > 256) throw new ToolError('INVALID_EXPRESSION', '请输入 256 字符以内的算式。');
  const normalized = normalizeNumericText(expression).replaceAll('×', '*').replaceAll('÷', '/');
  const tokens = normalized.match(/\d+(?:\.\d*)?|\.\d+|[^\s]/gu) ?? [];
  let pos = 0;
  function operand() {
    const token = tokens[pos++];
    const start = literals?.length;
    if (token === '+' || token === '-') {
      const [n, d] = operand();
      if (token === '-' && literals && literals.length === start + 1) literals[start].negative = !literals[start].negative;
      return [token === '-' ? -n : n, d];
    }
    let fraction;
    if (token === '(') {
      fraction = parse(1);
      if (tokens[pos++] !== ')') throw new ToolError('INVALID_EXPRESSION', '算式的括号不匹配。');
    } else {
      if (!decimalToken.test(token)) throw new ToolError('INVALID_EXPRESSION', '算式中需要数字或括号。');
      const [whole, decimal = ''] = token.split('.');
      fraction = [BigInt(whole + decimal), 10n ** BigInt(decimal.length)];
      literals?.push({ decimal: token.replace(/\.$/u, ''), negative: false, percent: 0 });
    }
    if (tokens[pos] === '%') {
      pos++;
      fraction[1] *= 100n;
      // A sign or percentage on a compound expression is an operation on the result, not on each literal.
      if (literals && literals.length === start + 1) literals[start].percent++;
    }
    return fraction;
  }
  const precedence = new Map([['+', 1], ['-', 1], ['*', 2], ['/', 2]]);
  function parse(minimum) {
    let result = operand();
    while ((precedence.get(tokens[pos]) ?? 0) >= minimum) {
      const op = tokens[pos++];
      result = combine(result, op, parse(precedence.get(op) + 1));
    }
    return result;
  }
  const result = parse(1);
  if (pos !== tokens.length) throw new ToolError('INVALID_EXPRESSION', '算式只支持四则运算、括号和百分号。');
  return result;
}

function calculate({ expression, decimalPlaces }) {
  const places = decimalPlaces === undefined ? 12 : decimalPlaces;
  if (!Number.isInteger(places) || places < 0 || places > 12) throw new ToolError('INVALID_ARGUMENTS', '小数位数须为 0 到 12 的整数。');
  const [numerator, denominator] = evaluate(expression);
  const negative = (numerator < 0n) !== (denominator < 0n);
  const scaled = (numerator < 0n ? -numerator : numerator) * 10n ** BigInt(places);
  const divisor = denominator < 0n ? -denominator : denominator;
  const remainder = scaled % divisor;
  const rounded = scaled / divisor + (remainder * 2n >= divisor ? 1n : 0n);
  const digits = rounded.toString().padStart(places + 1, '0');
  const unsigned = places ? digits.slice(0, -places) + '.' + digits.slice(-places) : digits;
  const fixed = negative && rounded !== 0n ? '-' + unsigned : unsigned;
  const decimal = fixed.replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '');
  const exact = decimalPlaces === undefined ? decimal : fixed;
  const numeric = Number(decimal);
  const numericDecimal = Math.abs(numeric) < 1e-6 && numeric !== 0 ? numeric.toFixed(places) : String(numeric);
  const safeNumber = Number.isSafeInteger(Math.trunc(numeric)) &&
    numericDecimal.replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '') === decimal;
  const data = { expression, result: safeNumber ? numeric : exact, rounded: remainder !== 0n };
  if (safeNumber && exact !== decimal) data.formattedResult = exact;
  return data;
}

function parseDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) throw new ToolError('INVALID_DATE', '请使用 YYYY-MM-DD 格式的有效公历日期。');
  const instant = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== value) throw new ToolError('INVALID_DATE', '日期不存在。');
  return instant;
}

export function runCalculation(name, args) {
  try {
    const tool = calculatorTools.find(entry => entry.name === name);
    if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).some(key => !Object.hasOwn(tool.parameters.properties, key))) throw new ToolError('INVALID_ARGUMENTS', '计算参数无效。');
    if (name === calculateToolName) return toolSuccess(name, calculate(args));
    if (name === 'days_between') return toolSuccess(name, { days: (parseDate(args.endDate) - parseDate(args.startDate)) / dayMs });
    if (!Number.isSafeInteger(args.days)) throw new ToolError('INVALID_ARGUMENTS', '自然日偏移须为整数。');
    const date = new Date(parseDate(args.date) + args.days * dayMs);
    if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)) throw new ToolError('DATE_OUT_OF_RANGE', '日期超出支持的年份 0001–9999。');
    return toolSuccess(name, { date: date.toISOString().slice(0, 10), weekday: '星期' + '日一二三四五六'[date.getUTCDay()] });
  } catch (error) {
    if (error instanceof ToolError) return toolFailure(name, error.code, error.message);
    return toolFailure(name, 'CALCULATION_FAILED', '计算失败，请检查输入或重试。');
  }
}
