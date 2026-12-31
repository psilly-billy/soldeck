# Sign in, and link your browser to Soldeck

This page shows how you sign in with your Google account, how your browser is linked to Soldeck once, and why only you can reach it. There are no Soldeck accounts, passwords or roles.

> **In short**
> - You sign in with your Google account through gcloud. Soldeck then acts with exactly that account's Google Cloud permissions.
> - Soldeck keeps short-lived access tokens in memory only and never writes them to disk or its database.
> - The web server answers only on your computer, and only a browser or program that carries your access key. A browser gets the key once, from a one-time link that `pnpm start` opens.
> - Each signed-in account sees only the Google Cloud projects it can reach.
> - Never put Soldeck behind a proxy or tunnel.

The diagram shows the two steps of the first start: linking the browser, then signing in.

```mermaid
sequenceDiagram
  participant You
  participant S as pnpm start
  participant K as Access key file
  participant B as Your browser
  participant W as Soldeck web app
  participant G as gcloud
  S->>K: Read the key, or create it the first time
  S->>B: Open the one-time link (works once, for 10 minutes)
  B->>W: Open the link
  W-->>B: Store the key as a cookie, show the start page
  Note over B,W: Every later request carries the cookie
  You->>W: Click Sign in with Google
  W->>G: gcloud auth application-default login
  G-->>W: Sign-in file written on this computer
  Note over W: Access tokens kept in memory only
```

## Sign in with Google

1. On the first page, click **Sign in with Google**. Soldeck starts gcloud's browser sign-in (`gcloud auth application-default login`) and follows it until you finish.
2. Sign in on Google's page and allow access.
3. If gcloud is already signed in on this computer, the page offers **Continue as `<email>`** and **Use a different account** instead.
4. If your browser does not open, the page shows a link to Google's sign-in page. **Sign in from a terminal instead** shows the command to run yourself.

From then on, Soldeck acts as that account. It can do exactly what that account can do in Google Cloud, and nothing else. Both Activity and Cloud Audit Logs record that account.

The account menu offers three options:

| Option | What it does |
|---|---|
| **Sign out** | Soldeck forgets you; gcloud stays signed in on this computer. Background work pauses until you sign in again, though work already running finishes. GitHub pushes received through a webhook wait in Google Cloud for a limited time (7 days by default) and are lost after that; see [pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out). |
| **Switch account** | Sign in with another Google account in your browser. |
| **Sign out and revoke Google access on this computer** | Also signs out gcloud's application login, so other tools that use it are signed out too. |

If you switch accounts with gcloud outside Soldeck, Soldeck notices without a restart and asks you to confirm the new account before doing anything as it.

## How Soldeck uses your Google login

Soldeck uses gcloud's Application Default Credentials on this computer, which `gcloud auth application-default login` writes. That sign-in is separate from `gcloud auth login`, which only the `gcloud` command itself uses, so the two can be different accounts. After you sign in, if the `gcloud` command is not signed in yet, the sign-in screen offers **Sign in the gcloud command too**. You need this only if you also use the `gcloud` command yourself.

Soldeck looks for credentials in this order:

1. The file named by `GOOGLE_APPLICATION_CREDENTIALS`, if set. If the file does not exist, Soldeck says so and stops looking.
2. gcloud's file, `application_default_credentials.json`, in the folder named by `CLOUDSDK_CONFIG` if set. Otherwise `%APPDATA%\gcloud` on Windows and `~/.config/gcloud` elsewhere.
3. On a Google Cloud VM, the VM's own service account (its Google Cloud identity).

Soldeck requests short-lived access tokens from Google with that sign-in and keeps them in memory only. When the sign-in changes on disk, Soldeck asks you to confirm the new account, or to sign in again when no sign-in remains.

Background work also runs as you, and only while Soldeck runs and you are signed in. See [Background work](how-it-works.md#background-work-and-the-signed-in-account).

Until you sign in, every API request answers `401` with `code: "sign_in_required"`.

## Each account sees its own projects

Sign in as another account and you see that account's projects. Projects the earlier account added stay hidden unless the new account can reach them too, and nothing is deleted. The rule is explained in [Which projects you see](safety-and-permissions.md#which-projects-you-see).

When your own access to a project is removed, **Soldeck settings** shows **Projects you can no longer reach (N)**, with the project IDs your account reached before. Type a project ID there to disconnect that project; if another Google account that uses this Soldeck still reaches it, it is only removed from your list. See [Projects](project-removal.md#projects-you-can-no-longer-reach). Soldeck adds a project only when Google shows it to the signed-in account, so a project ID typed by mistake is refused.

## Link your browser once

Other users and programs on your computer can also reach `127.0.0.1`. So Soldeck keeps an **access key**: a random secret in a file only your user account can read. Every request must carry it. A request without it is refused with `401` and `code: "access_link_required"`.

**The first time.** When Soldeck is ready, `pnpm start` opens a one-time link in your default browser and prints it too. The link gives your browser the key as a cookie and takes you to the start page. It works once, for 10 minutes. After that, `http://127.0.0.1:3000` is enough, also after restarts and updates, and a restart opens no new tab.

| To | Do this |
|---|---|
| Open a browser tab anyway | `pnpm start --open` |
| Never open a browser | `pnpm start --no-open`, or `SOLDECK_OPEN_BROWSER=0` in `.env`. Nothing is opened where there is no desktop (over SSH, in CI, or on Linux without a display). |
| Print a new one-time link | `pnpm access-link` in the Soldeck folder |
| Replace the key | `pnpm access-link --reset`. Every browser then needs a new link, and all AI agent keys are removed right away. |
| Call Soldeck from a script | Pass the cookie on standard input so the key never appears on a command line other users of this computer can read: `{ printf 'Cookie: '; pnpm --silent access-link --cookie; } \| curl -H @- http://127.0.0.1:3000/api/health` (on Windows PowerShell: `"Cookie: $(pnpm --silent access-link --cookie)" \| curl.exe -H @- http://127.0.0.1:3000/api/health`). Send the cookie only to a port where your Soldeck runs: whatever listens there receives the key. |

**The page "Link this browser to Soldeck".** You see it in a browser that has no key: another browser or profile, a private window, after clearing cookies, or under the other name (`localhost` and `127.0.0.1` count as two sites). It is the same page however you arrive, also from a one-time link that was already used or is too old. Once the browser is linked you go on to the page you asked for.

![The Link this browser to Soldeck page, with the Link this browser button and the field to paste a one-time link](images/link-browser.png)

- **Link this browser** asks Soldeck to open a new one-time link in the default browser of the user account that runs Soldeck. The page that had the button gets nothing: the key goes only to the tab Soldeck opened. So the button is safe for anybody to press, and useful only to you. After a tab is opened, the button waits before it opens another: 20 seconds at first, twice as long after each further tab, up to 15 minutes. The wait goes back to 20 seconds after an hour without a tab.
- **The field** is for every other case: the tab opened in another browser, you want a private window or another profile, or Soldeck cannot open a browser. Run `pnpm access-link`, or copy the link from the terminal where Soldeck runs, paste it into the field and choose **Use this link**.

**Where the key lives.** One key per user account, shared by every Soldeck you run, so a second Soldeck on another port needs no second link. It is in your settings folder: `%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere (`SOLDECK_ACCESS_DIR` moves it). It is not a password you choose and there is nothing to remember. `pnpm start` and `pnpm doctor` never send the key: they ask whatever listens on the port to prove it holds the same key, and then sign their request.

**What it protects against.** It keeps out other users of the computer and their programs. It does not keep out software running as you. Do not open local web pages you did not start yourself in the same browser, because browsers send cookies to every port of `127.0.0.1`. The full threat model is in [Security: who can reach Soldeck](security-access.md#who-can-reach-soldeck); the design is [ADR 0008](adr/0008-access-key-for-the-local-port.md).

**Agent keys are different and weaker.** An agent key created under **Soldeck settings → AI agents** is not Soldeck's access key: it opens only `/api/agent/mcp`, sees only one project, and can only read a reduced view and leave proposals for services and APIs for you to review. Agent keys are stored as SHA-256 hashes in `agents.json` next to the access key, and `pnpm access-link --reset` removes all of them right away. See [Connect an AI agent to Soldeck](ai-agents.md).

## Only this computer, and only you, can reach Soldeck

A request Soldeck accepts acts as you. So Soldeck serves only the computer it runs on, and on that computer only your own user account. No setting changes this.

| Check | What Soldeck refuses |
|---|---|
| Listening address | The web server listens on `127.0.0.1`. A connection to any other address of this computer is closed unanswered. `pnpm start` refuses to start on an address other than `127.0.0.1`, `::1` or `localhost`. |
| `Host` header | `403` for any `Host` that is not exactly `127.0.0.1`, `localhost` or `[::1]`, with or without a port. This also stops another site's name pointing at 127.0.0.1. No `Host` at all gets `400`. `X-Forwarded-*` headers are ignored. |
| Requests from other pages | `403` for a request that a page other than Soldeck's own started, even one that carries your key and only reads: an `Origin` other than Soldeck's own address, or `Sec-Fetch-Site: cross-site` or `same-site`. That covers a page on another site and a page on another port of this computer. |
| Access key | `401` for a request without your access key (see [Link your browser once](#link-your-browser-once)). |
| Wrong start | `503` for every request if `SOLDECK_LOCAL_BIND_ADDRESS` is set to an address that is not loopback, or if the web app was started without its request check. Start it with `pnpm start`. |

- **Links from elsewhere.** A link to a Soldeck page from another site, a one-time link included, lands on a page titled "Continue to Soldeck" that says where the link leads; **Continue** goes on. A link that a program on your desktop opens (a terminal, a chat or mail program) looks to Soldeck like one you typed, so it is followed at once. Opening a page of Soldeck changes nothing, whoever sent you there.
- **The web server's own addresses** (they begin with `/_next` or `/__next`) answer only Soldeck's own pages and cannot be opened as a page.
- **Command-line clients** on this computer send neither `Origin` nor `Sec-Fetch-Site` and are judged by the key.

Do not put a reverse proxy or tunnel in front of Soldeck for other people.

## What can go wrong

| Symptom | What to do |
|---|---|
| "Link this browser to Soldeck" in a browser you used before | Its cookie is gone or you used the other name (`localhost` instead of `127.0.0.1`). Press **Link this browser**, or paste a link from `pnpm access-link`. |
| No browser tab opened at the first start | Open the printed link in a browser on the same computer, or run `pnpm access-link`. |
| Soldeck asks you to confirm an account | gcloud's sign-in changed outside Soldeck. Confirm it, or sign in again. |
| A project you added is gone | The account now signed in cannot reach it. See [Each account sees its own projects](#each-account-sees-its-own-projects). |
| `403` or `503` on every request | See [Refused requests](fix-signing-in.md#refused-requests). |

## Related pages

- [Getting started](getting-started.md): the first start, step by step.
- [Safety and permissions](safety-and-permissions.md): what your account may do, and which projects you see.
- [SECURITY.md](../SECURITY.md): what Soldeck stores, and how to sign out and revoke.
- [Settings, commands and environment variables](settings.md): `SOLDECK_OPEN_BROWSER`, `SOLDECK_ACCESS_DIR` and the commands.
