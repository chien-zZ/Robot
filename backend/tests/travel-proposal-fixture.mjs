export const draftProposal = () => ({
  goal: 'grounded_draft',
  steps: [
    {
      step_id: 'draft', tool: 'create_draft', dependencies: ['evidence'],
      input_refs: ['evidence'], success_criteria: 'grounded_draft',
    },
    {
      step_id: 'classify', tool: 'classify_receipt', dependencies: [],
      input_refs: ['question'], success_criteria: 'single_receipt',
    },
    {
      step_id: 'evidence', tool: 'resolve_policy', dependencies: ['classify'],
      input_refs: ['question', 'classify'], success_criteria: 'grounded_checklist',
    },
  ],
});
