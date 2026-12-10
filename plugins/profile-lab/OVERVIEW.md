# Profile Lab

Profile Lab uses published code-review scores to prioritize challengers for named saved agent profiles. It promotes a challenger after matched confirmation clears the configured policy and rolls it back after confirmed regressions or operational failures.

The server runs without an open app. It refreshes host catalogs, reads published Kodus and Ironbee scores, and launches isolated review sessions. It uses GitHub ReviewBench's scorer for public confirmation cases and stores jobs, spend reservations, and decisions in local SQLite. Ambiguous evidence retains the incumbent.

Configure approved profiles, model mappings, the pinned ReviewBench checkout, a judge credential, and budgets on the host. macOS and Paseo 0.19.1 or newer are required for process isolation. Reviewers receive the review input and saved system prompt. The approved upstream judge evaluates public findings against the reference answers and reserves spend separately. Private fixtures use the local scorer and their configured provider restrictions.

The synthetic examples support a model-free smoke test. Promotion uses observed usage from the tested profiles. A reservation limits scheduling and can differ from the vendor bill. The installed SDK lacks atomic config updates, so edits to any saved profile can be overwritten during the final write window. Avoid running other profile-writing automation concurrently.
