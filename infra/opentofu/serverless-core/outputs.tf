output "native_names" {
  value = merge(
    { for id, resource in google_cloud_run_v2_service.services : id => resource.name },
    { for id, resource in google_cloud_run_v2_job.jobs : id => resource.name },
    { for id, resource in google_sql_database_instance.databases : id => resource.name },
    { for id, resource in google_secret_manager_secret.secrets : id => resource.secret_id },
    { for id, resource in google_storage_bucket.buckets : id => resource.name },
    { for id, resource in google_pubsub_topic.topics : id => resource.name },
  )
}

output "workload_service_accounts" {
  value = {
    for key, account in google_service_account.runtime : key => account.account_id
  }
}

output "database_read_replicas" {
  value = {
    for key, replica in google_sql_database_instance.read_replicas : key => {
      name                 = replica.name
      master_instance_name = replica.master_instance_name
      region               = replica.region
    }
  }
}

output "load_balancer_address" {
  value = local.has_lb ? google_compute_global_address.lb[0].address : null
}
