# ---------------------------------------------------------------------------------------------------
# Pub/Sub topics. Per topic: the topic; per publisher (a service or job of this environment) the
# publisher role on that topic only and its path in SOLDECK_TOPIC_<NAME>; per push target (a service)
# a push subscription that sends each message to the service's run.app address, signed in as one
# push service account per environment, which may call only those services; per puller (a service or
# job) a pull subscription, the subscriber role on it only and its path in SOLDECK_SUBSCRIPTION_<NAME>.
# A name that is not a service or job of this environment grants and makes nothing, as for invokers.
# ---------------------------------------------------------------------------------------------------

locals {
  # Workload name => its key ("service/<id>" or "job/<id>"). Grouped, because the precondition on the
  # runtime service accounts, not this map, is what refuses two workloads with the same name.
  topic_workload_keys = { for key, workload in local.workloads : workload.name => key... }
  topic_service_ids   = { for id, service in var.services : service.name => id... }

  # Keyed "<topic id>/<workload key>", so the change preview names the topic and the workload.
  topic_publishers = merge([
    for topic_id, topic in var.topics : {
      for name in topic.publishers : "${topic_id}/${local.topic_workload_keys[name][0]}" => {
        topic_id     = topic_id
        workload_key = local.topic_workload_keys[name][0]
      }
      if contains(keys(local.topic_workload_keys), name)
    }
  ]...)

  topic_push = merge([
    for topic_id, topic in var.topics : {
      for target in topic.push : "${topic_id}/service/${local.topic_service_ids[target.service][0]}" => {
        topic_id   = topic_id
        service_id = local.topic_service_ids[target.service][0]
        path       = target.path
      }
      if contains(keys(local.topic_service_ids), target.service)
    }
  ]...)

  topic_pullers = merge([
    for topic_id, topic in var.topics : {
      for name in topic.pullers : "${topic_id}/${local.topic_workload_keys[name][0]}" => {
        topic_id     = topic_id
        workload_key = local.topic_workload_keys[name][0]
      }
      if contains(keys(local.topic_workload_keys), name)
    }
  ]...)

  # Subscription names, known before anything exists: the topic's name for the person reading the
  # Cloud Console, and a hash of the environment and the key, so no two subscriptions share one. At
  # most 48 + 6 + 12 characters, well within Pub/Sub's 255, and they start with the topic's letter.
  topic_push_names = {
    for key, push in local.topic_push : key => "${var.topics[push.topic_id].name}-push-${substr(sha256("${var.organization_id}/${var.environment_id}/${key}"), 0, 12)}"
  }
  topic_pull_names = {
    for key, pull in local.topic_pullers : key => "${var.topics[pull.topic_id].name}-pull-${substr(sha256("${var.organization_id}/${var.environment_id}/${key}"), 0, 12)}"
  }

  has_topic_push = length(local.topic_push) > 0

  # The variables each workload gets because of topics: the full path of each topic it publishes to,
  # and of the subscription of each topic it pulls from.
  topic_env = {
    for key, workload in local.workloads : key => merge(
      {
        for binding in values(local.topic_publishers) :
        "SOLDECK_TOPIC_${upper(replace(var.topics[binding.topic_id].name, "-", "_"))}" => "projects/${var.project_id}/topics/${var.topics[binding.topic_id].name}"
        if binding.workload_key == key
      },
      {
        for pull_key, binding in local.topic_pullers :
        "SOLDECK_SUBSCRIPTION_${upper(replace(var.topics[binding.topic_id].name, "-", "_"))}" => "projects/${var.project_id}/subscriptions/${local.topic_pull_names[pull_key]}"
        if binding.workload_key == key
      },
    )
  }
}

resource "google_pubsub_topic" "topics" {
  for_each = var.topics
  name     = each.value.name
  labels   = local.labels
}

resource "google_pubsub_topic_iam_member" "publisher" {
  for_each = local.topic_publishers
  topic    = google_pubsub_topic.topics[each.value.topic_id].name
  role     = "roles/pubsub.publisher"
  member   = google_service_account.runtime[each.value.workload_key].member
}

# The account Pub/Sub signs in as when it sends a message to a service: one per environment, made
# only while a topic pushes to a service. It may call only the services topics push to.
resource "google_service_account" "pubsub_push" {
  count       = local.has_topic_push ? 1 : 0
  account_id  = "sdp-${substr(sha256("${var.organization_id}/${var.environment_id}/pubsub-push"), 0, 26)}"
  description = "${local.ownership_description}, pubsub=push"
}

resource "google_cloud_run_v2_service_iam_member" "pubsub_push" {
  for_each = toset([for push in values(local.topic_push) : push.service_id])
  name     = google_cloud_run_v2_service.services[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.pubsub_push[0].member
}

# Pub/Sub's own service agent makes the sign-in token of the push account. A project created on or
# before April 8, 2021 needs this grant for that; a newer project's agent has the same permission
# already, so the grant changes nothing there
# (https://cloud.google.com/run/docs/triggering/pubsub-push). Only on the push account.
resource "google_service_account_iam_member" "pubsub_token_creator" {
  count              = local.has_topic_push ? 1 : 0
  service_account_id = google_service_account.pubsub_push[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:service-${local.project_number}@gcp-sa-pubsub.iam.gserviceaccount.com"

  # The service agent is made when Pub/Sub is first used in the project; a topic uses it.
  depends_on = [google_pubsub_topic.topics]
}

# Fixed settings (packages/core/src/topics.ts TOPIC_SUBSCRIPTION_SETTINGS): 60 seconds to acknowledge,
# 7 days kept, never deleted when idle, tried again after 10 seconds up to 10 minutes, no dead-letter topic.
resource "google_pubsub_subscription" "push" {
  for_each                   = local.topic_push
  name                       = local.topic_push_names[each.key]
  topic                      = google_pubsub_topic.topics[each.value.topic_id].id
  labels                     = local.labels
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"

  expiration_policy {
    ttl = ""
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }

  # The service's run.app address, the one Cloud Run counts as internal traffic from Pub/Sub in the
  # same project: a push target may be Internal, or answer only on its domains. The token's audience
  # is the address without the path, which is what Cloud Run accepts.
  push_config {
    push_endpoint = "https://${var.services[each.value.service_id].name}-${local.project_number}.${var.region}.run.app${each.value.path}"

    oidc_token {
      service_account_email = google_service_account.pubsub_push[0].email
      audience              = "https://${var.services[each.value.service_id].name}-${local.project_number}.${var.region}.run.app"
    }
  }

  depends_on = [
    google_cloud_run_v2_service_iam_member.pubsub_push,
    google_service_account_iam_member.pubsub_token_creator,
  ]
}

resource "google_pubsub_subscription" "pull" {
  for_each                   = local.topic_pullers
  name                       = local.topic_pull_names[each.key]
  topic                      = google_pubsub_topic.topics[each.value.topic_id].id
  labels                     = local.labels
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"

  expiration_policy {
    ttl = ""
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }
}

resource "google_pubsub_subscription_iam_member" "puller" {
  for_each     = local.topic_pullers
  subscription = google_pubsub_subscription.pull[each.key].name
  role         = "roles/pubsub.subscriber"
  member       = google_service_account.runtime[each.value.workload_key].member
}
