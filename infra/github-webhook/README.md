# GitHub webhook receiver

Deploy this small Cloud Run service when you want pushes to GitHub to start a deploy at once, instead of Soldeck checking the branch every five minutes.

> **In short**
> - Soldeck runs on your computer, so GitHub cannot reach it. This receiver runs in one of your Google Cloud projects, checks GitHub's signature, and puts each push on a Pub/Sub queue (Google Cloud's message queue).
> - Soldeck's worker reads that queue as your Google account, checks the signature again, and deploys.
> - Deploy one receiver for your GitHub App, or one per repository.
> - The receiver, the queue and the secret can incur small charges in the project that hosts them.
> - Without a receiver, polling every five minutes works with nothing to deploy. See [GitHub App](../../docs/github-app.md#detect-branch-changes).

## Before you start

| You need | Why |
|---|---|
| A Google Cloud project to host the receiver | The receiver is a public Cloud Run service with its own service account. |
| A Pub/Sub topic and pull subscription | The receiver publishes pushes; the worker reads them. |
| A secret in Secret Manager, with a numbered version | GitHub signs each push with it; the receiver and the worker both check it. |
| Permission to grant roles on the topic, subscription and secret | See the bindings below. |

```mermaid
sequenceDiagram
  participant GitHub
  participant Receiver as Receiver (Cloud Run)
  participant Queue as Pub/Sub
  participant Worker as Soldeck worker
  GitHub->>Receiver: Signed push
  Receiver->>Receiver: Check the signature
  Receiver->>Queue: Publish the push
  Receiver-->>GitHub: HTTP 202
  Worker->>Queue: Pull, as your Google account
  Worker->>Worker: Check the signature again
  Worker->>Worker: Queue the deploy
```

## Shared GitHub App receiver

Deploy one receiver for the App and point the App's push webhook at `POST /github/webhook`. Set `GITHUB_WEBHOOK_MODE=app` and `GITHUB_WEBHOOK_TOPIC` to the App's Pub/Sub topic. Inject `GITHUB_WEBHOOK_SECRET` from a numbered Secret Manager version and use the same secret in the GitHub App settings. The receiver accepts signed pushes from any repository with an installation ID and a repository ID. It acknowledges signed ping and installation events without publishing them.

Use the App topic and pull subscription for App deliveries. Set `SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION` and `SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION` on the worker to the full subscription and pinned secret version names in the same project. Apply the resource-level IAM bindings below. The worker verifies the signature again and matches the installation, repository ID and branch against the sources you connected.

By default, the worker creates `<target-project>-github-app-source` in the target project and uses the first deployment's region. It provisions uniform bucket-level access, enforces public access prevention, expires archives after three days, and disables soft delete for this temporary storage. It grants the project's default Cloud Build service account read access to objects under `soldeck-github-app/<target-project>/`. Your Google account (the one Soldeck acts as) needs `resourcemanager.projects.get`, `cloudbuild.builds.get`, `storage.buckets.create`, `storage.buckets.get`, `storage.buckets.getIamPolicy`, `storage.buckets.setIamPolicy`, and `storage.objects.create`. If the bucket is deleted, the worker can create it again on the next deployment. Set both `SOLDECK_GITHUB_APP_SOURCE_BUCKET` and `SOLDECK_GITHUB_APP_SOURCE_BUCKET_PROJECT` to override the managed bucket name for one target project.

To use an existing shared bucket, set only `SOLDECK_GITHUB_APP_SOURCE_BUCKET`. Enable uniform bucket-level access and enforce public access prevention. Grant the Google account Soldeck acts as `storage.buckets.get` on the bucket and `storage.objects.create` under each target's `soldeck-github-app/<target-project>/` prefix. Grant the target's Cloud Build execution service account `storage.objects.get` under the same prefix. Configure a lifecycle rule to cover the expected build and recovery window. When upgrading an existing shared bucket, add the bucket metadata read permission and check these privacy settings before the next deployment.

The worker downloads the exact Git commit with a repository-scoped installation token and records the resulting Cloud Storage generation before submitting the build. GitHub archives omit Git history and submodule checkouts. The worker accepts gzip archives up to 100 MiB.

## Repository receiver

Deploy this directory as a standalone Cloud Run service with a dedicated service account. The only route is `POST /github/webhook`. It verifies GitHub’s HMAC against the original bytes, accepts signed pings from that repository, and publishes signed pushes to Pub/Sub before returning HTTP 202. Set `GITHUB_REPOSITORY` to the one allowed `owner/repo`, `GITHUB_WEBHOOK_TOPIC` to the full Pub/Sub topic name, and inject `GITHUB_WEBHOOK_SECRET` from a numbered Secret Manager version. Configure the GitHub repository hook for JSON, TLS verification, and push events. Use the same secret for GitHub and the receiver.

Grant the receiver `roles/pubsub.publisher` on the topic and `roles/secretmanager.secretAccessor` on the secret. Grant the Google account Soldeck acts as `roles/pubsub.subscriber` on its pull subscription and `roles/secretmanager.secretAccessor` on the same secret. The cloud receiver needs no database credentials. The local worker uses your Google sign-in in Soldeck, like every other call it makes.

Soldeck treats the receiver as one of its own system resources: it is listed under "Soldeck system", and Soldeck asks you to confirm before adopting or replacing it.

- It is recognised by its exact Cloud Run service name, `soldeck-github-webhook` by default. If you deploy it under another name, set `SOLDECK_GITHUB_WEBHOOK_SERVICE` on the web and worker processes to that name (comma-separated for several receivers). You can also add the label `soldeck-system` to the service instead.
- The name is reserved only in the project that hosts the receiver. Set `SOLDECK_GITHUB_WEBHOOK_PROJECT` (comma-separated) to that project; otherwise Soldeck reads it from the `projects/<id>/…` names in the subscription and secret version settings above, or from a discovered Cloud Run service with that name. Services in other projects may use the name.

## Settings for your Soldeck

A typical setup has one repository with a push webhook. The hook points to the Cloud Run service `soldeck-github-webhook` in one of your projects, and the service publishes to the topic `soldeck-github-webhook`. Put these values in Soldeck's `.env` (replace the placeholders with your own) and restart Soldeck:

```dotenv
SOLDECK_GITHUB_WEBHOOK_URL=https://<your receiver's Cloud Run URL>/github/webhook
SOLDECK_GITHUB_WEBHOOK_REPOSITORY=<owner>/<repository>
SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION=projects/<PROJECT_ID>/subscriptions/soldeck-github-webhook-local
SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION=projects/<PROJECT_ID>/secrets/soldeck-github-webhook/versions/1
```

The subscription does not expire and retains unacknowledged messages for seven days. The worker reads nothing from it while nobody is signed in to Soldeck, so a push made during a sign-out longer than that is dropped by Pub/Sub and never deployed (see [pushes while you are signed out](../../docs/github-app.md#pushes-while-you-are-signed-out)). The worker re-verifies each signature, then acknowledges the message after the deployment store processes it. The store uses its existing signed-body and resource identity deduplication when Pub/Sub redelivers a message. A temporary deployment conflict leaves the message pending for retry. When rotating the secret, drain the queued deliveries signed with the old version before switching the GitHub hook, Cloud Run secret version, and worker secret version.

The receiver accepts request bodies up to 9 MiB. GitHub records a failed delivery if the receiver cannot publish or if the request exceeds that limit. Use the repository webhook delivery history to inspect and redeliver failed requests.

## Set up another repository

1. In the project that hosts the receiver, create a service account, Pub/Sub topic, pull subscription, and Secret Manager secret dedicated to that repository. Configure the subscription to keep messages for seven days while the worker is offline, use a 120-second acknowledgment deadline, keep retry backoff between 10 and 120 seconds, and set expiration to `never`.
2. Generate a random secret for this repository. Add it to Secret Manager and apply the resource-level IAM bindings above. Set up a Cloud Run service from this directory with the dedicated service account, that repository's `GITHUB_REPOSITORY`, the full `GITHUB_WEBHOOK_TOPIC`, and the numbered `GITHUB_WEBHOOK_SECRET` version. Allow unauthenticated Cloud Run invocation so GitHub can reach the HMAC-protected route.
3. In that repository, create the GitHub push hook using the service URL plus `/github/webhook` and the same secret. Check that GitHub records HTTP 204 for the signed ping.
4. Set the web process’s webhook URL and repository, and the worker’s subscription and secret version. Restart both processes. A matching push should receive HTTP 202 in GitHub and appear in the worker log as `Processed GitHub webhook delivery` with GitHub’s delivery ID. The worker verifies the current branch tip before queuing a deployment. Set the optional `SOLDECK_GITHUB_TOKEN` in Soldeck's `.env` if its GitHub API requests need authentication.

## Related pages

- [GitHub App](../../docs/github-app.md): registering the App and choosing how pushes are picked up.
- [Settings](../../docs/settings.md#github): every GitHub setting in `.env`.
- [SECURITY.md](../../SECURITY.md): what the receiver can and cannot do.
