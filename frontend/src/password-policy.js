export const PASSWORD_RULE = '密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。';

export function validPassword(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 20
    && !/[^\x21-\x7e]/u.test(value)
    && /[A-Za-z]/u.test(value) && /[0-9]/u.test(value) && /[^A-Za-z0-9]/u.test(value);
}
