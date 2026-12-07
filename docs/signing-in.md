# Signing in, and who can reach Soldeck

Soldeck has one way in: your Google account. There are no Soldeck accounts, passwords, tokens or roles.

## Sign in with Google

The first page is **Sign in with Google**. Soldeck starts gcloud's browser sign-in for you (`gcloud auth application-default login`) and follows it until it is done. If gcloud is already signed in on this computer, the page offers **Continue as `<email>`** instead.

From then on Soldeck acts as that account. It can do exactly what the account can do in Google Cloud, and nothing else. Activity and Cloud Audit Logs record that account.

Until you sign in, every API request answers `401` with `code: "sign_in_required"`.

The account menu has:

- **Sign out**: Soldeck forgets you. gcloud stays signed in on this computer. Background work pauses until you sign in again; jobs that are already running finish. GitHub pushes received through a webhook wait in Google Cloud for a limited time (7 days by default) and are lost after that: see [pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out).
- **Switch account**: sign in with another Google account in the browser.
- **Sign out and revoke Google access on this computer**: also signs out gcloud's application login, so other tools that use it are signed out too.

If you switch account with gcloud outside Soldeck, Soldeck notices and asks you to confirm the new account before it does anything as it.

## Each account sees its own projects

Soldeck shows a project only while the signed-in Google account can reach it in Google Cloud. Sign in as another account and you see that account's projects: the ones the earlier account added are hidden unless the new account can reach them too. Hidden means everywhere: lists, pages, Activity, search and API answers (`404 Not found.`). Background work leaves hidden projects alone, and queued work for them waits.

Nothing is deleted when a project is hidden. Soldeck keeps its records, and the project is back, with its history, when an account that can reach it signs in. Soldeck asks Google again every 15 minutes, after signing out and in, and at once when you open something it had hidden.

This follows what Google shows each account. It is not protection against somebody who can use this computer: see [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).

## Only this computer can reach Soldeck

Whoever can send requests to Soldeck's port acts as you, so Soldeck serves the computer it runs on and nothing else. No setting changes this.

- The web server listens on `127.0.0.1`.
- A request whose `Host` is not `127.0.0.1`, `localhost` or `::1` is refused (`403`). This also stops another site's name that points at 127.0.0.1. `X-Forwarded-*` headers are ignored.
- A request that changes something (`POST`, `PUT`, `PATCH`, `DELETE`) is refused (`403`) when another site's page sent it: an `Origin` that is not Soldeck's own address, or `Sec-Fetch-Site: cross-site` or `same-site`. Command-line clients on this computer send neither header and are accepted.
- Soldeck refuses to work at all (`503`) when it is started as a production build (`NODE_ENV=production`) or when `SOLDECK_LOCAL_BIND_ADDRESS` is set to an address that is not loopback. Start it with `pnpm start`.

Soldeck has no password of its own: every program and every user on this computer that can reach `127.0.0.1:<port>` can use it as you. Do not run it on a computer you share with people you do not trust, and do not put a reverse proxy or a tunnel in front of it for other people.

## Settings that no longer exist

Earlier versions could be opened over a network with operator tokens or a Google OIDC sign-in, and could limit which projects could be connected. Those are gone. These settings are ignored if they are still in `.env`; delete them:

`SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET`, `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`, `SOLDECK_PUBLIC_ORIGIN`, `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`, `SOLDECK_ORG_ALLOWED_PROJECTS`.

See [upgrading](upgrading.md#round-18-change-google-sign-in-is-the-only-way-in).
