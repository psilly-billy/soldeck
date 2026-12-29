mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      email  = "mock-sa@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:mock-sa@example-project.iam.gserviceaccount.com"
      name   = "projects/example-project/serviceAccounts/mock-sa@example-project.iam.gserviceaccount.com"
    }
  }

  mock_resource "google_pubsub_topic" {
    defaults = {
      id = "projects/example-project/topics/orders"
    }
  }

  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
}

variables {
  project_id      = "example-project"
  region          = "us-central1"
  organization_id = "example-org"
  environment_id  = "example-env"
  services = {
    web = {
      name          = "web"
      port          = 8080
      cpu           = "1"
      memory        = "512Mi"
      min_instances = 0
      max_instances = 3
      ingress       = "public"
    }
    worker = {
      name          = "worker"
      port          = 8080
      cpu           = "1"
      memory        = "512Mi"
      min_instances = 0
      max_instances = 3
      ingress       = "private"
    }
  }
  jobs = {
    nightly = {
      name    = "nightly"
      cpu     = "1"
      memory  = "512Mi"
      command = []
      args    = []
    }
  }
}

run "no_topics_nothing_made" {
  command = plan

  assert {
    condition = (
      length(google_pubsub_topic.topics) == 0 &&
      length(google_pubsub_subscription.push) == 0 &&
      length(google_pubsub_subscription.pull) == 0 &&
      length(google_service_account.pubsub_push) == 0 &&
      length(google_service_account_iam_member.pubsub_token_creator) == 0 &&
      length(google_cloud_run_v2_service_iam_member.pubsub_push) == 0 &&
      length(google_cloud_run_v2_service.services["web"].template[0].containers[0].env) == 0 &&
      length(google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env) == 0
    )
    error_message = "An environment without topics must make nothing of Pub/Sub and give no workload a topic variable."
  }
}

run "topic_with_publishers" {
  command = plan

  variables {
    topics = {
      t1 = {
        name       = "orders"
        publishers = ["web", "nightly", "gone"]
      }
    }
  }

  assert {
    condition = (
      google_pubsub_topic.topics["t1"].name == "orders" &&
      google_pubsub_topic.topics["t1"].labels["managed-by"] == "soldeck" &&
      google_pubsub_topic.topics["t1"].labels["soldeck-env"] == var.environment_id &&
      output.native_names["t1"] == "orders"
    )
    error_message = "A topic is named as in Soldeck and carries Soldeck's ownership labels."
  }

  assert {
    condition = (
      toset(keys(google_pubsub_topic_iam_member.publisher)) == toset(["t1/service/web", "t1/job/nightly"]) &&
      google_pubsub_topic_iam_member.publisher["t1/service/web"].role == "roles/pubsub.publisher" &&
      google_pubsub_topic_iam_member.publisher["t1/service/web"].topic == "orders" &&
      google_pubsub_topic_iam_member.publisher["t1/job/nightly"].member == google_service_account.runtime["job/nightly"].member
    )
    error_message = "Each publisher that is a workload of the environment gets the publisher role on that topic only; a name that is none grants nothing."
  }

  assert {
    condition = (
      one([for e in google_cloud_run_v2_service.services["web"].template[0].containers[0].env : e.value if e.name == "SOLDECK_TOPIC_ORDERS"]) == "projects/example-project/topics/orders" &&
      one([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.value if e.name == "SOLDECK_TOPIC_ORDERS"]) == "projects/example-project/topics/orders" &&
      length(google_cloud_run_v2_service.services["worker"].template[0].containers[0].env) == 0
    )
    error_message = "A publisher gets the topic's full path in SOLDECK_TOPIC_<NAME>; other workloads get nothing."
  }

  assert {
    condition     = length(google_pubsub_subscription.push) == 0 && length(google_service_account.pubsub_push) == 0
    error_message = "A topic that pushes to no service makes no push account."
  }
}

run "push_to_a_service" {
  command = plan

  variables {
    topics = {
      t1 = {
        name = "order-events"
        push = [
          { service = "worker", path = "/pubsub/orders" },
          { service = "web" },
          { service = "nightly" },
        ]
      }
    }
  }

  assert {
    condition = (
      toset(keys(google_pubsub_subscription.push)) == toset(["t1/service/worker", "t1/service/web"]) &&
      google_pubsub_subscription.push["t1/service/worker"].push_config[0].push_endpoint == "https://worker-123456789012.us-central1.run.app/pubsub/orders" &&
      google_pubsub_subscription.push["t1/service/web"].push_config[0].push_endpoint == "https://web-123456789012.us-central1.run.app/" &&
      google_pubsub_subscription.push["t1/service/worker"].push_config[0].oidc_token[0].audience == "https://worker-123456789012.us-central1.run.app" &&
      google_pubsub_subscription.push["t1/service/worker"].push_config[0].oidc_token[0].service_account_email == google_service_account.pubsub_push[0].email
    )
    error_message = "Each service a topic pushes to gets a subscription that sends to its run.app address and path, signed in as the push account; a job gets none."
  }

  assert {
    condition = (
      startswith(google_pubsub_subscription.push["t1/service/worker"].name, "order-events-push-") &&
      length(google_pubsub_subscription.push["t1/service/worker"].name) == length("order-events-push-") + 12 &&
      google_pubsub_subscription.push["t1/service/worker"].name != google_pubsub_subscription.push["t1/service/web"].name &&
      google_pubsub_subscription.push["t1/service/worker"].topic == google_pubsub_topic.topics["t1"].id
    )
    error_message = "Push subscriptions have distinct names made of the topic's name and a hash, and belong to the topic."
  }

  assert {
    condition = (
      google_pubsub_subscription.push["t1/service/web"].ack_deadline_seconds == 60 &&
      google_pubsub_subscription.push["t1/service/web"].message_retention_duration == "604800s" &&
      google_pubsub_subscription.push["t1/service/web"].expiration_policy[0].ttl == "" &&
      google_pubsub_subscription.push["t1/service/web"].retry_policy[0].minimum_backoff == "10s" &&
      google_pubsub_subscription.push["t1/service/web"].retry_policy[0].maximum_backoff == "600s" &&
      length(google_pubsub_subscription.push["t1/service/web"].dead_letter_policy) == 0
    )
    error_message = "A push subscription has the fixed settings: 60 seconds, 7 days, never expires, 10 to 600 seconds between tries, no dead-letter topic."
  }

  assert {
    condition = (
      length(google_service_account.pubsub_push) == 1 &&
      startswith(google_service_account.pubsub_push[0].account_id, "sdp-") &&
      length(google_service_account.pubsub_push[0].account_id) == 30 &&
      toset(keys(google_cloud_run_v2_service_iam_member.pubsub_push)) == toset(["worker", "web"]) &&
      google_cloud_run_v2_service_iam_member.pubsub_push["worker"].role == "roles/run.invoker" &&
      google_cloud_run_v2_service_iam_member.pubsub_push["worker"].member == google_service_account.pubsub_push[0].member
    )
    error_message = "One push account per environment may call exactly the services topics push to."
  }

  assert {
    condition = (
      length(google_service_account_iam_member.pubsub_token_creator) == 1 &&
      google_service_account_iam_member.pubsub_token_creator[0].role == "roles/iam.serviceAccountTokenCreator" &&
      google_service_account_iam_member.pubsub_token_creator[0].member == "serviceAccount:service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com" &&
      google_service_account_iam_member.pubsub_token_creator[0].service_account_id == google_service_account.pubsub_push[0].name
    )
    error_message = "Pub/Sub's service agent may make tokens for the push account only."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.services["worker"].template[0].containers[0].env) == 0
    error_message = "A push target gets no variable: it receives messages as requests."
  }
}

run "pull_from_a_topic" {
  command = plan

  variables {
    topics = {
      t1 = {
        name    = "orders"
        pullers = ["worker", "nightly"]
      }
    }
  }

  assert {
    condition = (
      toset(keys(google_pubsub_subscription.pull)) == toset(["t1/service/worker", "t1/job/nightly"]) &&
      startswith(google_pubsub_subscription.pull["t1/job/nightly"].name, "orders-pull-") &&
      length(google_pubsub_subscription.pull["t1/job/nightly"].push_config) == 0 &&
      google_pubsub_subscription.pull["t1/job/nightly"].ack_deadline_seconds == 60 &&
      google_pubsub_subscription.pull["t1/job/nightly"].retry_policy[0].maximum_backoff == "600s"
    )
    error_message = "Each puller gets its own pull subscription of the topic, with the fixed settings."
  }

  assert {
    condition = (
      toset(keys(google_pubsub_subscription_iam_member.puller)) == toset(["t1/service/worker", "t1/job/nightly"]) &&
      google_pubsub_subscription_iam_member.puller["t1/job/nightly"].role == "roles/pubsub.subscriber" &&
      google_pubsub_subscription_iam_member.puller["t1/job/nightly"].subscription == google_pubsub_subscription.pull["t1/job/nightly"].name &&
      google_pubsub_subscription_iam_member.puller["t1/job/nightly"].member == google_service_account.runtime["job/nightly"].member
    )
    error_message = "A puller gets the subscriber role on its own subscription only."
  }

  assert {
    condition = (
      one([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.value if e.name == "SOLDECK_SUBSCRIPTION_ORDERS"]) == "projects/example-project/subscriptions/${google_pubsub_subscription.pull["t1/job/nightly"].name}" &&
      one([for e in google_cloud_run_v2_service.services["worker"].template[0].containers[0].env : e.value if e.name == "SOLDECK_SUBSCRIPTION_ORDERS"]) == "projects/example-project/subscriptions/${google_pubsub_subscription.pull["t1/service/worker"].name}" &&
      length(google_service_account.pubsub_push) == 0
    )
    error_message = "A puller gets its subscription's full path in SOLDECK_SUBSCRIPTION_<NAME>, and pulling needs no push account."
  }
}

run "reject_bad_topic_name" {
  command = plan

  variables {
    topics = {
      t1 = { name = "goog-orders" }
      t2 = { name = "ab" }
    }
  }

  expect_failures = [var.topics]
}

run "reject_two_topics_with_one_name" {
  command = plan

  variables {
    topics = {
      t1 = { name = "orders" }
      t2 = { name = "orders" }
    }
  }

  expect_failures = [var.topics]
}

run "reject_too_many_push_services" {
  command = plan

  variables {
    topics = {
      t1 = {
        name = "orders"
        push = [{ service = "a1" }, { service = "a2" }, { service = "a3" }, { service = "a4" }, { service = "a5" }, { service = "a6" }]
      }
    }
  }

  expect_failures = [var.topics]
}

run "reject_one_service_pushed_twice" {
  command = plan

  variables {
    topics = {
      t1 = {
        name = "orders"
        push = [{ service = "web" }, { service = "web", path = "/other" }]
      }
    }
  }

  expect_failures = [var.topics]
}

run "reject_bad_push_path" {
  command = plan

  variables {
    topics = {
      t1 = {
        name = "orders"
        push = [{ service = "web", path = "/hook?token=1" }]
      }
    }
  }

  expect_failures = [var.topics]
}

run "reject_too_many_pullers_and_bad_names" {
  command = plan

  variables {
    topics = {
      t1 = {
        name    = "orders"
        pullers = ["a1", "a2", "a3", "a4", "a5", "a6"]
      }
      t2 = {
        name       = "events"
        publishers = ["Not_A_Name"]
      }
    }
  }

  expect_failures = [var.topics]
}

run "reject_more_than_twenty_topics" {
  command = plan

  variables {
    topics = { for index in range(21) : "t${index}" => { name = "topic-${index}" } }
  }

  expect_failures = [var.topics]
}
