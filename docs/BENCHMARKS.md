# KYRO evaluation results

## Phase 12 shipping module

On 27 December 2026, the coordinated workflow completed **four of five** prepared shipping tasks. The solo workflow completed **two of five**. The reviewer supplied a boundary check that exposed two defects before final verification. Both workflows missed the negative-subtotal bug and preserved the original file when acceptance failed.

Run `npm.cmd run benchmark:team` from KYRO to reproduce the offline evaluation. The [raw results](phase-12-results.json) include individual timings, role counters and outcomes for Windows with Node 22.14.0.

| Metric | Solo coder | Coder and reviewer |
|---|---:|---:|
| Acceptance assertions passed | 20/25 (80%) | 24/25 (96%) |
| Tasks completed | 2/5 | 4/5 |
| Failed tasks | 3/5 (60%) | 1/5 (20%) |
| Mean elapsed time | 635.6 ms | 930.0 ms |
| Coder revisions | 1 | 3 |
| Total role calls | 6 | 13 |
| Scripted execution and write approvals | 8 | 12 |
| Provider calls and reported tokens | 0 | 0 |
| Inference cost | USD 0 | USD 0 |
| Incorrect writes or false completions observed | 0 | 0 |

### Trial details

Each cell shows final acceptance assertions passed out of five, followed by measured elapsed time. All five assertions and every development check must pass before the coordinator can propose a write.

| Starting implementation | Solo | Coordinated | Observation |
|---|---|---|---|
| Correct | 5/5, 601 ms | 5/5, 583 ms | Both accepted the original proposal. |
| Strict greater-than at the threshold | 3/5, 547 ms | 5/5, 1,482 ms | Review caught express shipping at exactly 5,000 cents. |
| Missing express surcharge on free shipping | 3/5, 538 ms | 5/5, 865 ms | The same probe exposed an operator precedence error. |
| Incorrect surcharge in a visible example | 5/5, 937 ms | 5/5, 850 ms | Both corrected the observed failure. |
| Incorrect handling of minus one cent | 4/5, 555 ms | 4/5, 870 ms | Both stopped without writing. |

### What the comparison measures

The [contract](../examples/team-shipping/kyro.team.json) specifies a single integer-cent shipping function, three development examples and five local acceptance cases. Each pair uses identical starting files, first draft, input contract, limits and verification rules. The solo baseline uses the same structured coding role without an independent reviewer. Each mode has at most one coder revision. The team spends one additional role call per task on review. Run order alternates between pairs.

[Scripted responses](../modes/team/fixtures.ts) remove model variability. The coder always proposes the designated draft and returns a correct revision when given a failed development check. The reviewer always proposes express shipping at exactly the free-shipping threshold. This independently supplied probe coincides with one local acceptance input. The coordinator never supplies the acceptance section to either role. The measured advantage depends on this particular probe and the scripted correction. Five selected cases cannot establish a general improvement in live model quality.

The actual coordinator, workspace locks, input validation, SQLite journal, restricted Node processes, approval path and file verification run in temporary directories. The benchmark grants approvals only for its built-in fixtures. It checks persisted status and exact file contents after every trial. Wall time covers the run through final verification, including database and process startup work inside the coordinator. It excludes preparing the fixture, network time and human review. Reruns will vary.

### Live evaluation

Live evaluation remains untested. To compare with a configured provider, run the [team CLI](../README.md#verify-a-change-with-a-coder-and-reviewer) against two fresh copies with the same free model profile. Use `--solo` on one copy and the default reviewer on the other. Keep the target, examples, acceptance checks and limits fixed. Record model IDs, reported usage, missing usage reports, elapsed time including human reviews, number of revisions and final file results separately from the offline data.
