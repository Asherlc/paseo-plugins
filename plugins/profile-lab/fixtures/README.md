# Synthetic review suite v1

`review-v1.json` is original, synthetic public code written for Profile Lab. It contains four screening cases and eight independent confirmation cases: access control, retry boundaries, zero-valued page indexes, tenant isolation, session expiry, fee arithmetic, inventory boundaries, comparator direction and clean controls. Its companion SHA-256 file pins every input and hidden answer. The loader requires the configured digest to match; a changed suite is a new evidence population.

Only the public brief, context, diff and response contract are sent to the evaluated profile. The daemon retains the `truth` object and validators. Never put this directory, scorer source, state, or private suites in an evaluated agent's working directory. A filesystem sandbox is required for profiles with tools; a workspace path alone does not isolate hidden answers.

A finding must identify the file, exact changed line and quote, and provide a concrete JSON counterexample with the original and modified return values. Trusted bounded validators verify those values. They do not execute model-produced code, snippets, commands or regexes. Valid repeated findings count once; duplicates and incorrect claims count as false positives. Known defects left unreported lower recall. Clean controls measure noise. The reported explanation is retained as untrusted prose and does not earn correctness credit. This is a deliberately narrow behavioral benchmark, not a claim that arbitrary free-form reviews can be graded deterministically.

Malformed or free-form outputs are marked uncertain. They cannot support promotion. No language-model judge is used in v1, so model-written rubric manipulation cannot persuade a judge to promote itself. Unknown inputs in private finite probe tables are also uncertain; add independent probes and rerun rather than accepting an unverified claim.

## Private local suites

Store private JSON outside the checkout, with directory mode 0700 and file mode 0600. Configure its absolute path and SHA-256 digest. Every private case should specify `allowedProviders` so it cannot be sent to an unapproved backend. The daemon intersects these with the role's provider allowlist. Do not commit proprietary diffs, local host configuration or results.

Use the same top-level `{id, version, cases}` schema as `review-v1.json`. Each case has a globally unique id within the suite, partition `screen` or `confirm`, original brief, complete diff, source file path, context, and hidden `truth`. Both partitions are required. Use independent underlying behaviors in confirmation, not cosmetic copies of the screen cases.

For custom behaviors use `truth.validator: "probe-table"` and a hidden `probes` array of `{input, expected, actual}` entries. Include a representative finite input domain in the public brief so a reviewer can supply a verifiable witness without knowing hidden answers. Each probe must be independently established against the original and changed code. The daemon performs strict JSON equality and never executes validators from the private file. Inputs absent from the table are uncertain and block promotion. Use clean cases with `truth.clean: true`, and mark material defects with `material: true`; severity weights are 1 (minor), 2 (major), 3 (critical). No outputs or truth should be included in the public context.
