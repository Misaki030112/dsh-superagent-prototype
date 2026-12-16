# SETUP

Instructions for an agent that sets up dsh-superagent with its operator. If you are a person, ask your coding agent to read this file and follow it.

## How to run the setup

The setup follows [docs/000-philosophy.md](docs/000-philosophy.md): it takes as little of the operator's attention as possible.

- **Before the first question,** read only this file and `docs/000-philosophy.md`, and run the probe below once. Read nothing else until every answer is collected.
- **Ask one question per message,** about one thing. Wait for the answer before the next one. Skip a question the probe already answers.
- **Keep each message under 300 words,** unless the operator asks for more. Give each question a recommended answer the operator can accept with one word, and one sentence on why it matters.
- **Do not execute while asking.** Collect every answer, then send one message with the full plan, and execute only after the operator confirms it.
- **Never ask for a secret in the chat.** Steps that need the operator's hands, such as creating an account, signing a CLI in or entering an app secret, go into one message with the exact commands to run in their own terminal.
- **Teach the philosophy through the questions,** one sentence at a time, not as a lecture.

## 1. Probe

Run from this checkout, once, and keep the result to yourself:

```sh
node -v; pnpm -v; git --version; tmux -V; python3 --version; gh --version | head -1; dsh --version
command -v lark-cli
grep -l -E 'id: dsh-superagent\b' "${DSH_HOME:-$HOME/.dsh}"/profiles/*/cordis.patch.yml 2>/dev/null
```

- **Prerequisites:** Node.js 22.19+ or 24+, pnpm, git 2.32+, tmux, Python 3.8+, GitHub CLI 2.48+, and DSH within the `engines.dsh` range of `package.json`. A missing one becomes an item of the plan, not a question. DSH also needs a model provider; if the operator has never run DSH with a model, configuring one is an operator step.
- **GitHub.** The probe checks the `gh` version. App mode uses short-lived installation tokens and needs no GitHub user login.
- **Existing profile:** a profile with a `dsh-superagent` entry is an earlier setup: ask whether to continue it, keep its configuration, and read Upgrade in `docs/006-deployment.md`.

## 2. Questions

Ask in this order, one per message, following the flow of work in [docs/001-domain.md](docs/001-domain.md): first where Triggers come from, then who may ask for work there, then what the Executor does with a Ticket. Recommendations are in brackets.

**Sources: where requests come from.**

1. **Sources.** Where should the agent take requests? [Start with the team's chat. GitHub event intake defaults to off in a new deployment. If the team wants to make requests on GitHub or follow reviews automatically, include GitHub events in the plan.]
2. **Repository.** Which github.com repository should the agent work on, as `owner/name`?
3. **GitHub connection.** Which GitHub App connection should serve this repository? [`team-app` for a new installation. A GitHub App lets the owner select a single repository.] Ask for a public HTTPS URL for `/webhooks/github` only if the App will receive events. Existing deployments can retain a dedicated signed-in CLI for one compatibility cycle. Preserve the current event setting during an identity switch. Review [migration](docs/006-deployment.md#switching-from-cli-to-app) before changing a live deployment.
4. With Feishu: **which chats,** by name? The agent looks up their ids after the bot is configured.

**Policy: who may ask for work.**

5. **With GitHub events enabled.** Which GitHub logins may ask the agent for work? [Start with the operator's GitHub login to keep the team's noise low while the operator learns how the agent behaves.]
6. With Feishu: **who may ask in Feishu?** [Everyone in the first chat, kept in sync with its members.]

**Execution: what the agent does with a Ticket.**

7. **Checkout.** Which local clone of the repository should each Ticket check out from? [A new clone under `~/src/<name>`.]
8. **Commit identity.** Who should the agent's commits name as author? [The agent account, so its work is visibly its own.] Another identity, such as the operator's, goes into the Delivery requirements prompt section.

Do not ask about values with a good default; list them in the plan instead:

- profile `superagent`, a copy of DSH's Web profile kept apart from the profile the operator works in, so it restarts without closing their Sessions; port `3082`; state directory `<home>/.dsh/state/superagent` as an absolute path;
- an hourly check from the operator's own profile, which repairs dsh-superagent when it is not running;
- branch prefix `agent/`, HTTPS git remotes without credentials and human merging. Leave the merge CLI unset. Review any existing Delivery requirements and remove references to other accounts before switching to App mode.
- accept mode `observe`, which records proactive work without doing it, and the default rules and prompt sections;
- with Feishu: the bot reads only mentions, and direct messages are on.

## 3. Plan

Send one message, under 300 words: what will be installed, the accounts and CLIs, the settings to save, the operator steps, and the defaults. Ask for one confirmation.

## 4. Execute

1. **Operator steps first.** Follow [Accounts](docs/006-deployment.md#accounts). Have the operator install the App, choose the repository and provision the protected connection file and private key. Include the signed webhook and event subscriptions only when the plan calls for GitHub event intake. Put only the file path in `DSH_GITHUB_APP_SECRETS_FILE` in the service environment. Keep secret values out of chat and the checkout. An existing CLI deployment can continue with its own wrapper. For Feishu, include the bot and CLI setup in the same message. Wait until the operator confirms completion.
2. **Install and start.** Follow the Install, Machine configuration, and Start and stop sections of `docs/006-deployment.md`. Skip the `git clone` of this repository: you are in its checkout. With an existing profile, skip the `dsh superagent --from-default-profile` command, which would replace the profile and delete its `cordis.patch.yml`, and edit that file instead of replacing it.
3. **Settings.** Save them through the Management API of `docs/006-deployment.md`, in this order: the `github` Source, the `feishu` Source if used, the `policy` block with the allowed lists (for Feishu, look up the chat ids with the bot's CLI first), and the `executor` block with a prepare command from the answer to question 7. For the GitHub Source, set `config.repository` and `config.auth` using the chosen connection name. The top-level `enabled` field controls only event intake. Use `false` for a new setup unless the operator wants GitHub events. Preserve saved values on upgrades. Changing only this switch takes effect without a restart and leaves the GitHub App settings untouched. An existing CLI installation keeps its `cli` setting unless the plan includes a migration. Once the GitHub check succeeds, create any requested clone with the service's git environment from [Setup checks](docs/006-deployment.md#setup-checks) and a clean HTTPS URL. Save the commit identity of question 8 and manual merging in Delivery requirements. A save that returns `restarting: true` restarts dsh-superagent: wait until `scripts/dsh-superagent status` no longer exits 1 before the next request, and read the revisions again from `GET settings`.
4. **Failures.** A refused save names the setup problem in its response body. Find it in the Troubleshooting table of `docs/006-deployment.md`, fix it, and continue. Ask the operator only for what you cannot fix yourself.

## 5. Verify and hand over

`scripts/dsh-superagent status` exits 0 with no setup problem. If you run in the operator's own DSH profile, create the hourly check of the Hourly check section of `docs/006-deployment.md` with your schedule tool; otherwise give the operator its prompt to schedule there. Then send one message, under 300 words:

- The panel URL, and that the **Superagent** entry in the sidebar is where to look.
- How to try it. When GitHub events are off, use a configured chat to request work. The Ticket completes on `ready` without waiting for a merge. **Refresh PR status** is read-only. With App events enabled, confirm a signed delivery and have a listed human comment `@<app-slug> <request>` on an Issue. Check the Ticket and the reply as `<app-slug>[bot]`. [Redeliver failed events](docs/006-deployment.md#local-testing-and-recovery) after downtime. With CLI events enabled, mention the agent login and allow a polling interval.
- Three rules for the operator, from the Responsibility section of `docs/000-philosophy.md`: start narrow, tune for less noise, own what the agent says.
- Where to read more: the numbered documents in `docs/`, in order.
