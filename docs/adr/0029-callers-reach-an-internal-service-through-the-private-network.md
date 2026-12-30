# Callers Reach an Internal Service Through the Private Network

**Status:** Accepted (2026-12-30).

An Internal service can name other services of its environment that may call it. Each caller is attached to the environment's private network, and a private DNS zone for `run.app` on that network sends its calls to Google over Private Google Access, so Cloud Run counts them as internal. The caller's code does not change: same address, same ID token.

## Decision

- **Private Google Access and a private DNS zone, not all traffic through the network.** Google documents two ways for one Cloud Run service to reach another that has internal ingress: route all of the caller's traffic through a VPC network, or keep private-ranges-only egress, turn on Private Google Access on the subnet and make `run.app` resolve to `private.googleapis.com` (`199.36.153.8/30`). The first needs Cloud NAT for the caller to reach the internet at all, which is a fixed charge of tens of dollars a month and a change to every outbound request. The second leaves the caller's other traffic alone and costs one DNS zone.
- **The records are Google's own recipe.** A records at `run.app.` with the four addresses, and a CNAME from `*.run.app.` to it. There is no IPv6 record: the subnet has no IPv6 range.
- **The zone covers every `run.app` name, for every workload on the network.** A zone for one service's host name is not possible, because a private zone for `run.app` answers the whole name. Workloads on the network (callers, and services and jobs bound to a database) therefore reach all `run.app` addresses, also public ones in other projects, by Google's private route. `private.googleapis.com` serves all of them.
- **The network exists when it is needed for calls, without the database parts.** The network and subnet are created for a database or for an Internal service with callers. The private address range and service connection that Cloud SQL needs are still created only for a database.
- **Only what needs the network is attached.** A caller of an Internal service gets Direct VPC egress. The called service gets none, and a caller of an Authenticated or Public service still calls over the internet as before.
- **Identity is unchanged.** A caller still gets the invoker role on that one service and its address in a variable, and still sends an ID token. An Internal service is never opened to everyone.
- **Nothing changes for an existing environment** until an Internal service there gets a caller. The subnet already had Private Google Access on.
- **The Cloud DNS API is a requirement of this change only**, asked for and turned on in the same step as other APIs a change needs.

## Consequences

- An environment with an Internal service that has callers pays for one private DNS zone, about $0.20 a month, shown in the cost lines.
- Giving a service its first Internal service to call, or taking the last away, gives the caller a new revision, because its network connection changes.
- Each instance of an attached service uses addresses of the environment's `/24` subnet. Many callers with high instance limits can use it up.
- Removing the last caller removes the zone, its records and the invoker grant, and detaches the caller. The network and subnet stay until the environment is torn down, also after the last database goes: Cloud Run holds a detached service's address in the subnet for an hour or two, so deleting the subnet in the same change always failed (found live). The worker tells the module the network exists from the stored state (`keep_private_network`); an environment that never had the network still gets none. A teardown deletes them and waits for Google as before.
- Turning the Cloud DNS API off in Soldeck does not yet warn that the zone needs it, and an apply interrupted while the zone is being created is not recovered automatically: the next apply reports that the zone already exists.
- Still not offered: callers for a service that answers only on its domains, jobs as callers, callers from another environment, and Shared VPC or an existing network.
