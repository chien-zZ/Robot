---
idea: "Limit frontend deployment work on the ECS host"
goal: "Preserve server builds and responsiveness without paid upgrades"
status: hardened
---
## Locked
- Keep the deployment command. Trade a longer maintenance window for lower resource use during frontend dependency installation and compilation.
## Rejected
- 〔已否决〕Off-host builds add artifact transfer and version coordination. Keep compilation on the server.
## Weak points
- Confirm Linux controller support before downtime. The actual peak memory and source of the disk alarm are unknown.
