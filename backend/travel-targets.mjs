export const travelClauses = /[，,。；;！？!?\n]+/u;
export const acknowledgmentOnly = /^(?:好(?:的)?|行|可以|嗯+|收到|知道了|明白了|谢谢)[。！!，,、\s]*$/u;
export const travelDirective = /^(?:请(?:帮我)?|帮我|麻烦帮我|可否帮我|能否帮我)(办理|处理|补办|准备|生成)\s*(?:一下\s*)?(.*)$/u;

export const receiptTypes = { 车船票: 'fare_ticket', 火车票: 'fare_ticket', 高铁票: 'fare_ticket', 船票: 'fare_ticket',
  登机牌: 'boarding_pass', 住宿发票: 'hotel_invoice', 住宿费发票: 'hotel_invoice', 酒店发票: 'hotel_invoice' };
export const receiptNames = Object.keys(receiptTypes).join('|');
export const lost = '(?:遗失|丢失|弄丢|找不到|丢)了?';

// A direction introduces a name. A bare qualifier is the compact two-character form.
const namePart = '\\p{L}[\\p{L}\\p{M}]{0,11}';
const directedPlace = `(?:去|到|赴|在|前往)${namePart}(?:[ ·-]${namePart}){0,2}`;
const barePlace = '[\\p{Script=Han}]{2}(?:市)?';
const pastTime = '(?:上周|上月|上个月|去年|上次|昨天|前天|前几天)';
const tripTime = `(?:${pastTime}|这次|本次|这趟|本周|本月|今天)`;
const trip = `(?:${tripTime}的?)?(?:${directedPlace}(?:出差|的差旅)|(?:${barePlace}的?)?(?:出差|差旅))`;
const completedTrip = new RegExp(
  `^(?:我)?(?:${pastTime}(?:${directedPlace}|${barePlace})?出差(?:了)?|(?:刚|已经)出差回来(?:了)?)$`, 'u',
);
const tripScope = /^(?:出差|差旅)$/u;
const namedReimbursement = new RegExp(`^${trip}的?(?:费用?)?报销(?:手续)?$`, 'u');
const reimbursementOnly = /^报销(?:手续)?$/u;

export const receiptSubject = `(?:${trip}(?:时|期间|的)?)?(?:${receiptNames})`;
export const receiptLoss = new RegExp(
  `^(?:(?:我(?:把|的))?${receiptSubject}|(?:我)?${trip}(?:时|的)?(?:票据|凭证)?)(?:也)?${lost}(?:${receiptNames})?$`, 'u',
);
export const replacementTarget = new RegExp(`^${receiptSubject}(?:遗失|丢失)?的?补办(?:手续)?$`, 'u');
export const replaceReceipt = new RegExp(`^(?:(?:遗失|丢失)的)?${receiptSubject}$`, 'u');
export const replacementDraft = /^(?:一份)?(?:差旅)?(?:报销)?补办草稿$/u;

export function travelReimbursementTarget(target, previous = '', next = '') {
  return namedReimbursement.test(target) || (reimbursementOnly.test(target) &&
    (tripScope.test(previous) || completedTrip.test(previous) || receiptLoss.test(previous) || receiptLoss.test(next)));
}

export function travelActionClauses(question) {
  return question.split(travelClauses).map(part => part.trim()).filter(part => part && !acknowledgmentOnly.test(part));
}
