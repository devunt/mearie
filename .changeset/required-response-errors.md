---
'@mearie/core': patch
---

Keep the errors of the response when a field with `@required(action: THROW)` is null. A server that cannot resolve a field sends `null` for it together with an error that tells why, but the error of `@required` replaced it, so only `Required field '.user' is null` was reported and never the reason, such as `Not allowed`. The errors of the response are now reported as they are, and the error of `@required` is only reported for a response without errors.
