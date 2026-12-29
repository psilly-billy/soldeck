# A Budget Alert Is Written Straight to the Billing Account and Read Back

**Status:** Accepted (2026-12-29).

**Cost & Billing** already listed the Cloud Billing budgets that apply to a project. It can now create, change and delete one kind of them: a monthly budget with a set amount that covers that one project, with the spend levels at which Google emails an alert.

## Decision

- **Google holds the budget; Soldeck keeps no copy as the truth.** A budget is created on the project's billing account and read back from there, like the list was before. There is no budget table, nothing in an environment's records copy, and nothing to drift: what the page shows is what Google has.
- **It is a direct request, not a previewed change.** A budget belongs to the billing account, not to an environment, so it does not go through an environment's preview and approval, and it does not wait behind running changes. It is asked, sent, and written to Activity as requested and then succeeded or failed, as turning on an API is.
- **Soldeck changes only budgets for this project alone.** Before an edit or a delete, the server lists the project's budgets again and refuses any name that is not in that list, or that covers several projects, the whole account, or a filter Soldeck does not show. A budget of another project can never be changed through a project the account can see. Editing also needs the shape the form shows (monthly, a set amount, all credits treated alike); other budgets of the project can be deleted here but are changed in Google Cloud.
- **An edit sends only what the form shows.** The update names its fields, so the scope, credits, Pub/Sub topic and notification channels set elsewhere stay as they are. It carries the budget's version and names it among those fields, because Google checks the version only then; an edit of a budget that changed meanwhile is refused with a sentence that says to refresh.
- **Emails go to the people Google already names.** Billing account administrators and users always get them; one tick adds the project's owners. That tick is chosen when the budget is created: Google answers an edit that turns it on as done and changes nothing, so an edit leaves it alone and the form says to create the budget again to change it. Custom recipients need Monitoring notification channels, a second product with its own permissions, and are left for when someone needs them.
- **The amount is in the billing account's currency.** The form shows that currency when the account can read it and sends it with the amount; a budget in another currency does not exist in Google's model.
- **The permission is asked of the billing account.** Budget permissions are not valid in a project-level check, so the three (`billing.budgets.create`, `update`, `delete`) and the currency are read from the billing account with the billing read, cached with it, and never fail it. A control the account may not use is disabled with the role to ask for (Billing Account Costs Manager). When the answer is unknown the control stays on and Google decides.
- **At most 5 budgets of its own per project, 5 alert levels per budget.** Enough for every case seen, and small enough to read on the page.

## Consequences

- A budget alert only tells. It never stops or caps spending, and the page and the form say so.
- Google's billing figures lag, so an alert can arrive hours after the spend that caused it.
- The Billing Budgets API must be on in the project the request is counted against; the existing "turn it on" guidance covers it.
- The database gets one migration: a column on the billing cache for the budget permissions.
- An AI agent cannot propose a budget.
