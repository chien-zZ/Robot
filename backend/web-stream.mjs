// Only answer generation gets this adapter; audit verdicts and tool arguments are never body events.
import { attachUpstreamStream, safetyNotice } from './model-adapter.mjs';

export { safetyNotice };

export function upstreamStream(response, path, turn, options = {}) {
  return attachUpstreamStream(response, path, turn, options);
}
