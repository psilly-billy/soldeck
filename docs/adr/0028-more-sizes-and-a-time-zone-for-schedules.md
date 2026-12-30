# More Sizes, and a Time Zone for Job Schedules

**Status:** Accepted (2026-12-30).

Services and jobs can have 4 or 8 CPUs and up to 32 GiB of memory, databases and read replicas can be `large` or `xlarge`, and a job's schedule can run in a time zone other than UTC. Sizes stay a short list of presets.

## Decision

- **Presets, not free numbers.** A person still picks from a list. Cloud Run and Cloud SQL accept many more values, but a list keeps the form short, lets the price table cover every choice, and lets the preview say a size in one word. The lists grow: CPUs `1`, `2`, `4`, `8`; memory `512Mi` to `32Gi` in doublings; database tiers `micro`, `small`, `medium`, `large` (4 vCPU, 15 GB), `xlarge` (8 vCPU, 30 GB).
- **One rule for which CPU and memory go together.** `cpuMemoryProblem` in `packages/core` holds Cloud Run's table (more memory needs more CPUs, and 4 or 8 CPUs need a minimum of memory), and the forms, both parsers, the agent's tool and the OpenTofu module's check all follow it. Before, the single rule was written out in several places and the job parser did not check the pair at all.
- **1 CPU with 4 GiB stays refused.** Google allows it. Soldeck has always asked for 2 CPUs with 4 GiB, so no saved service or job has that pair, and keeping the refusal changes nothing for anyone. It can be lifted on its own later.
- **No 6 CPUs.** Cloud Run offers it; the list doubles instead, so 32 GiB needs 8 CPUs here.
- **The new database tiers are the same machine family as `small` and `medium`.** They are dedicated-core custom machines (`db-custom-4-15360`, `db-custom-8-30720`), offered in every region and for both engines, and priced per vCPU and per GB like the two below them. Read replicas take every tier except `micro`, as before.
- **A schedule's time zone is an optional field of the job, and UTC is stored as nothing.** A job saved before this has no `timeZone` and runs in `Etc/UTC`, exactly as it did. Choosing UTC in the form also stores nothing, so two jobs with the same settings always compare equal and an existing environment plans to no change. A time zone without a schedule is refused.
- **A time zone is checked by asking the runtime, not a list.** The name must have the shape of a tz database name and be one the JavaScript time zone data knows. The list offered in the form comes from the runtime and differs a little between Node.js versions; a check against it would give different answers on different computers and would refuse older alias names that Cloud Scheduler still takes.
- **Cloud Scheduler keeps the clock.** Soldeck passes the name on and computes no run times itself: the next run shown is the one Google reports. Daylight saving is therefore Google's behaviour, including a run skipped or repeated on the night the clock moves.
- **Blueprints keep their defaults.** A blueprint may now be launched with any database tier, and still starts at the one it named.

## Consequences

- A larger size can fail when it is applied even though Soldeck accepted it, when the project's Cloud Run CPU or memory quota in that region is too small for the CPU count times the instance limit. Soldeck does not read quotas; Google's refusal is shown as it is.
- An alias name that the JavaScript data knows and Cloud Scheduler does not would pass Soldeck's check and be refused by Google on apply. None is known.
- A schedule in a zone with daylight saving can skip or repeat a run once a year. UTC remains the default for that reason.
- The records copy goes from format 7 to 8, because the job spec gained a field and an older Soldeck could not rebuild the new sizes. A format 7 copy still reads. There is no database migration.
- Sizes outside the lists, 6 CPUs, memory between the doublings and Cloud SQL's shared-core `db-g1-small` are still not offered.
