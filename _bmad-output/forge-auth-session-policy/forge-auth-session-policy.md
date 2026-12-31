---
idea: "Web session and MCP application lifetimes"
goal: "Make login persistence predictable and revocable"
status: hardened
---
## Locked
- Deliver together from main. One global web value, one value per OAuth application.
- Use 24, 72, 168, 336, 720 hours. Show days in parentheses.
- Persist web sessions, report presence, support audited account-wide web sign-out.
## Weak points
- Provider expiry can force earlier reconnection. Main lacks OAuth renewal.
- Presence and validity have different clocks.
