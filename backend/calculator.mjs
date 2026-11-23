const dayMs = 86_400_000;
const dateField = { type: 'string', description: '公历日期 YYYY-MM-DD。涉及今天时先调用 get_current_time。' };

function definition(name, description, properties, required) {
  return { type: 'function', name, description, strict: false,
    parameters: { type: 'object', properties, required, additionalProperties: false } };
}

export const calculatorTools = [
  definition('calculate', '计算十进制四则表达式，支持括号和后缀百分号。按指定小数位四舍五入，金额按分取两位。',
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
      if (c === 0n) throw Error('除数不能为零。');
      return [a * d, b * c];
  }
}

function evaluate(expression) {
  if (typeof expression !== 'string' || expression.length > 256) throw Error('请输入 256 字符以内的算式。');
  const normalized = expression.normalize('NFKC').replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-');
  const tokens = normalized.match(/\d+(?:\.\d*)?|\.\d+|[^\s]/gu) ?? [];
  let pos = 0;
  function operand() {
    const token = tokens[pos++];
    if (token === '+' || token === '-') {
      const [n, d] = operand();
      return [token === '-' ? -n : n, d];
    }
    let fraction;
    if (token === '(') {
      fraction = parse(1);
      if (tokens[pos++] !== ')') throw Error('算式的括号不匹配。');
    } else {
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(token)) throw Error('算式中需要数字或括号。');
      const [whole, decimal = ''] = token.split('.');
      fraction = [BigInt(whole + decimal), 10n ** BigInt(decimal.length)];
    }
    if (tokens[pos] === '%') {
      pos++;
      fraction[1] *= 100n;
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
  if (pos !== tokens.length) throw Error('算式只支持四则运算、括号和百分号。');
  return result;
}

function calculate({ expression, decimalPlaces }) {
  const places = decimalPlaces === undefined ? 12 : decimalPlaces;
  if (!Number.isInteger(places) || places < 0 || places > 12) throw Error('小数位数须为 0 到 12 的整数。');
  const [numerator, denominator] = evaluate(expression);
  const negative = (numerator < 0n) !== (denominator < 0n);
  const scaled = (numerator < 0n ? -numerator : numerator) * 10n ** BigInt(places);
  const divisor = denominator < 0n ? -denominator : denominator;
  const remainder = scaled % divisor;
  const rounded = scaled / divisor + (remainder * 2n >= divisor ? 1n : 0n);
  const digits = rounded.toString().padStart(places + 1, '0');
  let result = places ? digits.slice(0, -places) + '.' + digits.slice(-places) : digits;
  if (decimalPlaces === undefined) result = result.replace(/0+$/u, '').replace(/\.$/u, '');
  return { result: negative && rounded !== 0n ? '-' + result : result, rounded: remainder !== 0n };
}

function parseDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) throw Error('请使用 YYYY-MM-DD 格式的有效公历日期。');
  const instant = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== value) throw Error('日期不存在。');
  return instant;
}

export function runCalculation(name, args) {
  try {
    const tool = calculatorTools.find(entry => entry.name === name);
    if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).some(key => !Object.hasOwn(tool.parameters.properties, key))) throw Error('计算参数无效。');
    if (name === 'calculate') return calculate(args);
    if (name === 'days_between') return { days: (parseDate(args.endDate) - parseDate(args.startDate)) / dayMs };
    if (!Number.isSafeInteger(args.days)) throw Error('自然日偏移须为整数。');
    const date = new Date(parseDate(args.date) + args.days * dayMs);
    if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)) throw Error('日期超出支持的年份 0001–9999。');
    return { date: date.toISOString().slice(0, 10), weekday: '星期' + '日一二三四五六'[date.getUTCDay()] };
  } catch (error) {
    return { error: error.message };
  }
}
