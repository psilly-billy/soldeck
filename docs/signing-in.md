# Signing in, and who can reach Soldeck

Soldeck has one way in: your Google account. There are no Soldeck accounts, passwords, tokens or roles.

## In short

- You sign in with your Google account through gcloud, and Soldeck acts with your exact Google Cloud permissions.
- Soldeck keeps short-lived access tokens in memory only and never writes them to disk or its database.
- Each signed-in account sees only the Google Cloud projects it can reach.
- The web server listens on your computer only, and answers only a browser or program that carries your access key. A browser gets the key once: `pnpm start` opens a one-time link the first time, and any other browser is linked from the page it shows.
- Never expose Soldeck through a proxy or tunnel.

## Sign in with Google

The first page shows **Sign in with Google**. Clicking it starts gcloud's browser sign-in (`gcloud auth application-default login`) and follows it until you finish. If gcloud is already signed in on this computer, the page offers **Continue as `<email>`** instead.

From then on, Soldeck acts as that account. It can do exactly what that account can do in Google Cloud, and nothing else. Both Activity and Cloud Audit Logs record that account.

Until you sign in, every API request answers `401` with `code: "sign_in_required"`. (A request without the access key is refused earlier, with `code: "access_link_required"`: see [Link your browser once](#link-your-browser-once).)

The account menu offers three options:

- **Sign out**: Soldeck forgets you, while gcloud stays signed in on this computer. Background work pauses until you sign in again, though jobs already running finish. GitHub pushes received through a webhook wait in Google Cloud for a limited time (7 days by default) and are lost after that. See [pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out).
- **Switch account**: sign in with another Google account in your browser.
- **Sign out and revoke Google access on this computer**: also signs out gcloud's application login, so other tools that use it are signed out too.

If you switch accounts with gcloud outside Soldeck, Soldeck notices and asks you to confirm the new account before doing anything as it.

## How Soldeck uses your Google login

Soldeck uses gcloud's Application Default Credentials on this computer, which `gcloud auth application-default login` writes. That sign-in is separate from `gcloud auth login`, which only the `gcloud` command itself uses, so the two can be different accounts. After you sign in, if the `gcloud` command is not signed in yet, the sign-in screen offers **Sign in the gcloud command too**. You need this only if you also use the `gcloud` command yourself.

Soldeck looks for credentials in this order:

1. The file named by `GOOGLE_APPLICATION_CREDENTIALS`, if set. If the file does not exist, Soldeck says so and stops looking.
2. gcloud's file, `application_default_credentials.json`, in the folder named by `CLOUDSDK_CONFIG` if set. Otherwise it checks `%APPDATA%\gcloud` on Windows and `~/.config/gcloud` elsewhere.
3. On a Google Cloud VM, the VM's own service account (its Google Cloud identity).

Soldeck reads that sign-in and requests short-lived access tokens from Google. It keeps them in memory only and never writes them to its database or to disk.

If the sign-in changes on disk because you switched accounts or signed out with gcloud, Soldeck notices without a restart. It asks you to confirm the new account, or to sign in again when no sign-in remains.

Background work also runs as you: scheduled syncs, checking GitHub branches for new commits, deploys started by a push, and changes you approved. It runs only while Soldeck is running and you are signed in. See [How it works](how-it-works.md#background-work-and-the-signed-in-account) for more.

## Each account sees its own projects

Soldeck shows a project only while the signed-in Google account can reach it in Google Cloud. Sign in as another account and you see that account's projects. Projects the earlier account added stay hidden unless the new account can reach them too. Hidden means everywhere: lists, pages, Activity, search and API answers (`404 Not found.`). Background work ignores hidden projects, and queued work for them waits.

Nothing is deleted when a project is hidden. Soldeck keeps its records, and the project returns with its history when an account that can reach it signs in. Soldeck asks Google again every 15 minutes, after you sign out and in, and right away when you open something it had hidden.

When your own access to a project is removed, **Settings** shows **Projects you can no longer reach (N)**, with the project IDs of those your account reached before. Type a project ID there to disconnect that project; if another Google account that uses this Soldeck still reaches it, it is only removed from your list. See [Projects](projects.md#projects-you-can-no-longer-reach). Soldeck adds a project only when Google shows it to the signed-in account, so a project ID typed by mistake is refused instead of being stored out of sight.

This follows what Google shows each account. It is not protection against someone who can use this computer; see [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).

## Only this computer, and only you, can reach Soldeck

A request Soldeck accepts acts as you. Because of this, Soldeck serves only the computer it runs on, and on that computer only your own user account. No setting changes this.

- The web server listens on `127.0.0.1`.
- Soldeck refuses (`403`) any request whose `Host` is not exactly `127.0.0.1`, `localhost` or `[::1]`, with or without a port. This also stops another site's name pointing at 127.0.0.1. A request with no `Host` at all is refused with `400`. It ignores `X-Forwarded-*` headers.
- Soldeck refuses any request that a page other than its own started, even one that carries your key and only reads: a page on another site, and a page on another port of this computer. That covers an `Origin` other than Soldeck's own address, or `Sec-Fetch-Site: cross-site` or `same-site`. A link to a Soldeck page from elsewhere, a one-time link included, lands on a page titled "Continue to Soldeck", where **Continue** goes on; anything else gets `403`. A link that a program on your desktop opens (a terminal, a chat or mail program) looks to Soldeck like one you typed, so it is followed at once. The "Continue to Soldeck" page says where its link leads. Opening a page of Soldeck changes nothing, whoever sent you there. The addresses that the web server behind Soldeck keeps for itself (they begin with `/_next` or `/__next`) cannot be opened as a page at all: they answer only Soldeck's own pages, and anything else gets `403`. Command-line clients on this computer send neither header and are judged by the key.
- Soldeck refuses (`401`) any request that does not carry your access key (next section).
- Soldeck refuses to work at all (`503`) if `SOLDECK_LOCAL_BIND_ADDRESS` is set to an address that is not loopback, or if it was started without its request check. `pnpm start` refuses to start on an address other than `127.0.0.1`, `::1` or `localhost`. A connection to any other address of this computer is closed unanswered. Start it with `pnpm start`.

Do not put a reverse proxy or tunnel in front of it for other people.

## Link your browser once

Other users and programs on your computer can also reach `127.0.0.1`. So Soldeck keeps an access key: a random secret in a file only your user account can read. Every request must carry it.

- **The first time,** `pnpm start` opens a one-time link in your default browser when Soldeck is ready, and prints it too. The link gives your browser the key as a cookie and takes you to the start page. It works once, for 10 minutes. After that, `http://127.0.0.1:3000` is enough, also after restarts and updates, and a restart opens no new tab. `pnpm start --open` opens one anyway. `pnpm start --no-open` or `SOLDECK_OPEN_BROWSER=0` in `.env` stops Soldeck from opening a browser at all. Nothing is opened where there is no desktop (over SSH, in CI, or on Linux without a display).
- **"Link this browser to Soldeck."** You see this page in a browser that has no key: another browser or profile, a private window, after clearing cookies, or under the other name (`localhost` and `127.0.0.1` count as two sites). It is the same page however you arrive: the start page, a link deep into Soldeck, or a one-time link that was already used or is too old. Once the browser is linked you go on to the page you asked for.
  - **Link this browser** asks Soldeck to open a new one-time link in the default browser of the user account that runs Soldeck. The page that had the button gets nothing: the key goes only to the tab Soldeck opened. So the button is safe to press for anybody, and useful only to you. If the new tab is in the browser you wanted, carry on there. After a tab is opened the button waits before it opens another: 20 seconds at first, twice as long after each further tab, up to 15 minutes. The wait goes back to 20 seconds after an hour without a tab. If the page says a tab was opened a short while ago, look for that tab or use the field, which has no wait.
  - **The field** is for every other case: the tab opened in another browser, you want a private window or another profile, or Soldeck cannot open a browser. Run `pnpm access-link` in the Soldeck folder, or copy the link from the terminal where Soldeck runs, paste it into the field and choose **Use this link**.
- **Scripts and command-line clients** send the key as a cookie: `curl -H "Cookie: $(pnpm --silent access-link --cookie)" http://127.0.0.1:3000/api/health`. Send the cookie only to a port where your Soldeck runs: whatever listens there receives the key. `pnpm start` and `pnpm doctor` never send the key. They ask whatever listens on the port to prove it holds the same key, on that one connection, and then sign their request.
- **A new key.** `pnpm access-link --reset` replaces the key. Every browser then needs a new link.

The key is one per user account, shared by every Soldeck you run, so a second Soldeck on another port needs no second link. It lives in your settings folder (`%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere; `SOLDECK_ACCESS_DIR` moves it). It is not a password you choose and there is nothing to remember.

What it protects against, and what not, is in [SECURITY.md](../SECURITY.md#who-can-reach-soldeck). In short: it keeps out other users and their programs. It does not keep out software running as you, and you should not open local web pages you did not start yourself in the same browser, because browsers send cookies to every port of `127.0.0.1`.

## Settings that no longer exist

Earlier versions could be opened over a network with operator tokens or a Google OIDC sign-in, and could limit which projects could be connected. Those features are gone. These settings are ignored if they are still in `.env`; delete them:

`SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET`, `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`, `SOLDECK_PUBLIC_ORIGIN`, `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`, `SOLDECK_ORG_ALLOWED_PROJECTS`.

See [upgrading](upgrading.md#google-sign-in-is-the-only-way-in).
