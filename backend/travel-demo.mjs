import { problem } from './http-errors.mjs';

export const travelDraftMode = 'travel_draft';
export const travelInterrupted = '差旅草稿结果尚未确认，请勿重新生成。';
export const travelDemoEnabled = (env = process.env) => env.ROBOT_TRAVEL_DEMO === '1';
export const travelDemoUnavailable = () => problem(404, '差旅演示未启用。');
