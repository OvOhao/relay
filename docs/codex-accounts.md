# Codex worker accounts

Register a dedicated Codex home and its default model with `relay add-codex <name> <codexHome> --model <id>`. The directory must already exist. Use one directory per account.

Choose **Sign in again** on the account card and complete the browser sign-in. The card shows the result after Relay checks `codex login status`. **Cancel** stops an active attempt. If the browser callback is unavailable, choose **Use device code** and follow the CLI instructions on the card. Device sign-in requires a CLI offering `codex login --device-auth`. To sign a healthy account in again, use the ⋯ menu on its card.

From the repository, run `node src/cli.js codex-login <name>` or append `--device-auth` (add `--force` for an account that is still signed in). Ctrl+C cancels. Each command uses the registered directory as CODEX_HOME. Codex manages credentials. Relay checks status through the CLI. After signing in outside Relay, refresh the panel or start a Codex job. Job picks retry a flagged account at most once per minute.

## Starting a sign-in signs the account out

`codex login` (browser or `--device-auth`) logs the account out before it shows the sign-in page or code: it revokes the current refresh token with OpenAI's server and deletes `$CODEX_HOME/auth.json`. Measured with codex-cli 0.170: within a few seconds of the start, `auth.json` is gone and `codex login status` says "Not logged in". Cancelling, killing the command or closing the window does not bring the old login back. A sign-in that is started and then left unfinished therefore leaves the account signed out.

So Relay guards it:

- An account that is signed in (and not flagged by a server 401) is refused: the CLI exits with a hint to add `--force`, and the panel asks **Already signed in — sign in again?** first. The API answers 409 with `code: "already_signed_in"` unless the body has `force: true`.
- Only the sign-in manager starts `codex login`, and only from the panel route or the `codex-login` command. Rechecks and usage readings run `codex login status` and the app-server only. The backend refuses `codex login` / `logout` from any other caller.
- Every start, finish, cancel and refusal leaves a line in Relay's `events.log` (`codex-login-start`, `codex-login-finish`, `codex-login-cancel`, `codex-login-refused`) with `source`: `panel`, `cli` or `api`.
- During a test run (`RELAY_TEST=1`, or any process under `node --test`), the backend refuses `codex login` / `logout` for a CODEX_HOME outside the OS temp folder.

## Default model and reasoning effort

Open the model dropdown on a card to choose an ID reported by that account’s Codex app-server. **Refresh models** reloads the cached list. The menu also includes the saved ID and **Other…** for a custom ID. From the terminal use `node src/cli.js codex-model <name> <model>`, adding `--other` to save an unlisted ID.

Use **Effort** beside the model to set the account’s reasoning effort. For example, to give the account named `builder` a default model and high reasoning, run

```sh
node src/cli.js codex-model builder <model-id>
node src/cli.js account-effort builder high
```

`relay list` and `relay_status` show `model <model-id> · effort high`. Choose **Default** or run `node src/cli.js account-effort builder default` to clear the setting. With no effort set, Relay leaves it to the worker CLI.

Relay accepts `low`, `medium`, `high`, `xhigh` and `max` for both providers. Codex also accepts `ultra` and `persistent` on supported models. Check that the chosen model supports the level. Claude workers can opt in with the same `account-effort` command.

An explicit `effort` overrides the account setting for that job only. Each follow-up, pipeline step and dialogue turn uses its own override or the selected worker’s default. If Relay switches accounts during a job, it looks up the new account’s default again.

A read-only wake can move to another provider when all workers on its current provider are limited. If the job explicitly requests a Codex-only level, the wake waits for a Codex worker.
