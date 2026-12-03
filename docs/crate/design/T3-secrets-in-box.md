# How secrets reach a Box (measured)

Real Upstash Box, dummy secret value, SDK @opencoredev/sandbox-sdk 1.4.0. Two boxes, created and destroyed.

## Plain env: `box.start(cmd, { env: { KEY: value } })`
- The value shows up in the process log (`echo $KEY` printed it back through `logs()`).
- The value is written to disk in the box's process record: /tmp/.sandbox-sdk/procs/<name>/spec.json (mode 644), restart.json (600) and out.log (644). The files stay after the process is stopped.
- Not safe for keys. A snapshot taken after this would contain the key.

## SDK secrets: `createSandbox(provider, { secrets: { KEY: value } })`
- The process gets $KEY, and the SDK redacts the value from run output and logs (`key=[REDACTED]`).
- No process argument contains the value (checked with `ps`, using a pattern that does not match the probe itself).
- The only file holding the value is /tmp/.sandbox-sdk/procs/<name>/redact.sed (mode 600) while the process runs. It is removed when the process is stopped; no file under /tmp, /home or /workspace contained the value after stop.
- Decision: secrets are passed with `secrets` only, never with `start({ env })`. A snapshot must be taken with no process running.

## Still open
- A snapshot taken while a secret process runs would include redact.sed. Snapshot code (T5) must stop all processes first, and the snapshot-scan test (T4) must check for a dummy secret.
- What Upstash itself logs or retains outside the box is not verifiable from the box.
