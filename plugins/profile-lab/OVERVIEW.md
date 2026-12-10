# Profile Lab

Profile Lab evaluates named saved agent profiles in the background and automatically promotes challengers when matched screening and independent confirmation meet the configured policy. Confirmed regressions or operational failures trigger rollback.

The server runs without an open app or a human agent turn. It refreshes host catalogs, launches isolated review sessions, scores concrete behavioral evidence, and persists jobs, attempts, budget reservations, incumbent snapshots and reasons in local SQLite. Ambiguous evidence retains the incumbent. Evaluation is separate from Cheapskate's reactive turn failover.

Configure approved profile IDs, provider and permission templates, pinned fixture hashes, cadence and budgets in the host-local configuration. macOS and Paseo 0.19.1 or newer are required for the supplied OS isolation wrapper. Existing authenticated providers supply inference. Providers receive review inputs and the saved system prompt; hidden answers and scoring state remain local. Keep private fixtures outside this package and explicitly restrict their approved providers.

The starter fixtures are synthetic examples, not a representative production benchmark. Add private independent cases before trusting broad role changes. Cost telemetry is sometimes unavailable; the default policy requires it for promotion. A run reservation limits scheduling but cannot enforce a vendor billing ceiling. The installed SDK has no atomic config comparison API; immediate checks detect ordinary edits but cannot eliminate an in-flight competing writer race. This limitation is described in the README.
