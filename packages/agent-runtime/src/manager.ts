import { managerPlanInvalid } from "./errors";
import { isRecord } from "./protocol";
import {
  prepareLegacySkillOutput,
  renderRolePrompt,
  skillFeedbackFromOutput,
  validateRoleOutput,
  type RoleSchema,
} from "./role-contract";
import { fitManagerPrompt } from "./manager-input-fit";
import { CRITERION_ORIGIN_QUOTE_MAX, DEFAULT_OWNER_LANGUAGE, TEST_KEEP_CRITERIA, finalizeOutputSchema, MANAGER_FINALIZE_OUTPUT_SCHEMA, MANAGER_FINALIZE_PAGES_OUTPUT_SCHEMA, MANAGER_PLAN_OUTPUT_SCHEMA, MANAGER_REPLAN_OUTPUT_SCHEMA, renderAcceptanceCriteria, validateAcceptanceCriteria, type AcceptanceCriterion, type OwnerLanguage, type TaskNecessity, type UiChange } from "@owl/shared";
import type { PlanWaitFor } from "@owl/shared/prerequisite";
import {
  type ManagerPlanRequest,
  type ManagerPlanResult,
  type ManagerVerdict,
  type TaskDetail,
  type WorkContext,
} from "./types";

export { MANAGER_FINALIZE_OUTPUT_SCHEMA, MANAGER_FINALIZE_PAGES_OUTPUT_SCHEMA, MANAGER_PLAN_OUTPUT_SCHEMA, MANAGER_REPLAN_OUTPUT_SCHEMA };

/** Upper bounds shared with Core's updateWork validation. */
export const WORK_TITLE_MAX_LENGTH = 500;
export const WORK_SUMMARY_MAX_LENGTH = 20_000;

/** A replan result may revise the Work's title/summary; null or absent means unchanged. */
export type ManagerPlan = ManagerPlanResult & {
  readonly updated_title?: string | null;
  readonly updated_summary?: string | null;
};

export function managerOutputSchema(request: Pick<ManagerPlanRequest, "mode" | "memory_mode" | "commit_language">): RoleSchema {
  return request.mode === "finalize"
    ? request.commit_language === "en" ? finalizeOutputSchema(request.memory_mode === "pages", true)
    : request.memory_mode === "pages" ? MANAGER_FINALIZE_PAGES_OUTPUT_SCHEMA : MANAGER_FINALIZE_OUTPUT_SCHEMA
    : request.mode === "replan"
      ? MANAGER_REPLAN_OUTPUT_SCHEMA
      : MANAGER_PLAN_OUTPUT_SCHEMA;
}

/**
 * The fixed Manager input: the same keys for every mode and call site, with
 * null or [] for anything the caller did not supply.
 */
export function managerPromptInput(request: ManagerPlanRequest): Record<string, unknown> {
  const context = request.context ?? {};
  return {
    mode: request.mode ?? "plan",
    work: request.work,
    tasks: request.tasks ?? [],
    reports: request.reports ?? [],
    notes: request.notes ?? [],
    trigger: request.trigger ?? null,
    context: {
      start_mode: typeof context.start_mode === "string" ? context.start_mode : null,
      failed_task_ids: Array.isArray(context.failed_task_ids) ? context.failed_task_ids : [],
      current_plan: Array.isArray(context.current_plan) ? context.current_plan : [],
      worker_questions: Array.isArray(context.worker_questions) ? context.worker_questions : [],
      base_merge_conflict: isRecord(context.base_merge_conflict) ? context.base_merge_conflict : null,
      owner_requests: Array.isArray(context.owner_requests) ? context.owner_requests : [],
      ...(Array.isArray(context.stopped_task_ids) ? { stopped_task_ids: context.stopped_task_ids } : {}),
      previous_output_feedback: isRecord(context.previous_output_feedback) ? context.previous_output_feedback : null,
      auto_recovery: isRecord(context.auto_recovery) ? context.auto_recovery : null,
      failed_tasks: Array.isArray(context.failed_tasks) ? context.failed_tasks : [],
      final_verdict: isRecord(context.final_verdict) ? context.final_verdict : null,
      work_verification: isRecord(context.work_verification) ? context.work_verification : null,
      work_review: isRecord(context.work_review) ? context.work_review : null,
      backlog_items: Array.isArray(context.backlog_items) ? context.backlog_items : [],
      rules: typeof context.rules === "string" ? context.rules : null,
      knowledge: typeof context.knowledge === "string" ? context.knowledge : null,
      skills: typeof context.skills === "string" ? context.skills : null,
      design_documents: Array.isArray(context.design_documents) ? context.design_documents : [],
      owner_replan_kind: typeof context.owner_replan_kind === "string" ? context.owner_replan_kind : null,
      ...(Array.isArray(context.criteria_index) ? { criteria_index: context.criteria_index } : {}),
      ...(Array.isArray(context.criteria_relaxations) ? { criteria_relaxations: context.criteria_relaxations } : {}),
      ...(Array.isArray(context.removed_owner_criteria) ? { removed_owner_criteria: context.removed_owner_criteria } : {}),
      ...(Array.isArray(context.goal_shortfalls) ? { goal_shortfalls: context.goal_shortfalls } : {}),
    },
  };
}

function taskFromOutput(value: Record<string, unknown>): TaskDetail {
  const task: {
    id: string;
    work_id: string;
    title: string;
    status: string;
    type: TaskDetail["type"];
    state_version: number;
    updated_at: string;
    parent_task_id: string | null;
    acceptance: string;
    acceptance_criteria: readonly AcceptanceCriterion[];
    review_round: number;
    failure_count: number;
    worker_generation: number;
    depends_on: readonly string[];
    context?: string;
    review?: boolean;
    notes?: string;
    replaces: readonly string[];
    required_sections?: readonly string[];
    required_tests?: readonly string[];
    wait_for?: PlanWaitFor;
    base_sync_only?: boolean;
    necessity?: TaskNecessity;
    assigned_designer?: "designer" | "lead_designer";
    ui_change?: UiChange;
    auto_recovery?: TaskDetail["auto_recovery"];
  } = {
    id: value.id as string,
    work_id: "",
    title: value.title as string,
    status: "ready",
    type: value.type as string,
    state_version: 0,
    updated_at: new Date().toISOString(),
    parent_task_id: null,
    acceptance: renderAcceptanceCriteria(value.acceptance_criteria as readonly AcceptanceCriterion[]),
    acceptance_criteria: value.acceptance_criteria as readonly AcceptanceCriterion[],
    review_round: 0,
    failure_count: 0,
    worker_generation: 0,
    depends_on: value.depends_on as readonly string[],
    replaces: value.replaces as readonly string[],
  };
  // Empty strings and null are the template's "not supplied" values; Core
  // treats an absent field as "use the default".
  if (value.context !== "") task.context = value.context as string;
  if (value.notes !== "") task.notes = value.notes as string;
  if (typeof value.review === "boolean") task.review = value.review;
  if (Array.isArray(value.required_sections)) task.required_sections = value.required_sections as readonly string[];
  if (Array.isArray(value.required_tests)) task.required_tests = value.required_tests as readonly string[];
  if (isRecord(value.wait_for)) task.wait_for = value.wait_for as unknown as PlanWaitFor;
  if (value.type === "design" && (value.assigned_designer === "designer" || value.assigned_designer === "lead_designer")) task.assigned_designer = value.assigned_designer;
  if (value.ui_change === "none" || value.ui_change === "minor" || value.ui_change === "major") task.ui_change = value.ui_change;
  if (typeof value.base_sync_only === "boolean") task.base_sync_only = value.base_sync_only;
  if (isRecord(value.necessity)) task.necessity = value.necessity as unknown as TaskNecessity;
  if (isRecord(value.auto_recovery)) task.auto_recovery = value.auto_recovery;
  return task;
}

const TEST_PLACEMENT_GUIDANCE = TEST_KEEP_CRITERIA.replace("Delete every other test before finishing.", "") + "Decide in the plan which tests stay; a Task may keep none. The Worker still writes tests first while working, then deletes the ones outside the three; tell it to add tests to the existing feature test file or fix the existing test that checks the same thing.";

const SMALL_TASK_BATCHING_GUIDANCE = [
  "Task granularity: give a Task of its own when it is heavy, needs a spec decision, or is risky (changes behavior, touches a wide area). Bundle small, mutually unrelated, low-risk items (doc fixes, removing stale comments or unused imports, single-place fixes) into ONE Task instead of one Task per item; its Worker handles them in parallel with subagents, each given a disjoint write scope.",
  "For a bundled Task, write acceptance criteria at bundle granularity, not one per item: for example \"the report lists which items were fixed and how\" and \"the build and tests pass\". Do not turn each small item into its own criterion, so the plan stays within max_acceptance_items.",
].join("\n");

const MODE_INSTRUCTIONS: Readonly<Record<"plan" | "replan", readonly string[]>> = {
  plan: [
    "Plan the Work in the input below as Tasks. The Worker runs every Task except type design Tasks, which the Designer runs. Give each Task a unique id, and use depends_on to order Tasks that need earlier results. Every Task's replaces is [] in a plan. For a doc Task list the headings it must contain in required_sections, and for a test Task the test files Core must run in required_tests; otherwise both are [].",
    "Maximize safe parallelism across the Work: put substantial (not small, see the Task granularity rule) independent outcomes in sibling Tasks with no depends_on, and add a dependency only when a Task needs another Task's output, files, or decision. When Hybrid Mode is enabled, a Worker can also use Owl's dispatch tool to run independent parts of its assigned Task concurrently, then wait for the results and integrate and verify the whole Task. Do not serialize independent work just to impose an order: never add an unnecessary depends_on between independent Tasks, so they can run in parallel.",
    "If work.owner_guidance is present, the Owner's answers take priority.",
    "context.previous_output_feedback is null unless your previous plan was rejected or needs repair; then kind says which (plan_rejected, fields_missing: return the same plan with only those fields fixed, quality_rejected, quality_repair), errors lists the validator's problems (one sentence each) and warnings lists the plan quality findings (task_ref, title, code, detail, measured, threshold): fix exactly those. context.rules holds the rules every plan must follow (null if none).",
  ],
  replan: [
    "This is a REPLAN. \"tasks\" lists the root failed Tasks (may be empty). context.current_plan lists every Task in the Work with id, manager_task_id, status, depends_on, required_sections / required_tests (only when stored) and failed_by_dependency (true = it failed only because a dependency failed; do not retry or replace it, it resumes on its own).",
    "When context.input_file is set, the input was too long to include: tasks is empty here and the file at context.input_file holds the whole Manager input as JSON (the failed Tasks with their full acceptance criteria, current_plan and the rest); read it before planning.",
    [
      "Replan protocol:",
      "- To retry a failed Task, include it with its existing id and replaces: [] (you may revise title, acceptance_criteria, context, type, review, assigned_designer, required_sections and required_tests; restate the last two, [] clears them). Its depends_on replaces the Task's current dependencies: copy them from current_plan to keep them, or change them (existing Task ids or ids of new Tasks in this replan; not itself and not a cancelled Task).",
      "- A failed task with failure.kind \"acceptance_defect\" has criteria that cannot be proven inside the Task (listed in acceptance_defects; when one names no criterion, all of the Task's criteria are named). Protect what the Owner asked for in the Work summary; you may change which Task proves it, in what order and how. Retry that same Task with its existing id and replaces: [], fix only the named criteria, keep the other criteria (restate the whole acceptance_criteria array, ids AC1, AC2, ... in order), and do not set wait_for or supersede it. Write one auto_recovery.criteria_relaxations entry (criterion_id, reason, keeps, moved_to) for each named criterion you repair; moved_to is [] unless you use choice 3. A verification criterion must not depend on a branch that keeps moving (main, a work branch); pin it to a fixed commit instead.",
      "- A named criterion with origin manager may also become a goal criterion (requirement goal) or a check the Task itself can run, such as a stub, a fixture or a unit test.",
      "- A named criterion with origin owner (or without an origin) keeps its id, kind and requirement. Choose the first possible: 1. Change how to check it; its text stays as it is or becomes exactly its origin quote. 2. Add the Task that produces what is needed to depends_on, keeping text and check; when other Tasks wait for this one or a cycle would form, choose 3. 3. Move the part this Task cannot prove to a criterion of a NEW follow-up Task whose depends_on lists this Task and the needed Task; rewrite the original to what this Task can prove, give the new criterion the same kind and requirement, point moved_to at it ({task_id: the new Task's id, criterion_id}), and make the two criteria together say what the original said.",
      "- When every choice would reduce what the Owner asked for, or it needs money the Owner did not ask for, an irreversible operation, external publication or work only the Owner can do, or two readings give different results, ask the Owner: add {task_id, criterion_id, cause, detail, owner_quote: \"\"} to owner_needed (cause wish_lost, cost, irreversible, owner_work or ambiguous in that order; detail: what would be reduced or what the Owner has to decide). Only in this case may tasks and task_actions be [] while a Task is failed. Apart from this and the next item, owner_needed is [].",
      "- When the Owner's current instruction or answer says to drop or change an Owner criterion that a defect names, or one that was moved (moved_to in context.criteria_relaxations), do not ask again: add it to owner_needed with owner_quote copying the Owner's words exactly as written (detail: what the Owner decided), and return tasks and task_actions as usual.",
      "- A criterion listed as moved_to in context.criteria_relaxations stays unless the Owner says to drop or change it. When you rewrite, retry, replace or cancel its Task, copy its text, kind, requirement and origin as they are; when you split the Task, keep the criterion whole in the last Task. When a defect names it, repair it by choices 1-3.",
      "- context.failed_tasks[].defect_owner_answered false: the Owner has not answered about that Task, so even when the Owner's current words are about another Task, repair its named Owner criteria only by choices 1-3. true: follow the Owner's answer for that Task.",
      "- The Owner reads reason and keeps in the completion report: write short sentences without ids or internal names.",
      "- context.stopped_task_ids lists Tasks stopped by the Owner's instruction. Each keeps its worktree. Leave a Task out to run it unchanged, list it with its existing id to revise it in place, or replace it with new Tasks.",
      "- When an Owner request in context.owner_requests lists \"Criteria rewrites\" for a Task, retry that same Task with its existing id and replaces: [], replace the text and check of each listed criterion with the given after and check, keep every other criterion as it is (restate the whole acceptance_criteria array), and follow the request's Instruction. When that request also has an \"Owner's words\" line, give each rewritten criterion origin kind \"owner\", source \"decision_answer\", and copy into quote one sentence of the Owner's words exactly as written.",
      "- A failed task with failure.kind \"external_blocker\" stopped on a problem outside its own scope: one that already exists on the base branch (cause pre_existing), a gap in the Project environment (cause environment), or the guard stopped it from creating a new file under the Project's screen paths because it has no screen design (cause screen_design); see its summary, evidence and suggested_fix. Fix it inside this Work: add a NEW Task that removes the cause (suggested_fix is a starting point, not a requirement) and retry the failed Task with its existing id, replaces: [] and depends_on including the new Task's id. Do not use wait_for for it. Do not change its acceptance criteria to hide the problem.",
      "- For cause screen_design, the NEW Task is a design Task with ui_change major that designs the screens named in summary and suggested_fix; retry the failed Task with ui_change major and depends_on including that design Task. Do not lower ui_change or move the files elsewhere to avoid the design. When a reviewer_replan_requested summary says a Task's screen change needs a screen design, do the same.",
      "- If a Task failed because of a prerequisite this Work cannot meet itself (another Work's completion, a merge into the base branch, an Owner decision), do not retry it unchanged: retry it with wait_for {reason, conditions[{kind, target, paths, description}]}. Core watches the conditions and runs the Task again once they hold. Use depends_on, not wait_for, to wait for a Task of this Work. context.failed_tasks[].no_progress holds the count of consecutive no-progress results and the limit; at the limit the Work goes to the Owner. Use a condition of kind \"owner\" only when what the Owner asked for cannot be done, would be reduced or stay unverified, needs money the Owner did not ask for, an irreversible operation or external publication, needs work only the Owner can do (such as a login or a key), or two readings give different results; write in its description what is reduced or what the Owner has to decide. Core holds the Task until the Owner resumes. A choice that is only about how to proceed is yours to make. Use wait_for only on a retried Task (replaces: []); everywhere else it is null.",
      "- base_sync_only: set true only on a Task in a plan, a retried Task (replaces: []) or a NEW Task with replaces (in a replan) whose only purpose is to merge the base branch into the Task's branch and make its existing checks pass again (resolving conflicts and fixing what the merge broke). Leave it null when the attempt also changes what the Task delivers or addresses review findings about the Task's own work. The mark applies to this attempt only: restate it on every retry. Core counts marked attempts against separate limits (remake_limits.base_sync_lineage_*) and shows them to the Owner apart from the main work.",
      "- To replace a failed Task, add a NEW Task whose id does not appear in current_plan and list the replaced ids in replaces. Tasks that depended on a replaced Task will depend on the Tasks that replace it.",
      "- Every root failed Task must be either retried or replaced. Do not include completed or cancelled Tasks, do not reuse their ids, and do not depend on cancelled Tasks.",
      "- Preserve or improve safe parallelism: make independent retried/replacement/new Tasks siblings without depends_on; keep a dependency only when the work requires another Task's result, files, or decision.",
      "- Return {\"tasks\": []} only when no root failed Task remains and nothing needs to be added (reopen, or a final check that judged the Work incomplete but the Owner says it is done).",
      "- Before adding or changing any acceptance criterion because of a rejection or failure, re-examine each criterion against the Work's purpose and the original Task's purpose, and do not add a criterion that does not serve them; do not copy review findings into criteria verbatim.",
      "- For every retried or replacement Task, write necessity and the acceptance_criteria fields again from the Work's request and the failure instead of copying them: drop criteria whose if_omitted you cannot state, and make heavy checks lighter before you keep them.",
      "- If work.owner_guidance is present, the Owner's answers take priority.",
    ].join("\n"),
    [
      "Open Tasks (only when context.owner_replan_kind is instruction, reopen, decision, work_update or auto_conflict):",
      "- The Owner's request can arrive while Tasks are still running or blocked. Core does not stop them; you decide for each open Task in current_plan (status waiting, ready, running, verifying, review_fix_waiting, paused or judgement_waiting).",
      "- Continue: leave it out of tasks and task_actions.",
      "- Replace: add a NEW Task and list the open Task's id in replaces; its Agent is stopped and Tasks that depended on it depend on the new Task.",
      "- Cancel: add {task_id, action: \"cancel\", reason} to task_actions. Every Task that stays must not depend on a cancelled Task: cancel or replace such dependents too.",
      "- A criterion listed as moved_to in context.criteria_relaxations keeps the original origin and requirement when you open, rewrite or replace its Task.",
      "- Treat as done: add {task_id, action: \"complete\", reason} to task_actions when the Owner says the Task's result is not needed or already exists. Its Agent is stopped and its worktree is not merged.",
      "- Use [] for task_actions in every other replan.",
    ].join("\n"),
    [
      "Work title and summary (updated_title, updated_summary):",
      "- Set them only when context.owner_replan_kind is instruction, reopen, decision or auto_conflict and an Owner's request in context.owner_requests changes the Work's goal, scope or constraints. When context.owner_replan_kind is null or work_update, both are null.",
      "- Reflect only what the Owner's request changed; keep every other sentence of work.summary exactly as it is, in its original language and formatting. Return the whole revised text, not a diff.",
      "- Keep each line in the section (受け入れ条件 or 目標) the Owner put it in, unless the Owner's instruction moves it.",
      "- When the request does not concern the title or the summary, leave that field null (null means unchanged). updated_title is 1-500 characters; updated_summary is at most 20,000 characters.",
    ].join("\n"),
    "context.failed_tasks gives, per root failed Task, why it failed (failure.kind with its fields: reason, question, work_done, verdict, merge_conflict_files; for verification_failed see verification_failure, for external_blocker see cause (pre_existing, environment or screen_design), summary, evidence and suggested_fix, for acceptance_defect see acceptance_defects, whose criterion_id points at an entry of acceptance_criteria), its last report (last_report, null if none) and the reviewer_findings or verification_failure of its latest attempt. Change what caused the failure; do not repeat the same plan.",
    "trigger says why the Manager is called, as fields only; each kind is explained below. initial_plan: plan the Work from the request. task_failed: trigger.tasks[] has one entry per Task that needs you, and its kind says why: launch_conflict (its worktree could not be set up because of merge conflicts in merge_conflict_files), verification_error (verification could not run; message is the error), failure_threshold (the Worker failed repeatedly; error_key, reason and question are the Worker's own), verification_exhausted (verification kept failing; see that Task's failure.verification_failure), reviewer_error (the Reviewer could not finish; message is the error), design_document_missing (the Task needs a design document that does not exist), review_budget_exhausted (attempts reached limit review rounds), reviewer_replan_requested (the Reviewer asked for a replan; summary is its own), review_exhausted (the Reviewer found defects and no review rounds remain), budget_exhausted (the remake or review budget ran out and Core restores it once for this replan; require_different_approach is true: retry or replace the Task with a different approach, because the same context, notes and acceptance_criteria are rejected; context.auto_recovery has the budget used), external_blocker (the Worker reported a pre-existing problem or an environment gap; cause is pre_existing or environment, details in that Task's failure), task_integration_failed (the Task passed after verification or review, but merging it into the Work branch work_branch failed: failure_kind merge_conflict with merge_conflict_files, commit_failure, or worktree_restore_failure (a Reviewer fix could not be undone, so the Task worktree may still hold the Reviewer's changes); message is the error). queued_failed_tasks: Tasks failed earlier without a replan; retry or replace each. work_verification_failed: the integrated Work branch failed verification; context.work_verification has the failing command and output; when core_tests_failed is true, add fix Tasks only for the failing tests in work_verification.core_tests and do not redo completed Tasks. work_review_gaps: the whole-Work review found broken links between completed Tasks; context.work_review has round, summary and findings (kind, from_task_id, to_task_id, file, line, problem, fix, evidence). Add only the fix Tasks that close these links, one Task per link or per group of findings on the same files. Do not redo or re-plan completed Tasks. Fix them inside this Work: do not move them to the backlog. When a finding does not hold after you read the code, add no Task for it. owner_request: the Owner (or Core, when automatic is true) asks for a change; owner_replan_kind is decision, reopen, instruction, work_update, auto_conflict or auto_final, and situation says what was open: failed_tasks (context.failed_tasks), base_merge_conflict (context.base_merge_conflict: add one Task that merges the latest base_branch into the Work in its worktree, resolves the conflict in files keeping both sides' intent, and commits; base_branch null means the Project base branch), final_incomplete (context.final_verdict), integration_verification (context.work_verification), other. design_completed: trigger.design_task_ids are the ids of the design Tasks that just completed; read the matching design documents in context.design_documents and add new implementation Tasks that depend on those design Tasks (this also applies to a Work with work.design_mode lead); do not redo completed Tasks. final_check: all Tasks completed; give the final verdict. When context.previous_output_feedback is not null, your previous replan was rejected or needs repair: fix the problems it lists (errors, warnings; kind fields_missing means return the same replan with only those fields fixed). context.owner_requests lists the Owner's requests to act on, oldest first; each entry's text is the Owner's own words, kept whole (kind decision, reopen or instruction; text is empty when the Owner sent only files). An entry may have attachments, the files the Owner sent with it, each {filename, mime, bytes, status, path}: read each file at path before you plan, and a quarantined file has path null so it cannot be read. An entry can also be {kind: work_update, changed_fields, previous_title, previous_summary} when the Owner rewrote work.title or work.summary (the new values are in work; [] if none). context.worker_questions holds the Workers' questions to answer, one {task_id, question} each ([] if none). context.final_verdict holds the final check's summary and missing items when this replan follows an incomplete final check (null otherwise). context.rules holds the rules every plan must follow (null if none).",
    "context.auto_recovery is null unless Core is replanning as an automatic recovery (kind, attempt_no of limit, instruction, previous_failures). previous_failures lists what earlier automatic attempts tried and why each did not fix the problem; do not repeat them. The recovery kind can be budget_exhausted (the Task used up its attempt or time budget: split it into smaller Tasks or narrow its scope) or partial_repeated (the same Task kept ending partial with the same missing items; its trigger entry has kind partial_repeated). For partial_repeated, in that Task's auto_recovery: (1) criterion_checks: for each open criterion, give one argv command (no shell, one of the Project's allowed commands) that proves whether it already holds; Core runs each once in the Task's last worktree and, when all pass, keeps the criteria and tells the Worker to report success with that evidence. (2) rule_applicability, never empty: for each open criterion, name the rule the Worker kept citing, say applies true or false, and why; it is added to the Task's notes. (3) Only a criterion whose origin is manager that still fails may be relaxed, as for criteria_too_strict; criteria with origin owner are kept as they are. Otherwise change the approach. It can also be integration_conflict (a merge conflict: add a Worker Task that keeps both sides' changes and whose acceptance criteria require both parents' changes to remain and the Project's check_commands to pass; if both cannot stay, ask the Owner instead) or final_incomplete (the final check found the Work incomplete: add Tasks for the missing items; previous_failures holds the missing items of earlier rounds, so do not repeat a fix that did not work).",
    "context.work_review is set only for work_review_gaps in a replan, and in finalize when the whole-Work review left gaps that were not fixed in this Work (null otherwise). Its texts may be clipped to fit the input limit; when trim is not \"texts\" or omitted_findings is above 0, fields or findings were also cut. The file at findings_path holds every finding in full: read it when what you got is not enough to decide.",
    "context.work_verification is set when the Project's checks failed on the Work branch with every Task merged (failed_command_id and the output of each command); add or change Tasks so that the failing command passes (null otherwise).",
  ],
};

const ACCEPTANCE_GUIDANCE =
  "Write acceptance criteria a Reviewer can check in one pass. When a criterion covers every occurrence of something (\"all\", \"every\", \"each\"), name its concrete scope: the directories or files, the identifiers, event types or UI surfaces it includes, and what it excludes, such as historical data or tests. Make the acceptance criteria require the build and the tests related to what the Task changes, and name those specific tests or checks. Core runs the whole test suite once, at the end of the Work, and a Task runs only the tests related to its change. Do not require the whole test suite to pass in acceptance criteria, and do not plan any Task (such as a final finishing Task, or a Task to fix failures found by a whole run) whose goal is to run the whole suite. When the Work needs the whole test suite, set work_full_test_run to true instead: Core then runs the whole suite at the end of the Work, regardless of the diff. If a criterion still asks for the whole suite (for example \"all existing tests pass\"), Core removes it from the Task and defers it to the end of the Work; context.removed_owner_criteria lists the Owner-written ones it removed (task, text). Core re-checks the failed and related tests after a fix, and do not require comparing failures with the base branch (main) or checking whether a test also fails there. Plan a Task to fix an already failing test only when the Work asks for it; Core quarantines test files that also fail on the base and lists them in one backlog item per Project, so do not plan a Task to register them. A test that this same Work's changes broke (for example a test still asserting behavior an earlier Task changed on purpose) is not an already failing test: have the Task that finds it fix or update that test in the same Task, and do not defer it to the backlog or to a later Task. Do not put report-format requirements in acceptance criteria, such as \"state X in the report\", \"paste the command output verbatim\" or \"list Y in the report\"; write criteria about the deliverable's behavior and about verification that can be run and checked (tests, commands, file state). Write each criterion as what must work correctly (behavior and result). Do not make the verification procedure, the way to prove it, or the details of the scripts to use into a criterion unless the Owner explicitly specified them.";

const ORIGIN_GUIDANCE =
  `Give every acceptance criterion an origin. kind owner: the criterion restates what the Owner wrote in the Work summary, an instruction or a Decision answer; set source to summary, instruction or decision_answer and copy the Owner's sentence word for word into quote (at most ${CRITERION_ORIGIN_QUOTE_MAX} characters); Core rejects an owner criterion whose quote is not found in the Owner's words. From the Work summary only a line of its 受け入れ条件 (Acceptance) section (requirement required) or its 目標 (Goals) section (requirement goal) may be quoted as owner; a criterion you derive from any other section (方針, 背景, 注意 and so on) is origin manager, and Core sends it back if marked owner. A quote from an instruction or a Decision answer stays owner. kind manager: you added the criterion yourself; source is null and quote is "". A criterion the Owner asked for is not held to the lightness limits of the plan quality check, but only an Owner quote makes it one. When the context has auto_recovery of kind criteria_too_strict, a criterion was judged too strict: loosen only criteria whose origin is manager (a smaller scope, a lighter or sampled check), keep the same id, kind and what is still checked, write each change in the Task's auto_recovery.criteria_relaxations (criterion_id, reason, keeps), and never change or remove a criterion with origin owner or without an origin, except as the acceptance_defect rules say. A criterion that received part of another through moved_to keeps that criterion's origin and requirement. Apart from rewriting criteria listed in acceptance_defects, in every other case auto_recovery.criteria_relaxations is [].`;

const REQUIREMENT_GUIDANCE =
  "Give every acceptance criterion a requirement. required: the Task is not done without it. Keep required criteria few: only what the Task's purpose needs and what can be checked inside the Task. goal: wanted but not required; when it is not met the Worker reports why and the Task still completes. Never make a criterion that depends on anything outside the Task (production, live services, other Works, people's answers) required. Declare it in outside_state: for every criterion write the state outside the Task that decides pass or fail (a live service, another Work, an external job, a person's answer, a tool or device the sandbox lacks), or an empty string when commands in the worktree decide it. Core rejects a required criterion with a non-empty outside_state unless its origin is owner. When you write the plan, check each criterion yourself: can the Worker decide pass or fail with commands and tests that run in its worktree and sandbox? If not, make it a goal or change its check to a stub, a fixture or a unit test before you submit the plan; otherwise the Reviewer returns it as acceptance_defect after the Worker's first run. Make count criteria (\"at least N\", \"N or more\") and procedure criteria (\"do X before Y\", \"use tool Z\") goals, unless the Owner wrote them under 受け入れ条件 (Acceptance). An owner criterion keeps the section it comes from: a sentence quoted from the Work summary's 目標 (Goals) section is goal, and one quoted from 受け入れ条件 (Acceptance) is required; Core rejects a plan that changes this. When the Owner's instruction or Decision answer changes whether a criterion is required, quote that instruction or answer as its origin. Do not change the requirement of an existing criterion in an automatic replan, except turning a criterion with origin manager that acceptance_defects names from required into goal. The build and a run of the tests related to what the Task changes stay required, even when the Worker deletes tests that meet none of the three afterwards.";

const NECESSITY_GUIDANCE =
  "Plan only what the Work needs. Every Task and every acceptance criterion must serve a part of the Owner's request; a Task, criterion, test or check whose absence would harm nothing does not belong in the plan. Give every Task a necessity: serves (the part of the request it serves) and if_omitted (what goes wrong for the request without it). Give every acceptance criterion its own fields in acceptance_criteria: id (AC1, AC2, ... in array order), text (what must be true), check (how to check it, runnable inside the Task), serves, if_omitted, check_weight, weight_reason and kind. Set each criterion's kind: spec_test only when the criterion asks for a test that must remain and meets one of the three test-keeping criteria (not a check of this Task's implementation details or one that duplicates an existing test); otherwise work_check. Core deletes test files added by any Task with no spec_test criterion, test-type Tasks included. Choose the lightest check that proves each criterion: a small sample, a stub provider, a temporary copy with a few items. Use check_weight heavy (real model or paid API calls, production-size data or copies of it, every item of a large set, runs of about ten minutes or more) only when no lighter check can prove what the request needs, and then give the reason in weight_reason; otherwise weight_reason is an empty string. Core reads these fields as they are, so put each fact in its own field; an output with missing fields is returned to you to fix the format only. Core rejects heavy checks without a reason. A goal still needs serves and if_omitted; a goal no one needs does not belong in the plan.";

const DESIGN_TASK_GUIDANCE: readonly string[] = [
  "Use type design for a Task whose deliverable is a design: architecture, data model, API, UX, or implementation approach. The Designer writes an external design document and changes no repository files.",
  "Set assigned_designer on every design Task. Use lead_designer only when the Work's request asks for the screen design to be left to the Lead Designer: plan that screen design (the look, layout and HTML mocks of each screen) as its own design Task with lead_designer, and plan the design of the content (data model, API, behavior) as separate design Tasks with designer. Use designer for every other design Task, and null for Tasks that are not design Tasks. In a replan, restate assigned_designer on a retried or replacement design Task; null on a retried design Task keeps its current value, and null on a retried Task that becomes a design Task leaves it to the Work's design mode.",
  "A design Task that designs screens (look and layout), whichever Designer is assigned, also saves one HTML mock per screen with save_design_mock, never as HTML in the Markdown document; Owl writes into its mock directory; a Task that depends on it sees that directory as design_mock_dir in its dependencies. If the request names where the mocks should be saved, add a doc or code Task that depends on that design Task and copies the mocks there; do not put that copy in the design Task's acceptance criteria.",
  "When the Work asks for a design or design document, plan design Tasks and research Tasks if useful.",
  "For implementation, plan a design Task only for heavy work: a new subsystem or feature spanning several components; a major screen change (ui_change major); API, data model, or cross-cutting changes; or work split into three or more implementation Tasks. For small or straightforward changes, plan implementation Tasks directly.",
  "Set ui_change on every Task: how much it changes the product's screens. major: it adds a screen, page or screen component, or largely changes a screen's layout or look. minor: wording, a few lines of CSS, or small spacing, color or size changes. none: no screen change. On a design Task, major means the Task designs screens (look, layout and HTML mocks); a lead_designer design Task always designs screens.",
  "A Task other than design with ui_change major must depend directly on a design Task that designs screens (ui_change major or lead_designer); Core rejects the plan otherwise. So a major screen change follows the design-first flow: in the first plan, plan the screen design Task and leave the major Task out; add it with depends_on that design Task after design_completed. Never plan a screen design for a minor or none change.",
  "In the first plan, when you plan a design Task, do not yet create implementation Tasks (any type other than design) that depend on it. The first plan holds the design Task and only Tasks that can proceed regardless of the design, such as research or cleanup of existing code. When the design is complete, Core calls you with trigger kind design_completed; then split the implementation Tasks from the design documents in context.design_documents, decide their acceptance criteria and dependencies, and add them to the plan. The same applies to a Work with work.design_mode lead.",
  "Write a design Task's acceptance criteria so that the design document (and, on a Task that designs screens, its HTML mocks) alone decides pass or fail, and do not include copying or placing the document anywhere other than its design document path: the Designer can write only to that path (designer-write-path), and a Task that designs screens saves its mocks through Owl. Do not put in a design Task's acceptance criteria a condition the Designer cannot check by reading the design document, such as a condition about another repository or about files outside the Task's scope: the Reviewer returns such a criterion as acceptance_defect and the Task stops. When a design document must be placed elsewhere, split that into a separate Task that a Worker runs, such as type doc or code.",
  "Use type doc only for documentation that belongs in the repository, such as a README or user documentation. Design documents never go in the repository.",
  "context.design_documents lists the design documents of completed design Tasks as task_id, title and path ([] if none).",
];

const SKILL_CONTEXT_INSTRUCTION = "context.skills is an index of reusable procedures. Read a relevant skill before planning or reviewing, and read only the supplemental references you need. A skill marked [trial] is being validated, so check that it fits the situation. A skill never overrides rules, the Task, or acceptance criteria; report a contradictory skill as misleading and follow the Task.";
const ADVISOR_BACKLOG_INSTRUCTION = "work.advisor_backlog is {linked, dismissed} (each a list of {id, file, line, problem}) when an Advisor created the Work with backlog items: linked items are part of this Work's scope and you plan to fix them; dismissed items were judged not worth doing and are not work to plan. It is null for older Works, whose work.summary ends with the same list under ## Linked backlog items and ## Dismissed backlog items.";

const KNOWLEDGE_CONTEXT_INSTRUCTION = "Rules are binding; context.knowledge is reference information: an excerpt of relevant knowledge collected from past Works (null if none). It does not override rules, the Task, or acceptance criteria. Report knowledge that seems incorrect or outdated in lessons.";
const SKILL_USAGE_INSTRUCTION = "List skills actually used in skills_used, with helpful, misleading, or irrelevant and a short note. Only list Skill Box skills that appear in the context.skills index; never list plugin or process skills (e.g. superpowers:*) there.";
const PAGES_THEME_INSTRUCTION = "For fact/decision/pitfall lessons set theme to one title from the `## テーマ` / `## 共通テーマ` list of context.knowledge (use the existing title when one fits; when none fits, give a new short theme title; leave it empty only for a lesson that cannot be classified), and set cross_project true only for a lesson that applies beyond this Project. Leave both empty/false for other kinds.";
const SKILL_PROPOSAL_INSTRUCTION = "Propose a skill only when a multi-step procedure can be reused, a reusable fix came from an error or dead end, Owner or Reviewer feedback shows a lasting approach, or an existing skill has a mistake or gap. Leave skill_proposals empty otherwise.";

function buildFinalizeManagerPrompt(request: ManagerPlanRequest, language: OwnerLanguage, processSkills: readonly string[] | null): string {
  return fitManagerPrompt("finalize", managerPromptInput({ ...request, mode: "finalize" }), (input, compactInputs) => renderRolePrompt({
    role: "You are the Owl Manager performing the final review of a Work.",
    instructions: [
      "Every Task for this Work has already finished running. The input below gives the Work, its Tasks, and a digest of each completed Task's final report.",
      "reports[] holds one digest per completed Task: task_id (links it to a Task in tasks), status, verification_status, acceptance (criterion_id, status, evidence), work_done, changed_files, remaining_issues and report_path. Judge from the digests; open the file at report_path (the full Worker report as JSON) only for a Task whose digest is not enough to decide.",
      "When the input was shortened to fit its limit, a report may carry its Task's title and status and give report_file, a file in context.report_dir, instead of report_path; context.passed_tasks, when present, maps the task_id of each completed Task whose verification and every acceptance criterion passed to its report file, work_done and criterion ids, and the ref of each such criterion is task:<task_id>:<criterion_id>.",
      "When context.input_file is set, the input was too long even so: tasks and reports are empty here, the file at context.input_file holds the whole Manager input as JSON (every Task, report digest and criterion), context.criteria_index still lists every criterion ref, and context.unmet_criteria gives the ref, status and requirement of each Task criterion that did not pass; read that file before judging.",
      "reports[].task_id links each report to a Task in tasks. Tasks with status cancelled were replaced by a replan or cancelled by the Owner and have no report; do not count their absence as missing work.",
      "Read the reports and judge whether the Work's goal was achieved by the completed Tasks.",
      "When context.work_review is set, judge the criteria its findings touch with those gaps in mind.",
      "context.design_documents lists the design documents written by completed design Tasks as task_id, title and path ([] if none); a design Task's deliverable is that document, not repository changes.",
      "context.criteria_relaxations, when present, lists the acceptance criteria that were changed during the Work: original, relaxed, and moved_to with the current criterion of each Task that received a part. Compare the original with what the criteria say now, moved parts included, and judge whether what the Owner asked for is met. For a record whose method is dropped_by_owner, also check that its owner_quote really drops or changes that criterion (a record without owner_quote means the Owner removed the wish from the Work summary). When it is not met, the verdict is incomplete.",
      "context.backlog_items lists the backlog items (id, file, line, problem, suggestion) this Work was started to handle ([] if none). Put in unaddressed_backlog_items (item_id and reason) every item the completed Tasks did not actually address; those items return to the backlog. Use only ids from context.backlog_items; every other item is treated as done. This does not affect verdict.",
      "context.work_verification is the result of the Project's checks run on the Work branch with every Task merged (status, commands, failed_command_id). Do not judge the Work complete unless status is passed; when status is not_applicable, judge from the Task reports.",
      "context.criteria_index lists every condition of this Work with a ref and its requirement: the Work summary's 受け入れ条件 (Acceptance) lines, its 目標 (Goals) lines, and the acceptance criteria of the completed Tasks. Set criterion_ref on each missing item to the ref of the condition it is about, or null when it is about none of them; Core decides from that ref whether the item is a goal, and an item without a goal ref always counts as required. Give every missing item a reason. context.goal_shortfalls lists the goals already recorded as not met, with reasons; they are reported to the Owner and are never a reason for incomplete, and you do not need to list them again. Put a recorded goal with source final_check and resolution null in goals_met only when a report of a Task completed after its recorded_at shows it is now met, and give that as evidence.",
      SKILL_CONTEXT_INSTRUCTION,
      KNOWLEDGE_CONTEXT_INSTRUCTION,
      ADVISOR_BACKLOG_INSTRUCTION,
      SKILL_USAGE_INSTRUCTION,
      SKILL_PROPOSAL_INSTRUCTION,
      "Include in lessons only insights reusable in future Works. Exclude one-off circumstances, facts unique to this Work, and points that can be readily derived again.",
      "Use kind=procedure with procedure text for reusable steps. Use fact/decision/pitfall with topic for durable facts, reasoned decisions, and failure patterns. Use rule_candidate with rule_text/rule_scope only for short binding instructions; a rule_candidate becomes a rule only after Owner approval. Write rule_text in general wording that applies to any Project and Work: never put file names, paths, Project names, Task numbers (T3) or Work numbers (#12) in it. If the lesson cannot be stated without them, use pitfall or decision instead of rule_candidate.",
      ...(request.memory_mode === "pages" ? [PAGES_THEME_INSTRUCTION] : []),
      ...(request.commit_language === "en" ? ["Put in verdict.commit_subject an English, imperative-mood, one-line summary of what this Work changed, in ASCII only and at most 72 characters (for example \"Add commit_language setting\"). It becomes the subject of the Work's commit."] : []),
    ],
    processSkills,
    output: managerOutputSchema(request),
    outputRules: ["Set verdict complete exactly when no missing item is about a required condition (every missing item has a criterion_ref whose requirement is goal, or missing is []).", "Every criterion_ref is a ref from context.criteria_index or null.", "Every item_id in unaddressed_backlog_items is an id from context.backlog_items."],
    language,
    inputs: [{ name: "Manager input", value: input }],
    compactInputs,
  }), request.context?.prompt_max_chars, request.context?.prompt_input_dir);
}

export function buildManagerPrompt(
  request: ManagerPlanRequest,
  language: OwnerLanguage = DEFAULT_OWNER_LANGUAGE,
  processSkills: readonly string[] | null = null,
): string {
  const mode = request.mode ?? "plan";
  if (mode === "finalize") {
    return buildFinalizeManagerPrompt(request, language, processSkills);
  }
  return fitManagerPrompt(mode, managerPromptInput({ ...request, mode }), (input, compactInputs) => renderRolePrompt({
    role: "You are the Owl Manager.",
    instructions: [...MODE_INSTRUCTIONS[mode], TEST_PLACEMENT_GUIDANCE, SMALL_TASK_BATCHING_GUIDANCE, ACCEPTANCE_GUIDANCE, ORIGIN_GUIDANCE, REQUIREMENT_GUIDANCE, NECESSITY_GUIDANCE, ...DESIGN_TASK_GUIDANCE, SKILL_CONTEXT_INSTRUCTION, KNOWLEDGE_CONTEXT_INSTRUCTION, ADVISOR_BACKLOG_INSTRUCTION, SKILL_USAGE_INSTRUCTION],
    processSkills,
    output: managerOutputSchema({ mode }),
    outputRules: [],
    language,
    inputs: [{ name: "Manager input", value: input }],
    compactInputs,
  }), request.context?.prompt_max_chars, request.context?.prompt_input_dir);
}

/** The schema accepts whitespace-only text; a Task necessity with a blank field is a format error. */
function blankNecessity(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return ["serves", "if_omitted"].find((key) => typeof value[key] !== "string" || value[key].trim() === "") ? "necessity:blank" : null;
}

/** The schema cannot express "required for this kind": a procedure needs its steps and a rule candidate its rule text. */
function blankLessonField(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const blank = (lesson: Record<string, unknown>, key: string) => typeof lesson[key] !== "string" || lesson[key].trim() === "";
  for (const lesson of value) {
    if (!isRecord(lesson)) continue;
    if (lesson.kind === "procedure" && blank(lesson, "procedure")) return "lessons:procedure:blank";
    if (lesson.kind === "rule_candidate" && blank(lesson, "rule_text")) return "lessons:rule_text:blank";
  }
  return null;
}

export function parseManagerPlanWithFeedback(
  payload: Record<string, unknown>,
  request: ManagerPlanRequest,
): { readonly result: ManagerPlan; readonly skill_feedback: import("@owl/shared").SkillFeedback | null } {
  const schema = managerOutputSchema(request);
  const prepared = prepareLegacySkillOutput(schema, payload);
  payload = prepared.payload;
  // Verdicts from before backlog items were tied to Works lack the field; malformed entries are ignored.
  if (request.mode === "finalize" && isRecord(payload.verdict)) {
    const raw = payload.verdict.unaddressed_backlog_items;
    const items = raw === undefined ? [] : Array.isArray(raw)
      ? raw.filter((entry) => isRecord(entry) && typeof entry.item_id === "string" && entry.item_id !== "" && typeof entry.reason === "string")
      : raw;
    payload = { ...payload, verdict: { ...payload.verdict, unaddressed_backlog_items: items } };
  }
  if (request.mode === "finalize" && request.commit_language === "en" && isRecord(payload.verdict)) {
    // A missing or mistyped subject must not fail the verdict; the git gateway falls back to its English default.
    payload = { ...payload, verdict: { ...payload.verdict, commit_subject: typeof payload.verdict.commit_subject === "string" ? payload.verdict.commit_subject : null } };
  }
  if (request.mode === "finalize" && request.memory_mode === "pages" && isRecord(payload.verdict) && Array.isArray(payload.verdict.lessons)) {
    // theme and cross_project are optional for the model; absent means no theme and not cross-project.
    const lessons = payload.verdict.lessons.map((lesson) =>
      isRecord(lesson) ? { ...lesson, theme: lesson.theme ?? "", cross_project: lesson.cross_project ?? false } : lesson);
    payload = { ...payload, verdict: { ...payload.verdict, lessons } };
  }
  if ((request.mode === "plan" || request.mode === "replan") && Array.isArray(payload.tasks)) {
    // Plans from before assigned_designer / ui_change / auto_recovery lack them; absent means no designation, ui_change none and no loosened criteria.
    payload = { ...payload, tasks: payload.tasks.map((task) => isRecord(task) ? { ...task, assigned_designer: task.assigned_designer ?? null, ui_change: task.ui_change ?? "none", auto_recovery: withAutoRecoveryDefaults(task.auto_recovery) } : task) };
  }
  if (request.mode === "plan" || request.mode === "replan") {
    // Answers from before work_full_test_run lack it; absent means no whole-suite run.
    payload = { ...payload, work_full_test_run: payload.work_full_test_run ?? false };
  }
  if (request.mode === "replan") {
    // Answers from before the title/summary fields lack them; absent means unchanged.
    payload = { ...payload, updated_title: payload.updated_title ?? null, updated_summary: payload.updated_summary ?? null, task_actions: payload.task_actions ?? [], owner_needed: payload.owner_needed ?? [] };
  }
  const problem = validateRoleOutput(schema, payload)
    // The schema cannot express the id sequence or "heavy needs a reason"; a violation is a format error, not a reason to redo the plan.
    ?? ((request.mode === "plan" || request.mode === "replan") && Array.isArray(payload.tasks)
      ? payload.tasks.map((task) => validateAcceptanceCriteria((task as Record<string, unknown>).acceptance_criteria) ?? blankNecessity((task as Record<string, unknown>).necessity)).find((message) => message !== null) ?? null
      : request.mode === "finalize" && isRecord(payload.verdict) ? blankLessonField(payload.verdict.lessons) : null);
  if (problem) {
    throw managerPlanInvalid(`manager_output_schema:${problem}`);
  }
  if (request.mode === "replan") {
    if (typeof payload.updated_title === "string" && payload.updated_title.length > WORK_TITLE_MAX_LENGTH) {
      throw managerPlanInvalid("manager_output_schema:updated_title:too_long");
    }
    if (typeof payload.updated_summary === "string" && payload.updated_summary.length > WORK_SUMMARY_MAX_LENGTH) {
      throw managerPlanInvalid("manager_output_schema:updated_summary:too_long");
    }
  }
  const skill_feedback = skillFeedbackFromOutput(payload, prepared.hasSkillFields);
  const { skills_used: _skillsUsed, skill_proposals: _skillProposals, ...managerPayload } = payload;
  if (request.mode === "finalize") {
    // Finalization controls the Work terminal state. A missing or malformed
    // verdict is a provider protocol failure, never an implicit incomplete
    // verdict that hides the cause from the operator.
    const verdict = managerPayload.verdict as unknown as ManagerVerdict;
    // The one check of the rule "an incomplete verdict lists what is missing"
    // (the schema cannot express it). A complete verdict may list unmet goals;
    // Core decides from the stored requirement of each criterion_ref.
    if (verdict.verdict === "incomplete" && verdict.missing.length === 0) {
      throw managerPlanInvalid("manager_output_schema:verdict.missing:inconsistent_with_verdict");
    }
    return { result: { tasks: request.tasks ?? [], event: null, verdict }, skill_feedback };
  }
  const tasks = (managerPayload.tasks as readonly Record<string, unknown>[]).map(taskFromOutput);
  // The event follows the requested mode; the schema has no event field.
  return {
    result: {
      tasks,
      event: request.mode === "replan" ? "task.replanned" : "work.planned",
      verdict: null,
      work_full_test_run: managerPayload.work_full_test_run === true,
      ...(request.mode === "replan"
        ? {
          updated_title: managerPayload.updated_title as string | null,
          updated_summary: managerPayload.updated_summary as string | null,
          task_actions: managerPayload.task_actions as ManagerPlanResult["task_actions"],
          owner_needed: managerPayload.owner_needed as unknown as ManagerPlanResult["owner_needed"],
        }
        : {}),
    },
    skill_feedback,
  };
}

/** Absent fields read as "nothing": plans from before them, and providers that omit empty lists. */
function withAutoRecoveryDefaults(value: unknown): Record<string, unknown> {
  const filled: Record<string, unknown> = { criteria_relaxations: [], criterion_checks: [], rule_applicability: [], ...(isRecord(value) ? value : {}) };
  if (Array.isArray(filled.criteria_relaxations)) {
    filled.criteria_relaxations = filled.criteria_relaxations.map((entry) => isRecord(entry) ? { ...entry, moved_to: entry.moved_to ?? [] } : entry);
  }
  return filled;
}

export function asManagerRequest(
  input: ManagerPlanRequest | WorkContext,
): ManagerPlanRequest {
  if (isRecord(input) && isRecord(input.work)) {
    const request = input as unknown as ManagerPlanRequest;
    return { ...request, context: managerAdditionalContext(isRecord(request.context) ? request.context : {}) };
  }
  return { work: input as WorkContext };
}

function managerAdditionalContext(value: Record<string, unknown>): Readonly<Record<string, unknown>> | undefined {
  const excluded = new Set(["mode", "work", "work_id", "tasks", "reports", "notes", "trigger"]);
  const entries = Object.entries(value).filter(([key]) => !excluded.has(key));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
