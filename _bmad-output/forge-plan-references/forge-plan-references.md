---
status: hardened
---
- Locked: Allow paraphrased explanatory user inputs in task plans. Drop only well-formed unmatched user explanations before use, so no false quote or continuation evidence survives. Keep exact quotes, schema, duplicates, result dependencies, missing coverage, execution bindings, authorization and existing semantic reviews intact. No keyword inference. Prefer a separate normalization helper before validInputs to minimize conflicts with sibling diagnostics work. Test paraphrase success, no forged provenance and strict execution failure.
- Rejected: keyword inference and raw payload logging would undermine reliability or confidentiality.
