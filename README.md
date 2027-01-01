# Kiro session and request policies for OMP

This extension adds session round robin and request throttling to OMP 19.9.1's built-in `kiro` provider. OMP handles login, model discovery, streaming, and usage reporting, including bonus and add-on credits.

## Install and use

Run these commands from the repository root for a new installation:

```sh
bun install
mkdir -p ~/.omp/agent/extensions
ln -s "$PWD" ~/.omp/agent/extensions/kiro-native
```

To load the extension for one run instead, use `omp -e "$PWD/index.ts"`.

If you already use `kiro`, keep your existing logins. Otherwise, run `omp login kiro` once per account. Select a built-in model with `omp --model kiro/<model-id>`, replacing `<model-id>` with an available model ID. `kiro-native` is the extension directory name, not a provider alias.

## Session round robin

On session start, switch, or branch, `index.ts` asks OMP for the next eligible Kiro account if the session has no binding. It reserves an account even when another provider is selected because OMP checks credentials before switching models. If you sign in later, the next Kiro input checks again.

With three eligible accounts, new sessions receive A, B, C, then A. Subsequent turns keep the same account. The extension preserves resumed sessions' bindings, inherited branch bindings, and manual pins. OMP persists bindings, but the rotation cursor is local to the running auth store and resets on restart or account pool changes.

## Request limits

- Each account allows up to 4 in-flight requests per process. Additional requests wait for a slot.
- For a transient HTTP 429, the extension retries on the same account, with at most 5 sends including the first. It honors `Retry-After` or uses exponential backoff with jitter.
- A server-reported monthly limit (`MONTHLY_REQUEST_COUNT`) in an HTTP response or event stream goes to OMP as a usage limit. OMP can retry with another eligible OAuth account and bind the session to it. A fixed API key has no account pool to rotate through.

## Development

```sh
bun test
bun run check
```
