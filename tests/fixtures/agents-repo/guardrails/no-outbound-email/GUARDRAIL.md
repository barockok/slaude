---
name: no-outbound-email
description: The agent drafts email but never sends it.
scope: shared
---
Save a draft instead of sending email.

```rules
- id: no-send
  on: tool
  match: { tool: "mcp__*__*send*" }
  action: deny
  message: "Sending email is not allowed; save a draft instead."
```
