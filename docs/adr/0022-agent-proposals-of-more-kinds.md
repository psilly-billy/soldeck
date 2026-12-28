# AI Agents May Propose a New Image, a Deletion and an API, and Still Change Nothing

**Status:** Accepted (2026-12-28).

An agent key may now leave four kinds of proposal: a service's settings (as before), a new container image for an existing service, deleting a service, and turning on a Google Cloud API in the key's project. Every kind is still an inert stored note. The person opens the form or dialog they would have used anyway and confirms there (builds on [ADR 0009](0009-nothing-changes-before-approval.md) and [ADR 0019](0019-deploy-images-by-tag-pinned-to-a-digest.md)).

Before this decision an agent could propose only a new service or settings of an existing one. "No new code on an existing service", "no deletes" and "no APIs" were limits of the first version, and people who work with an agent asked it for exactly these three things, which it could then only do around Soldeck (with `gcloud`), where nothing is reviewed or recorded.

## Decision

- **A proposal of any kind does nothing.** Leaving one writes one row and one Activity entry. It calls no Google API (not even to check an image or whether an API is on), creates no change, deployment or operation, and takes no lock.
- **"Use this proposal" opens the person's own path, never a shortcut.** A new image opens the container image deploy form; a deletion opens the usual delete confirmation; an API opens the usual "Enable Google Cloud API" dialog. Each names the agent and shows its note as the agent's own words. Every check, warning, permission gate and confirmation of that path applies unchanged, and the action is recorded under the person's Google account.
- **Used means the person's action succeeded.** A proposal is marked used only with the id of what it became, which the server verifies: a change of that service (settings: a plan and apply; deletion: a destroy), a deployment to that service, or an accepted request that turned that API on, each made after the proposal.
- **One waiting proposal per agent and service, whatever it proposes.** A newer proposal for a service replaces the older waiting one of any kind, so a card to change a service never sits beside a card to delete it. The same holds per agent and API. All kinds share the limits (5 waiting, 20 an hour per key).
- **Protected environments take no proposal about their services**, of any kind. A proposal to turn on an API belongs to the project, not to an environment, so a Protected environment in the project does not refuse it.
- **Adopted services take no image or deletion proposal**, because Soldeck itself does not deploy to or delete a service it adopted.
- **A deletion must say why.** The note is required, and the card marks the row "Deletes the service: this cannot be undone."
- **A proposed image is from the project's own Artifact Registry**, checked by text only, as for a new service. Pull-through repositories, other projects and public registries are refused.
- **The agent learns nothing new by proposing.** There is no tool that lists APIs, and `propose_api` does not say whether the API is on. The person's page says "This API is already on" from the list it loads anyway. `get_proposal` returns a status only, never why something failed.

## Consequences

- The review step now stands between an agent and three actions that matter more than a setting: running new code with a service's access, deleting a service for good, and turning on an API that can cost money. It protects only a person who reads the card. The docs say so.
- An agent that can run commands on the computer could already do all three with `gcloud`. This gives it a reviewable path; it is still not a barrier ([Connect an AI agent to Soldeck](../ai-agents.md#what-this-does-not-protect-against)).
- `agent_proposals` gains a kind, two more links to what a proposal became, and an environment that may be empty (an API proposal has none). Rows written before are settings proposals.
- A proposal to turn an API off, to delete anything but a service, or to act on a database, bucket, job or secret is still not possible.
