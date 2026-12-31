# Connect an AI agent to Soldeck

This page helps you connect an AI agent on your computer to Soldeck (experimental), review the proposals it leaves, and disconnect it when you want.

> **In short**
> - An AI agent on this computer connects to Soldeck with its own key, for one Google Cloud project, using MCP (Model Context Protocol, the common way AI agent tools connect to other programs).
> - The agent can read a reduced view of that project and leave proposals: a new Cloud Run service, new settings or a new image for an existing one, deleting a service, or turning on a Google Cloud API. A proposal changes nothing and blocks nothing.
> - Review each proposal card (on the environment page, or on the project's **APIs** page for an API), then click **Use this proposal** to open the usual form or dialog and confirm it yourself, or click **Dismiss**.
> - This is not a barrier against an agent that can run commands on your computer: such an agent can still run `gcloud` or read Soldeck's own access key.
> - Tested with Claude Code, Codex CLI and Antigravity CLI. Soldeck sets these up for you: you choose the tool and never copy the key.
> - Revoke a key in **Soldeck settings → AI agents** at any time; resetting Soldeck's access key removes all agent keys.

## What this is (experimental)

Soldeck has a first, experimental way for an AI agent on your computer to work through Soldeck instead of changing Google Cloud on its own. Because it is experimental, its tools and limits may change in later releases.

This guide is for connecting an AI agent to your running Soldeck. For the rules followed by AI coding agents working on Soldeck's own repository, see [AGENTS.md](../AGENTS.md).

**What an agent can do**

- Read the applications, environments and main settings of managed resources in the one project its key is for.
- Read plain environment variable values or recent service logs, only if you ticked those options for its key.
- Leave a proposal to create a new Cloud Run service or change settings on an existing one, in a Standard environment.
- Leave a proposal to deploy another container image to an existing service, or to delete a service, in a Standard environment.
- Leave a proposal to turn on one Google Cloud API in the project.
- Withdraw a waiting proposal it left, and check what became of one (and once used, the status of your change).

**What an agent cannot do**

- Start, approve or block any change, deploy, delete or teardown, or turn an API on. Every proposal waits for you.
- Propose a new image or a deletion for a service you adopted into Soldeck.
- Turn an API off, or see which APIs are on.
- Leave proposals in a Protected environment (it can only read one).
- Make a service open to anyone without signing in (only you can choose **Public** in the form).
- Change who may call a service, attach databases or buckets, or work with databases, buckets, jobs, secrets, topics, alerts, IAM roles, rollbacks, teardowns, adoption, blueprints, other projects or remote access.

## Before you start

- Start Soldeck (`pnpm start`), sign in with Google in your browser, and add at least one project (**Connect an agent** stays disabled until you have a project).
- **Tested tools:** Claude Code, Codex CLI and Antigravity CLI (the successor to Gemini CLI). Other tools that speak MCP over HTTP (`POST` with JSON answers, no event stream and no session state) and can send an `Authorization: Bearer <key>` HTTP header (extra metadata sent with each request) should work, but are untested. Soldeck speaks MCP versions `2026-07-28`, `2025-11-25`, `2025-06-18` and `2025-03-26`.

## Connect an agent

1. Open **Soldeck settings** in the sidebar and choose **AI agents** in the row of links at the top.
2. Click **Connect an agent**.
3. Check **Agent name** (1 to 40 plain characters, shown on proposals and in **Activity**). It starts as the name of the chosen tool (or `AI agent` for **Another tool**) and follows your tool choice until you type your own.
4. Choose one **Project**. The key sees only that project.
5. Choose the **Agent tool**: **Claude Code**, **Codex CLI** or **Antigravity CLI**. A tool Soldeck cannot find on this computer (its command is not on your `PATH`) shows **not found on this computer** and cannot be chosen. Choose **Another tool (I will set it up myself)** for any other tool, or to set one up by hand.
6. Under **Optional read access**, choose whether to tick either box (both start off):
   - **May read variable values**: exposes plain environment variable values on services and jobs to the agent, and therefore to its AI provider. Secret values are never shared.
   - **May read logs**: lets the agent read up to 200 recent log lines of a service (up to 24 hours back). Log lines go to the agent's AI provider and can hold text written by people or programs that called your service.
7. Click **Create key**.

With a tool chosen, Soldeck creates the key and adds a connection named `soldeck` to that tool's own settings for your user on this computer. **Agent connected** then says so: start a new session of the tool, and Soldeck's tools appear as `soldeck`. The key never reaches your browser, clipboard or terminal history. The key list shows **Set up in** with the tool's name, and **Activity** records which tool was set up.

- **One Soldeck connection per tool.** Connecting again in the same tool replaces the `soldeck` connection there (for example after a revoke, or for another project). To give one tool two projects, set the second up by hand under another name.
- **Where it is saved.** Claude Code: your user settings (`~/.claude.json`, user scope, available in every folder; never a project's `.mcp.json`). Codex CLI: `~/.codex/config.toml` (or `CODEX_HOME/config.toml`), where Soldeck adds one `[mcp_servers.soldeck]` table at the end and leaves the rest of the file as it was. Antigravity CLI: `~/.gemini/config/mcp_config.json`.
- **If it fails.** Soldeck revokes the new key again, so nothing is left half done, and says what failed. You can then choose **Another tool** and set the tool up by hand with the commands below.

### Set up a tool by hand (Another tool)

With **Another tool**, **Agent key created** shows the key once (it starts with `soldeck_agent_`) and one setup command at a time: click **Claude Code**, **Codex CLI** or **Antigravity CLI** above it to show that tool's command. Copy what you need right away: Soldeck cannot show the key again, because it stores only a SHA-256 hash (a one-way fingerprint) of the key. Click **Done** when finished.

Replace `<address>` with the address Soldeck is open at in your browser (for example `http://127.0.0.1:3000`), and `<key>` with the key Soldeck showed. **Agent key created** fills both in for you, with a **Copy command** button.

**Claude Code**

```sh
claude mcp add --transport http --scope user soldeck <address>/api/agent/mcp --header "Authorization: Bearer <key>"
```

**Codex CLI**

```sh
codex mcp add soldeck --url <address>/api/agent/mcp --bearer-token-env-var AGENT_KEY_FOR_SOLDECK
```

Codex does not take the key in the command. It reads it from an environment variable (a named setting on your computer) called `AGENT_KEY_FOR_SOLDECK`. Set it before starting Codex:

- On Windows, run `setx AGENT_KEY_FOR_SOLDECK "<key>"` and open a new terminal.
- On macOS or Linux, add `export AGENT_KEY_FOR_SOLDECK="<key>"` to your shell profile (such as `~/.zshrc` or `~/.bashrc`) and open a new terminal.

**Antigravity CLI (replaces Gemini CLI)**

```sh
agy mcp add --header "Authorization: Bearer <key>" soldeck <address>/api/agent/mcp
```

### Keep the key out of git, and know where it is saved

- Whether Soldeck sets the tool up or you do, the connection belongs in your own user settings on this computer. Never put an agent key in a project's `.mcp.json` file, because that file is committed to git.
- The agent tool keeps the key in its own settings file, and may keep it in backups of that file. When you set a tool up by hand, running a command with `<key>` also saves it in your terminal's command history, and for Codex CLI `AGENT_KEY_FOR_SOLDECK` is stored in your shell profile or Windows user environment settings.
- Revoking the key in **Soldeck settings → AI agents** makes every saved copy useless right away.

## Review a proposal on the environment page

A proposal is an inert note stored in Soldeck: "create service X with these settings", "change these settings on service X", "deploy this image to service X", "delete service X" or "turn on API Y". Leaving one changes nothing in Google Cloud, writes no resource settings, creates no change, turns on no API and takes no lock, so it never blocks your deploys or edits.

Waiting proposals for services appear in cards above the tabs on the environment page, refreshed every 15 seconds while the tab is open. A proposal to turn on an API belongs to the whole project, so its card is on the project's **APIs** page: see [Review a proposal to turn on an API](#review-a-proposal-to-turn-on-an-api).

### How to read a proposal card

- **Header**: `AI agent <name> proposes: service <service>` (for a deletion, `deleting service <service>`), then `New service`, `Change to an existing service`, `New code for an existing service` or `Delete an existing service`, and when it was left.
- **Settings table**: for a new service, columns **Setting** and **Proposed value**, with every setting. For a change to an existing service, columns **Setting**, **Current value** and **Proposed value**, with only the settings that change (and any marked risky); **Show all settings** adds the unchanged ones and marks the changed rows **Changed**. Removed variables show **Variable removed**. Plain variable values show in full on your screen, and a new service with an image shows the full image address. Long values wrap between words.
- **Marked risky rows**: rows that need a careful look show a warning and a plain sentence:
  - **Image** (a new service, or a new image for an existing one, which shows the image that runs now beside the proposed one): "New code: approving runs this image with this service's access. It comes from this project's registry, and Soldeck has not checked what is in it."
  - Higher **CPU**, **Memory**, **Minimum instances** or **Maximum instances** on an existing service: "Can cost more."
  - **Minimum instances** above 0 on a new service: "Instances that always run cost money even without traffic."
  - **Who can reach it** set to reachable from the internet: "Reachable from the internet."
  - A removed variable: "Removes this variable: check the service does not need it."
  - **Service** on a proposal to delete: "Deletes the service: this cannot be undone."
  - A changed or added variable whose name or value looks like an address, destination or credential (for example a URL, host name, IP address, file path or a name with `URL`, `HOST`, `KEY`, `TOKEN`, `SECRET` or `WEBHOOK`): "A variable value the service will use: check where it points."
- **Agent note**: shown last as plain text under **The agent's own words (not checked by Soldeck)**.

### Use or dismiss a proposal

- **Use this proposal**: Soldeck checks again right at the click that the service and environment have not changed.
  - For an existing service, or a new service without an image, it opens the usual service form filled in. Its top says **Filled in from a proposal by AI agent `<name>`** and keeps the agent's note in view, under **The agent's own words (not checked by Soldeck)**. Review or edit anything you want, then save and approve it as your own change through Soldeck's normal preview and approval flow.
  - For a new service with an image, it opens the container image deploy form in a side panel (**Review proposed service `<name>`**) filled in, with the agent's note and a warning banner **Proposed by AI agent `<name>`** showing the full image address. Nothing happens until you click **Deploy**, and in an environment that reviews changes you still preview and approve the setup in the workspace.
  - For a new image on an existing service, it opens the same deploy form in a side panel (**Review proposed image for service `<name>`**) with the proposed image filled in and the service's other settings as they are. Nothing happens until you click **Deploy**.
  - For a deletion, it opens the usual delete confirmation for that service, with **Proposed by AI agent `<name>`** and the agent's note under the title. Nothing is deleted until you confirm there, exactly as when you delete the service yourself. An agent must always say why in its note.
  - The proposal is marked used only after your save, deploy or delete succeeds. **Activity** records the proposal (with the status **Proposed**, as it waits for you) and your action under your own Google account. (When a project is disconnected, **Use this proposal** is disabled until you reconnect it.)
- **Dismiss**: removes the waiting proposal without changing anything, and records the dismissal in **Activity**.

### When a card says Out of date

A card shows **Out of date** and **Something changed since the agent looked**, and hides **Use this proposal**, when:

- the environment became Protected after the proposal was left;
- for a new service, that name is now in use or still listed by another resource in the environment;
- for an existing service, the service was deleted or recreated, its stored settings changed, or an earlier change to it did not finish;
- for a new image or a deletion, the service was deleted (or deleted and made again) after the proposal was left;
- the agent withdrew or replaced the proposal right before you clicked **Use this proposal**.

Click **Dismiss**, and ask the agent to look again if you still want a change.

## Review a proposal to turn on an API

An API is turned on for the whole project, not for one environment, so these proposals are on the project page: open the project and choose **APIs**. While one waits, the project's other pages and its environment pages show a short notice with a **Review proposal** link that takes you there.

- **The card** reads `AI agent <name> proposes: turning on API <name>` and **For the whole project**, with one marked row: "Turning on an API lets the whole project use it and can start costs. Soldeck has not checked what this API does." The agent's note is shown last, as on every card.
- **Use this proposal** opens the usual **Enable Google Cloud API** dialog for that API, with **Proposed by AI agent `<name>`** and the note under the title. Nothing is turned on until you confirm there. The button is disabled, with the usual sentence, when your Google account may not turn APIs on in this project.
- The proposal is marked used once Google accepted your request. If Google did not confirm in time, the card stays so you can check the list and try again.
- **Already on.** A card for an API that is on already says **This API is already on** and can only be dismissed. Soldeck does not ask Google about an API when the agent leaves the proposal; the card reads the list the **APIs** page loads anyway.
- **Protected environments** do not stop these proposals: they are not about an environment, and turning an API on stays your own click.

## Revoke a key or reset the access key

1. Open **Soldeck settings → AI agents**.
2. Click **Revoke** next to the key, then **Revoke key**.

The key stops working on the next request, and any waiting proposals from it are dismissed right away. Both are recorded in **Activity**.

For a key Soldeck set up in a tool, Soldeck also removes the `soldeck` connection from that tool. If it cannot, the revoke still happens and Soldeck says so: the tool may then still list a `soldeck` connection that no longer works, which you can remove in the tool (for example `claude mcp remove --scope user soldeck`, `codex mcp remove soldeck` or `agy mcp remove soldeck`). Resetting the access key does not touch the tools; their connections simply stop working.

Agent keys are stored as SHA-256 hashes in `agents.json` in your private settings folder next to the access key, not in Soldeck's database, so restoring an older database backup cannot bring a revoked key back.

That folder is shared by every Soldeck you run on this computer, but the keys are not: each key belongs to the install that made it, named by its web port (as in its address, for example `127.0.0.1:3000`). An install lists, accepts and revokes only its own keys. A key made before this existed is taken over by the install whose database holds the key's project, the first time that install reads its keys, with nothing for you to do. If you move an install to another port, connect its agents again (their address names the old port anyway).

Resetting Soldeck's access key (`pnpm access-link --reset`) deletes `agents.json` and removes all agent keys right away. Waiting proposals from those keys disappear from environment pages immediately; create new agent keys afterwards if needed.

## What this does not protect against

- **An agent that can run commands on your computer.** Tools with shell access run as your operating-system user, so they can run `gcloud`, read your Google sign-in or read Soldeck's own access key. For such an agent, Soldeck is the reviewable path you tell it to use, not a barrier. (It still restricts an MCP client without terminal access, or an agent that stays inside its MCP tools.)
- **Pushing to an auto-deployed GitHub branch.** An agent that can push to a branch Soldeck deploys automatically can trigger a deploy without a proposal card.
- **Your AI provider.** Everything the agent reads through Soldeck (names, settings, and if ticked, plain variable values and log lines) goes to the AI provider behind it.
- **Text from outside (prompt injection).** Log lines, resource names and Google messages can contain text written by others trying to give the agent hidden instructions. Soldeck labels those fields as data rather than instructions and keeps logs off by default; through MCP alone, an agent can at worst leave up to 5 inert proposals (which may now ask for new code, a deletion or an API), which still depends on you reading them.
- **Approving without reading.** If you click **Use this proposal** and approve, deploy or delete without checking the table, the marked rows and the image address, the review step cannot stop a mistake. A proposed image runs with the service's access, and a deleted service cannot be brought back.

## Reference

### Tools the agent can call

Every agent key sees nine MCP tools at `POST <address>/api/agent/mcp`:

| Tool | What it does |
|---|---|
| `list_environments` | Lists the key's project, applications and environments (id, name, Standard or Protected, status, resource count). |
| `get_environment` | Lists managed services, jobs, databases, buckets, secrets and alerts in one environment with their main settings (Pub/Sub topics are not included). Secrets appear by name only; alerts show what they watch without their email addresses; variable values appear only if **May read variable values** was ticked. |
| `get_service_logs` | Reads 1 to 200 recent log lines of one Cloud Run service (1 to 24 hours back; `all`, `warnings` or `errors`). Works only if **May read logs** was ticked. |
| `propose_service` | Leaves a proposal for a new Cloud Run service or new settings for an existing one. Changes nothing and reserves nothing. |
| `propose_image` | Leaves a proposal to deploy another container image to an existing service. Deploys nothing. |
| `propose_service_deletion` | Leaves a proposal to delete an existing service, with a note saying why. Deletes nothing. |
| `propose_api` | Leaves a proposal to turn on one Google Cloud API in the key's project. Turns nothing on and does not ask Google whether the API is on. |
| `withdraw_proposal` | Takes back a waiting proposal of any kind this key left. |
| `get_proposal` | Shows what became of a proposal this key left (`waiting`, `withdrawn`, `replaced`, `dismissed` or `used`) and, once used, the status of your change, deployment or API request. Never returns why something failed. |

### What an agent can never read

- Secret values (secrets appear by name only), database passwords, Soldeck's access key, other agent keys or approval tokens.
- Your Google account's email address (replaced with `you` everywhere in tool answers, log lines included) and the email addresses alerts send to.
- Other Google Cloud projects (ids from other projects answer the same as missing ones).
- OpenTofu change previews (plan text), failed change error text, Activity entries, container images or job commands and arguments.
- Plain variable values or service logs, unless you ticked those options for that key.

### Limits and allowed proposal fields

- **Per key:** at most 5 waiting proposals at once, and at most 20 proposals created per rolling hour (all statuses), counted over every kind of proposal. A newer proposal for the same service replaces the older waiting one, whatever either proposes (settings, an image or a deletion), so one service never has two cards from one agent. A newer proposal for the same API replaces the older one. Replacing counts toward the hourly limit.
- **A new image has its own tool:** `propose_service` still refuses an `image` for an existing service. `propose_image` takes it, and you start the deploy yourself.
- **A new image or a deletion:** only for a service Soldeck set up itself that exists in Google Cloud. A service you adopted is refused, as Soldeck itself does not deploy to or delete an adopted service. A deletion without a note is refused ("Say in note why this service should be deleted. The person reads it before deciding.").
- **Protected environments:** readable, but take no proposals for their services.
- **Other refusals:** a disconnected or deleted project; an existing service not set up in Google Cloud yet or with an unfinished change; a new service name still listed by another resource; or an edit that changes nothing.

`propose_image` takes only `environmentId`, `serviceName`, `image` and `note`; `propose_service_deletion` takes `environmentId`, `serviceName` and `note` (required); `propose_api` takes `apiName` (a Google Cloud API name such as `sqladmin.googleapis.com`) and `note`.

A `propose_service` proposal may hold only these fields (any other field is refused):

| Field | Allowed values |
|---|---|
| `serviceName` | 1 to 48 lowercase letters, numbers or hyphens, starting with a letter and ending with a letter or number. |
| `cpu`, `memory` | `cpu`: `1`, `2`, `4` or `8`. `memory`: `512Mi`, `1Gi`, `2Gi`, `4Gi`, `8Gi`, `16Gi` or `32Gi` (`1` allows `512Mi` to `2Gi`, `2` allows `512Mi` to `8Gi`, `4` allows `2Gi` to `16Gi`, `8` allows `4Gi` to `32Gi`). |
| `minInstances`, `maxInstances` | `minInstances`: `0` to `2`. `maxInstances`: `1` to `10`. (You can still choose higher values in the form.) |
| `port` | Whole number from `1` to `65535`. |
| `ingress` | Who can reach the service: `public` (from the internet, callers need Google Cloud permission; **Authenticated** in the form) or `private` (**Internal**, inside the project's network only). Cannot set **Public** (open without sign-in). |
| `variables`, `removeVariables` | Up to 50 plain variables per call, each value up to 4,096 characters of plain text (no control, invisible or text-direction characters). `removeVariables` is for existing services only. |
| `image` | New service only (`propose_image` takes the same kind of address for an existing service), from this project's own Artifact Registry (Google Cloud's storage for container images): `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE` with a tag or digest. Pull-through repositories (`soldeck-ghcr`, `soldeck-quay`), other projects and public registries are refused. Checked by text only, without contacting Google. |
| `note` | Optional plain text, up to 500 characters and 5 lines. |

## If it does not connect

Every refusal below comes from Soldeck's agent address (`/api/agent/mcp`) or its tools:

| Status / code | Message | Cause and fix |
|---|---|---|
| `401` `agent_key_required` | "This address needs an agent key: Authorization: Bearer `<key>`." | No `Authorization` header was sent. Connect the agent again in **Soldeck settings → AI agents**, or re-run the setup command. For Codex CLI set up by hand, check `AGENT_KEY_FOR_SOLDECK` is set in that terminal. |
| `401` `agent_key_invalid` | "This agent key is not valid. It may have been revoked, or the access key was reset." | Key is mistyped, revoked or removed by an access-key reset (or `agents.json` cannot be read, for example open permissions on macOS/Linux). Create a new key in **Soldeck settings → AI agents**. |
| `403` `agent_door_browser` | "The agent address takes an agent key and nothing else: no cookie, no Origin, no Sec-Fetch headers, no Soldeck signature." | Request carried a `Cookie`, `Origin`, `Sec-Fetch-*` or Soldeck signature header. Do not open `/api/agent/mcp` in a browser, and make sure the MCP client sends no cookie or `Origin`. |
| `403` `agent_key_not_here` | "This address does not take an Authorization header. An agent key opens the agent address only." | Request went to another address, or `/api/agent/mcp` with a trailing slash, query string or wrong case. Soldeck matches `/api/agent/mcp` literally. |
| `405` `agent_door_method` | "The agent address accepts POST only." | Client sent `GET`, `DELETE` or another method. Soldeck has no event stream or session; some MCP clients probe with `GET` and ignore `405` when `POST` works. |
| `403` (host) or connection refused | "Open Soldeck at http://127.0.0.1 or http://localhost on this computer." | Soldeck listens on `127.0.0.1` only and accepts `127.0.0.1`, `localhost` or `[::1]` as `Host`. Check `pnpm start` is running and `<address>` has the right port. |
| `400` (`-32022`) | "Unsupported protocol version" | Client sent an unsupported `MCP-Protocol-Version` header. Supported: `2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`. |
| Tool error | "Soldeck is not signed in to Google, or the Google account changed. Ask the person to open Soldeck and sign in." | Nobody is signed in in Soldeck, or `gcloud` switched accounts. Open Soldeck in your browser and sign in or confirm the account. |
| Tool error | "The project this key is for is not available to the Google account Soldeck is signed in as." | The signed-in Google account cannot reach that project. Sign in with an account that can, or create a key for a reachable project. |
| Tool error | "This key may not read logs. The person can make a key that may, in Soldeck." | **May read logs** was not ticked for this key. Create a new key with **May read logs** ticked (existing keys cannot be edited). |

## Related pages

- [Safety and permissions](safety-and-permissions.md): reviewing and approving changes, Protected environments and who can reach Soldeck.
- [Sign in, and link your browser to Soldeck](signing-in.md): how Soldeck's access key works and how `pnpm access-link --reset` replaces it.
- [Security: who can reach Soldeck](security-access.md): the full local-access model.
- [Known limits](known-limits.md): what Soldeck and its experimental AI agent support do not do.
- [Warnings and refusals](warnings-and-refusals.md): hard refusals and overridable warnings.
- [AGENTS.md](../AGENTS.md): rules for AI coding agents working on Soldeck's own repository.
