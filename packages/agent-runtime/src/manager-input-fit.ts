import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clip, isRecord } from "@owl/shared/small-helpers";
import { providerFailed } from "./errors";

/**
 * Shrinks a Manager input until the whole rendered prompt fits a character
 * limit. The input grows with the number of Tasks, so it is cut in stages:
 * duplicated fields and long texts first, what the judgement rests on last.
 */
type Input = Record<string, unknown>;

/** Values that link entries, state a result or name a file: a cut one is wrong, so they stay whole. */
const KEPT_KEYS = new Set([
  "id", "task_id", "manager_task_id", "from_task_id", "to_task_id", "item_id", "ref", "criterion_id", "depends_on",
  "status", "verification_status", "requirement", "type", "kind", "source",
  "report_path", "path", "findings_path", "file", "required_sections", "required_tests",
]);

/** The floor keeps every text a readable gist. */
const TEXT_LIMITS = [600, 300, 150, 80, 40, 20] as const;
const WORK_TEXT_LIMITS = [4_000, 1_000, 300] as const;

function clipTexts(value: unknown, max: number): unknown {
  if (typeof value === "string") return clip(value, max);
  if (Array.isArray(value)) return value.map((item) => clipTexts(item, max));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, KEPT_KEYS.has(key) ? item : clipTexts(item, max)]));
}

function pick(value: unknown, keys: readonly string[]): unknown {
  return isRecord(value) ? Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]])) : value;
}

function mapList(value: unknown, change: (item: unknown) => unknown): unknown {
  return Array.isArray(value) ? value.map(change) : value;
}

function clipKeys(record: Input, keys: readonly string[], max: number): Input {
  return { ...record, ...Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, clipTexts(record[key], max)])) };
}

function* finalizeCandidates(input: Input): Generator<Input> {
  const context = input.context as Input;
  // criteria_index holds each criterion's ref (which names its Task and id), text and requirement, and
  // goal_shortfalls the unmet goals; a verdict does not read the plan fields.
  const slim: Input = {
    ...input,
    tasks: mapList(input.tasks, (task) => pick(task, ["id", "manager_task_id", "title", "type", "status", "depends_on"])),
    context: {
      ...context,
      criteria_index: mapList(context.criteria_index, (entry) => (isRecord(entry) && entry.task_id !== null ? pick(entry, ["ref", "requirement", "text"]) : entry)),
    },
  };
  const slimContext = slim.context as Input;
  yield slim;
  const clipped = (base: Input, max: number): Input => ({
    ...clipKeys(base, ["tasks", "reports"], max),
    context: {
      ...clipKeys(slimContext, ["goal_shortfalls", "design_documents", "backlog_items", "criteria_relaxations", "removed_owner_criteria", "work_review"], max),
      // The Work's own Acceptance and Goals lines (task_id null) are what the verdict is about.
      criteria_index: mapList(slimContext.criteria_index, (entry) => (isRecord(entry) && entry.task_id !== null ? clipTexts(entry, max) : entry)),
    },
  });
  for (const max of TEXT_LIMITS) yield clipped(slim, max);
  // The full report stays readable at report_path.
  const bare: Input = {
    ...slim,
    reports: mapList(slim.reports, (report) => {
      const view = pick(report, ["task_id", "status", "report_path", "verification_status", "acceptance", "work_done"]) as Input;
      return { ...view, acceptance: mapList(view.acceptance, (item) => pick(item, ["criterion_id", "status"])) };
    }),
  };
  const floor = TEXT_LIMITS[TEXT_LIMITS.length - 1];
  yield clipped(bare, floor);
  // Per Task, repeated key names are what is left: acceptance becomes { criterion_id: status }.
  let last = clipped({
    ...bare,
    tasks: mapList(bare.tasks, (task) => pick(task, ["id", "title", "status"])),
    reports: mapList(bare.reports, (report) => {
      if (!isRecord(report)) return report;
      const { status: _inTasks, acceptance, ...rest } = report;
      const entries = Array.isArray(acceptance) ? acceptance.filter(isRecord).map((item) => [item.criterion_id, item.status]) : [];
      // An entry without its own id (an old report) would overwrite another, so that list stays a list.
      const keyed = entries.every(([id]) => typeof id === "string") && new Set(entries.map(([id]) => id)).size === entries.length;
      return { ...rest, acceptance: keyed ? Object.fromEntries(entries) : acceptance };
    }),
  }, floor);
  yield last;
  for (const stage of denseStages(last, context)) {
    last = stage;
    yield last;
  }
  // Texts that do not grow with the Tasks go last; rules are binding and are never cut.
  for (const max of WORK_TEXT_LIMITS) {
    const lastContext = last.context as Input;
    last = {
      ...clipKeys(last, ["work"], max),
      context: clipKeys(lastContext, ["knowledge", "skills", "criteria_index"], max),
    };
    yield last;
  }
}

/**
 * Stages that still keep every Task id, criterion id and status, work_done gist and report file, written once
 * per Task instead of in three lists: a report takes its Task's title and status, the shared report directory is
 * written once, then the criteria of Tasks that passed everything move into context.passed_tasks.
 */
function* denseStages(input: Input, original: Input): Generator<Input> {
  const tasks = Array.isArray(input.tasks) ? input.tasks.filter(isRecord) : [];
  const reports = Array.isArray(input.reports) ? input.reports.filter(isRecord) : [];
  const context = input.context as Input;
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const dirs = new Set(reports.map((report) => (typeof report.report_path === "string" ? dirname(report.report_path) : null)));
  const reportDir = reports.length > 0 && dirs.size === 1 && !dirs.has(null) ? [...dirs][0] as string : null;
  const merged: Input[] = reports.map(({ report_path: path, ...rest }) => {
    const task = taskById.get(rest.task_id);
    return { task_id: rest.task_id, title: task?.title, status: task?.status, ...rest, ...(reportDir === null ? { report_path: path } : { report_file: basename(path as string) }) };
  });
  const reported = new Set(merged.map((report) => report.task_id));
  const dense: Input = {
    ...input,
    // A Task with a report is described there.
    tasks: tasks.filter((task) => !reported.has(task.id)),
    reports: merged,
    context: { ...context, ...(reportDir === null ? {} : { report_dir: reportDir }) },
  };
  yield dense;
  // A Task criterion keeps its ref and requirement; its status is in the report.
  const bareCriteria: Input = {
    ...dense,
    context: { ...(dense.context as Input), criteria_index: mapList(context.criteria_index, (entry) => (isRecord(entry) && !("task_id" in entry) ? pick(entry, ["ref", "requirement"]) : entry)) },
  };
  yield bareCriteria;
  const indexEntries = Array.isArray(original.criteria_index) ? original.criteria_index.filter(isRecord) : [];
  // A Task moves only when its index entries are exactly the criteria of its report, so no ref is lost.
  const passed = new Set(merged.filter((report) => {
    if (report.status !== "completed" || report.verification_status !== "passed" || !isRecord(report.acceptance)) return false;
    const statuses = Object.entries(report.acceptance);
    const indexed = indexEntries.filter((entry) => entry.task_id === report.task_id).map((entry) => entry.criterion_id);
    return statuses.every(([, status]) => status === "passed") && indexed.length === statuses.length && statuses.every(([id]) => indexed.includes(id));
  }).map((report) => report.task_id));
  if (passed.size === 0) return;
  const passedRefs = new Set(indexEntries.filter((entry) => passed.has(entry.task_id)).map((entry) => entry.ref));
  const bareContext = bareCriteria.context as Input;
  yield {
    ...bareCriteria,
    reports: merged.filter((report) => !passed.has(report.task_id)),
    context: {
      ...bareContext,
      criteria_index: Array.isArray(bareContext.criteria_index)
        ? bareContext.criteria_index.filter((entry) => !(isRecord(entry) && passedRefs.has(entry.ref)))
        : bareContext.criteria_index,
      passed_tasks: Object.fromEntries(merged.filter((report) => passed.has(report.task_id)).map((report) => [report.task_id, {
        ...(reportDir === null ? { report_path: report.report_path } : { report_file: report.report_file }),
        work_done: report.work_done,
        criteria: Object.keys(report.acceptance as Input),
      }])),
    },
  };
}

/**
 * A replan may rewrite the failed Tasks, and an acceptance criterion copied
 * back from a cut text would change it, so tasks[].acceptance_criteria is
 * never cut.
 */
function* replanCandidates(input: Input): Generator<Input> {
  const context = input.context as Input;
  const planKeys = ["current_plan", "design_documents", "criteria_relaxations", "removed_owner_criteria", "work_review", "final_verdict"];
  for (const max of TEXT_LIMITS) yield { ...input, context: clipKeys(context, planKeys, max) };

  const taskIds = new Set(Array.isArray(input.tasks) ? input.tasks.map((task) => (isRecord(task) ? task.id : null)) : []);
  const slimContext: Input = {
    ...context,
    // Already in tasks[] under the same id.
    failed_tasks: mapList(context.failed_tasks, (brief) => {
      if (!isRecord(brief) || !taskIds.has(brief.task_id)) return brief;
      const { acceptance_criteria: _duplicate, ...rest } = brief;
      return rest;
    }),
    // A finished Task is not rewritten, so its stored verification conditions are not needed.
    current_plan: mapList(context.current_plan, (task) => (isRecord(task) && (task.status === "completed" || task.status === "cancelled")
      ? pick(task, ["id", "manager_task_id", "title", "status", "failed_by_dependency", "depends_on"])
      : task)),
  };
  for (const max of TEXT_LIMITS) {
    yield {
      ...input,
      tasks: mapList(input.tasks, (task) => (isRecord(task) ? clipKeys(task, ["context", "manager_notes", "necessity", "goal_shortfalls"], max) : task)),
      context: clipKeys(slimContext, [...planKeys, "failed_tasks", "worker_questions"], max),
    };
  }
}

/**
 * The last stage: the whole input goes to a JSON file the Manager reads, and the prompt keeps the Work, the
 * binding rules, the file path, every criteria_index ref (a verdict item names one: the Work's own criteria keep
 * their text, a Task criterion only its ref) and the ref, status and requirement of each Task criterion that did
 * not pass.
 */
function inputFileStage(input: Input, last: Input, file: string): Input {
  const context = input.context as Input;
  const reports = Array.isArray(input.reports) ? input.reports.filter(isRecord) : [];
  const index = Array.isArray(context.criteria_index) ? context.criteria_index.filter(isRecord) : null;
  const requirementOf = new Map((index ?? []).map((entry) => [entry.ref, entry.requirement]));
  // A Task criterion's ref is task:<task_id>:<criterion_id> (FinalCriterionRef in core).
  const unmet = reports.flatMap((report) => (Array.isArray(report.acceptance) ? report.acceptance.filter(isRecord) : [])
    .filter((item) => item.status !== "passed")
    .map((item) => {
      const ref = `task:${String(report.task_id)}:${String(item.criterion_id)}`;
      return { ref, status: item.status, requirement: requirementOf.get(ref) };
    }));
  const workText = WORK_TEXT_LIMITS[WORK_TEXT_LIMITS.length - 1];
  // A criterion that passed needs no requirement to judge, so a Task criterion keeps its ref only.
  const criteria = index?.map((entry) => (entry.task_id === null ? clipTexts(entry, workText) : pick(entry, ["ref"])));
  return {
    mode: input.mode,
    work: last.work,
    trigger: input.trigger,
    tasks: [],
    reports: [],
    context: {
      input_file: file,
      ...pick(last.context, ["rules", "knowledge", "skills", "start_mode", "owner_replan_kind", "failed_task_ids"]) as Input,
      ...(criteria === undefined ? {} : { criteria_index: criteria }),
      ...(reports.length > 0 ? { unmet_criteria: unmet } : {}),
    },
  };
}

/**
 * The prompt of the first stage that fits `maxChars`; without a limit, or when the input already fits, nothing
 * changes. An input over the limit first loses only its JSON indentation, which drops no information. When no
 * stage fits, the whole input is written into `inputDir` for the last stage; a prompt still over the limit is
 * never sent and fails as context_length_exceeded.
 */
export function fitManagerPrompt(mode: string, input: Input, render: (input: Input, compact: boolean) => string, maxChars: unknown, inputDir: unknown): string {
  let prompt = render(input, false);
  if (typeof maxChars !== "number" || prompt.length <= maxChars || (mode !== "finalize" && mode !== "replan")) return prompt;
  prompt = render(input, true);
  if (prompt.length <= maxChars) return prompt;
  let last = input;
  for (const candidate of mode === "finalize" ? finalizeCandidates(input) : replanCandidates(input)) {
    last = candidate;
    prompt = render(candidate, true);
    if (prompt.length <= maxChars) return prompt;
  }
  if (typeof inputDir === "string" && inputDir.length > 0) {
    const file = join(inputDir, `manager-${mode}-input.json`);
    try {
      mkdirSync(inputDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(input, null, 2), { mode: 0o600 });
      prompt = render(inputFileStage(input, last, file), true);
      if (prompt.length <= maxChars) return prompt;
    } catch (error) {
      console.error(`[agent-runner] could not write the ${mode} Manager input to ${file}`, error);
    }
  }
  // The provider's own wording, so the failure is classified and shown like an overflow the provider reported.
  throw providerFailed("context_length_exceeded", new Error(`Prompt is too long: the ${mode} Manager prompt is ${prompt.length} characters after shrinking, over the ${maxChars} limit, so it was not sent.`));
}
