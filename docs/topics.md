# Pub/Sub topics

Create Google Cloud Pub/Sub topics in an environment so your services and jobs can send messages to each other without calling one another directly. A topic is a named channel: chosen services and jobs publish messages to it, and Pub/Sub delivers each message to every chosen push service as an HTTPS request or holds it on a pull subscription for services and jobs that fetch messages themselves.

> **In short**
> - Choose **New resource → Topic** to create a topic (needs `pubsub.topics.create`).
> - Pick who may publish, which services get each message by HTTPS push, and which services or jobs fetch messages by pull.
> - Publishers get `SOLDECK_TOPIC_<NAME>` and pullers get `SOLDECK_SUBSCRIPTION_<NAME>` automatically in the same change.
> - Subscriptions use fixed delivery settings: 60 seconds to acknowledge, 7 days retention, exponential retry from 10 seconds to 10 minutes.
> - No fixed charge: the first 10 GB of message data a month is free for the billing account, then about $40 per TB.

## Create a topic

1. Open an environment, go to **Resources** and choose **New resource → Topic** (or **New Topic** in the Topics section).
2. Enter a **Name** (3 to 48 lowercase letters, numbers or hyphens, starting with a letter and ending with a letter or number; names starting with `goog` are refused by Google Cloud). The name is unique across the project and cannot be changed after creation.
3. Choose any of the three optional lists:
   - **Services and jobs that may publish** (up to 20)
   - **Services that get each message** (up to 5, each with an optional path defaulting to `/`)
   - **Services and jobs that fetch messages themselves** (up to 5)
4. Choose **Create Topic**. Soldeck previews the change and applies it (or waits for your approval in a Protected environment or one that reviews changes).

Only services and jobs Soldeck created in the same environment can be chosen. Deleting a service or job removes it from every topic in that environment automatically.

## The three lists

| List | Who can be chosen | What Soldeck creates and grants |
|---|---|---|
| **Services and jobs that may publish** | Services and jobs in this environment (up to 20) | Grants each workload's runtime service account `roles/pubsub.publisher` on this topic only, and sets `SOLDECK_TOPIC_<NAME>` on that workload. |
| **Services that get each message** | Services in this environment (up to 5) | Creates one push subscription per service (`<topic>-push-<hash>`). Creates one delivery service account per environment (`sdp-...`) while at least one topic pushes, grants it `roles/run.invoker` on each push target service only, and grants Pub/Sub's service agent `roles/iam.serviceAccountTokenCreator` on that delivery account. |
| **Services and jobs that fetch messages themselves** | Services and jobs in this environment (up to 5) | Creates one pull subscription per workload (`<topic>-pull-<hash>`), grants each workload's runtime service account `roles/pubsub.subscriber` on that subscription only, and sets `SOLDECK_SUBSCRIPTION_<NAME>` on that workload. |

Push delivery calls the target service's `run.app` address at the chosen path (default `/`), signed in with an OIDC token from the delivery account. Because Pub/Sub traffic in the same project counts as internal Cloud Run traffic, push delivery works for **Internal** services and for services with **Only answer on these domains** turned on.

## Environment variables and message format

For a topic named `shop-orders`, `<NAME>` is `SHOP_ORDERS` (uppercase with `-` replaced by `_`):

- Each publisher gets `SOLDECK_TOPIC_SHOP_ORDERS` set to `projects/<project-id>/topics/shop-orders`.
- Each puller gets `SOLDECK_SUBSCRIPTION_SHOP_ORDERS` set to the full path of its own subscription (`projects/<project-id>/subscriptions/...`).

Both variables are added or removed by the same change that saves the topic, which updates the chosen services and jobs.

### Publishing a message

Your app authenticates with its runtime service account (Application Default Credentials) and sends a base64-encoded payload to Pub/Sub. For example, using the Pub/Sub REST API:

```text
POST https://pubsub.googleapis.com/v1/${SOLDECK_TOPIC_SHOP_ORDERS}:publish
Authorization: Bearer <access-token>
Content-Type: application/json

{"messages":[{"data":"eyJvcmRlcklkIjoiMTIzIn0="}]}
```

Any Google Cloud Pub/Sub client library also accepts the full topic path from `SOLDECK_TOPIC_<NAME>` directly.

### Receiving a pushed message

Pub/Sub sends each message as an HTTPS `POST` to the path you chose (default `/`) with a JSON body containing the base64-encoded `message.data`:

```json
{
  "message": {
    "data": "eyJvcmRlcklkIjoiMTIzIn0=",
    "messageId": "1234567890",
    "publishTime": "2026-12-29T10:00:00.000Z"
  },
  "subscription": "projects/demo-project/subscriptions/shop-orders-push-..."
}
```

Return any `2xx` HTTP status within 60 seconds to acknowledge the message. Any non-`2xx` response or timeout causes Pub/Sub to retry with exponential backoff.

## Delivery settings

Every push and pull subscription Soldeck creates uses the same fixed settings (not changeable in Soldeck):

| Setting | Value |
|---|---|
| Acknowledgement deadline (and push request timeout) | 60 seconds |
| Unacknowledged message retention | 7 days |
| Idle subscription expiration | Never deleted |
| Retry backoff | Exponential, 10 seconds to 10 minutes (600 seconds) |
| Dead-letter topic | None |

## Cost

Topics and subscriptions have no fixed monthly charge. Google Cloud charges by message data delivered: the first 10 GB of message data a month is free for the billing account, then about $40 per TB. See [Check what your project costs](billing-and-cost.md).

## Permissions and APIs

- Creating, editing or deleting a topic in Soldeck checks `pubsub.topics.create` (`roles/pubsub.editor`, `roles/pubsub.admin`, Editor or Owner). Without it, the controls stay visible and disabled with the missing permission sentence.
- When you add a topic, Soldeck turns on `pubsub.googleapis.com` if it is off. When a topic pushes to a service, Soldeck also turns on `iam.googleapis.com` if it is off. See [Turn Google Cloud APIs on and off](apis.md).

## Edit or delete a topic

Open the topic from **Resources** to see its Google Cloud path, a link to open it in the Google Cloud console, who may publish, who gets each message (with path), who fetches messages, the variables each workload receives, and the fixed delivery settings.

- **Edit:** Choose **Edit configuration** in the topic page's **Settings** tab or its menu (or **Edit** in the row menu on **Resources**). You can add or remove publishers, push targets, push paths and pullers. The topic name cannot be changed.
- **Delete:** Choose **Delete topic…** in the topic's menu, **Settings → Danger zone**, or the row menu on **Resources**. Deleting removes the topic, every subscription Soldeck created for it, and their IAM grants from Google Cloud, and removes the topic's variables from its workloads. It cannot be undone.

## What is not supported

- **Existing topics are not listed or adoptable.** Soldeck manages only topics it creates.
- **Fixed delivery settings.** Acknowledgement deadline, retention, expiration and retry backoff cannot be changed in Soldeck.
- **No dead-letter topics, message ordering, subscription filters, schemas, BigQuery subscriptions or Cloud Storage subscriptions.**
- **No AI agent proposals.** An AI agent cannot propose creating, editing or deleting a topic.

## Reference

| Limit | Maximum |
|---|---|
| Topics per environment | 20 |
| Publishers per topic | 20 |
| Push target services per topic | 5 |
| Puller services or jobs per topic | 5 |
| Push path length (including leading `/`) | 200 characters (no `?`, `#` or spaces) |

## What can go wrong

| Symptom | Fix |
|---|---|
| The name is refused | Topic names must be 3 to 48 lowercase letters, numbers or hyphens, cannot start with `goog`, and must be unique across the project. |
| **Create Topic** is disabled with a permission message | Your Google account lacks `pubsub.topics.create` in the project. Grant Pub/Sub Editor or Admin on the **Access** tab. |
| A service or job is not in the picker | Only services and jobs Soldeck created in this environment can be chosen. Push targets accept services only. |
| A pushed message keeps retrying | Make sure your service returns a `2xx` status within 60 seconds at the configured path. Check the service's **Logs & Metrics** tab. |

More: [Fix a change that waits or failed](fix-changes.md).

## Related pages

- [Deploy and run services](services.md): where a service's topic variables are shown under **Access & networking**.
- [Run jobs and schedules](jobs-and-schedules.md): jobs can publish to topics and pull from subscriptions.
- [Security: what Soldeck changes](security-changes.md): exact IAM roles granted for topics.
- [Turn Google Cloud APIs on and off](apis.md): APIs Soldeck turns on automatically.
- [Known limits](known-limits.md): what Soldeck does not do.
