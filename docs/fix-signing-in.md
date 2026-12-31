# Fix sign-in and refused requests

Find what a message means when Soldeck cannot sign in to Google, or when Soldeck's own web server refuses a request, and how to fix it.

> **In short**
> - Sign-in problems come from gcloud on this computer. Click **Sign in with Google** again, or install the Google Cloud CLI.
> - `GOOGLE_APPLICATION_CREDENTIALS` in your environment or `.env` wins over your gcloud sign-in.
> - "Link this browser to Soldeck" means the browser does not carry the access key yet: press **Link this browser**, or paste a link from `pnpm access-link`.
> - Soldeck answers only `127.0.0.1` or `localhost` on this computer, and only its own pages.

## Signing in

| What you see | Cause and fix |
|---|---|
| "The gcloud command is not installed on this computer, or it is not on the PATH. Install the Google Cloud CLI, then try again." | Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), then click **Sign in with Google** again. |
| `Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".` | Nobody is signed in. Open Soldeck and click **Sign in with Google**. |
| `Your Google sign-in has expired or was revoked. Open Soldeck and click "Sign in with Google" again.` | Sign in again. Some organisations require a fresh Google sign-in every few hours; the fix is the same. |
| "Soldeck could not reach Google to refresh your sign-in. Check the internet connection and try again." | Check your internet connection. |
| "Google is now signed in as ... Check the account and try again." | gcloud on this computer switched to another account. Confirm the account in Soldeck, or sign in with the one you want. |
| Soldeck signs in as the wrong account | Check whether `GOOGLE_APPLICATION_CREDENTIALS` is set in your environment or `.env`. When set, Soldeck uses that file instead of your gcloud sign-in. Otherwise click **Use a different account** on the sign-in screen. |
| "GOOGLE_APPLICATION_CREDENTIALS points to ..., which does not exist." | Fix or remove that setting, then sign in with Google in Soldeck. |
| A project you added is missing | Soldeck shows a project only while the signed-in account can reach it. See [Signing in](signing-in.md#each-account-sees-its-own-projects). |
| "Google Cloud does not show the project ... to your Google account." when adding a project | Google gives this same answer for a misspelled project ID, a project that does not exist (or was deleted for good) and a project your account has no role in. Check the spelling, and that your account has a role in the project (Viewer is enough to add it). Nothing was added. |
| A project you can no longer reach still counts in **Soldeck settings → Projects you can no longer reach** | Ask the project's owner for access again, or type its project ID there and choose **Disconnect**. See [Projects](project-removal.md#projects-you-can-no-longer-reach). |
| "Soldeck could not ask Google Cloud about the project ... just now, so nothing was disconnected." | Soldeck disconnects only on an answer Google gives right then. Check the internet connection and that you are still signed in, then try again. |

While nobody is signed in, the app shows "Background work is paused until you sign in." and queued work waits. It starts on its own once you sign in.

## Refused requests

These answers come from Soldeck's own web server. They protect it from other machines, other websites and other users of this computer; see [Signing in](signing-in.md#only-this-computer-and-only-you-can-reach-soldeck).

| Answer | Cause and fix |
|---|---|
| A page titled "Link this browser to Soldeck", or 401 with `code: "access_link_required"` | This browser (or script) does not carry Soldeck's access key. Press **Link this browser** and carry on in the tab Soldeck opens. Or run `pnpm access-link`, paste the link into the field on the page and choose **Use this link**. It happens once per browser, and again in a private window, after clearing cookies, or when you use `localhost` where you linked `127.0.0.1`. A script passes the cookie on standard input with `curl -H @-` so the key stays off the command line: `{ printf 'Cookie: '; pnpm --silent access-link --cookie; } \| curl -H @- …`. See [Link your browser once](signing-in.md#link-your-browser-once). |
| "That link was already used, or it is older than 10 minutes." | A link works once and for 10 minutes. Press **Link this browser**, or run `pnpm access-link` for a new link. |
| The button opened no tab, or opened it in another browser | The tab opens in the default browser of the user account that runs Soldeck, at `127.0.0.1`. For another browser, a private window or the name `localhost`, paste a link from the terminal into the field. "Soldeck opened a tab a short while ago…" means the button waits before it opens another: 20 seconds after the first, longer after each, up to 15 minutes. The field has no wait. |
| The page has no **Link this browser** button, or says "Soldeck could not open a browser on this computer." | Soldeck opens no browser when `SOLDECK_OPEN_BROWSER=0` is set, over SSH, in CI, on Linux without a display, or when the system has no program to open a link with. Use the field. On Linux, a snap or flatpak browser may show an error about a file it cannot read: use the link from the terminal. |
| `pnpm start` opened no browser | It opens one only while no browser is linked with your key: the first start, and the first start after `pnpm access-link --reset`. `pnpm start --open` opens a tab anyway. The link is always in the "Soldeck is ready" line. |
| A page titled "Continue to Soldeck" | You came from a link on another web page. The page says where the link leads: choose **Continue** if that is where you meant to go, or close the tab. Nothing has happened before you choose. |
| 403 "This address belongs to the web server behind Soldeck. Only Soldeck's own pages use it." | An address that begins with `/_next` or `/__next` was opened directly. Nothing was done. Open the start page instead. |
| 403 "Soldeck keeps this developer tool of its web server switched off. …" | Something asked the web server to start the Node debugger or a code editor. Both are off. To work on Soldeck's own code, set `SOLDECK_DEV_TOOLS=1` in `.env` and restart; see [Settings](settings.md). |
| 503 "Soldeck was started without its request check. Stop it and start it with pnpm start." | The web app was started some other way, for example with `next start` or `next dev` by hand. Use `pnpm start` (or `pnpm dev`). |
| 503 "Soldeck cannot read its access key, so it refuses every request. The terminal where Soldeck runs says why." | Soldeck cannot use its settings folder; the terminal names the folder and the cause. Check that you can write to it, or run `pnpm access-link --reset`. `SOLDECK_ACCESS_DIR` moves the folder. |
| 413 | The request body is larger than that address accepts (64 KiB unless the address allows more). Soldeck's own pages never send this much. |
| A message that ends "The terminal where Soldeck runs shows why (request `<id>`)." | Something failed that Soldeck did not foresee. The terminal has a line `Request <id> failed (...)` with the cause; quote it when you report the problem. API answers carry the same id as `requestId` and in the `X-Request-Id` header. |
| 403 "Open Soldeck at http://127.0.0.1 or http://localhost on this computer." | The request named another host, or wrote the name another way (capitals, a trailing dot). Use `127.0.0.1` or `localhost`, on the computer Soldeck runs on. |
| 400 "Soldeck did not understand this request." | The request had no `Host` header. Browsers and `curl` always send one; a hand-written client must too. |
| 403 "Cross-site request rejected." | A page other than Soldeck's own started the request: another site, or a page on another port of this computer. Use Soldeck's own pages. Scripts on this computer should send no `Origin` header. |
| 401 with `code: "sign_in_required"` | Nobody is signed in. Sign in with Google. |

For refusals from Soldeck's AI agent address (`/api/agent/mcp`, such as `agent_key_required`, `agent_key_invalid`, `agent_door_browser`, `agent_key_not_here` or `agent_door_method`), see [If it does not connect](ai-agents.md#if-it-does-not-connect).

## Related pages

- [Fix a problem](troubleshooting.md): find your message, and `pnpm doctor`.
- [Sign in, and link your browser to Soldeck](signing-in.md): how signing in and the access key work.
- [Security](../SECURITY.md): who can reach Soldeck, and what it stores.
