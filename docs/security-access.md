# Security: who can reach Soldeck, and what another account sees

What keeps other computers, other websites and other users of this computer out of Soldeck, and what a second Google account signed in on the same install can and cannot see.

> **In short**
> - A request Soldeck accepts acts as your Google account. So Soldeck serves only this computer, and on it only your operating-system user.
> - Every request carries an access key that only your user can read. No setting opens Soldeck to another machine.
> - Where the system says who holds a connection (Linux, and macOS with the rights to see it), Soldeck also refuses every program of another operating-system user, even one that holds your key.
> - The key does not protect against software that runs as you, or against other local web servers you open in the same browser.
> - Another Google account signed in on the same install sees only the projects it can reach. This keeps Soldeck in line with Google; it does not make a shared computer safe.

How to link a browser is in [Link your browser once](signing-in.md#link-your-browser-once). The short version of this page, with what Soldeck stores, is in [SECURITY.md](../SECURITY.md).

## Who can reach Soldeck

A request Soldeck accepts acts as you. So Soldeck serves only the computer it runs on, and on that computer only your user account. No setting opens it to another machine. The design and what was rejected are in [ADR 0008](adr/0008-access-key-for-the-local-port.md). The limits on request size are in [SECURITY.md](../SECURITY.md#who-can-reach-soldeck).

| Protection | What it does |
|---|---|
| This computer only | Soldeck listens on 127.0.0.1 and refuses to start on an address other than `127.0.0.1`, `::1` or `localhost`. It closes unanswered any connection that reaches another address of this computer. It answers every request with HTTP 503 when `SOLDECK_LOCAL_BIND_ADDRESS` is not a loopback address, or when it was started without its request check (for example `next start` by hand). `pnpm start` and `pnpm dev` pass the same checks. |
| Your user only: the access key | Every request must carry 32 random bytes kept in a file only your operating-system user can read: `%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere, or `SOLDECK_ACCESS_DIR`. See the next table for how a browser gets it and what happens without it. |
| Your user only: the other end of the connection | Soldeck asks the system which operating-system user holds the other end of each connection, once per connection. A program proven to run as another non-root user gets `403` and one plain sentence, even with the key; the terminal says which user, at most once a minute. On Linux this checks `/proc/net/tcp` and `/proc/net/tcp6` (user id 0, such as WSL2 localhost forwarding, falls back to the access key; connections that reset before being checked or hit descriptor limits are refused). On macOS Soldeck runs `lsof` only when running as root. Windows is not asked (its tools take about a third of a second per connection and cannot name another user's process without administrator rights). Where the system does not say, the key alone decides, as before. |
| Only its own name | The `Host` must be exactly `127.0.0.1`, `localhost` or `[::1]`, with or without a port; anything else gets HTTP 403, and no `Host` gets HTTP 400. |
| Only its own pages | A request started by any other page, including one on another port of this computer, is refused even with the key, reads included. Browsers report the starting page in `Sec-Fetch-Site` and `Origin`, which a page cannot change. A page view gets a "Continue to Soldeck" page whose link follows nothing by itself; anything else gets `403 Cross-site request rejected.` |
| Links from other programs | A link opened from a mail or chat program arrives like a typed address. That is safe because no `GET` address of Soldeck changes anything, the web server's own addresses cannot be opened as a page, and a one-time link links only the browser it is opened in. |
| One-time links stay out of sight | No page is shown at an address that holds a one-time link, except "Continue to Soldeck". A used, wrong or old link is answered with a redirect, and every such answer says `Referrer-Policy: no-referrer`. The address in a link Soldeck prints or opens is the one its server listens on, never one a request named. |
| Every address, checked first | See [Every address is checked first](#every-address-is-checked-first). |
| The "Link this browser" button hands over nothing | See [The Link this browser button](#the-link-this-browser-button). |
| Soldeck's tools never send the key | `pnpm start` and `pnpm doctor` ask whatever listens on the web port to prove it holds the key (an HMAC over a random challenge and the connection: both addresses and ports), so an answer relayed from the real Soldeck by a program in between is rejected. They then sign their one request for that same connection. |
| Headers on every answer | `Content-Security-Policy` with `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no site can frame Soldeck); `X-Content-Type-Options: nosniff`; `Referrer-Policy` (`no-referrer` for API answers, `same-origin` for pages). API answers carry `default-src 'none'`. Pages run only Soldeck's own scripts, each marked with a value made for that response; inline styles are allowed, inline scripts are not. |
| Errors | An error nobody foresaw is written to the terminal with a request ID; the answer carries the same ID (`requestId`, `X-Request-Id`) and a plain sentence, never the internal message. |

### The access key

| Question | Answer |
|---|---|
| How a browser gets it | Once, as an `HttpOnly`, `SameSite=Strict` cookie, from a one-time link that works once and for 10 minutes. |
| What happens without it | A page view gets "Link this browser to Soldeck" (HTTP 401); anything else gets `401` with `access_link_required`. |
| Where it is not | Not in the database or `.env`, and never logged. |
| When it cannot be read | If the key file cannot be read or created, Soldeck refuses every request (HTTP 503) and writes the reason to its terminal. |

### Every address is checked first

- The host and key check is one function. It is called for every page, API route, file the pages load, error and redirect.
- `pnpm start` and `pnpm dev` also put it in front of the web server itself, so its own addresses (hot reload, debugging helpers) are covered.
- Two of those addresses act on a plain `GET`: one starts the Node debugger, one a code editor. They answer only a script of Soldeck's own pages, and are off altogether unless `SOLDECK_DEV_TOOLS=1`.
- The one address without the key is `/api/access`, for a plain `GET` or `POST` in exactly that form. The check in front answers it, so nothing behind can be reached without the key, and a caller cannot fill the terminal with log lines.

### The Link this browser button

- It opens a fresh one-time link in the default browser of the user who runs Soldeck. Whoever pressed it gets no key, link or cookie.
- Somebody else on the port can press it without the key, and only gets tabs on your desktop.
- Each tab doubles the wait before the next, from 20 seconds up to 15 minutes: seven tabs in the first 21 minutes, four an hour after that. The wait goes back to 20 seconds only after an hour without a tab.
- The paste field has no limit, so nobody can keep you from linking.
- On Windows the link reaches the browser as a program argument, which other users cannot read there. On macOS and Linux it goes through a file only you can read.
- `SOLDECK_OPEN_BROWSER=0` turns all opening off.

### What the key does not protect against

- **Software running as you.** It can read the key file, exactly as it can read gcloud's sign-in file. The boundary is your user account.
- **Someone who can read Soldeck's terminal** can use a link you have not opened yet. On Linux and macOS a link you click in a terminal reaches the browser as a program argument, which other users can read for a moment; on a shared computer paste it into the field instead.
- **Other local web servers.** The cookie is the key, and browsers send cookies to every server on `127.0.0.1`, whatever its port.
  - A linked browser that opens a page another user or program serves on a local port hands that server the key.
  - On Linux, a server that runs as another operating-system user gains nothing by it: Soldeck refuses its connections (see the table above). The same holds on macOS only when Soldeck may see other users' programs.
  - What stays open: a server of another user on Windows, and usually on macOS; and a server run by a program of your own user, on every system. Either can then act as you against Soldeck.
  - That includes Soldeck's own port while Soldeck is stopped, if something else takes it.
  - See [ADR 0008](adr/0008-access-key-for-the-local-port.md) and [Known limits](known-limits.md#local-access).
  - Do not open local addresses you did not start in the browser you use for Soldeck. `pnpm access-link --reset` replaces a key that may have been seen.
- **The cookie name is not a protection.** The cookie is named for the port (`soldeck_access_<port>`), and every Soldeck holding your key accepts it under any port's name, so you link once. The name only keeps two installs from overwriting each other's cookie. The "hide sensitive details" choice is kept per port; an older shared cookie can only make a page hide more.
- **A folder others can read.** If you set `SOLDECK_ACCESS_DIR`, choose a folder other users cannot read: on Windows Soldeck relies on the folder's own permissions.
- **Proxies and tunnels.** Do not put a reverse proxy or tunnel in front of Soldeck for other people.

## What another Google account sees on the same computer

Soldeck has one signed-in Google account at a time. When somebody signs in as another account on the same install, the rules below apply. The design is [ADR 0006](adr/0006-show-only-reachable-projects.md); the detailed rules for each kind of request are in [Which projects you see: the detailed rules](internals-records-and-reach.md#which-projects-you-see-the-detailed-rules).

- **They see only the projects their account can reach.** Soldeck asks Google, as that account, whether it shows each stored project (`projects.get`, read-only). A project it can only view is shown with the controls it cannot use disabled. A project it cannot reach is hidden completely: list, groupings, environments, resources, map, access, billing, deployments, operations, Activity and deleted projects. Its name and ID appear in no page, title, link, error or API answer. An account that reaches none sees an empty Soldeck.
- **The server enforces it.** One check runs before every API route and page, and one table in the code says how each parameter is treated:
  - An id that *addresses* a stored thing (in the path, or a body field naming what to act on) gets `404 Not found.` both when it names nothing and when it names something hidden. The status, body and headers are the same, after the same lookups, so the answer does not say whether it exists.
  - An id that only *filters* a list is never refused. The list simply holds nothing of a hidden project (so Activity of a deleted environment still opens).
  - An address that cannot be read (a broken `%` code) gets `400` for every account.
  - Page addresses show the same "not found" page, Activity entries included.
- **Checked twice.** Every database store, and every place in the web app that reads a project's row by id, checks again. Tests call every store function with ids from its parameters and bodies, several hidden ids at once and repeated, and fail if a hidden id is answered differently from a missing one.
- **Background work follows the same rule.** The worker does not sync, check, poll GitHub, deploy or run queued changes in a project the signed-in account cannot reach; that work waits. A change queued by one account is never run with another account's sign-in on a project that account cannot reach. When the new account can reach it, queued work runs as the new account: Google authorises it, Cloud Audit Logs show the new account, and Activity keeps who asked.
- **History stays the project's history.** In a project the new account can reach, Activity still shows who started each earlier change, including other accounts' email addresses (blurred on screen by default).
- **Up to 15 minutes old.** Soldeck asks Google again after 15 minutes, after signing out and in, and at once (at most once a minute) when a request of an account with a hidden project names a hidden project or something missing. An account that lost access may still see a project for up to 15 minutes; Google refuses every call meanwhile, so Soldeck shows only what it had stored.
- **GitHub connections belong to the account that made them.** Another account does not see an installation in the repository picker, cannot list its repositories or branches, wire it, or change a Git source that uses it, until it connects GitHub itself and GitHub confirms. Services already wired keep deploying for any account that reaches their project. A connection made before Soldeck signed in with Google belongs to no account until somebody connects GitHub again ([ADR 0007](adr/0007-github-connections-belong-to-a-google-account.md)).
- **The combined workspace answer** (`GET /api/environments/{id}/workspace`) follows the same rules as each of its ten lists. Its digests and ETag are hashes of what the account may read, computed fresh each time; nothing is cached on the server.
- **What Google told one account is not shown to another.** When previewing an existing service, Soldeck stores what it refers to (a secret, a database) and whether Google found it. An account that cannot reach every stored project sees that answer only for a dependency in a project it reaches; otherwise (a hidden project, one Soldeck does not store, or named by project number) it shows as "unread", without an id.
- **Adding and disconnecting projects** answer a hidden project like one never stored. Settings names only projects the signed-in account reached itself. An account that lost access cannot disconnect a project another account still reaches; it can only remove it from its own list. Soldeck disconnects only on a "no" Google gives during the request.
- **Create project** runs as the account that asked, checked before every request to Google; only that account sees and can cancel it.
  - In Activity, a creation that added no project shows only to that account. One that did shows to accounts reaching the project, without the billing account ID for others.
  - A creation that has not reached Google within 24 hours ends without asking Google.
  - Soldeck labels the projects it creates `soldeck-creation=<creation id>`.
- **Reading writes nothing.** Pages and read-only requests write only copies of Google's answers (projects and permissions the account has, billing figures). Work whose job died is marked failed by the worker, not by a read. A test opens the pages and GET routes and fails on any other write.
  - The one exception by design: GitHub's return from "Connect GitHub" is a GET, as in every OAuth sign-in. It stores the connection only with the signed setup cookie and one-time state of a setup your browser started from Soldeck's page, and a code GitHub accepts once.
- **Before anybody signs in**, the sign-in screen counts waiting work for the whole install, naming no project. After sign-in it counts only reachable projects.
- **Nothing is deleted.** A hidden project's records stay in the database and come back with their history when an account that reaches it signs in. Nothing changes in Google Cloud.

### What a hidden project can still give away

Six things are known and kept, because closing them would break something more important:

1. **Unique names.** A grouping name is unique in the install, an environment name within its grouping. A name taken in a hidden project is refused with "already exists", without saying where.
2. **A project ID you already know.** A request naming the project ID of a stored hidden project gets `404 Not found.`, while an ID never stored is ordinary text. A guessed project ID can so be confirmed as stored. Soldeck's own ids are random.
3. **A Soldeck id you already hold.** Where an id addresses or filters (and in listed fields whose values are not stored things, such as a request id or an id Google gave), hidden and missing are answered alike. Anywhere else (a free-text field, an unknown field, a body that is not JSON), a request holding a hidden thing's id is still refused while an unknown id is not. Somebody who kept such an id from earlier access can confirm it still exists, and learns nothing else. The refusal stays so no part of Soldeck can act on a hidden thing through a field nobody listed.
4. **A shared records bucket.** A bucket in a reachable project that still holds another, hidden project's records shows as "Soldeck still keeps records in this bucket", without saying whose. Hiding it would invite deleting live records.
5. **Taking over a copied database.** The take-over covers more than the account can see:
   - The question names and counts only reachable environments, and "No, this is a copy" answers only for those, recorded per project.
   - "Yes, take over" covers the whole install, because the install id is written next to each environment's records in Google Cloud. It also covers the same original install's environments in hidden projects, without naming them, and ends any "No, this is a copy" recorded for them.
   - Soldeck always asks first when a take-over covers environments out of reach, or another install was seen working on one recently.
   - It records one Activity entry per covered project. An account that reaches several sees one entry counting only what it reaches, and Activity narrowed to one project shows that project's part.
   - Every other account that reaches those projects gets a notice (not the account that took over). The notice is kept per account on the server and shown in every browser until that account closes it; closing is recorded in Activity. A later take-over of something else does not end it; it ends without being closed only when the same project is taken over again or the install gets a new id.
   - An answer recorded by an older version, which named no project, is not shown to an account with any hidden project.
   - A take-over or later copy ends earlier copy answers, so a new copy asks again.
6. **A deletion you cannot see can block yours.** A project cannot be deleted while an unfinished deletion of a grouping still has work in it. When that deletion covers a hidden project, Soldeck says so without naming it.

### Not a protection against people who can use this computer

- The database holds every project's records. Anyone who can read it, its Docker volume or its backups can read them, whoever is signed in; they could also use gcloud's sign-in file.
- Hiding projects keeps Soldeck in line with what Google shows each account. It does not make a shared computer safe. Do not run Soldeck on a computer you share with people you do not trust.
- Someone who can write to Soldeck's database can also make Soldeck act: the worker trusts the changes and jobs it finds there, and would carry out a change written there as your Google account. Keep the database as private as the access key. On Windows, membership of the `docker-users` group is enough to reach the bundled database.

## Related pages

- [SECURITY.md](../SECURITY.md): the short security policy, what Soldeck stores, signing out, and reporting a vulnerability.
- [Security: what Soldeck changes and how changes are protected](security-changes.md): what each action changes in your projects, approval, secrets and images.
- [Sign in, and link your browser to Soldeck](signing-in.md): the steps.
- [ADR 0006](adr/0006-show-only-reachable-projects.md) and [ADR 0008](adr/0008-access-key-for-the-local-port.md): why it is built this way.
