# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **A GitHub App for new deployments.** Install it on one repository. The agent uses short-lived installation tokens to push branches, open pull requests and reply as `<app-slug>[bot]`. **Receive GitHub events** defaults to off for a new setup. Existing deployments keep their saved choice and can keep their user CLI for one compatibility cycle.
- **Optional:** a Feishu bot for chat requests.

Plugin configuration holds the state directory and machine limits. The host stores App credentials. In the panel, use Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Use a dedicated service account with no personal credentials. A worker can execute programs by path and read files accessible to that account, including host secrets when the same user owns them. File permissions protect against other users. Stronger isolation requires separate OS users or containers for the credential service and workers.

Workers call `gh` and git directly. A worker can exercise every permission its token grants. Prompts alone cannot restrict a push to a Ticket branch, block Issue edits or enforce manual merging. Use GitHub repository rules to protect branches and require reviews. Leave merging to people.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Put the real binary on the service's `PATH`. App mode needs outbound access to github.com and api.github.com and works without `gh auth login`. A public HTTPS route is required only for receiving GitHub App events.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### GitHub App

1. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app). For a new App used only for repository access, leave its webhook inactive. No public endpoint is required.
2. Grant **Contents** and **Pull requests** read and write access. Grant **Metadata**, **Issues**, **Checks** and **Commit statuses** read access. Leave other permissions unset. For replies on ordinary Issues, see [Issue comments](#issue-comments) below.
3. To receive events, follow [Public webhook route](#public-webhook-route). You can add event intake later.
4. Install the App on **Only select repositories** and choose the target repository. Record the numeric App ID from the App settings, the installation ID from its installation page and the repository's numeric `id` from GitHub's repository API. Generate an App private key and provision it on the service host.
5. Create a JSON file outside the checkout and Ticket directories. Use the connection name from the panel as the top-level key. Start with a letter or digit and use up to 100 letters, digits, dots, underscores or hyphens. Replace all example values.

```json
{
  "team-app": {
    "appId": 123,
    "installationId": 456,
    "repositoryId": 789,
    "privateKeyFile": "/home/agent/.config/superagent/app.pem"
  }
}
```

Store the JSON and RSA private key as regular files owned by the service user with mode `0600` in a directory with mode `0700`. Set the absolute path to the JSON file in the environment that starts DSH.

- For a systemd service, set `Environment=DSH_GITHUB_APP_SECRETS_FILE=/home/agent/.config/superagent/connections.json` under `[Service]` and reload the unit before starting DSH.
- For a shell launch, run `export DSH_GITHUB_APP_SECRETS_FILE=/home/agent/.config/superagent/connections.json` first. An existing tmux server may have an older environment. Check that the DSH session inherits the variable.

Keep private keys, webhook secrets and tokens out of Source settings, prompts, git URLs, command arguments and logs. Redact authorization and signature headers, webhook payloads, login URLs and private repository data before sharing diagnostics. Rotate a key by provisioning its replacement, restarting the service, verifying access and then retiring the old key in GitHub. Coordinate secret rotation on both sides and redeliver any missed events.

#### Issue comments

GitHub uses the [same endpoint](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) for PR conversations and ordinary Issue comments. In a public test repository, **Pull requests** write plus **Issues** read allowed PR comments but returned HTTP 403 for an ordinary Issue. Test both targets before rollout, including in a private test repository for private deployments.

If ordinary Issue replies need **Issues** write, obtain separate approval. This permission also allows editing and closing Issues. Check the App's installation scope, update its repository permissions and accept the change in the installation settings. Verify the effective grant in the panel. The host checks whether the target is a PR and requests a separate repository-scoped Issues write token only for an ordinary Issue reply. The worker credential service keeps Issues read-only. The Outbox retries pending replies and checks for the existing message marker before posting.

#### Public webhook route

Skip this section when **Receive GitHub events** is off. Turning the switch on or off changes local intake only. It leaves the App's remote webhook, subscriptions, installation and permissions unchanged.

1. In GitHub's App settings, enable the webhook with JSON content, TLS verification and a long random secret. Use your own host in `https://hooks.example.org/webhooks/github`. Subscribe to Issues, Issue comment, Pull request, Pull request review, Pull request review comment, Check run, Check suite and Status. GitHub sends `installation` and `installation_repositories` changes automatically.
2. Add `webhookUrl` and `webhookSecret` to the named connection in the protected JSON file. Use the exact HTTPS URL, without a trailing slash, credentials, query or fragment. Keep the shared secret in your secret manager.
3. Configure the public route, then turn on **Receive GitHub events** in **Settings → Sources → GitHub**. Verify a signed delivery under **Recent deliveries**. If verification fails, check the connection and proxy before retrying.

Forward only `POST /webhooks/github` to the web server that hosts the GitHub Source. Keep the management API, panel and WebSocket private. If WeCom is enabled, keep `/webhooks/wecom` on its own route with its own signature checks. An isolated WeCom listener only serves plugins bound to that listener.

Here is an exact location for a dedicated HTTPS virtual host with the default local DSH listener. Keep any other public paths denied unless separately configured.

```nginx
location = /webhooks/github {
    limit_except POST { deny all; }
    client_max_body_size 25m;
    proxy_pass http://127.0.0.1:3082;
    proxy_pass_request_headers on;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_cache off;
}
```

Preserve the original body bytes, `Content-Type`, `X-Hub-Signature-256`, `X-GitHub-Delivery` and `X-GitHub-Event` through every proxy. Allow payloads up to 25 MiB. Avoid redirects, re-encoding and interactive login on this route. A signed repository event passes the installation and repository checks and is recorded before the service returns a 2xx response. GitHub expects a response within ten seconds. The background handler reads GitHub as needed.

#### Local testing and recovery

Run `pnpm exec vitest run tests/github-app.spec.ts tests/github-webhook.spec.ts tests/github-inbox.spec.ts` with fixtures for offline tests. To receive live deliveries on a development machine, use a public HTTPS forwarder restricted to the webhook path.

**With GitHub events enabled, App mode uses webhooks exclusively.** The service never scans GitHub for missing events at startup or on a schedule. It resumes deliveries already stored in its inbox and retries failed processing with backoff. Processing a delivery can require API reads for missing details, current pull request state or CI results.

After downtime, open **Recent deliveries** in the GitHub App settings and [redeliver failed events](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks). Check for a successful response and verify the result in the panel. Delivery and Trigger IDs prevent duplicates. If GitHub has no delivery for a request, check the App's event subscriptions and ask the author to post a fresh mention.

### GitHub CLI for existing deployments

1. Keep the existing dedicated GitHub user account with write access to the repository. When **Receive GitHub events** is on, this mode polls user notifications. Installation tokens cannot call that API.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before event intake or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Under **Repository and identity**, set the repository (`owner/name`), select App and enter a connection name such as `team-app`. Verify the Bot, installation account, repository and effective permissions after the restart. In CLI mode, enter the dedicated agent CLI path. For chat-driven work, leave **Receive GitHub events** off. For GitHub requests and review tracking, turn it on after configuring the App webhook or the legacy CLI. Only CLI mode offers a polling interval and failure threshold. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the GitHub disclosure line, review bots and commit author. In App mode leave the merge CLI unset and remove any custom auto-merge instructions.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `GET tickets/<id>/pulls` | A read-only snapshot of linked PRs with `checkedAt` and a `pulls` list of numbers and states (`open`, `closed`, `merged` or `unavailable`). This request changes neither GitHub nor Ticket state |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | GitHub webhook processing in App mode or polling in CLI mode, Feishu live events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github` has a single event switch, `enabled`. A fresh deployment starts with event intake off. The `config` object names the `repository` and `auth: {mode: "app", connection: "team-app"}` or the existing `cli` path. When intake is on, `observeIssues`, `observePulls`, `observeComments` and `observeCi` widen reception to new Issues, pull requests, comments and default-branch CI. All four default to off.
- `source:feishu` uses `{"enabled": true, "config": {…}}`. Its config has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository, App connection or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -fsS -H 'x-orchestrator-request: 1' "$api/settings" | jq '.sources[] | select(.id == "github") | .revision')
jq -n --argjson revision "$rev" '{
  revision: $revision,
  value: {enabled: false, config: {repository: "acme/web", auth: {mode: "app", connection: "team-app"}}}
}' | curl -sS -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' \
  "$api/settings/source:github" --data-binary @-
```

This first-install example binds the repository and identity with event intake off. When updating an existing Source, preserve the whole block, including its observation and polling settings. Saving the block replaces its entire value.

Changing only `enabled` on a configured deployment takes effect without a restart. The panel keeps hidden settings when intake is off. Enabling App events requires successful webhook configuration checks. The switch does not change any GitHub settings.

**Review open Tickets before disabling intake.** With events off, a `ready` Report completes delivery without waiting for a merge. Tickets already waiting for review on a current `ready` Report also complete on the next unpaused processing pass, unless there is newer work or another reason to wait. This leaves the PR open and preserves its binding. See [How a Ticket ends](003-execution.md#how-a-ticket-ends).

## Setup checks

App setup verifies the installation, numeric repository ID and Bot identity for the named connection. With event intake off, setup needs no webhook. When intake is on, the host checks the webhook URL, JSON format, TLS verification and event subscriptions against GitHub. Send a ping or redeliver an event to confirm the signed route after enabling it or changing the URL or secret. Pending work and duplicate detection survive rotation.

The host requests installation tokens for this repository only. It caches tokens in memory by purpose and renews them before expiry. A host API call retries once after a 401. If a comment may already have been accepted, the Outbox checks its marker before posting again. Suspension, removal of repository access or uninstallation stops App access. Resolve the grant in GitHub and recheck the connection before resuming work. The service never falls back to a user login.

CLI mode verifies the signed-in account and its push access through the worker subprocess service. A Feishu setup failure disables only the Feishu Source.

Setup puts `<stateDir>/worker-bin` first on `PATH`. The `gh` shim supplies App credentials to the command in App mode or runs the dedicated CLI in CLI mode. The `lark-cli` shim runs the bot's CLI. Blocked commands fail.

The isolated `<stateDir>/worker-gitconfig` selects the GitHub credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Git commits require an explicit identity. Keep remotes clean, for example `https://github.com/acme/web.git`. The App helper supplies short-lived credentials to git through a local Unix socket. The socket lives for the service's lifetime. The worker's `gh` wrapper can retry a simple read once after a 401. Check the remote result before repeating any failed worker write. The worker environment clears inherited `GH_TOKEN` and `GITHUB_TOKEN` values and disables git prompts.

With the service running and setup complete, a service user who needs a first local clone can use the same git configuration. Supply the actual state directory and repository.

```sh
state="$HOME/.dsh/state/superagent"
GIT_CONFIG_GLOBAL="$state/worker-gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
  PATH="$state/worker-bin:$PATH" git clone https://github.com/acme/web.git "$HOME/src/web"
```

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

With GitHub events off, request a change through an enabled chat Source. Confirm that the agent pushes its branch, opens a PR in the authorized test repository and reports the result to the chat. A `ready` Ticket completes without waiting for a merge. Choose **Refresh PR status** on the Ticket to check the current state. This read does not reopen or finish the Ticket.

With App events on, check a signed GitHub delivery under **Recent deliveries**. A listed human can post `@<app-slug> <request>` in a new Issue or pull request comment. Check Overview for one Ticket and the original discussion for a reply as `<app-slug>[bot]`. Confirm the branch and pull request belong to the correct repository. Redeliver the same event and verify the Ticket, pull request and reply remain unique. Continue review on that pull request and merge manually. With CLI events on, mention the account login and allow a polling interval.

## Switching from CLI to App

An upgrade keeps the current identity until the administrator changes the Source. Keep the same state directory throughout the switch. The first App setup checks the previous CLI repository name when available and records the verified numeric repository ID. Later account changes, restarts and CLI rollbacks must resolve to that ID, even if the repository name is reused. Use a fresh state directory for a different repository.

1. Record the current Source value, revision, open pull requests and Tickets awaiting review. Drain running work and outgoing replies, then use **Pause processing**. Leave the event switch at its current value throughout the cutover. Enabled Sources still record Triggers while paused. Back up the database using a consistent SQLite backup.
2. Prepare the App connection and grant. If GitHub events are enabled, prepare the signed HTTPS webhook and note the cutover time for recovery. Remove personal credentials from the service environment and any merge CLI from the team prompts. Restart DSH if its launch environment changed.
3. Through **Settings → Sources** or the management API, save the App connection with the same repository, event switch and observation settings. Verify the Bot, installation, grants and `health.runtime.state`. If receiving GitHub events, check GitHub health and a signed delivery, manually redeliver failed webhooks from the transition and check for mentions that predate installation. Resume processing when healthy and verify the first authorized request.
4. Keep the same `github:<number>` Threads, Tickets, branches and pull request bindings. Previously opened pull requests keep their original authors. Retire the dedicated user's repository access once the transition is verified.

**Rollback is an explicit administrator action.** Pause processing. Review pending deliveries and replies. During the compatibility cycle, restore the dedicated CLI and its approved access if needed. Save the previous identity against the latest revision, preserving the event switch. Verify the identity and check for missed requests before resuming. If the administrator revoked access intentionally, respect the revocation. A binary downgrade has separate database requirements under Upgrade.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.
5. In App mode, [check for failed deliveries](#local-testing-and-recovery) during the restart and redeliver them from GitHub.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `Choose a GitHub App connection or a legacy CLI …` | Set the repository and choose one authentication method. Omit `cli` in App mode and omit `auth` in CLI mode |
| `Cannot load GitHub App connection …` | Check the service's `DSH_GITHUB_APP_SECRETS_FILE`, name, absolute key path, ownership and file modes |
| `Cannot verify GitHub App connection …` | Check the App id and private key, clock, installation status, repository id, requested grants and any pending permission approval |
| A webhook fails with 401 or 403 | Verify the signature secret and unchanged request bytes, then compare the installation and repository ids and check gateway access rules |
| Webhooks time out or return 404 or 413 | Verify the exact public route and upstream, body size limits and service health. Redeliver missed requests after fixing the cause |
| GitHub shows a successful delivery but the Source reports pending retries | Check API availability, rate limits and installation grants. The service retries stored events automatically. Check Source health again after resolving the failure |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | In App mode install the real `gh` on the service's `PATH`. In CLI mode set the wrapper's absolute path |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. Use a fresh comment. In App mode, check the slug and GitHub's delivery history |
