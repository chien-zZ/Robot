export const ordinaryToolPhase = 'ordinary';
export const groundedToolPhase = 'grounded';

export function toolAllowedInPhase(offer, phase) {
  return Boolean(offer) && (offer.phase?.allowed?.includes(phase) ?? (phase === ordinaryToolPhase));
}

export function toolRequiresFirstBatch(offer) {
  return offer?.phase?.firstOnly === true;
}

export function toolRequiresOwnBatch(offer) {
  return offer?.effect === 'staged_write' || offer?.phase?.exclusive === true;
}

export function toolAllowedInBatch(offer, phase, index, size) {
  return toolAllowedInPhase(offer, phase) && (!toolRequiresFirstBatch(offer) || index === 0) &&
    (!toolRequiresOwnBatch(offer) || size === 1);
}

export function missingToolPrerequisite(phase, hasPrerequisite) {
  return phase?.prerequisites?.find(name => !hasPrerequisite?.(name));
}
