---
idea: "Avoid repeated Polkit challenges"
goal: "Reuse deployment sudo authorization for all frontend scopes"
status: hardened
---
## Locked
- Preserve the server build, existing resource checks, caller identity and npm environment.
- Keep the same deployment command. Use the existing sudo session to create scopes.
## Rejected
- 〔已否决〕Running deployment as root changes ownership. Drop privilege before any project code runs.
## Weak points
- Sudo policy and credential lifetime vary. Fail explicitly if authorization is unavailable.
