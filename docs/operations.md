# Owl-Agent operations

## Data path

Set `OWL_DATA_DIR` to an absolute path for a deployment that must keep durable state
outside the checkout. SQLite (`owl.sqlite`), WAL files, `server.log`, PID/state files,
uploads, `app-settings.json`, and connector metadata are stored under that one
directory. New connector Tokens are kept in the project `.env` with mode `600`;
`secrets.json` is retained only as a legacy encrypted Vault that can be migrated.
Knowledge, rules, and worktrees remain under `OWL_ROOT` because they are
user-managed project state.

Older releases used `<OWL_ROOT>/.owl-data` for settings and connector secrets. On first
use, Owl copies only a missing known file into the selected data directory. It leaves
the source untouched and never overwrites a destination file. Verify the destination
with `./bin/owl doctor --json` before archiving the legacy directory.

## Automatic push

Automatic push is off by default for each Project. Turn it on in the Project settings
after confirming the base branch has an upstream (`branch.<base>.remote` and
`branch.<base>.merge`). When a Work completes, Owl pushes only that base branch to
the configured upstream. Owl never force-pushes. A rejected push leaves the Work
completed and creates an alert with the Git reason; integrate remote changes or
resolve the hook or credential issue, then push manually as needed.

## Backup and restore

1. Stop the server: `./bin/owl stop`.
2. Copy the complete `OWL_DATA_DIR` to a protected backup location. Preserve file
   permissions and include SQLite WAL files if they exist.
3. Restore into a new directory, set `OWL_DATA_DIR` to it, and restore the project
   `.env` as well when connector access is needed.
4. Run `./bin/owl doctor --strict`; only switch production back after the checks pass.

Existing encrypted connector Vaults can be migrated once by explicitly setting
`OWL_SECRET_PASSPHRASE`; normal startup never prompts for it. Never commit `.env`
or print Token values in shell debug output. The Typesafe API key is currently stored
in the protected settings JSON for compatibility and is returned through the API only
in masked form.

## Data retention

Owl removes data that nothing reads after a Work ends, so `owl.sqlite` and `data/` grow only with the records that stay.

- Test runs: the output of a passed test file is not stored. Only failed files keep their output tail.
- Finished Works: when a Work completes or is cancelled, and for every finished Work at startup, Core clears delivered outbox rows, clone-use rows of completed Tasks, review verification reports, every report but each Task's latest, and the payloads of `test_run.completed`, `agent.started` and the report and usage of `agent.exited`. Work, Task and event rows stay. To keep everything, set the `work_data_retention` row of the `settings` table to `{"enabled": false}`.
- Artifacts: files under `data/artifacts` are removed 14 days after their Work ended. Core checks once an hour.
- Temp files: config files that Core hands to agent CLIs live in one `owl-process-*` directory per process under the system temp directory, and are removed when no launch uses them or when the process exits.
- Agent runs: each run gets its own TMPDIR (`owl-run-*`) and a mark in its environment (`OWL_RUN_MARK`). When the run ends, Core stops the process group and any marked process that left it, and removes the TMPDIR.

SQLite reuses freed pages but does not shrink the file by itself. To shrink it, stop the server, back up `owl.sqlite`, and run `sqlite3 owl.sqlite "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"`. Upgrading to 0.16.0 runs one VACUUM at the first startup, which can take a few minutes on a large database.

## Standalone connector account IDs

Connector Account IDs belong to a provider. `node apps/connectors/dist/cli.js
--slack` and `--discord` accept the legacy `OWL_CONNECTOR_ACCOUNT_ID` for
backward compatibility, while `OWL_SLACK_CONNECTOR_ACCOUNT_ID` and
`OWL_DISCORD_CONNECTOR_ACCOUNT_ID` take precedence. `--all` requires both
provider-specific variables; a shared `OWL_CONNECTOR_ACCOUNT_ID` alone is
rejected to prevent a Slack account from being sent to Discord or vice versa.

## Rule files

Rules live in `<OWL_ROOT>/rules/**/*.yaml`. Each file has `level` (`absolute`,
`system`, `role` or `project`), `role` only when `level: role` (one of `advisor`, `manager`,
`designer`, `worker`, `reviewer`, `librarian`, `curator`), and a `rules` list. A rule is a
`block_command` (`id`, `pattern`, optional `message`), a `block_path` (`id`,
`pattern`, optional `mode` of `read`, `write` or `both`, optional `message`) or an
`instruction` (`id`, `text`). Unknown keys, a `block_command` pattern that is more
than one simple command, and a rule id used twice are errors. Work rules are not
files; they are stored on the Work.

A project rule file is `rules/project/{project_id}.yaml` with `level: project` and
a `rules` list. It may hold only `instruction` rules; a `block_command` or
`block_path` makes the file fail to load. Its rules reach every role of that
Project's Works and the Advisor in that Project's window. They do not reach other
Projects' Works, Works without a Project or the global window. Git does not track
`rules/project/`.

Every agent receives one line per rule as `[level] text` (a block rule's text is
its message), ordered absolute → system → role → project, followed by the Work's rules as
`[work] text`. Identical lines appear once. Role rules reach only that role; project rules are described above.

Owl refuses to start when any rule file is invalid and names each file, line and
reason. After startup, rule files are reloaded when they change. A reload with an
invalid file keeps the last valid rule set in use — commands and paths are still
checked against it, and no tool is disabled — and the Owner receives one
`system.alert` per distinct failure, then one more when the files are fixed.

## Rule proposal approvals

As Owner, open `/owl/rules/approvals` and review each proposal's text, scope, and
sources. Select **Approve** to install a rule or **Reject** to dismiss the proposal.
Legacy policy proposals require the same review and approval, including proposals
from files tagged `owner-approved`.

## Learning job retries

Learning jobs retry automatically up to 3 attempts. If a job reaches `failed`, inspect
the reported error and resolve its cause, then retry it as Owner with
`POST /api/v1/learning-jobs/{job_id}/retry`. A retry returns the job to `pending`,
resets `attempts` to 0, clears `last_error`, and keeps already processed lessons so
they are not emitted again.

## Learning and knowledge defaults

The values below are initial defaults, not acceptance thresholds. Observe the listed
signals before changing them.

| Setting | Initial value | Monitor and review condition |
|---|---:|---|
| Pipeline debounce (`LearningPipelineOptions.debounce_ms`) | 5_000 ms | If enqueues for one Work commonly arrive after the debounce and return a job to `pending` because `payload_version` changed (many second passes in `result_json`), increase it. If the delay from Work completion to proposal display is operationally noticeable, decrease it. |
| Periodic timer (Core `learningTimer`) | 300_000 ms (5 minutes) | If timer runs usually find no `pending` jobs (aggregate this in logs), increase it. If many jobs wait for the timer instead of being processed by `requestRun` (`created_at` to `processed_at` exceeds 1 minute), investigate `requestRun` before shortening the interval. |
| Stale-running recovery (`stale_running_ms`) | 600_000 ms (10 minutes) | If `processed_at - updated_at` for normal jobs approaches 10 minutes, increase it. If recovery after a crash takes too long, decrease it; recorded `processed` work and proposal sources prevent duplicate output. |
| Retry limit (`max_attempts`) | 3 | If many `failed` jobs later succeed through `retryJob`, indicating transient errors, increase it. If most fail 3 times with the same error, keep the value and fix the cause. |
| Jobs per processing batch (`batch_size`) | 5 | If at least `batch_size` jobs remain `pending` after the periodic timer runs, increase it. |
| Rule proposal source threshold (`RULE_PROPOSAL_MIN_SOURCES`) | 2 | If useful proposals remain in `pending` waiting for a second source, lower the constant to 1. If proposals with two sources still have a high rejection rate, raise it. If code changes become burdensome, a settings API would be needed; none exists today. |
| Knowledge injection limits (`settings.knowledge`) | `max_notes` 3 / `max_tokens` 1500 / `per_note_tokens` 600 / `max_characters` 4000 | If the difference in `TokenUsage.input_tokens` with and without injection greatly exceeds the estimate, review the token-estimate multiplier. If knowledge-related `remaining_issues`/`findings` are absent while costs increase, reduce the limits. If `render` consistently returns fewer `notes` than `select` because of truncation, increase them. |
| Injection hard caps (§6.1 limits) | 10 / 4000 / 1500 / 12000 | Reconsider if requested settings repeatedly reach these caps. |
| Relevance thresholds (`min_score`; topic match) | 3; 3 or more with a score difference of 2 | If unrelated injections or incorrect note merges become common in manual review of injected notes or note merges, raise the thresholds. If notes for the same topic fragment into many new notes, lower them. |

`RULE_PROPOSAL_MIN_SOURCES = 2` is a code constant: a validated proposal with two
sources can enter `awaiting_approval`. Approval remains an operator action;
the threshold does not install rules automatically.

## Worker self-verification, completion gate and review limits

### Three verification layers (Worker / Core / Reviewer)

| Layer | Role | Output | Implementation |
|---|---|---|---|
| Worker (evidence) | Checks each criterion itself and writes the evidence; runs `check_commands` and records the results. It does not decide pass or fail | `report.verification` | `packages/agent-runtime/src/worker.ts`, `protocol.ts` |
| Core (mechanical judgement) | Runs the completion gate, `check_commands`, the Core test run and the type policy itself. The Worker's claim is attached only as `worker_verification_passed`; passing `check_commands` results are kept in `verification.check_commands` | `verification` of `verification.completed` (`check_commands`, `commands`, `type_policy`, `test_run`) | `task-completion-gate.ts`, `workflow-engine.ts` (`verifyByTaskType`), `task-verification-policy.ts`, `core-test-run.ts` |
| Reviewer (semantic judgement) | Judges meaning, design and rules against the acceptance criteria. It does not repeat the mechanical checks Core already passed (`Review.core_checks`, `Review.core_tests`) | verdict and findings | `packages/agent-runtime/src/reviewer.ts` |

Rule: evidence generation belongs to the Worker, deterministic judgement to Core, and semantic
judgement to the Reviewer. Do not ask the Reviewer for deterministic checks or Core for semantic ones.

A Task is completed in only two places (`packages/core/src/state-reducer.ts`):

1. `reduceTask` on `verification.completed` (pass, and no review required).
2. `review.passed` followed by a successful merge (`integrationResult`).

The engine only writes events; it never decides completion.

### Task flow

- `running`: the Worker implements the Task, finalizes it, and verifies its own result.
  When it reports success, Core runs the completion gate
  (`evaluateWorkerCompletion` in `packages/core/src/task-completion-gate.ts`, called from
  `packages/core/src/workflow-engine.ts`) before the `agent.exited` transition.
- `verifying`: the gate has passed. Core verification runs here, then Core routes the review
  (see "Review routing"); the Reviewer runs only when the routing says it is required. A passing
  gate replaces neither Core verification nor a required review.

### Report schema 1.1.0 and legacy reports

New Worker reports use `schema_version` `1.1.0` (`REPORT_SCHEMA_VERSION` in
`packages/agent-runtime/src/types.ts`). `verification` has this shape:

```
verification: {
  status: "passed" | "failed" | "blocked",   // blocked = the check could not be run
  method: string,
  acceptance: [{ criterion_id, criterion, status, evidence }],
  checks: [{ name, status, evidence }],
  integration_check: { status, evidence, required? } | null
}
```

A 1.0.0 report (`verification: { passed: boolean, method }`,
`LEGACY_REPORT_SCHEMA_VERSION`) is read-only: reports already stored stay readable, but a new
agent run that returns 1.0.0 is rejected (`packages/agent-runtime/src/protocol.ts`). A stored 1.0.0
report never goes through the gate.

### Completion gate

agent-runtime checks the report itself before the gate runs. `validateReportEnvelope` rejects a malformed
report, `correctReportSemantics` lowers a contradictory `success` (not passed, `needs_replanning`, a question, a
Hybrid delegation without a passed `integration_check`) to `partial`, and a `goal_unmet` without a reason is
rejected. The gate looks only at what Core knows. It fails when either holds. The failure is recorded as a
deterministic failure (`retry_allowed: true`) with `gate_reasons`, and the Task does not reach `verifying`.

| Condition | `error_key` |
|---|---|
| Subagents were observed, the Worker declared `own_subagents_used`, or (outside Hybrid) it delegated children, and `integration_check` is missing or not `passed` | `hybrid_integration_verification_missing` |
| A child run is not finished, or a dispatched child is not listed in `delegation.delegated` | `worker_children_incomplete` |

When both apply, the recorded key is `hybrid_integration_verification_missing`. Events recorded before this change can
still carry the older keys (`worker_completion_gate_failed`, `worker_verification_failed` and others).

### Worker AND Core verification

Both must pass. The Worker's own `verification` is a claim, not proof: agent-runtime
checks that it is complete and honest (a contradictory success is lowered to partial). Core and the Reviewer then
verify independently (Core verification always runs; the Reviewer runs when the routing requires it); the Reviewer prompt (`packages/agent-runtime/src/reviewer.ts`) treats the
evidence as a claim to check, and marks a `passed` that was not actually verified, or that rests
only on a child agent's report, as a major finding. Neither side's pass alone completes a Task.
A Task whose review the routing skipped is completed by the Worker gate and Core verification,
and the Work is still verified as a whole (see "Work integration verification").

### Review limits

Settings key `review_limits` (`packages/shared/src/review-limit-settings.ts`; read by
`reviewLimits` in `packages/core/src/review-limits.ts`; `GET`/`PUT /api/v1/settings/review-limits`):

| Field | Default | Meaning |
|---|---|---|
| `plan_review_rounds` | 2 | plan-local: rejected reviews one plan may get before the Task fails; the count resets when the Manager replans |
| `total_review_attempts` | 6 | total: valid Reviewer verdicts one Task may use across all replans (`tasks.total_review_attempts`) |

`total_review_attempts` must be an integer greater than `plan_review_rounds` (PUT is rejected
otherwise); an invalid stored value falls back to the default. Every valid verdict, pass or not,
is counted and the count survives a replan. When a non-pass verdict makes the count equal to the
limit, the Task fails and goes to the Manager. When it exceeds the limit, the Task moves to
`judgement_waiting` and a Core decision is opened for the Owner (the Work waits too only when no other Task can proceed; see "Progress guard and prerequisite waits"). The Task is never passed
automatically (`packages/core/src/state-reducer.ts`, the total review attempt limit).

### Fixer escalation

Settings key `fixer_escalation` (`packages/shared/src/fixer-escalation-settings.ts`; read by
`fixerEscalation` in `packages/core/src/fixer-escalation.ts`; `GET`/`PUT /api/v1/settings/fixer-escalation`):

| Field | Default | Meaning |
|---|---|---|
| `after_review_rejections` | 2 | Verification failures plus Reviewer rejections (`fix_required` or `replan_required`) of a non-design Task, counted together, after which the Fixer role takes the next fix (integer 1–100) |

The Task records the combined verification-failure and rejection count in `tasks.review_rejections` and the count at which it moved
to the Fixer in `tasks.fixer_escalated_rejections`; its Agent runs record `agent_runs.worker_tier`
(`standard` or `fixer`). Once set, the Fixer keeps the Task until it completes: replans, refunds and
Owner answers do not return it to the Worker. The next Task starts with the Worker again. Design Tasks
are never moved to the Fixer (they escalate to the Lead Designer). The Fixer's model and effort are
the `fixer` role in the model settings (default `claude-opus-5-5`, effort `high`). An invalid stored
value falls back to the default with a warning.

### Reviewer fixes

Settings key `reviewer_fix` (`packages/shared/src/reviewer-fix-settings.ts`; `GET`/`PUT /api/v1/settings/reviewer-fix`; **Settings → Reviewer fixes**):

| Field | Default | Meaning |
|---|---|---|
| `max_changed_lines` | 30 | Largest fix (added + deleted lines) the Reviewer may make itself (integer 0–1000) |
| `max_changed_files` | 3 | Largest number of files the Reviewer may fix itself (integer 0–100) |

Either value at 0 turns Reviewer fixes off. When fixes are allowed, the Reviewer gets a permit (`fix_permit` in `reviewer.started`) with the limits and the files it may edit, and may fix the blocking findings itself instead of sending the Task back, but only when it can fix all of them. It reports each edit in `fixes`. Core then measures the change and runs the tests (`packages/core/src/reviewer-fix.ts`). It keeps the fix when it is inside the limits, touches only the permitted files, matches the report and the tests pass; otherwise it restores the Task worktree and the Task is sent back as usual. The Work detail page shows the kept fixes and the reason for each undone fix on the Task row.

A finding whose `caused_by_change` is `true` (a defect the Task's own change introduced) is stored as major, whatever its scope.

### Remake limits

A replan that replaces a failed Task (`replaces`) records a lineage: `tasks.lineage_root_task_id`
(NULL = the Task is its own root), `tasks.lineage_generation` and `tasks.replaces_task_ids_json`
(`packages/core/src/task-lineage.ts`, migration 039). The per-Task limits above do not carry over
to a replacement Task, so a lineage has its own limits. Settings key `remake_limits`
(`packages/shared/src/remake-limit-settings.ts`; read by `remakeLimits` in
`packages/core/src/remake-limits.ts`; `GET`/`PUT /api/v1/settings/remake-limits`; PUT takes all five fields):

| Field | Default | Meaning |
|---|---|---|
| `lineage_review_attempts` | 9 | valid Reviewer verdicts (pass or not) totalled over a lineage, including generations that only synced the base branch (they have no limit of their own) |
| `lineage_worker_runs` | 10 | Worker/Designer launches that ran to an end (completed or failed) over a lineage, including base-sync-only generations |
| `lead_review_rejections` | 1 | Reviewer rejections of Lead Designer output over a lineage before Core stops remaking the design (integer 1–100) |
| `verification_paths` | tests, fixtures, snapshots, `scripts/verify*` globs | paths that count as verification, not functional code |
| `checked_task_types` | `code`, `config` | Task types whose remakes are classified as functional or verification-only in the Owner brief's history |

A missing or invalid stored value falls back to the default per field. A stored row from an older
version may still carry `non_functional_remakes`, `base_sync_lineage_review_attempts` or
`base_sync_lineage_worker_runs`; reads skip them with a warning, and PUT rejects a body that
carries them. The stored `review_limits`
(`plan_review_rounds`, `total_review_attempts`) are independent and unchanged.

When a limit is reached:

- At replan time (`Core.applyRemakeGate`): no new Task is created and the Manager is not called.
  The failed Task becomes `judgement_waiting`, and an open Core Decision names the
  limit, the numbers and the lineage history. The Work becomes `judgement_waiting` only when no
  other Task can proceed; otherwise it keeps running. A replan the Owner asked for is not gated.
- At a Reviewer verdict (reducer lineage review-attempt limit): when the verdicts of the whole lineage reach
  `lineage_review_attempts` on a failing verdict, the Task moves to `judgement_waiting` with the
  same Decision instead of failing into a replan. Base-sync-only generations count in the same
  total.
- Lead Designer rejections: when a `design` Task escalated to the Lead Designer is rejected
  `lead_review_rejections` times over the lineage, Core stops remaking the design and records a
  design stop; the Manager receives it with the Owner's answer on the next replan.

Core still measures content hashes at each Task verification (`task_change_measurements`) to
label each generation in the Decision history as functional or verification-only. The label stops
nothing by itself: a lineage is stopped only by the limits above.

### Attempt limits

All settings that cap a number of tries, in one place. "Source" is the line that holds the default
in `packages/shared/src/`. Each row's details are in the section named in the last column; this
table does not replace them.

| Setting key.field | Default | Source | What it counts | Details |
|---|---|---|---|---|
| `review_limits.plan_review_rounds` | 2 | `review-limit-settings.ts:12` | rejected reviews of one plan (resets on replan) | [Review limits](#review-limits) |
| `review_limits.total_review_attempts` | 6 | `review-limit-settings.ts:12` | valid Reviewer verdicts of one Task across replans | [Review limits](#review-limits) |
| `fixer_escalation.after_review_rejections` | 2 | `fixer-escalation-settings.ts:14` | verification failures plus Reviewer rejections of a Task before the Fixer takes over | [Fixer escalation](#fixer-escalation) |
| `remake_limits.lineage_review_attempts` | 9 | `remake-limit-settings.ts:21` | valid Reviewer verdicts over a remake lineage, including generations that only take in the base (no separate limit) | [Remake limits](#remake-limits) |
| `remake_limits.lineage_worker_runs` | 10 | `remake-limit-settings.ts:22` | finished Worker/Designer launches over a lineage, including generations that only take in the base (no separate limit) | [Remake limits](#remake-limits) |
| `remake_limits.lead_review_rejections` | 1 | `remake-limit-settings.ts:23` | Reviewer rejections of Lead Designer output over a lineage | [Remake limits](#remake-limits) |
| `auto_recovery.limit` | 2 | `auto-recovery-settings.ts:12` | automatic recoveries per reason before a Decision is opened (0 = off); also the Manager replans after a failed Work integration verification | [Progress guard](#progress-guard-and-prerequisite-waits) |
| `progress_guard.no_progress_limit` | 3 | `progress-guard-settings.ts:31` | consecutive "no progress" results of one Task | [Progress guard](#progress-guard-and-prerequisite-waits) |
| `progress_guard.process_wait_max_count` | 3 | `progress-guard-settings.ts:35` | process waits a Worker may start per Task line | [Progress guard](#progress-guard-and-prerequisite-waits) |
| `progress_guard.external_blocker_limit` | 2 | `progress-guard-settings.ts:37` | Worker-reported external blockers sent to the Manager per lineage | [Progress guard](#progress-guard-and-prerequisite-waits) |
| `progress_guard.partial_limit` | 3 | `progress-guard-settings.ts:38` | plain partial Worker reports per lineage | [Progress guard](#progress-guard-and-prerequisite-waits) |
| `progress_guard.decision_explanation_rewrites_max` | 2 | `progress-guard-settings.ts:40` | rewrites asked for a Decision explanation that failed a check | [Decision text checks](#checking-the-texts-of-decision-explanations-decision_text_checks) |
| `progress_guard.plan_rejection_attempts_max` | 3 | `progress-guard-settings.ts:41` | Manager calls per round for a plan Core rejects | [Progress guard](#progress-guard-and-prerequisite-waits) |

**Fixer and plan review limit.** `fixer_escalation.after_review_rejections` (2) and
`review_limits.plan_review_rounds` (2) have the same value. A plan whose Task fails after
`plan_review_rounds` rejected reviews reaches the Fixer only for its last allowed attempt, so the Fixer
gets one run per plan. This is the Owner's intent. The limit cleanup left both values, the Fixer's
one-run-per-plan limit and the Owner escalation when the Fixer cannot fix it unchanged.

### Progress guard and prerequisite waits

Settings key `progress_guard` (`packages/shared/src/progress-guard-settings.ts`; read by
`progressGuard` in `packages/core/src/progress-guard.ts`). It is written through
`Core.setProgressGuardSettings()` (all six fields at once;
an out-of-range value is rejected). There is no HTTP route or Settings screen for the settings themselves.
A plan that Core rejects for a missing field or a format error (`auto_recovery.criteria_relaxations`, `rule_applicability`, the reason for rewriting a criterion, an Owner criterion not carried over word for word, a plan quality warning) goes back to the Manager with the reason in `previous_output_feedback`, up to `plan_rejection_attempts_max` Manager calls per round (1 to 10, default 3), before the auto-recovery and then the Decision.
A missing or invalid stored value falls back to the default per field.

| Field | Default | Range | Meaning |
|---|---|---|---|
| `no_progress_limit` | 3 | integer 1–100 | consecutive "no progress" results of one Task before Core stops and asks the Owner |
| `prerequisite_check_interval_seconds` | 60 | integer 10–86400 | seconds between evaluations of one waiting Task's conditions |
| `prerequisite_max_wait_hours` | 72 | integer 1–8760 | hours a Task may wait; the deadline is fixed when the wait starts |
| `prerequisite_sync_base` | true | true / false | merge the base branch into the Work branch when a wait is released; applies only to a Work with a Project and a wait whose conditions include `work` or `base_branch` (a `task`- or `owner`-only wait never syncs) |
| `process_wait_max_count` | 3 | integer 0–20 | times a Worker may leave a long process running (`pending_process`) per Task line before Core asks the Owner via a Decision (the Task goes `judgement_waiting`; no failure is counted); 0 disables process waits |
| `process_wait_max_hours` | 6 | integer 1–72 | hours one process wait may last; the deadline is fixed when the wait starts |

**No-progress limit.** `tasks.no_progress_count` (migration 040) goes up by one each time a Task
fails into a Manager replan. It returns to 0 when the Task completes or the Owner answers its
Decision, and when the Owner resumes a prerequisite wait; it is kept when a wait starts and when a
wait is released by its conditions. When the count has reached `no_progress_limit`, Core does not
call the Manager or launch the Worker: the Task becomes `judgement_waiting` (and the Work too when no other Task can proceed), a Core
Decision is opened (choices: run again, or cancel the Work) and the Owner is notified. Answering
"run again" resets the count and passes the Owner's text to the next Worker.

**Entering a prerequisite wait.** When the Manager's replan of a failed Task carries `wait_for`
(reason plus conditions: `task` / `work` in another Work, `base_branch` with paths, or `owner`),
Core records it (`tasks.prerequisite_json`, migration 041) and the Task goes to `waiting`. The
Manager and the Worker are not started for it while it waits. All conditions must hold (AND).

**Leaving it.**
- Conditions hold: Core checks each waiting Task at most every `prerequisite_check_interval_seconds`,
  and at once when a Task or Work it names completes or a Work is merged into the base branch. When
  all conditions hold, the mark is cleared, the base branch is merged if `prerequisite_sync_base`
  allows (Project Work, and the wait has a `work` or `base_branch` condition), and the Task is an ordinary `waiting` Task again (it becomes `ready` once its `depends_on` are completed).
- Owner resume: `Core.resumePrerequisiteWait(taskId, …)` clears the mark, sets the count to 0 and
  passes the Owner's message to the next Worker; the same base sync rule applies first, and a conflict or failure aborts the resume and keeps the wait. A wait with an `owner` condition ends only this way.
  The HTTP route is `POST /api/v1/tasks/{id}/prerequisite/resume` (Owner only; optional `message`).
- Limit reached: when the deadline (`prerequisite_max_wait_hours`) passes, a condition can never be
  met (target cancelled or gone), or the base merge conflicts, Core opens a Decision, the Task and the
  Work (when nothing else can proceed) become `judgement_waiting` and the Owner is notified.

**Process wait.** A Worker that must run a long process (a dry-run, a long build) starts it detached,
writes a log and a done file inside the worktree, and reports `partial` with `pending_process`
(`description`, `command`, `log_path`, `done_path`, `pid`, `expected_minutes`). Core moves the Task
`running → waiting` (`task.process_wait_started`) without calling the Manager, so
`no_progress_count`, the failure counters and `lineage_worker_runs` are not consumed; the run is
excluded from the lineage count. The `process` condition is released when the done file exists or the
pid is gone, then the Worker is relaunched with `context.process_wait` and its previous report. The
deadline (`process_wait_max_hours`) or `process_wait_max_count` bounds the restarts: past either one
the Owner is asked via a Decision (`wait_count` when the count is used up). Neither
increases a failure counter or `no_progress_count`, and the Worker is not relaunched.

**Unprovable acceptance criteria.** A criterion that nothing inside the Task can prove (for example a
before/after comparison of a live server or another Work) is sent back to the Manager instead of being
retried. A Worker marks it `unverifiable` in `verification.acceptance[].status`; a Reviewer returns
verdict `acceptance_defect` with `acceptance_defects` (`criterion_id`, `criterion`, `reason`,
`suggestion`). Either way Core records `task.acceptance_defect_reported` (`source` = `worker` or
`reviewer`) and runs the Manager with `failure.kind = acceptance_defect`, also for criteria that come
from the Owner. For a named Owner criterion that the Owner has not answered about, Core accepts only a
repair that keeps its `kind` and `requirement` and records a reason: a different check, an added
dependency, or moving the part the Task cannot verify to a new later Task. Core opens a
`criteria_unverifiable` Decision when the Manager answers that only the Owner can settle it
(`owner_needed`), or when the `criteria_too_strict` recovery limit is 0. When the repairs are used up and the only open
criteria are unverifiable, Core does not open a Decision: it records them as goal shortfalls with the
reason and lets the Task succeed. The Manager declares the state outside the Task in `outside_state`;
a required criterion with an `outside_state` is rejected by plan quality
(`criterion_outside_state_required`). Each change is
recorded as `criteria.relaxed`, and the final report, `work.completed` (`owl_decision_lines`) and the
completion notification say what Owl changed and why. This does not increase `no_progress_count`, the
failure counters or `review_limits`. The Worker run is still recorded as completed, so it is counted in
`lineage_worker_runs`, but the limit gates do not block the rewrite: the smallest limits still reach it.

### Minimum verification per Task type

Core verifies a Task's output by its type, independently of the Worker's claim
(`evaluateTaskTypePolicy` in `packages/core/src/task-verification-policy.ts`). A Work **without a
Project** has no Project verification plan, so these checks are the only ones ("sole" mode) and
**a check that cannot be run fails the Task**. A Work **with a Project** runs the Project plan,
and only the static checks and test runs below are added ("supplement" mode; `code` adds nothing).
`design` Tasks are not checked. In a `config` Task, lockfiles (`pnpm-lock.yaml`, `package-lock.json`,
`yarn.lock`, `Cargo.lock`, `go.sum` and similar; `LOCKFILE_PATTERNS`) are always excluded from the checks and left
to the frozen-lockfile check; a Task whose changed files are all lockfiles passes without a checker. For `code`, `doc`, `config` and `test`, a Task with no worktree, a
Task that changed no files, and a claimed change (report `changes[]`) missing from the worktree
fail.

| Type | Passes when | `error_key` on failure |
|---|---|---|
| `doc` | every changed file matching `doc.file_patterns` is non-empty and readable within `limits.max_read_bytes`; at least one file matches; and each section in `doc.required_sections` plus the Manager's `required_sections` is a heading (found with `doc.heading_pattern`, compared as `doc.section_match`) in **at least one** of those files — headings are pooled across all the changed documents, not required in each file | `doc_empty`, `doc_section_missing` |
| `config` | each changed file not in `config.skip_patterns` passes its `config.checkers` command, or parses as JSON if it matches `config.json_patterns`, or as YAML if it matches `config.yaml_patterns` | `config_parse_failed`; `config_unsupported_format` (no parser for a file, or every file is excluded) |
| `test` | each changed file matching a `test.runners` pattern runs and passes, and so does every Manager `required_tests` file | `test_failed`, `test_not_executed` (no file matched a runner), `test_required_not_executed` |
| `code` | (sole mode) each changed file that matches a `code.checkers` pattern passes the first matching command (files matching none are ignored, not failed), and changed test files run if `code.run_test_runners`; at least one check or test run must execute | `code_check_failed`, `code_unchecked` (nothing could be checked) |

More than `limits.max_files_per_check` files to check fails with `verification_limit_exceeded`
(sole mode). The Manager's `required_sections` / `required_tests` are stored with the Task
(`tasks.verification_spec_json`) and shown to the Manager when it replans. Other keys:
`verification_no_output`, `verification_claimed_change_missing`.

Settings key `verification_policy` (`packages/shared/src/verification-policy-settings.ts`; read by
`verificationPolicySettings`). There is no HTTP API or setter: change it by writing the JSON
into the `settings` table row with this key. A missing key silently uses the default; an invalid
key falls back to the default for that key only, with a warning in the log; a failed read uses all defaults.

| Field | Default | Invalid when |
|---|---|---|
| `doc.file_patterns` | `**/*.md`, `**/*.mdx`, `**/*.txt`, `**/*.rst`, `**/*.adoc` | not a list of non-empty strings |
| `doc.heading_pattern` | `^#{1,6}\s+(.*?)\s*#*\s*$` (group 1 = section name) | not a valid regular expression |
| `doc.section_match` | `folded` (NFKC, case-insensitive) | not `exact` / `folded` |
| `doc.required_sections` | `[]` | not a list of non-empty strings |
| `config.json_patterns` | `**/*.json` | not a list of non-empty strings |
| `config.yaml_patterns` | `**/*.yml`, `**/*.yaml` | not a list of non-empty strings |
| `config.checkers` | `[]` | not a list of `{ pattern, argv }` (argv non-empty strings; `{file}` is the path) |
| `config.skip_patterns` | `**/.env*` | not a list of non-empty strings |
| `test.runners` | `**/*.test.{mjs,js,cjs}` → `node --test {file}`; `**/{test_*,*_test}.py` → `python3 -m pytest -q {file}` | not a list of `{ pattern, argv }` |
| `code.checkers` | `**/*.{js,mjs,cjs}` → `node --check`; `**/*.py` → `python3 -c "import ast…"`; `**/*.sh` → `bash -n` | not a list of `{ pattern, argv }` |
| `code.run_test_runners` | `true` | not a boolean |
| `limits.timeout_seconds` | 120 | not an integer ≥ 1 |
| `limits.stdout_limit_bytes` / `stderr_limit_bytes` | 65536 / 65536 | not an integer ≥ 1 |
| `limits.max_files_per_check` | 50 | not an integer ≥ 1 |
| `limits.max_read_bytes` | 1048576 | not an integer ≥ 1 |
| `limits.env_allowlist` | `[]` | not a list of strings |

### Work integration verification

After every Task is merged into the Work branch and before the Final Manager, Core runs the
Project's verification plan on the whole Work branch (`runWorkIntegrationVerification` in
`packages/core/src/core.ts`). It is skipped (`not_applicable`) when disabled or when the Work has
no Project. A Work with a Project never skips it: if the Git gateway cannot verify the branch the
result is recorded as `error`. A pass lets the Final Manager go ahead. A `failed` or `error`
result goes to the Manager as a replan (the failing command and output are passed as
`work_verification`) up to `auto_recovery.limit` times since the last Owner decision, then to the
Owner. Each run is recorded as `work.integration_verification_completed` with `routed_to`.

Settings key `work_verification` (`packages/shared/src/work-verification-settings.ts`; read by
`workVerification`). There is no HTTP API or setter: write the JSON into the `settings` table
row. A missing or invalid key falls back to its default, per key, with a warning.

| Field | Default | Invalid when |
|---|---|---|
| `enabled` | `true` | not a boolean |

### Whole-Work review

After every Task is merged and before the final check, a Reviewer reviews the whole Work branch once per Work commit (`WorkReviewRunner` in `packages/core/src/work-review.ts`). It looks across Tasks for gaps: data one Task writes that nothing reads, a new function no caller reaches, and the like. When it finds gaps, the Manager replans with `work_review_gaps` (`context.work_review`); gaps that are left reach the Final Manager. An error in the review never stops the Work.

Settings key `work_review` (`packages/shared/src/work-review-settings.ts`). There is no HTTP API or setter: write the JSON into the `settings` table row. A missing or invalid key falls back to its default, per key, with a warning.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Run the review |
| `sizes` | `["normal", "large"]` | Work sizes that get the review |
| `min_tasks` | 2 | Least number of completed non-design Tasks (integer 2 or more) |
| `max_rounds` | 2 | Most reviews since the last Owner decision (integer 1 or more) |

The Work must have a Project.

### Plan quality check

When the Manager returns an initial plan or a replan, Core checks the new and revised Tasks
(`evaluatePlanQuality` in `packages/core/src/plan-quality.ts`; `design` Tasks are skipped). Ordinary
warnings never reject; a warning whose code is in `blocking_codes` (default `external_state_comparison`, `necessity_missing`, `heavy_check_unjustified`)
is rejected instead. Warning codes: `acceptance_items_over`, `acceptance_chars_over`,
`broad_scope` (a wide-scope keyword and no path, file name or identifier), `components_over`,
`verification_missing` (a Task of a type in `verification_required_types` whose acceptance has none of
`verification_keywords`). On a warning the Manager is asked to repair the plan on every call before the
last one `progress_guard.plan_rejection_attempts_max` allows, and the plan is not applied meanwhile; on that
last call the plan is accepted with the warnings only if none of them is
a blocking code, otherwise it is rejected. Each warning round
is recorded as `work.plan_quality_warned` (with `manager_agent_run_id` and whether it was
`repair_requested` or `accepted_with_warnings`).

Settings key `plan_quality` (`packages/shared/src/plan-quality-settings.ts`; read by
`planQualitySettings`). Change it with `Core.setPlanQualitySettings`, which needs all keys and
rejects an invalid value (`validatePlanQualitySettings`); there is no HTTP route. On read, a missing key
silently uses its default; an invalid key falls back to its default with a warning.

| Field | Default | Invalid when |
|---|---|---|
| `enabled` | `true` | not a boolean |
| `max_acceptance_items` | 8 | not an integer ≥ 1 |
| `max_acceptance_chars` | 1500 | not an integer ≥ 1 |
| `max_components` | 3 | not an integer ≥ 1 |
| `component_patterns` | `packages/[^/\s]+`, `apps/[^/\s]+` | not non-empty strings that compile as regular expressions |
| `broad_scope_keywords` | `all`, `every`, `entire`, `whole`, `everywhere`, and Japanese equivalents | not a list of non-empty strings |
| `verification_required_types` | `code`, `config`, `test` | not a list of non-empty strings |
| `verification_keywords` | `test`, `verify`, `verification`, `build`, `lint`, `typecheck`, `check`, `assert`, and Japanese equivalents | not a list of non-empty strings |
| `criterion_verification_patterns` | commands (`pnpm`, `node`, …), `*.test.mjs`, "how to check" wording | not non-empty strings that compile as regular expressions |
| `external_state_patterns` | production / running server / other Work wording (`production`, `other Works`, Japanese equivalents, …) | same |
| `state_comparison_patterns` | before-and-after / unchanged wording (`unchanged`, Japanese equivalents, …) | same |
| `external_state_exempt_patterns` | a copy or temp directory, or write-denial evidence | same |
| `heavy_check_patterns` | wording of heavy checks (`real model`, Japanese equivalents, 100+ items, 10+ minutes, a production copy, …) | not non-empty strings that compile as regular expressions |
| `blocking_codes` | `external_state_comparison`, `necessity_missing`, `heavy_check_unjustified` | not a list of known warning codes |
| `record_only_codes` | `acceptance_chars_over` | same; these warnings are recorded but never trigger a repair request or appear in its message |

Two more warning codes: `criterion_verification_missing` (one criterion names no way to check it) and
`external_state_comparison` (one criterion compares state that changes outside the Task, such as
production or another Work, before and after; text matching `external_state_exempt_patterns` is
ignored; a `goal` criterion is not checked, since a goal may depend on outside state). A code in `blocking_codes` is still rejected after the repair requests are used up, so the
unprovable criterion goes back to the Manager instead of being accepted with a warning. A list that
starts with bullets counts one bullet as one criterion, however many `(1)`/`(2)` numbers it contains.

The Manager gives every Task a `necessity` (`serves`, `if_omitted`, and one `criteria` entry per acceptance criterion, in order, with `serves`, `if_omitted`, `check_weight` light/medium/heavy and `weight_reason`). `necessity_missing` fires when it is absent or has an empty field, an unreadable weight or the wrong number of entries (design Tasks too). `heavy_check_unjustified` fires when a criterion matches `heavy_check_patterns` or is declared `heavy` and has no `weight_reason`; it is blocking by default. Both apply to every item of a replan (retried and replacement Tasks), and the necessity is appended to the Task context as `Necessity (Manager plan):`.

### Review routing

Core decides after verification passes whether a Task needs the Reviewer
(`decideReviewRouting` in `packages/core/src/review-routing.ts`, called from `routeReview` in
`workflow-engine.ts`). The base decision, in order: a recorded `required` decision (`sticky_required`),
the Manager's `review` of `true` / `false` (`override_true` / `override_false`), then
`type_defaults[type]`. A `design` Task is required by default (`design_default`), because Tasks are planned from it; an unknown type is not required. Core only raises "not
required" to required, never lowers it, and once a Task is required it stays required.
A `design` Task changes no code, so none of the forcing conditions below apply to it; only a recorded
decision or the Manager's `review: true` makes its review required.

**Core forces "required"** (when the base is not required) if any of these holds, each recorded as a
reason with `code`, `detail`, measured value and threshold:

- `changed_lines_over`: added + deleted lines above `max_changed_lines`
- `changed_files_over`: changed files above `max_changed_files`
- `sensitive_path`: a changed path matches a `sensitive_paths` group
- `hybrid_delegation`: the Worker delegated, or ran with Hybrid Mode on (`force_on_hybrid_delegation`)
- `gate_failure_history`: an earlier completion gate failure (`force_on_gate_failure_history`)
- `rejection_history`: an earlier review rejection (`force_on_rejection_history`)

If the change **cannot be measured** (no diff statistics, no worktree or baseline, or the
measurement throws or a file cannot be read), the review is required with `changed_files_over`
and the reason in `detail`. A routing error also falls back to required.

A `research` Task is never reviewed: no forcing condition applies to it, and neither does a Manager `review` override.

**Checks that run even when the review is skipped:** the Worker's completion gate, Core's
per-type verification (and the Project plan), the merge of the Task into the Work branch, the
Work integration verification, and the Final Manager.

**Reason record and display:** the decision (`required`, `base`, `forced_reasons`, `skip_reason`,
`measured`, `thresholds`) is stored in `tasks.review_decision_json` and in the
`verification.completed` event as `review_routing`. `GET /api/v1/works/{id}/assurance`
returns each Task's skip reason and forcing reasons, the latest integration verification and the
plan quality warnings; the Work detail page shows them on the Task rows and in the
"verification and plan warnings" panel.

Settings key `review_routing` (`packages/shared/src/review-routing-settings.ts`; read by
`reviewRouting`; `GET` / `PUT /api/v1/settings/review-routing`, owner only; PUT takes the command
envelope with all keys as `payload` and rejects an invalid value; on read a missing or invalid key falls back
to its default with a warning):

| Field | Default | Invalid when |
|---|---|---|
| `type_defaults` | `code`: required, `config`: required, `doc`: not_required, `test`: required, `research`: not_required | not exactly these five keys, or a value other than `required` / `not_required` |
| `max_changed_lines` | 80 | not an integer from 0 to 100000 |
| `max_changed_files` | 3 | not an integer from 0 to 10000 |
| `sensitive_paths` | `migration`: `**/migrations/**`, `**/*.sql`; `config`: `**/package.json`, `**/pnpm-lock.yaml`, `**/tsconfig*.json`, `**/*.config.{js,cjs,mjs,ts}`, `.github/**`, `**/Dockerfile`, `**/.env*`; `auth`: `**/auth/**`, `**/*auth*.{ts,js,mjs,py}`, `**/*permission*.{ts,js,mjs,py}`, `**/*session*.{ts,js,mjs,py}`; `security`: `**/security/**`, `**/*secret*`, `**/*credential*`, `**/*sandbox*.{ts,js,mjs}`, `**/*csrf*.{ts,js,mjs}` | more than 50 groups, a group name not 1–100 characters, or a group that is not at most 200 non-empty globs (each ≤ 500 characters) that compile |
| `force_on_hybrid_delegation` | `true` | not a boolean |
| `force_on_gate_failure_history` | `true` | not a boolean |
| `force_on_rejection_history` | `true` | not a boolean |

### Measuring

`GET /api/v1/metrics/review` returns `reviewMetrics` (`packages/core/src/review-metrics.ts`,
`Core.getReviewMetrics`; 503 when the Core API is unavailable): `first_review_pass_rate`
(Tasks whose lowest-round review passed / reviewed Tasks, the main KPI), `reviews_per_task`,
`two_plus_roundtrip_rate`, `tokens_per_task`, `total_review_attempts` (Tasks, sum, max), `review_routing` (skipped Tasks; forced Tasks and their count by reason, counted from `verification.completed` events whose base was not required and whose routing forced "required"),
`tokens_per_task_any_review` (all Tasks, reviewed or not) and
`completion_gate_failures` (by `error_key`, counted from `task.failure.classified` and
`task.replan_requested` events that carry `gate_reasons`). Ratios are rounded to four decimals and are `null` when the denominator is 0.

## Required and goal criteria, pause and instructions

- Each acceptance criterion has a `requirement`: `required` or `goal`. A Task completes when every required criterion is met. An unmet goal is recorded with its reason and shown on the Work detail page; it does not block completion.
- Pausing a Work stops its running agents (the Advisor and observed agents are left alone) and starts no new Tasks; resuming it runs the stopped Tasks again. Sending an instruction also stops the running agents, and the Manager then replans from the new state.

## Checking the texts of Decision explanations (`decision_text_checks`)

After the model writes the explanation of a stopped Decision, Core can pass the texts to external commands that check or fix them before the Owner reads them.
The commands come from the plugin configuration file that `OWL_PLUGINS_FILE` points to. The file is read once at server start, so a change needs a restart.

### Writing it

`decision_text_checks` is a top-level key next to `plugins`. Each entry has the same fields as a plugin (`name`, `command`, `args`, `cwd`, `enabled`, `env`) and the same checks (unknown keys, a missing `cwd`, and `OWL_` names in `env` are errors). There is no per-command timeout.

```json
{
  "plugins": [],
  "decision_text_checks": [
    { "name": "text-lint", "command": "node", "args": ["scripts/check-decision-text.mjs"], "cwd": "/path/to/writing-rules", "env": {} }
  ]
}
```

Without the key, or with `[]`, no command runs. An error in `decision_text_checks` is logged at start (`[owl-server] decision_text_checks: ...`) and the server starts with no checks. Entries with `enabled: false` are skipped. Entries are called in the order written; each gets the texts the previous one fixed.

### Input and output

`next_steps` and the `note` of options with `generated: false` are Core's own sentences about where the Owner's words go after an answer; the model does not write them. A Decision's own option has an empty `note` when Core cannot tell where its answer goes.

Each call starts the command once. The server writes one JSON to its stdin and reads one JSON from its stdout. The command gets only `PATH`, `HOME`, `LANG` and the entry's `env`; `OWL_` values are not passed.

```json
{ "language": "ja", "kind": "partial_limit", "texts": {
    "summary": "...", "next_steps": "...",
    "options": [
      { "key": "fix_1", "generated": true, "label": "...", "note": "...", "criteria_rewrites": [ { "criterion_id": "AC1", "after": "...", "check": "..." } ] },
      { "key": "retry", "generated": false, "label": "Run it again", "note": "Run this Task again. Owl reads the words you add when you pick this choice. Advice goes to the Worker; anything else goes to the Manager to fix the plan.", "criteria_rewrites": [] }
    ] } }
```

The command answers one of:

- `{ "ok": true }`: the texts are fine.
- `{ "ok": true, "fixed": <texts> }`: use these texts instead. `fixed` has the same shape as `texts`.
- `{ "ok": false, "problems": ["one short sentence", "..."] }`: the texts break a rule. At most 10 problems are used.

What a fix may change: `summary`, the `label` and `note` of options with `generated: true`, and the `after` and `check` of each `criteria_rewrites` entry.
What a fix must not change: `next_steps`, the `note` of options with `generated: false` (they are Core's own texts, so Core's account of where an answer goes cannot be rewritten), the option `key`, `generated`, the order of options, the `label` of options with `generated: false` (also Core's own texts, shown on buttons), and the `criterion_id` of each rewrite and its order. `summary`, and the `label` and `note` of generated options, may not be empty. A fix that changes a Core text is refused and the result is `text_check_invalid:<name>`.
A fix is also checked by Core's own rules (sentence limits and no internal ids or names), and so is the stored result.

### When it goes wrong

- `ok: false`, a fix that breaks Core's rules, or an answer that fails the common checks: the model is asked to write the whole explanation again, with the earlier texts and the problems, up to `decision_explanation_rewrites_max` times (0 to 5, default 2). The new texts go through the common checks and every command again. When the limit is passed the result is `text_check_rejected:<name>` (`internal_terms` for the common checks).
- The command exits with a code other than 0, cannot start, writes no JSON, or writes more than 64 KiB: `text_check_failed:<name>`.
- The output has the wrong shape (see above): `text_check_invalid:<name>`.
- The deadline `decision_explanation_timeout_seconds` passes (it covers the model, every command and the rewrite): the command is stopped and the result is `timeout`.

In all failure cases (and when the model errors, the deadline passes or there is no runner) the model's explanation is not stored; Core stores a fixed-form explanation (`status` ready, `plain` true) whose summary is built from the Task report and the Decision's own texts (its next_steps and option notes are Core's sentences, as always), leaving out internal terms and, in Japanese, English-only lines. A broken checker never lets an unchecked text through. The reason is logged as `[owl-core] Decision text check <name> failed for <decision id>: ...` and kept in the stored explanation's `error`.

### Example: a generic lint command

```js
// scripts/check-decision-text.mjs, in the repository that owns the writing rules
import { lintTexts } from "./lint.mjs"; // that repository's own lint wrapper

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const { language, texts } = JSON.parse(raw);
const lines = [
  texts.summary,
  texts.next_steps,
  ...texts.options.flatMap((o) => [
    ...(o.generated ? [o.label] : []),
    o.note,
    ...o.criteria_rewrites.flatMap((r) => [r.after, r.check]),
  ]),
];
const problems = await lintTexts(lines, { language }); // short sentences, [] when fine
process.stdout.write(JSON.stringify(problems.length > 0 ? { ok: false, problems } : { ok: true }));
```

A tool that fixes problems itself (for example full-width and half-width mixes) answers `{ "ok": true, "fixed": ... }` and changes only the texts it fixes.

## Final report of a completed Work (`final_report_text_checks`)

When a Work completes, the Manager's model (the `manager` role in the model settings) writes a short final report in three sections: `summary` (what was done and what changed as a result), `test_results` (the result of each acceptance criterion and of the tests), and `issues` (the goals that were not met with their reasons, and the remaining issues; a short "none" when there are none). It is written in the Owner language, stored once per Work, and returned as `final_report: { summary, test_results, issues, created_at }` by `GET /api/v1/works/{id}` (`null` while the Work is not completed, or when no report was stored). Completion notifications do not change. If the model, a check or the deadline (`decision_explanation_timeout_seconds`) fails, the Work still completes, `final_report` stays `null` and the error is logged as `[owl-core] Final report failed for <work id>`. Works completed before this feature have no report.
Core can pass the three sections to external commands that check them before they are stored. The commands come from the plugin configuration file that `OWL_PLUGINS_FILE` points to. The file is read once at server start, so a change needs a restart.

### Writing it

`final_report_text_checks` is a top-level key next to `plugins` and `decision_text_checks`. Each entry has the same fields as a plugin (`name`, `command`, `args`, `cwd`, `enabled`, `env`) and the same checks (unknown keys, a missing `cwd`, and `OWL_` names in `env` are errors). There is no per-command timeout.

```json
{
  "plugins": [],
  "final_report_text_checks": [
    { "name": "text-lint", "command": "node", "args": ["scripts/check-final-report.mjs"], "cwd": "/path/to/writing-rules", "env": {} }
  ]
}
```

Without the key, or with `[]`, no command runs. An error in `final_report_text_checks` is logged at start (`[owl-server] final_report_text_checks: ...`) and the server starts with no checks. Entries with `enabled: false` are skipped. Entries are called in the order written; the first one that reports problems stops the pass.

### Input and output

Each call starts the command once. The server writes one JSON to its stdin and reads one JSON from its stdout. The command gets only `PATH`, `HOME`, `LANG` and the entry's `env`; `OWL_` values are not passed.

```json
{ "language": "ja", "summary": "...", "test_results": "...", "issues": "..." }
```

The command answers one of:

- `{ "ok": true }`: the sections are fine.
- `{ "ok": false, "problems": ["one short sentence", "..."] }`: a section breaks a rule. At most 10 problems are used.

### When it goes wrong

- `ok: false`: the model is asked to write the report again, with the earlier three sections and the problems, exactly once. The rewritten report is checked again, but it is stored even if the check still reports problems; there is no second rewrite.
- The command exits with a code other than 0, cannot start, writes no JSON, writes more than 64 KiB, or answers in another shape: no report is stored (`final_report` stays `null`) and the error is logged.

## Required tests

- The list is `tests/required-tests.json` (per file; `flow` is one of work_lifecycle, decision_resume, agent_reports, remake_limits). It is not embedded in code.
- `pnpm test:required` reads the list and runs it. A test file named in the list that does not exist is reported on stderr and the run exits with code 2.
- `pnpm test:prepare` installs dependencies, copies the better-sqlite3 binding and builds. `pnpm test:gate` = prepare + required; `pnpm test:nightly` = prepare + every test (TAP).

## Backlog and draft Works

- **Repair backlog.** Each Project keeps a backlog of follow-up items (findings that were not fixed in a Work). Items are listed at `GET /api/v1/backlog`, shown on the `/owl/backlog` page and in each Work's backlog section (`GET /api/v1/works/{id}/backlog`). `POST /api/v1/backlog/dismiss` hides items, `POST /api/v1/backlog/delete` and `DELETE /api/v1/backlog/{item_id}` remove them, and `POST /api/v1/backlog/issue-work` turns items into a new Work. The Advisor can do the same through `create_work` with `backlog_item_ids` and `dismiss_backlog_item_ids`.
- **Draft Works.** A `create_work` Advisor action with `draft: true` creates the Work without starting it; the Owner starts it later. Without `draft`, the Work starts at once (a `small` Work goes straight to a Worker, others to the Manager).
- **`design_mode`.** `POST /api/v1/works` and `create_work` accept `design_mode`: `auto` (default; a design Task escalates to the Lead Designer only after the plan review rounds are used up) or `lead` (the Lead Designer handles the design from the start). Use `lead` only when the design is hard or the Owner asks for the strongest model.

## Advisor Work operations

Besides `create_work`, the Advisor can act on an existing Work through these actions: `send_work_instruction`, `update_work`, `pause_work`, `resume_work`, `cancel_work` and `delete_work`. The Advisor is given a list of recent Works to identify the one the operator means.

If an `owl-action` fails, the Advisor gets one more turn to deal with the failure. Owl resumes an Advisor session only after its turn has completed, and resends the message once when the resumed session fails.

While a turn runs, `GET /api/v1/advisor/session` reports the session's `activity` (`state`: thinking, tool or subagent, with `tool_name`, and `background_count`). The Web chat indicator shows it.

**Attachments.** The Web UI attaches files to Advisor messages and Work instructions. One file is up to 50 MiB and a message carries up to 20 (the same limits as Slack and Discord). An executable file is quarantined and is not passed to the agents.

**Sending files from the Web UI.** `send_file` from a Web conversation goes to the Slack or Discord channel bound to the conversation's window. With both, it goes to `advisor_send_file_preferred_provider` in `app-settings.json` (`slack` or `discord`); if that is unset, nothing is sent and the refusal reason (`preferred_provider_unset`) is returned. With no window channel, it goes to `advisor_send_file_default_destination` (`provider`, `channel_id`, `display_name`), which must be a conversation channel or a window channel of a configured connector; otherwise the refusal reason is returned (`default_destination_unset`, `default_provider_not_configured`, `default_channel_unavailable`). Both are set in **Settings → File destination**.

**Owner files.** `GET /api/v1/owner-files/{root}/{path}` serves a file, or lists a folder, under the materials folder or the Advisor shared folder. The Web chat turns such paths in Advisor replies into links. Paths outside these folders, `..` segments, symlinks that lead out, and secret-looking files are refused.

**Markdown viewer.** The Work detail page, and `.md` links in Advisor conversations, open Markdown files in a viewer (`/work/markdown`). It reads only `.md` files in the Work's Project (the integrated version, or the Work branch before integration) and in the materials folder, up to 2 MiB, and refuses secret-looking paths.

`GET /api/v1/advisor/windows` returns `has_unread` for each window. The server stores the read state, and `PUT /api/v1/advisor/windows/{key}/read` marks a window read (the Web UI calls it when you open the window). An Advisor turn that is running can be interrupted from the Advisor page (stop button, `POST /api/v1/advisor/session/interrupt`). The stop works for both Claude and Codex Advisor sessions.

- **`send_work_instruction`** sends an extra instruction (up to 100,000 characters, optionally with attachments) to a Work that has started. It is posted as a message on the Work's web conversation and queues a Manager replan that takes the instruction into account; if the Work was `judgement_waiting`, the instruction answers the open Decisions and restarts it. A `completed` Work is reopened only when the action asks for it (`reopen`); a `cancelled` Work or one not yet started (`memo`/`ready`) is rejected.
- **`update_work`** changes only the Work's title (1–500 characters) and/or summary (up to 20,000 characters); at least one is required and the change is kept in the summary history. If the Work is `running`, `paused` or `judgement_waiting`, a replan is queued so the plan follows the new text; other states just store it.

- **Pause** stops new Task launches; Tasks waiting on a Decision (`judgement_waiting`) stay as they are. **Resume** continues the Work.
- **Cancel** needs a reason (1–1000 characters), stops running agents and removes the Work's worktrees and files. The Work stays in the database as `cancelled`.
- **Delete** works only on `memo`, `ready`, `completed` or `cancelled` Works with no open Decision. It removes the Work, its Tasks, runs, reports, events and conversations from the database, so the Work number becomes free again.

## Shutdown and recovery

The server gives its shutdown a deadline: `OWL_SHUTDOWN_TIMEOUT_MS` (default 25000 ms). Each shutdown stage is logged with its elapsed time. When the deadline passes, or a second signal arrives during shutdown, the server stops the Agent and Advisor processes it owns, removes its PID and state files, and exits with code 1. A watchdog thread sends SIGKILL a little later if the process is still stuck. A killed embedder child is stopped with SIGKILL after 5 seconds if it ignores SIGTERM.

The CLI waits for the deadline plus 5 seconds by default (`owl stop --timeout`). It signals a PID from the state file only when the process is an Owl server (the recorded start time and command line match, or the command line runs `dist/server.js`). A reused PID is never signalled.

- `owl status` shows `unresponsive` (exit code 4) when the server process is alive but `/api/v1/health` does not answer in 3 seconds. `owl start` refuses to start a second server in that case and points to the recovery commands.
- `owl stop --force` sends SIGINT, then SIGKILL after the wait. It does not need `system/status` to answer.
- `owl restart` sends SIGTERM, then SIGINT after the wait, then SIGKILL, and starts the server once the old one has exited.

Every line the server writes to `server.log` starts with an ISO 8601 time. At startup, a Worktree whose discard Git refused because of ignored files is not retried on every start while those files remain; the refusal is recorded as a `worktree.reconcile_blocked` event, and the discard runs again once the files are gone.

## Provider rate limits

When a provider answers with a rate limit (HTTP 429, overloaded, or a reported reset time), Core pauses that provider (`provider_pauses`). Tasks that need it wait in `ready` and start by themselves when the pause ends. The resume time is the reset time the provider reported, or an exponential backoff when none was reported; after the pause Core sends one probe run, and the pause clears when it succeeds. A 429 with no error code and no usage-limit message is a temporary limit: the run first retries in place (`OWL_PROVIDER_RATE_LIMIT_RETRY_MAX`, default 2, 0–10, 0 disables; `OWL_PROVIDER_RATE_LIMIT_RETRY_DELAY_MS`, default 15000, 0–600000; the n-th retry waits the delay × n; a role suffix such as `OWL_PROVIDER_RATE_LIMIT_RETRY_MAX_REVIEWER` takes precedence) and only then pauses the provider. The provider's raw error is recorded with the run. `GET /api/v1/providers/pauses` lists the pauses and `POST /api/v1/providers/pauses/{provider}/resume` (Owner only) lifts one early.

agy (provider `agy`) is also paused when a failed run matches one of the Owner's patterns. `OWL_AGY_QUOTA_PATTERNS` (used-up quota) and `OWL_AGY_LOGIN_PATTERNS` (expired login) each take a JSON array of strings, matched as case-insensitive substrings; the quota patterns are checked first. The defaults are estimates, because agy's real messages have not been observed:

- `OWL_AGY_QUOTA_PATTERNS`: `["quota","rate limit","resource_exhausted","exhausted","429","usage limit"]`
- `OWL_AGY_LOGIN_PATTERNS`: `["login","log in","sign in","unauthenticated","not authenticated","credentials"]`

A set value replaces the default; an unset or blank value keeps it, and `[]` matches nothing. A value that is not a JSON array of strings fails the agy run before agy starts, naming the variable. Only failed runs are matched, against the result's `error`, the last 4096 characters of stderr, and stdout lines that are not JSON; the model's response is never matched. A match takes precedence over built-in judgements such as `insufficient_quota`, but not over what Owl observed itself (a timeout, a cancel, too much output, a failure to start) or over a failed guard check. When the login has expired, log in to agy again and then resume the pause by hand (the resume endpoint above); an automatic probe before that fails again.

## Inviting the Owner to Slack channels

**Settings → Integrations** invites the Owner (the saved Owner Slack user ID) to existing window channels with `POST /api/v1/settings/integrations/slack/invite-owner`. The Slack channel panel invites the Owner to one window's channel with `POST /api/v1/advisor/windows/{key}/channels/slack/invite-owner`.

## Background work in Core

Core runs these steps itself, without an agent. The Work page shows the current one as Core activity: `integration_verification` (Project plan on the whole Work branch, see "Work integration verification"), `core_tests` (the related tests of a Task's changes), `merge_verification` (re-running the Project verification on the merge result before the base branch moves; a failure goes to the Manager or Owner and the base branch is untouched), `git_lane_wait` (waiting for the per-repository git lane because another merge is running) and `base_merge` (merging the base branch into a Work branch).

## Automatic build after merge

After a Work is merged into the base branch, Core runs the Project's post-merge command in the Project directory. The default `pnpm build` (real provider mode only) applies only to the Project whose directory is `OWL_ROOT` (Owl itself); any other Project runs nothing unless `post_merge_command` (and optionally `post_merge_install_command`) is set on it. Setting `post_merge_command` also overrides the default for the `OWL_ROOT` Project. When a dependency file (`package.json`, a lockfile such as `pnpm-lock.yaml`) changed in the merge, the install command runs first. Merges that arrive while a build runs are coalesced into one run, and each run has a 15-minute timeout. A failure of either step creates a `system.alert` for the Owner with the redacted output tail; success is recorded as `work.post_merge_command_succeeded`. The server is not restarted by this step.

## Project test setup and commit language

**Test setup.** Core has an agent work out how to run each Project's tests and stores the result
(`test_setup` on the Project; settings key `test_setup`, role `worker` by default). The investigation
runs in the background when a Project is registered (`project_registered`), when its path changes
(`project_path_changed`) or its test inputs change (`inputs_changed`), and when a test run fails for an
environment problem (`environment_failure`, at most `max_reinvestigations` times, default 2). The Owner
can also start one by hand with the re-investigation button in the Projects edit form
(`POST /api/v1/projects/{project_id}/test-setup/investigate`, Owner only, answers 202, or 409
`test_setup_unavailable`; `GET /api/v1/projects/{project_id}/test-setup/investigation` shows whether it is running and its outcome).
The agent may install the missing test dependencies inside the Project (installs outside it are refused or
recorded as needing approval), confirms the runner with probe commands, and removes the untracked files its
runs left. The record has a `status` (`ready`, `tests_failing`, `no_tests`, `no_language`, `needs_approval`
or `unresolved`) and `known_failures`: tests that already failed when the setup was confirmed. Later Core
test runs treat those as pre-existing and do not fail a Task for them.

**Defaults and skipped setup.** A new Project's test mode defaults to `per_file`. `test_setup` can carry `setup_cache` (`inputs` and `outputs`, checkout-relative paths); Core skips the setup command while the input files are unchanged and the output paths exist. The `test_setup` settings key `default_concurrency` (an integer of 1 or more; default null) sets how many test files Core runs at a time for every Project whose `test_run.concurrency` is null, including Projects that run by a saved setup record; when both are null, Core runs `max(1, floor(availableParallelism / 2))` at a time.

**Whole mode.** When the Project's test mode is `whole`, Core does not run the whole suite for a Task. The Task's `policy:test` and `policy:required_tests` checks pass with a detail saying they were deferred to the Work verification, where the whole suite runs.

**Clones.** Workers keep cloned external repositories outside the Project. Core resolves a clone root outside every Project and worktree root (git `ghq.root`, else the home folder with the most clones, else `clones` under the data directory), remembers it in `clone-root.json` in the data directory, and tells the Worker. A Task that creates a clone inside the Project or edits a clone fails verification; the uses are recorded in `task_clone_uses`.

**Test run off.** When the Project's `test_run` is explicitly off, Core starts no test runner for that
Project, and the per-Task type verification (`doc`, `config`, `test`, `code`) does not start one either;
it records `policy:test` as passed with the detail `Project test_run is off (explicit_off); test runners were not started.`. Other reasons
(a Project with no test marker, invalid settings) keep running tests.

**Screen file paths.** `screen_paths` on a Project (`PATCH /api/v1/projects/{project_id}` only; the settings screen has no field for it) lists the files that count as screens, as globs relative to the worktree:
`{"include": ["apps/web/app/**", "apps/web/components/**"], "exclude": ["**/*.test.*", "**/__tests__/**"]}`.
`exclude` is optional. Each side takes at most 50 patterns of at most 256 characters; a pattern cannot start with `/`, `~` or `!`, or contain a `..` path element. Duplicates and surrounding spaces are removed.
`null` or an empty `include` clears the setting.

**Commit language.** `commit_language` on a Project (`ja`, `en` or `null`; set with `POST /api/v1/projects`, `PATCH /api/v1/projects/{project_id}`)
chooses the language of the Work's completion commit. With `en` the Manager writes an English
imperative one-line subject (ASCII, at most 72 characters) in `verdict.commit_subject`; `ja` or `null` keeps the default.

## owl-memory

Knowledge lives as pages under `<OWL_ROOT>/knowledge`. A SQLite index (`memory-index.sqlite` in `OWL_DATA_DIR`) is rebuilt from those files and can be rebuilt on demand with `POST /api/v1/memory/reindex` (Owner only); vector embeddings are prepared by `./setup.sh` and the `owl embeddings` command (see below and the README). Agents read it through the `owl-memory` stdio MCP server (`apps/server/src/memory-mcp.ts`), which exposes three read-only tools: `index` (overview), `page` (open a page) and `search`. The Librarian integrates pending pages (`GET /api/v1/memory/pages/pending`, `POST /api/v1/memory/pages/integrate`) and runs daily at the times in the knowledge automation settings (`librarian_times`).

**`owl embeddings`.** Downloads the embedding model (default `Xenova/multilingual-e5-small`, about 130 MB) into `<OWL_DATA_DIR>/models`, writes `enabled: true` to `memory-embedder.json` when `enabled` is unset, and embeds the notes of the configured `pageTypes` (default `clipping` and `material`) that have no vectors in an existing `memory-index.sqlite`. It prints the count and the time taken. `./setup.sh` runs it once; a download failure there is a warning, not an error. It exits 0 on success or when nothing needs doing (embeddings disabled, or no index yet; the server builds the index on its first start and then the vectors in the background), 1 on failure, and 2 on a bad argument or model name.

- Differences only: a second run with nothing to embed reports 0 notes.
- Everything is rebuilt when the model name or the chunking profile (`chunkChars`, `maxChunks`, `prefix`, `headVec`, `maxTokens`) changes. Adding a `pageTypes` entry embeds only the added type; removing one deletes the vectors of that type.
- It can run while the server runs (the index uses WAL and a 3-second busy timeout). A running server only needs `owl restart` when the command just turned embeddings on; the command prints that and does not restart the server.
- Setting `enabled` to `false` (file or `OWL_MEMORY_EMBEDDINGS_ENABLED=false`) makes the command a no-op.

**Word matching only.** In each of these cases search does not fail; it answers from FTS alone and the result's `mode` is `"fts"`: embeddings are off; the model files are missing (state `missing`, no child process starts); `@huggingface/transformers` or onnxruntime is absent (`unavailable`); the model cannot load (`failed`; after two failures in a row it is not retried for `retryMs`); embedding the query takes more than 30 seconds; sqlite-vec cannot load or no vectors exist yet. `GET /api/v1/memory/health` shows the reason and points to `owl embeddings`. Search itself never downloads a model.

## Automatic Work creation

Owl can create Works from failure notices, a daily check per Project, and GitHub Issues and comments. See the README for the overview; this section covers the files, the API and the failure behaviour.

### Configuration files

| File | Tracked | Holds |
|---|---|---|
| `rules/auto-work/defaults.json` | git | Shared defaults with no personal values. `enabled` is `false`. |
| `rules/auto-work/local.json` | no | Overrides for every Project. It cannot set `github.repo`. |
| `rules/auto-work/projects/<project_id>.json` | no | Overrides for one Project (`<project_id>` is the Project's ULID). |
| settings key `auto_work` | database | Only the `enabled` switch for all Projects and for each Project (`PUT /api/v1/auto-work/settings`). |

Priority, highest first: database switch, `projects/<id>.json`, `local.json`, `defaults.json`. Nothing is written into a Project's own repository.

How the layers combine:

- A scalar comes from the highest layer that sets it.
- An array (`scheduled_check.times`, `github.allowed_users`, `watch.logs` and so on) is replaced whole, never appended.
- `github.comments` is overridden key by key.
- `rules` are matched by `id`. A higher layer overrides only the fields it writes (`params` key by key). An `id` that only a higher layer has is a new rule and needs `source`, `kinds`, `min_occurrences`, `window_minutes`, `action`, `size` and `intent`. `"disabled": true` takes a rule out of matching; rules are never deleted, so history keeps its `rule_id`.
- `judge_role`, `judge_timeout_seconds`, `candidate_limit`, `max_detail_chars`, `limits.max_works_per_day_all`, `limits.day_start_time` and `limits.alert_cooldown_minutes` are shared by all Projects. Only `defaults.json` and `local.json` may set them; a Project file that does is rejected.

Files are validated when they are read: unknown keys, wrong types, a bad `HH:MM`, an invalid `pattern`, a relative `watch.logs[].path` or `cwd`, and any key containing `token`, `secret`, `password` or `api_key`, or named `model` or `provider`, are refused (the model comes from the model settings). `local.json` example: `{ "limits": { "cooldown_hours": 12 }, "github": { "mention": "@owl" } }`. A Project file example is in the README.

The files are watched and reloaded after a change. If a file is invalid, Owl keeps using the last good content, the settings API returns `config_error`, and a `system.alert` (`auto_work_config_invalid`, then `auto_work_config_restored` when fixed) is raised. If `defaults.json` was never read, the feature stays off; Owl still starts.

### Git

`.gitignore` tracks only `rules/auto-work/defaults.json` in that directory (`!rules/auto-work/`, `rules/auto-work/*`, `!rules/auto-work/defaults.json`). `local.json` and `projects/` stay local; back them up with the rest of `OWL_ROOT`.

### API

All routes need the Owner (loopback, or `Authorization: Bearer <OWL_API_TOKEN>` from elsewhere). Advisor agent calls are not allowed.

| Route | Purpose |
|---|---|
| `GET /api/v1/auto-work/settings` | Effective settings, per-Project state, rules with `origin` and `overridden_fields`, today's counts, `config_error`. Returns `version`. |
| `PUT /api/v1/auto-work/settings` | Command envelope with `expected_version` and payload `{ "enabled": true, "projects": { "<id>": { "enabled": false } } }`. A Project's `enabled: null` removes its database override. 409 `version_conflict` on a stale version. |
| `GET /api/v1/auto-work/events` | History, newest first. Query: `project_id`, `source`, `verdict`, `work_id`, `limit`, `offset`. |
| `GET /api/v1/auto-work/events/<event_id>` | One record with `detail` and `judge_json`. 404 `not_found`. |
| `POST /api/v1/auto-work/projects/<project_id>/run` | Body `{ "what": "github" \| "scheduled_check" }`. Runs one GitHub poll or one check now, even if the check already ran today. 409 `invalid_state` when the feature is off for the Project. |
| `POST /api/v1/auto-work/notices` | Command envelope; payload `project_id`, `kind` (`process_failed`, `process_stopped` or `log_error`), `title`, and optionally `detail`, `dedupe_hint`, `occurred_at`, `exit_code`, `command`, `log_path`. The judgment is synchronous and the response is the history record (`verdict`, `work_id`). The same limits apply as for any trigger. |

### History and verdicts

Every signal is recorded, including the ones that create nothing. The `verdict` is one of `created`, `duplicate`, `below_threshold`, `daily_cap`, `unauthorized`, `no_rule`, `disabled`, `not_worth`, `judge_failed` (and `judging` while the AI is deciding), with a reason. `unauthorized` records keep no title or text. The same history is in Settings → Auto Work creation. When a Work from a GitHub item finishes, Owl comments on the Issue with the PR URL or the branch name, or with a cancellation notice.

### GitHub

Owl runs `gh` with only `PATH` and `HOME`, so it uses your `gh auth login`; it never reads or stores a token. It needs `gh` installed and logged in. `@me` in `github.allowed_users` is resolved with `gh api user`; if that fails, the whole poll is skipped (nobody is allowed). Logins are compared case-insensitively, bots are always refused, and `require_labels` must all be present. Comments on Issues need the `mention` text. Owl writes to GitHub only as Issue or PR comments.

### When something fails

| Case | Behaviour |
|---|---|
| `gh` missing, not logged in, rate limit | That list is not fetched, its `since` time does not advance, `last_error` is set and `auto_work_github_failed` is raised. The next poll retries from the same time. |
| `gh` output too large, or an unexpected response | Same, with `last_error` `output_truncated` or `unexpected_response`. |
| One item fails to process | It is retried on later polls up to `github.max_item_attempts`, then marked failed until the item is updated. |
| AI judgment fails or times out (`judge_timeout_seconds`) | Recorded as `judge_failed`, no Work, no retry, alert raised. |
| Starting the Work (`start`) fails | The draft stays; `action_error` is recorded and an alert is raised. |
| GitHub comment fails | The Work stays; `action_error` is recorded and an alert is raised; no retry. |
| Core stops during a judgment | At the next start the record becomes `judge_failed` (`interrupted`). |
| One Project's check fails | The other Projects still run. |

## What rules are tracked in git

`.gitignore` ignores `knowledge/`, `skills/` and `rules/` except the shipped defaults: `rules/system/defaults.yaml`, `rules/system/safety.yaml`, `rules/system/owl-defaults.yaml`, `rules/system/advisor-foreground.json` and `rules/role/advisor-defaults.yaml`, plus `rules/auto-work/defaults.json` for automatic Work creation. Any other rule file (including everything under `rules/project/`, and `rules/auto-work/local.json` and `rules/auto-work/projects/`), skill or knowledge note is local state and is not committed; back it up with the rest of `OWL_ROOT`.
