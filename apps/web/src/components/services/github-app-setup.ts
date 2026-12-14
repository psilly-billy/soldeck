/**
 * What every page says when this Soldeck install has no GitHub App: GitHub deploys need a GitHub
 * App the user registers themselves, with its settings in `.env` (see `docs/github-app.md`).
 * There is no setting for it inside Soldeck, so the text names the guide instead of a page.
 * Shared by the Deploy page, the GitHub pickers and the server's refusal (`github-app-api.ts`).
 */

/**
 * Where the guide is: a file in the Soldeck folder, which every install has (also a fork, or a copy
 * of a private repository). Shown as a path, not a link: a web page cannot open a local file, and a
 * link to one repository on GitHub would be wrong for every other copy.
 */
export const GITHUB_APP_GUIDE_PATH = 'docs/github-app.md';
/** The section of that guide that registers the app (a heading in the file). */
export const GITHUB_APP_GUIDE_SECTION = 'Register the GitHub App for your installation';

export const GITHUB_APP_NOT_SET_UP = 'GitHub deploys are not set up on this Soldeck install. To use them, register your own GitHub App, '
  + 'add its settings to the .env file in the Soldeck folder and restart Soldeck. The guide is docs/github-app.md in that folder.';
