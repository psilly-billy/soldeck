/**
 * Predefined Google Cloud roles that let whoever holds them in a project give themselves more access
 * than the role grants on its face: change who has access (and so make themselves Owner), or act as
 * a service account and use that account's access. Granting one of them is asked first, like Owner
 * (the `privilege_escalation` warning, packages/core/src/overrides.ts); Google still decides whether
 * the signed-in account may grant it.
 *
 * Read from Google's IAM documentation: the predefined roles reference
 * (https://cloud.google.com/iam/docs/roles-permissions), "Service account impersonation"
 * (https://cloud.google.com/iam/docs/service-account-impersonation) and the service account overview,
 * which warns about letting users impersonate highly privileged service accounts
 * (https://cloud.google.com/iam/docs/service-account-overview). Each entry names the permission that
 * makes it so. Owner and Editor are not here: they have their own `basic_role` warning. A custom role
 * is not checked: Soldeck does not read which permissions it holds.
 *
 * The rule for what is listed: a predefined role that, on its own, lets the member give itself more
 * access, or run code with the access of a service account or a Google-managed service agent. A role
 * that needs Service Account User as well to run code as an account (Cloud Run Developer, Cloud
 * Functions Developer, Compute Instance Admin, Dataflow Developer, Compute OS Admin Login on a VM
 * with a service account) is not listed: Service Account User is, and granting it is asked.
 * Read for the build, deployment and workflow roles: Cloud Build's "Cloud Build service account"
 * page, Deployment Manager's "Access control" page and Cloud Composer's "Access control" page.
 */
export const ACCESS_ESCALATION_ROLES: Readonly<Record<string, { label: string; reason: string }>> = {
  // resourcemanager.projects.setIamPolicy
  'roles/resourcemanager.projectIamAdmin': {
    label: 'Project IAM Admin',
    reason: 'can change who has access to this project, so it can give itself any role, including Owner.',
  },
  // resourcemanager.projects.setIamPolicy and setIamPolicy on most resources
  'roles/iam.securityAdmin': {
    label: 'Security Admin',
    reason: 'can change who has access to this project and its resources, so it can give itself any role, including Owner.',
  },
  // iam.roles.update on the project's custom roles
  'roles/iam.roleAdmin': {
    label: 'Role Administrator',
    reason: 'can add any permission to the custom roles of this project, including roles it already holds.',
  },
  // iam.serviceAccounts.setIamPolicy
  'roles/iam.serviceAccountAdmin': {
    label: 'Service Account Admin',
    reason: 'can change who may use each service account in this project, so it can let itself act as any of them and use their access.',
  },
  // iam.serviceAccounts.getAccessToken, signBlob, signJwt
  'roles/iam.serviceAccountTokenCreator': {
    label: 'Service Account Token Creator',
    reason: 'can act as any service account in this project and use all of its access.',
  },
  // iam.serviceAccountKeys.create
  'roles/iam.serviceAccountKeyAdmin': {
    label: 'Service Account Key Admin',
    reason: 'can create keys for any service account in this project, then sign in as it and use all of its access.',
  },
  // iam.serviceAccounts.actAs
  'roles/iam.serviceAccountUser': {
    label: 'Service Account User',
    reason: 'can run code as any service account in this project, and so use that account\'s access, which may be more than this role gives.',
  },
  // iam.serviceAccounts.getOpenIdToken
  'roles/iam.serviceAccountOpenIdTokenCreator': {
    label: 'Service Account OpenID Connect Identity Token Creator',
    reason: 'can prove it is any service account in this project to services that accept identity tokens, such as private Cloud Run services.',
  },
  // iam.serviceAccounts.getAccessToken through a workload identity
  'roles/iam.workloadIdentityUser': {
    label: 'Workload Identity User',
    reason: 'can act as any service account in this project from a workload and use all of its access.',
  },
  // cloudbuild.builds.create: a build or trigger runs as the build service account (no actAs for the legacy one)
  'roles/cloudbuild.builds.editor': {
    label: 'Cloud Build Editor',
    reason: 'can run builds, and a build runs with the access of the build service account, which may be more than this role gives.',
  },
  // deploymentmanager.deployments.create: deployments are made by the Google APIs service agent, which is Editor
  'roles/deploymentmanager.editor': {
    label: 'Deployment Manager Editor',
    reason: 'can create deployments, which the Google APIs service agent carries out with Editor access to this project.',
  },
  // storage.objects.create in the environment bucket: DAG code runs as the environment's service account
  'roles/composer.environmentAndStorageObjectAdmin': {
    label: 'Environment and Storage Object Administrator',
    reason: "can put code in a Cloud Composer environment's bucket, and that code runs with all the access of the environment's service account.",
  },
};

/** Why granting `role` lets a member raise their own access, as one plain sentence, or null. */
export function accessEscalationNote(role: string): string | null {
  const entry = Object.prototype.hasOwnProperty.call(ACCESS_ESCALATION_ROLES, role) ? ACCESS_ESCALATION_ROLES[role] : undefined;
  return entry ? `${entry.label} (${role}) ${entry.reason}` : null;
}
