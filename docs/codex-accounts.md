# Codex worker accounts

Register a dedicated Codex home and its default model with `relay add-codex <name> <codexHome> --model <id>`. The directory must already exist. Use one directory per account.

Choose **Sign in again** on the account card and complete the browser sign-in. The card shows the result after Relay checks `codex login status`. **Cancel** stops an active attempt. If the browser callback is unavailable, choose **Use device code** and follow the CLI instructions on the card. Device sign-in requires a CLI offering `codex login --device-auth`.

From the repository, run `node src/cli.js codex-login <name>` or append `--device-auth`. Ctrl+C cancels. Each command uses the registered directory as CODEX_HOME. Codex manages credentials. Relay checks status through the CLI. After signing in outside Relay, refresh the panel or start a Codex job. Job picks retry a flagged account at most once per minute.

Open the model dropdown on a card to choose an ID reported by that account’s Codex app-server. **Refresh models** reloads the cached list. The menu also includes the saved ID and **Other…** for a custom ID. From the terminal use `node src/cli.js codex-model <name> <model>`, adding `--other` to save an unlisted ID. The selected default appears in `relay_status`.
