variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "organization_id" {
  type = string
}

variable "environment_id" {
  type = string
}

# The Soldeck install that applies this environment. Added to resource labels as
# `soldeck-install`. Empty (the default) leaves the label out, so callers that do not pass it plan
# exactly as before.
variable "install_id" {
  type    = string
  default = ""

  validation {
    condition     = can(regex("^([a-z0-9][a-z0-9_-]{0,62})?$", var.install_id))
    error_message = "install_id must be empty or a valid GCP label value."
  }
}

variable "service_image" {
  type    = string
  default = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "job_image" {
  type    = string
  default = "us-docker.pkg.dev/cloudrun/container/job"
}

variable "services" {
  type = map(object({
    external_database_json = optional(string)
    cloud_sql_instances    = optional(set(string), [])
    external_private_tcp   = optional(bool, false)
    name                   = string
    port                   = number
    cpu                    = string
    memory                 = string
    max_concurrency        = optional(number)
    request_timeout        = optional(string)
    min_instances          = number
    max_instances          = number
    ingress                = string
    # Public: grant allUsers roles/run.invoker on the service. Requires public ingress.
    allow_unauthenticated = optional(bool, false)
    # CPU stays allocated between requests (instance-based billing). False: CPU only while a request
    # is handled (request-based billing).
    cpu_always_allocated = optional(bool, false)
    # Domains served for this service by the environment's HTTPS load balancer: lowercase host names.
    # Any domain in the environment creates the load balancer (one address, shared by all of them),
    # with a Google-managed certificate per domain. Requires public ingress: the load balancer
    # reaches Cloud Run from Google's front end, which internal ingress refuses.
    domains = optional(set(string), [])
    # A Cloud DNS managed zone of this project. When set, the A record of each domain of this
    # service is created in it, pointing at the load balancer's address. Null: the person creates
    # the records where the domain's DNS is hosted.
    dns_zone = optional(string)
    # The service answers only on its domains: Cloud Run ingress accepts internal traffic and the
    # load balancer, so the run.app address refuses requests from the internet. Needs a domain, and
    # no invokers: a caller is given the run.app address, which would refuse it.
    domains_only = optional(bool, false)
    # Firewall rules of the service's domains: one Cloud Armor policy on its load balancer backend
    # (firewall.tf). Rules are tried in order, the first that matches decides, and `otherwise` decides
    # the rest. Each rule matches addresses or ranges (`match` "ip", `ranges`) or countries (`match`
    # "country", `countries` as ISO 3166-1 alpha-2 codes). `rate_limit`: requests a minute one client
    # address may make that the rules let through; the rest get 429 until the minute ends. Null: no
    # firewall. Needs a domain.
    firewall = optional(object({
      rules = optional(list(object({
        action    = string
        match     = string
        ranges    = optional(list(string), [])
        countries = optional(list(string), [])
      })), [])
      otherwise  = string
      rate_limit = optional(number)
    }))
    # Caching on the service's domains: Cloud CDN on its load balancer backend (cdn.tf).
    # `cache_mode` "CACHE_ALL_STATIC" caches static files and what the service marks cacheable, keeping
    # a copy `default_ttl` seconds when the service says nothing; "USE_ORIGIN_HEADERS" caches only what
    # the service marks, for as long as it says, and takes no `default_ttl`. Null: no caching. Needs a
    # domain, a public service (allow_unauthenticated) and no firewall: a cached copy is answered
    # without the service or the firewall seeing the request.
    cdn = optional(object({
      cache_mode  = string
      default_ttl = optional(number)
    }))
    # Names of other services of this Environment that may call this one. Each one's runtime
    # service account gets roles/run.invoker on this service only, and the address of this service
    # in SOLDECK_SERVICE_URL_<NAME>. With internal ingress each caller is also attached to the
    # environment's private network, which reaches run.app privately ("Calls to Internal services" in main.tf).
    # A name with no service in this Environment grants nothing.
    invokers = optional(set(string), [])
    # Variables, by name, that get this service's own address: its deterministic run.app URL, known
    # before the service exists (an app such as n8n reads its public address from them).
    own_url_env = optional(set(string), [])
    # The name of the revision the template has now (a Soldeck deploy names it). Set by the runner
    # only for a service whose plan would otherwise clear just that name; null in every other case.
    revision = optional(string)
    # Plain environment variables set in Soldeck. Secrets are injected separately from bound Secrets.
    env = optional(list(object({
      name  = string
      value = string
    })), [])
    # Variables someone set on the live service outside Soldeck (Cloud Console, gcloud). The runner
    # reads them before planning and passes them back unchanged, so an apply never removes them.
    # Each is a plain value, or a Secret Manager reference (secret and version) exactly as Cloud Run returned it.
    kept_env = optional(list(object({
      name    = string
      value   = optional(string)
      secret  = optional(string)
      version = optional(string)
    })), [])
  }))
  default = {}

  validation {
    condition = alltrue([
      for service in values(var.services) : (
        (length(service.domains) == 0 || service.ingress == "public")
        && alltrue([for domain in service.domains : length(domain) <= 64 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", domain))])
        && (service.dns_zone == null || (length(service.domains) > 0 && can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", service.dns_zone))))
      )
    ])
    error_message = "A service with domains must use public ingress, each domain must be a lowercase host name of at most 64 characters, and a DNS zone needs at least one domain."
  }

  validation {
    condition = (
      length(flatten([for service in values(var.services) : tolist(service.domains)])) == length(toset(flatten([for service in values(var.services) : tolist(service.domains)])))
      && length(flatten([for service in values(var.services) : tolist(service.domains)])) <= 15
    )
    error_message = "A domain belongs to one service, and an environment's load balancer serves at most 15 domains."
  }

  validation {
    condition     = alltrue([for service in values(var.services) : !service.domains_only || length(service.domains) > 0])
    error_message = "A service that answers only on its domains needs at least one domain."
  }

  validation {
    condition     = alltrue([for service in values(var.services) : !service.domains_only || length(service.invokers) == 0])
    error_message = "A service that answers only on its domains cannot have invokers: they call its run.app address, which would refuse them."
  }

  # The limits of packages/core/src/service-firewall.ts: Cloud Armor takes at most 10 ranges in one
  # rule and 5 parts in one expression.
  validation {
    condition = alltrue([
      for service in values(var.services) : service.firewall == null ? true : (
        length(service.domains) > 0
        && length(service.firewall.rules) <= 10
        && contains(["allow", "block"], service.firewall.otherwise)
        && (service.firewall.otherwise == "allow" || anytrue([for rule in service.firewall.rules : rule.action == "allow"]))
        && (service.firewall.rate_limit == null || try(floor(service.firewall.rate_limit) == service.firewall.rate_limit && service.firewall.rate_limit >= 10 && service.firewall.rate_limit <= 10000, false))
        && alltrue([
          for rule in service.firewall.rules : contains(["allow", "block"], rule.action) && (
            rule.match == "ip"
            ? length(rule.ranges) >= 1 && length(rule.ranges) <= 10 && length(rule.countries) == 0
            && alltrue([for range in rule.ranges : can(cidrhost(strcontains(range, "/") ? range : (strcontains(range, ":") ? "${range}/128" : "${range}/32"), 0))])
            : rule.match == "country" && length(rule.countries) >= 1 && length(rule.countries) <= 5 && length(rule.ranges) == 0
            && alltrue([for code in rule.countries : can(regex("^[A-Z]{2}$", code))])
          )
        ])
      )
    ])
    error_message = "Firewall rules need a domain and at most 10 rules; each rule allows or blocks 1 to 10 addresses or ranges, or 1 to 5 two-letter country codes; something must be allowed; and the rate limit is a whole number from 10 to 10000 requests a minute."
  }

  # The limits of packages/core/src/service-cdn.ts.
  validation {
    condition = alltrue([
      for service in values(var.services) : service.cdn == null ? true : (
        length(service.domains) > 0 && service.allow_unauthenticated && service.firewall == null && (
          service.cdn.cache_mode == "USE_ORIGIN_HEADERS"
          ? service.cdn.default_ttl == null
          : service.cdn.cache_mode == "CACHE_ALL_STATIC" && try(
            floor(service.cdn.default_ttl) == service.cdn.default_ttl && service.cdn.default_ttl >= 60 && service.cdn.default_ttl <= 86400, false
          )
        )
      )
    ])
    error_message = "Caching needs a domain, a public service and no firewall; its cache_mode is CACHE_ALL_STATIC with a default_ttl of 60 to 86400 whole seconds, or USE_ORIGIN_HEADERS without one."
  }

  validation {
    condition     = alltrue([for service in values(var.services) : !service.allow_unauthenticated || service.ingress == "public"])
    error_message = "A service open to unauthenticated callers must use public ingress."
  }

  validation {
    condition = alltrue([
      for service in values(var.services) : (
        !contains(service.invokers, service.name)
        && length(service.invokers) <= 20
      )
    ])
    error_message = "Services that may call a service must be other services, and are at most 20."
  }

  validation {
    condition = alltrue([
      for service in values(var.services) : (
        length(service.env) <= 100
        && length(service.env) == length(toset([for variable in service.env : variable.name]))
        && alltrue([for variable in service.env : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", variable.name)) && upper(variable.name) != "PORT" && !startswith(upper(variable.name), "SOLDECK_") && !startswith(upper(variable.name), "CLOUD_RUN_") && !startswith(upper(variable.name), "K_") && !startswith(upper(variable.name), "X_GOOGLE_")])
        && alltrue([for variable in service.kept_env : (variable.secret == null) != (variable.value == null)])
        && length(service.own_url_env) <= 10
        && alltrue([for name in service.own_url_env : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", name)) && upper(name) != "PORT" && !startswith(upper(name), "SOLDECK_") && !startswith(upper(name), "CLOUD_RUN_") && !startswith(upper(name), "K_") && !startswith(upper(name), "X_GOOGLE_")])
      )
    ])
    error_message = "Service environment variables must be unique, valid names that Cloud Run and Soldeck do not reserve, each kept variable must be either a value or a secret reference, and at most 10 variables may get the service's own address."
  }

  # The CPU and memory pairs Cloud Run accepts, as Soldeck offers them (cpuMemoryProblem in
  # packages/core/src/managed-resources.ts): more memory needs more CPUs (4Gi and 8Gi need 2,
  # 16Gi needs 4, 32Gi needs 8), and 4 CPUs need at least 2Gi, 8 CPUs at least 4Gi.
  validation {
    condition = alltrue([
      for workload in values(var.services) : try(
        lookup({ "512Mi" = 1, "1Gi" = 1, "2Gi" = 1, "4Gi" = 2, "8Gi" = 2, "16Gi" = 4, "32Gi" = 8 }, workload.memory, 99) <= tonumber(workload.cpu)
        && lookup({ "512Mi" = 512, "1Gi" = 1024, "2Gi" = 2048, "4Gi" = 4096, "8Gi" = 8192, "16Gi" = 16384, "32Gi" = 32768 }, workload.memory, 0)
        >= lookup({ "1" = 512, "2" = 512, "4" = 2048, "8" = 4096 }, workload.cpu, 65536),
        false
      )
    ])
    error_message = "Use 1, 2, 4 or 8 CPUs and 512Mi to 32Gi of memory in a pair Cloud Run accepts: 4Gi and 8Gi need 2 CPUs, 16Gi needs 4, 32Gi needs 8, and 4 CPUs need at least 2Gi, 8 CPUs at least 4Gi."
  }
}

variable "jobs" {
  type = map(object({
    external_database_json = optional(string)
    cloud_sql_instances    = optional(set(string), [])
    external_private_tcp   = optional(bool, false)
    name                   = string
    cpu                    = string
    memory                 = string
    command                = list(string)
    args                   = list(string)
    schedule               = optional(string)
    # The tz database name Cloud Scheduler reads the schedule in. Null: Etc/UTC. Only with a schedule.
    time_zone = optional(string)
    # Plain environment variables. Secrets are injected separately from bound Secrets.
    env = optional(list(object({
      name  = string
      value = string
    })), [])
    # Variables someone set on the live job outside Soldeck (Cloud Console, gcloud). The runner reads
    # them from the refreshed plan and passes them back unchanged, so an apply never removes them.
    # Each is a plain value, or a Secret Manager reference (secret and version) exactly as Cloud Run returned it.
    kept_env = optional(list(object({
      name    = string
      value   = optional(string)
      secret  = optional(string)
      version = optional(string)
    })), [])
    # Null keeps the Cloud Run defaults (3 retries, 10 minute task timeout).
    max_retries  = optional(number)
    task_timeout = optional(string)
  }))
  default = {}

  validation {
    condition = alltrue([
      for job in values(var.jobs) : (
        (job.max_retries == null ? true : (job.max_retries >= 0 && job.max_retries <= 10 && floor(job.max_retries) == job.max_retries))
        && (job.task_timeout == null ? true : can(regex("^[1-9][0-9]{0,4}s$", job.task_timeout)))
        && length(job.env) <= 100
        && length(job.env) == length(toset([for variable in job.env : variable.name]))
        && alltrue([for variable in job.env : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", variable.name)) && !startswith(upper(variable.name), "SOLDECK_") && !startswith(upper(variable.name), "CLOUD_RUN_")])
        && alltrue([for variable in job.kept_env : (variable.secret == null) != (variable.value == null)])
      )
    ])
    error_message = "Job retries must be 0-10, task timeouts whole seconds, environment variables unique, valid names that Cloud Run and Soldeck do not reserve, and each kept variable either a value or a secret reference."
  }

  # The CPU and memory pairs Cloud Run accepts, as Soldeck offers them (cpuMemoryProblem in
  # packages/core/src/managed-resources.ts): more memory needs more CPUs (4Gi and 8Gi need 2,
  # 16Gi needs 4, 32Gi needs 8), and 4 CPUs need at least 2Gi, 8 CPUs at least 4Gi.
  validation {
    condition = alltrue([
      for workload in values(var.jobs) : try(
        lookup({ "512Mi" = 1, "1Gi" = 1, "2Gi" = 1, "4Gi" = 2, "8Gi" = 2, "16Gi" = 4, "32Gi" = 8 }, workload.memory, 99) <= tonumber(workload.cpu)
        && lookup({ "512Mi" = 512, "1Gi" = 1024, "2Gi" = 2048, "4Gi" = 4096, "8Gi" = 8192, "16Gi" = 16384, "32Gi" = 32768 }, workload.memory, 0)
        >= lookup({ "1" = 512, "2" = 512, "4" = 2048, "8" = 4096 }, workload.cpu, 65536),
        false
      )
    ])
    error_message = "Use 1, 2, 4 or 8 CPUs and 512Mi to 32Gi of memory in a pair Cloud Run accepts: 4Gi and 8Gi need 2 CPUs, 16Gi needs 4, 32Gi needs 8, and 4 CPUs need at least 2Gi, 8 CPUs at least 4Gi."
  }

  validation {
    condition = alltrue([
      for job in values(var.jobs) : job.time_zone == null || (
        job.schedule != null && can(regex("^[A-Z][A-Za-z0-9_+-]*(/[A-Z][A-Za-z0-9_+-]*){0,2}$", job.time_zone)) && length(job.time_zone) <= 64
      )
    ])
    error_message = "A job's time zone needs a schedule and must be a time zone database name such as Europe/Berlin."
  }
}

variable "databases" {
  type = map(object({
    name                     = string
    database_version         = string
    tier                     = string
    storage_gb               = number
    bound_workloads          = set(string)
    availability_type        = optional(string, "ZONAL")
    preferred_zone           = optional(string)
    backup_enabled           = optional(bool, true)
    backup_start_time        = optional(string, "03:00")
    backup_retention_count   = optional(number, 7)
    point_in_time_recovery   = optional(bool, false)
    disk_autoresize          = optional(bool, true)
    disk_autoresize_limit_gb = optional(number, 0)
    iam_auth_enabled         = optional(bool, false)
    max_connections          = optional(number)
    log_min_duration_ms      = optional(number)
    pg_stat_statements       = optional(bool)
    deletion_protection      = optional(bool, false)
    database_flags           = optional(map(string), {})
    # Flags someone set on the live instance outside Soldeck (Cloud Console, gcloud), by name. The
    # runner reads them from the refreshed plan and passes them back unchanged, so an apply never
    # removes them. Never a flag Soldeck sets now or set at its last apply.
    kept_flags = optional(map(string), {})
    # The same for each read replica, by replica name.
    replica_kept_flags = optional(map(map(string)), {})
    read_replicas = optional(list(object({
      name              = string
      region            = optional(string)
      tier              = string
      storage_gb        = number
      availability_type = optional(string, "ZONAL")
    })), [])
  }))
  default = {}

  validation {
    condition = alltrue([
      for db in values(var.databases) : length(db.database_flags) <= 16 && alltrue([
        for name, value in db.database_flags : try(
          contains(["work_mem", "maintenance_work_mem"], name)
          && length(value) <= 128 && can(regex("^[1-9][0-9]*$", value))
          && tonumber(value) >= (name == "work_mem" ? 64 : 1024) && tonumber(value) <= 2147483647,
          false
        )
      ])
    ])
    error_message = "Custom flags must be canonical decimal work_mem or maintenance_work_mem values within their supported ranges."
  }

  validation {
    condition = alltrue([
      for db in values(var.databases) : !startswith(db.database_version, "MYSQL_") || (
        length(db.database_flags) == 0 && db.log_min_duration_ms == null && db.pg_stat_statements == null
      )
    ])
    error_message = "Custom memory flags, slow query logging and statement tracking are PostgreSQL settings. MySQL databases do not have them."
  }

  # The Cloud SQL version also names the engine: POSTGRES_13 to POSTGRES_18, MYSQL_8_0 or MYSQL_8_4.
  validation {
    condition = alltrue([
      for db in values(var.databases) : (
        can(regex("^(POSTGRES_(1[3-8])|MYSQL_8_[04])$", db.database_version))
        && contains(["micro", "small", "medium", "large", "xlarge"], db.tier)
        && db.storage_gb >= 10 && db.storage_gb <= 65536 && floor(db.storage_gb) == db.storage_gb
        && (db.availability_type == "ZONAL" || (db.availability_type == "REGIONAL" && db.tier != "micro" && db.point_in_time_recovery))
        && (!db.point_in_time_recovery || db.backup_enabled)
        && (db.preferred_zone == null ? true : can(regex("^${var.region}-[a-z]$", db.preferred_zone)))
      )
    ])
    error_message = "Use PostgreSQL 13-18 or MySQL 8.0 or 8.4, a supported tier, 10-65536 GB storage, and a zone in the environment region. Regional availability requires a dedicated tier and point-in-time recovery. Point-in-time recovery requires automated backups."
  }

  validation {
    condition = alltrue([
      for db in values(var.databases) : (
        can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", db.backup_start_time))
        && db.backup_retention_count >= 1 && db.backup_retention_count <= 365
        && floor(db.backup_retention_count) == db.backup_retention_count
        && (db.disk_autoresize || db.disk_autoresize_limit_gb == 0)
        && (db.disk_autoresize_limit_gb == 0 || (db.disk_autoresize_limit_gb >= db.storage_gb && db.disk_autoresize_limit_gb <= 65536))
        && floor(db.disk_autoresize_limit_gb) == db.disk_autoresize_limit_gb
        && (db.max_connections == null ? true : (floor(db.max_connections) == db.max_connections && (startswith(db.database_version, "MYSQL_")
          ? db.max_connections >= 1 && db.max_connections <= 100000
        : db.max_connections >= 14 && db.max_connections <= 262140)))
        && (db.log_min_duration_ms == null ? true : (db.log_min_duration_ms >= -1 && db.log_min_duration_ms <= 2147483647 && floor(db.log_min_duration_ms) == db.log_min_duration_ms))
      )
    ])
    error_message = "Check backup time and retention count, storage limit (must be 0 when automatic storage increases are disabled), and database flag ranges."
  }

  validation {
    condition = alltrue([
      for db in values(var.databases) : (
        length(db.read_replicas) == 0 || (
          db.backup_enabled && db.point_in_time_recovery && alltrue([
            for replica in db.read_replicas : (
              can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", replica.name))
              && replica.name != db.name
              && contains(["small", "medium", "large", "xlarge"], replica.tier)
              && replica.storage_gb >= db.storage_gb && replica.storage_gb <= 65536 && floor(replica.storage_gb) == replica.storage_gb
              && contains(["ZONAL", "REGIONAL"], replica.availability_type)
              && (replica.region == null ? true : can(regex("^[a-z]+-[a-z]+[0-9]$", replica.region)))
            )
          ])
        )
      )
    ])
    error_message = "Read replicas require primary automated backups and point-in-time recovery, valid unique names, dedicated tiers (small, medium, large or xlarge), integer storage >= primary storage, valid availability type, and a valid GCP region."
  }

  validation {
    condition = length(concat(
      [for db in values(var.databases) : db.name],
      flatten([for db in values(var.databases) : [for replica in db.read_replicas : replica.name]])
      )) == length(toset(concat(
        [for db in values(var.databases) : db.name],
        flatten([for db in values(var.databases) : [for replica in db.read_replicas : replica.name]])
    )))
    error_message = "Primary database and read replica instance names must be unique across the Environment."
  }
}

variable "database_deletion_protection" {
  type    = bool
  default = false
}

# The environment's private network and subnet exist already (the worker reads that from the
# stored state). They then stay, whatever needs them now: Cloud Run keeps a detached workload's
# address in the subnet for an hour or two, so deleting the subnet in the change that detaches it
# always fails. They cost nothing; a teardown deletes them, and waits for Google if it has to.
# False (the default) changes nothing for an environment without them.
variable "keep_private_network" {
  type    = bool
  default = false
}

variable "secrets" {
  type = map(object({
    name            = string
    bound_workloads = set(string)
    has_value       = optional(bool, false)
    version         = optional(string)
    # The variable name a bound service or job sees the secret under, by workload name, when it is
    # not the default named after the secret. A workload without an entry gets the default.
    variables = optional(map(string), {})
  }))
  default = {}

  validation {
    condition = alltrue([
      for secret in values(var.secrets) : alltrue([
        for workload, variable in secret.variables : (
          contains(secret.bound_workloads, workload)
          && can(regex("^[A-Za-z_][A-Za-z0-9_]*$", variable))
          && upper(variable) != "PORT" && !startswith(upper(variable), "SOLDECK_") && !startswith(upper(variable), "CLOUD_RUN_")
          && !startswith(upper(variable), "K_") && !startswith(upper(variable), "X_GOOGLE_")
        )
      ])
    ])
    error_message = "A secret's variable names must be for workloads it is bound to, and valid names that Cloud Run and Soldeck do not reserve."
  }
}

variable "buckets" {
  type = map(object({
    name            = string
    storage_class   = string
    bound_workloads = set(string)
    # User labels. Soldeck's own labels are merged on top and always win.
    labels = optional(map(string), {})
    # Null leaves versioning unmanaged (buckets created before Soldeck managed it).
    versioning               = optional(bool)
    public_access_prevention = optional(string, "enforced")
    # Each set value adds a Delete lifecycle rule.
    lifecycle_delete_after_days           = optional(number)
    lifecycle_noncurrent_versions_to_keep = optional(number)
    # Lifecycle rules someone added to the live bucket outside Soldeck (Cloud Console, gcloud), in
    # their order. The runner reads them from the refreshed plan and passes them back unchanged, so an
    # apply never removes them. Never a rule of a kind Soldeck sets (delete after days, keep noncurrent
    # versions) while Soldeck sets that kind now or set it at its last apply.
    kept_lifecycle_rules = optional(list(object({
      action = object({
        type          = string
        storage_class = optional(string)
      })
      condition = object({
        age                                     = optional(number)
        created_before                          = optional(string)
        custom_time_before                      = optional(string)
        days_since_custom_time                  = optional(number)
        days_since_noncurrent_time              = optional(number)
        matches_prefix                          = optional(list(string))
        matches_storage_class                   = optional(list(string))
        matches_suffix                          = optional(list(string))
        noncurrent_time_before                  = optional(string)
        num_newer_versions                      = optional(number)
        send_age_if_zero                        = optional(bool)
        send_days_since_custom_time_if_zero     = optional(bool)
        send_days_since_noncurrent_time_if_zero = optional(bool)
        send_num_newer_versions_if_zero         = optional(bool)
        with_state                              = optional(string)
      })
    })), [])
  }))
  default = {}

  validation {
    condition = alltrue([
      for bucket in values(var.buckets) : (
        contains(["enforced", "inherited"], bucket.public_access_prevention)
        && alltrue([for key in keys(bucket.labels) : !startswith(key, "soldeck") && !startswith(key, "goog") && key != "managed-by"])
        && (bucket.lifecycle_delete_after_days == null ? true : (bucket.lifecycle_delete_after_days >= 1 && bucket.lifecycle_delete_after_days <= 3650))
        && (bucket.lifecycle_noncurrent_versions_to_keep == null ? true : (
          bucket.versioning == true && bucket.lifecycle_noncurrent_versions_to_keep >= 1 && bucket.lifecycle_noncurrent_versions_to_keep <= 100
        ))
      )
    ])
    error_message = "Bucket public access prevention must be enforced or inherited, labels must not use reserved soldeck/goog/managed-by keys, and lifecycle limits must be in range (noncurrent version limits need versioning)."
  }
}

# Pub/Sub topics (pubsub.tf), by Soldeck resource id. Workloads are named as in Soldeck: a name that
# is not a service (push) or a service or job (publishers, pullers) of this environment makes nothing.
variable "topics" {
  type = map(object({
    name       = string
    publishers = optional(set(string), [])
    push = optional(list(object({
      service = string
      path    = optional(string, "/")
    })), [])
    pullers = optional(set(string), [])
  }))
  default = {}

  validation {
    condition = length(var.topics) <= 20 && alltrue([
      for topic in values(var.topics) : (
        can(regex("^[a-z]([a-z0-9-]{0,46}[a-z0-9])?$", topic.name)) && length(topic.name) >= 3 && !startswith(topic.name, "goog")
      )
    ])
    error_message = "An environment has at most 20 topics, each named with 3 to 48 lowercase letters, numbers or hyphens, starting with a letter, ending with a letter or number, and not starting with goog."
  }

  validation {
    condition     = length([for topic in values(var.topics) : topic.name]) == length(toset([for topic in values(var.topics) : topic.name]))
    error_message = "Topic names must be unique within the environment."
  }

  validation {
    condition = alltrue([
      for topic in values(var.topics) : (
        length(topic.publishers) <= 20 && length(topic.push) <= 5 && length(topic.pullers) <= 5
        && length(topic.push) == length(toset([for target in topic.push : target.service]))
        && alltrue([for name in concat(tolist(topic.publishers), tolist(topic.pullers), [for target in topic.push : target.service]) : can(regex("^[a-z]([a-z0-9-]{0,46}[a-z0-9])?$", name))])
      )
    ])
    error_message = "A topic has at most 20 publishers, 5 services it pushes to (each once) and 5 pullers, named as services and jobs are."
  }

  validation {
    condition = alltrue([
      for topic in values(var.topics) : alltrue([
        for target in topic.push : startswith(target.path, "/") && length(target.path) <= 200 && !can(regex("[?#[:space:][:cntrl:]]", target.path))
      ])
    ])
    error_message = "A push path starts with /, has at most 200 characters, and has no ? or # or spaces."
  }
}

# Alerts (monitoring.tf), by Soldeck resource id. The target is named as in Soldeck: a name that is
# not a resource of this environment of that kind makes nothing. `threshold` is the one the alert
# uses (Soldeck fills in the condition's default), only for conditions that take one.
variable "alerts" {
  type = map(object({
    name        = string
    target_type = string
    target_name = string
    condition   = string
    threshold   = optional(number)
    path        = optional(string, "/")
    emails      = set(string)
  }))
  default = {}

  validation {
    condition = length(var.alerts) <= 20 && alltrue([
      for alert in values(var.alerts) : can(regex("^[a-z]([a-z0-9-]{0,46}[a-z0-9])?$", alert.name)) && can(regex("^[a-z]([a-z0-9-]{0,46}[a-z0-9])?$", alert.target_name))
    ])
    error_message = "An environment has at most 20 alerts, each and its target named with up to 48 lowercase letters, numbers or hyphens, starting with a letter and ending with a letter or number."
  }

  validation {
    condition     = length([for alert in values(var.alerts) : alert.name]) == length(toset([for alert in values(var.alerts) : alert.name]))
    error_message = "Alert names must be unique within the environment."
  }

  validation {
    condition = alltrue([
      for alert in values(var.alerts) : lookup({
        uptime     = "service"
        error_rate = "service"
        latency    = "service"
        failed_run = "job"
        cpu        = "database"
        memory     = "database"
        disk       = "database"
      }, alert.condition, "") == alert.target_type
    ])
    error_message = "An alert's condition must be one of uptime, error_rate or latency for a service, failed_run for a job, and cpu, memory or disk for a database."
  }

  validation {
    condition = alltrue([
      for alert in values(var.alerts) : (
        contains(["uptime", "failed_run"], alert.condition) ? alert.threshold == null
        : alert.threshold != null && floor(alert.threshold) == alert.threshold && (
          alert.condition == "latency" ? alert.threshold >= 100 && alert.threshold <= 60000 : alert.threshold >= 1 && alert.threshold <= 100
        )
      )
    ])
    error_message = "An uptime or failed-run alert has no threshold; a latency threshold is a whole number of milliseconds from 100 to 60000, and every other threshold a whole percent from 1 to 100."
  }

  validation {
    condition = alltrue([
      for alert in values(var.alerts) : (
        (alert.condition == "uptime" || alert.path == "/")
        && startswith(alert.path, "/") && length(alert.path) <= 200 && !can(regex("[?#\"\\\\[:space:][:cntrl:]]", alert.path))
      )
    ])
    error_message = "Only an uptime alert has a path, which starts with /, has at most 200 characters, and has no ? or # or spaces."
  }

  validation {
    condition = alltrue([
      for alert in values(var.alerts) : length(alert.emails) >= 1 && length(alert.emails) <= 5 && alltrue([
        for email in alert.emails : length(email) <= 254 && can(regex("^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$", email))
      ])
    ])
    error_message = "An alert emails 1 to 5 addresses, each in lowercase."
  }
}

# The environment and its application as people name them, for the text of the alerts. Null when
# Soldeck does not send it: the text then says "this environment".
variable "environment_label" {
  type = object({
    environment = string
    application = string
  })
  default = null
}
