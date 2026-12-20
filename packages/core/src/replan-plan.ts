import { PrerequisiteValidationError, validateWaitFor, type PlanWaitFor } from "@owl/shared/prerequisite";
import { DEFAULT_PLAN_QUALITY_SETTINGS, type PlanQualitySettings } from "@owl/shared/plan-quality-settings";
import { criterionRequirement, isManagerCriterion, type AcceptanceCriterion, type CriteriaRelaxation, type StoredAcceptanceCriterion } from "@owl/shared/acceptance-criteria";
import type { AcceptanceDefect } from "@owl/shared/acceptance-defect";
import { designsScreens, type UiChange } from "@owl/shared/design-documents";
import { blockingCriterionWarnings, evaluateCriteriaRelaxation, formatPlanQualityReason, squeezed } from "./plan-quality";
import type { CriterionCheck, RuleApplicability, TaskPlanItem } from "./types";

/**
 * Validate a Manager plan or replan before Core writes any of it. Pure: it
 * reads only the snapshot taken before the Manager was invoked and returns
 * either the plan to apply or one human-readable line per problem, which
 * Core hands back to the Manager for one repair attempt and, failing that,
 * to the Owner in a Decision.
 */

export interface ReplanSnapshotTask {
  readonly id: string;
  readonly manager_task_id: string | null;
  readonly status: string;
  /** True when the Task failed only because a dependency failed (dependency cascade). */
  readonly failed_by_dependency: boolean;
  /** Absent in a hand-written snapshot: read as not a screen design Task. */
  readonly type?: string;
  readonly ui_change?: UiChange;
  readonly assigned_designer?: string | null;
}

export interface ReplanSnapshot {
  readonly tasks: readonly ReplanSnapshotTask[];
  readonly edges: readonly { readonly task_id: string; readonly depends_on_task_id: string }[];
  /**
   * works.plan_revision when the snapshot was read. WorkflowEngine.applyReplan
   * refuses to apply a plan validated against an older revision.
   */
  readonly plan_revision?: number;
}

/** A dependency of a retried Task: an existing Task, or a new Task of the same replan (by its local id). */
export type ReplanDependency = { readonly task_id: string } | { readonly new_task: string };

export type TaskRevision = Pick<TaskPlanItem, "title" | "acceptance" | "acceptance_criteria" | "context" | "plan_context" | "type" | "review" | "required_sections" | "required_tests" | "base_sync_only" | "assigned_designer" | "ui_change"> & {
  /**
   * The retried Task's dependencies as the Manager listed them; they replace
   * its current task_dependencies edges. Absent: the edges are kept.
   */
  readonly depends_on?: readonly ReplanDependency[];
  /** The Manager-made criteria this automatic revision loosened, as the Manager recorded them. */
  readonly criteria_relaxations?: readonly CriteriaRelaxation[];
  /** partial_repeated recovery: what Core runs and records before applying the revision (see Core.repairRepeatedPartial). */
  readonly criterion_checks?: readonly CriterionCheck[];
  readonly rule_applicability?: readonly RuleApplicability[];
};

export interface ReplanPlan {
  /** Tasks to register (new ids), in the Manager's order. */
  readonly newItems: readonly TaskPlanItem[];
  /** Revised instructions for each retried Task, keyed by its Task id. */
  readonly revisions: ReadonlyMap<string, TaskRevision>;
  /** Root failed Tasks the Manager retries, by Task id. */
  readonly reopenIds: readonly string[];
  /** Root failed Task id -> local ids (manager ids) of the new Tasks replacing it. */
  readonly supersessions: ReadonlyMap<string, readonly string[]>;
  /** Retried Task id -> the prerequisite it waits for before running again (wait_for). */
  readonly waits: ReadonlyMap<string, PlanWaitFor>;
  /** Open Tasks the Manager cancels or treats as done, by Task id (Owner-initiated replans only). */
  readonly actions: ReadonlyMap<string, ReplanAction>;
  /** Stopped ready Tasks the Manager rewrites in place (Owner instruction replans only); a subset of the revisions' keys. */
  readonly reviseIds?: readonly string[];
  /** Where moved criteria went, or that the Owner dropped them; the apply step records these (the Manager writes no entry for them). */
  readonly criterionRecords?: readonly CriterionRecord[];
}

export interface CriterionRecord {
  readonly method: "carried" | "dropped_by_owner";
  readonly task_id: string;
  readonly criterion_id: string;
  readonly criterion: StoredAcceptanceCriterion;
  /** carried only; task_id is an existing Task id or the Manager's id of a new Task. */
  readonly moved_to?: { readonly task_id: string; readonly criterion_id: string };
  readonly owner_quote?: string;
}

/** A criterion an earlier repair moved to a Task that has not finished; `texts` are what it said before it was moved. */
export interface MovedCriterion {
  readonly task_id: string;
  readonly criterion_id: string;
  readonly texts: readonly string[];
  readonly moved_at: string;
}

/** Key of one criterion in ReplanOptions.ownerDecided. */
export const criterionKey = (taskId: string, criterionId: string): string => JSON.stringify([taskId, criterionId]);

export interface PlanRejection {
  readonly errors: readonly string[];
}

export const EMPTY_REPLAN_SNAPSHOT: ReplanSnapshot = { tasks: [], edges: [] };

/** The id a plan item is registered under (createTaskPlanInTransaction uses the same rule). */
export function planItemLocalId(item: TaskPlanItem, index: number): string {
  return item.manager_task_id ?? item.id ?? `item-${index}`;
}

export function itemAliases(item: TaskPlanItem, index: number): string[] {
  return [...new Set([planItemLocalId(item, index), item.id, item.manager_task_id]
    .filter((alias): alias is string => typeof alias === "string" && alias.length > 0))];
}

/**
 * The first dependency cycle in `edges` (node -> the nodes it depends on) as
 * the list of nodes on it, or null. Edges to nodes absent from the map are
 * ignored; callers that care check them separately.
 */
export function findDependencyCycle(edges: ReadonlyMap<string, readonly string[]>): readonly string[] | null {
  const visiting: string[] = [];
  const onPath = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string): readonly string[] | null => {
    if (onPath.has(node)) return [...visiting.slice(visiting.indexOf(node)), node];
    if (visited.has(node)) return null;
    visiting.push(node);
    onPath.add(node);
    for (const dependency of edges.get(node) ?? []) {
      if (!edges.has(dependency)) continue;
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    visiting.pop();
    onPath.delete(node);
    visited.add(node);
    return null;
  };
  for (const node of edges.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

/** Validate an initial plan: no existing Tasks, nothing to retry or replace. */
export function validatePlan(items: readonly TaskPlanItem[]): ReplanPlan | PlanRejection {
  const plan = validatePlanAgainst(items, EMPTY_REPLAN_SNAPSHOT, [], "plan", { actions: [], allowOpen: false });
  if (isPlanRejection(plan)) return plan;
  const designAliases = new Set(items.flatMap((item, index) => (item.type === "design" ? itemAliases(item, index) : [])));
  const errors = items.flatMap((item, index) => {
    if (item.type === "design") return [];
    if (item.ui_change === "major") {
      const id = planItemLocalId(item, index);
      const major = `Task ${id} (type ${item.type}) has ui_change major; a major screen change needs a screen design Task first. Plan a design Task with ui_change major for its screens and leave this Task out of the first plan; add it in the design_completed replan with depends_on that design Task.`;
      const designDependency = (item.depends_on ?? []).find((dependency) => designAliases.has(dependency));
      return designDependency === undefined ? [major] : [major, `Task ${id} (type ${item.type}) depends on design Task ${designDependency}; leave it out of the first plan and add it in a replan after the design is completed.`];
    }
    const blocker = (item.depends_on ?? []).find((dependency) => designAliases.has(dependency));
    return blocker === undefined
      ? []
      : [`Task ${planItemLocalId(item, index)} (type ${item.type}) depends on design Task ${blocker}; leave it out of the first plan and add it in a replan after the design is completed.`];
  });
  return errors.length > 0 ? { errors } : plan;
}

/** Task statuses an Owner-initiated replan may cancel, complete or replace. */
const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set([
  "waiting", "ready", "running", "verifying", "review_fix_waiting", "paused", "judgement_waiting",
]);

/** What the Manager of an Owner-initiated replan does with an open Task. */
export interface ReplanAction {
  readonly task_id: string;
  readonly action: "cancel" | "complete";
  readonly reason: string;
}

export interface ReplanOptions {
  /** Cancel or complete open Tasks (Owner-initiated replans only). */
  readonly actions?: readonly ReplanAction[];
  /** A new Task's replaces may name an open Task, not only a root failed one. */
  readonly allowOpen?: boolean;
  /** Task id -> its current acceptance. Each is retried with its existing id and a rewritten acceptance. */
  readonly acceptanceRevisionRequired?: ReadonlyMap<string, string>;
  /** Task id -> what it was planned with. A budget_exhausted replan must not retry the Task with the same context, notes and criteria. */
  readonly differentApproachRequired?: ReadonlyMap<string, PlannedApproach>;
  /** Task id -> its stored criteria; with `automatic`, the criteria the Owner asked for (or with no origin) must stay as they are. */
  readonly currentCriteria?: ReadonlyMap<string, readonly StoredAcceptanceCriterion[]>;
  /** True for a replan Core started by itself (automatic recovery, no Owner request): it may loosen Manager-made criteria only. */
  readonly automatic?: boolean;
  readonly qualitySettings?: PlanQualitySettings;
  /** Task id -> its pending acceptance defects. A Manager criterion they name that the rewrite changed gets its criteria_relaxations entry from Core when the Manager left it out. */
  readonly acceptanceDefects?: ReadonlyMap<string, readonly AcceptanceDefect[]>;
  /** Ready Task id -> its type. Such a Task may be rewritten in place with its existing id (Owner instruction replans only). */
  readonly revisable?: ReadonlyMap<string, string>;
  /** Task ids with a defect the Owner has not answered; protect named Owner criteria even if automatic is false. */
  readonly unansweredDefectTaskIds?: ReadonlySet<string>;
  readonly movedCriteria?: readonly MovedCriterion[];
  /** criterionKey -> the Owner's own words that drop or change it, already found in what the Owner wrote. */
  readonly ownerDecided?: ReadonlyMap<string, string>;
  /** The Owner rewrote the Work summary: the summaries before, and the one now. */
  readonly summaryRewrite?: { readonly previous: readonly string[]; readonly current: string };
}

export interface PlannedApproach {
  readonly context: string | null;
  readonly notes: string | null;
  readonly criteria: readonly { readonly text: string; readonly check: string }[];
}

export const SAME_APPROACH_REASON = "前と同じやり方です。やり方を変えてください。";

function sameApproach(revision: TaskRevision, previous: PlannedApproach): boolean {
  const text = (value: string | null | undefined): string => (value ?? "").trim();
  const criteria = revision.acceptance_criteria ?? [];
  // Why plan_context wins even when its context is null: revision.context then holds only the necessity text Core derived from it.
  const context = revision.plan_context !== undefined ? revision.plan_context.context : revision.context;
  return text(context) === text(previous.context)
    && text(revision.plan_context?.notes) === text(previous.notes)
    && criteria.length === previous.criteria.length
    && criteria.every((criterion, index) => text(criterion.text) === text(previous.criteria[index].text) && text(criterion.check) === text(previous.criteria[index].check));
}

/**
 * Validate a replan against the Work as it was when the Manager was asked.
 * rootFailedIds are the failed Tasks this replan must resolve: each one is
 * retried (listed with its existing id) or replaced (named in a new Task's
 * replaces).
 */
export function validateReplan(
  items: readonly TaskPlanItem[],
  snapshot: ReplanSnapshot,
  rootFailedIds: readonly string[],
  options: ReplanOptions = {},
): ReplanPlan | PlanRejection {
  const plan = validatePlanAgainst(items, snapshot, rootFailedIds, "replan", { actions: options.actions ?? [], allowOpen: options.allowOpen === true, revisable: options.revisable });
  if (isPlanRejection(plan)) return plan;
  const repeated = [...(options.differentApproachRequired ?? [])].filter(([id, previous]) => {
    const revision = plan.revisions.get(id);
    return revision !== undefined && sameApproach(revision, previous);
  });
  if (repeated.length > 0) {
    const labelOf = (id: string): string => snapshot.tasks.find((task) => task.id === id)?.manager_task_id ?? id;
    return { errors: repeated.map(([id]) => `Task ${labelOf(id)}: ${SAME_APPROACH_REASON}`) };
  }
  const required = options.acceptanceRevisionRequired ?? new Map<string, string>();
  if (options.acceptanceDefects !== undefined && options.currentCriteria !== undefined) fillDefectRelaxations(plan, required, options.acceptanceDefects, options.currentCriteria);
  const labelOf = (id: string): string => snapshot.tasks.find((task) => task.id === id)?.manager_task_id ?? id;
  const errors: string[] = [];
  for (const [id, current] of required) {
    const label = labelOf(id);
    const revision = plan.revisions.get(id);
    if (plan.supersessions.has(id)) {
      errors.push(`Task ${label} has acceptance criteria that cannot be proven; retry it with its existing id instead of replacing it.`);
    } else if (revision === undefined) {
      errors.push(`Task ${label} must be retried with its existing id and rewritten acceptance.`);
    } else if (revision.acceptance.trim() === current.trim() && !addsDependency(revision, id, snapshot)) {
      errors.push(`Task ${label}: rewrite the criteria listed in acceptance_defects; the acceptance is unchanged.`);
    } else if (plan.waits.has(id)) {
      errors.push(`Task ${label}: an acceptance rewrite must not wait (wait_for).`);
    }
  }
  errors.push(...criteriaOwnershipErrors(plan, options, required, labelOf));
  errors.push(...ownerCriterionRepairErrors(plan, snapshot, options, labelOf));
  errors.push(...screenDesignDependencyErrors(items, snapshot));
  // Checked on the plan with the origins put back, and reported together with the other errors: the Manager gets one repair.
  const carried = carryOwnerOrigins(plan, options);
  const moved = movedCriterionErrors(carried, options, labelOf);
  errors.push(...moved.errors);
  return errors.length > 0 ? { errors } : { ...carried, criterionRecords: moved.records };
}

/**
 * A replan that follows an Owner request may rewrite or stop any open Task, so a criterion Core moved to a Task the Owner
 * never saw could vanish while the Owner talks about something else. It must stay somewhere unless the Owner dropped it.
 * Only moved criteria are held like this; the Owner changes every other criterion as before.
 */
function movedCriterionErrors(plan: ReplanPlan, options: ReplanOptions, labelOf: (id: string) => string): { errors: string[]; records: CriterionRecord[] } {
  const errors: string[] = [];
  const records: CriterionRecord[] = [];
  const storedOf = (taskId: string, criterionId: string): StoredAcceptanceCriterion | undefined =>
    options.currentCriteria?.get(taskId)?.find((criterion) => criterion.id === criterionId);
  // The criteria a defect names are settled by ownerCriterionRepairErrors, or by the Owner's answer about that Task.
  const named = (taskId: string, criterionId: string): boolean => options.acceptanceDefects?.has(taskId) === true
    && namedCriteria(options.currentCriteria?.get(taskId) ?? [], options.acceptanceDefects.get(taskId) ?? []).some(({ criterion }) => criterion.id === criterionId);
  for (const [key, quote] of options.ownerDecided ?? []) {
    const [taskId, criterionId] = JSON.parse(key) as [string, string];
    const stored = storedOf(taskId, criterionId);
    if (stored === undefined || !named(taskId, criterionId)) continue;
    const after = plan.revisions.get(taskId)?.acceptance_criteria?.find((criterion) => criterion.id === criterionId);
    if (after !== undefined && after.text === stored.text && after.check === stored.check && criterionRequirement(after) === criterionRequirement(stored)) continue;
    records.push({ method: "dropped_by_owner", task_id: taskId, criterion_id: criterionId, criterion: stored, owner_quote: quote });
  }
  const holders = [
    ...[...plan.revisions].map(([taskId, revision]) => ({ taskId, criteria: revision.acceptance_criteria ?? [] })),
    ...plan.newItems.map((item, index) => ({ taskId: planItemLocalId(item, index), criteria: item.acceptance_criteria ?? [] })),
  ];
  for (const moved of options.movedCriteria ?? []) {
    const { task_id: taskId, criterion_id: criterionId } = moved;
    const touched = plan.actions.get(taskId)?.action === "cancel" || plan.supersessions.has(taskId)
      || plan.reopenIds.includes(taskId) || (plan.reviseIds ?? []).includes(taskId);
    const stored = storedOf(taskId, criterionId);
    // A Manager criterion at this place means the Owner removed the moved one earlier and the ids closed up.
    if (!touched || stored === undefined || isManagerCriterion(stored) || named(taskId, criterionId)) continue;
    const same = (criterion: AcceptanceCriterion): boolean => (criterion.text === stored.text || moved.texts.includes(criterion.text))
      && kindOf(criterion) === kindOf(stored) && criterionRequirement(criterion) === criterionRequirement(stored)
      && (stored.origin === undefined || (criterion.origin?.source === stored.origin.source && criterion.origin?.quote === stored.origin.quote));
    const places = holders.flatMap((holder) => holder.criteria.filter(same).map((criterion) => ({ task_id: holder.taskId, criterion_id: criterion.id })));
    const record = { task_id: taskId, criterion_id: criterionId, criterion: stored };
    if (places.length > 0) {
      if (!places.some((place) => place.task_id === taskId && place.criterion_id === criterionId)) records.push({ ...record, method: "carried", moved_to: places[0] });
      continue;
    }
    const quote = options.ownerDecided?.get(criterionKey(taskId, criterionId));
    const wish = squeezed(stored.origin?.quote ?? "");
    const rewrite = options.summaryRewrite;
    const removed = wish !== "" && rewrite !== undefined && !squeezed(rewrite.current).includes(wish) && rewrite.previous.some((summary) => squeezed(summary).includes(wish));
    if (quote !== undefined || removed) {
      records.push({ ...record, method: "dropped_by_owner", ...(quote === undefined ? {} : { owner_quote: quote }) });
      continue;
    }
    errors.push(`Task ${labelOf(taskId)}: criterion ${criterionId} was moved here from another Task and must stay in this plan until the Owner drops it. Copy it into a new, revised or retried Task with text ${JSON.stringify(stored.text)}, kind ${kindOf(stored)}, requirement ${criterionRequirement(stored)}, origin ${JSON.stringify(stored.origin ?? null)}. If the Owner's current words drop or change it, quote them in owner_needed.owner_quote.`);
  }
  return { errors, records };
}

/**
 * The criteria a Task's acceptance defects name. A defect that matches no criterion (or no defect at all) names every one;
 * `direct` is false for those, which may then stay as they are.
 */
export function namedCriteria(criteria: readonly StoredAcceptanceCriterion[], defects: readonly AcceptanceDefect[]): { readonly criterion: StoredAcceptanceCriterion; readonly direct: boolean }[] {
  const direct = new Set(criteria.filter((criterion) => defects.some((defect) => defectNames(defect, criterion))));
  const all = defects.length === 0 || defects.some((defect) => !criteria.some((criterion) => defectNames(defect, criterion)));
  return criteria.filter((criterion) => all || direct.has(criterion)).map((criterion) => ({ criterion, direct: direct.has(criterion) }));
}

/** The named Owner criteria of a Task whose defect the Owner has not answered; [] for any other Task. */
function protectedCriteria(id: string, options: ReplanOptions): ReturnType<typeof namedCriteria> {
  if (options.unansweredDefectTaskIds?.has(id) !== true) return [];
  return namedCriteria(options.currentCriteria?.get(id) ?? [], options.acceptanceDefects?.get(id) ?? [])
    .filter(({ criterion }) => !isManagerCriterion(criterion) && options.ownerDecided?.has(criterionKey(id, criterion.id)) !== true);
}

/** True when the retried Task now waits for something it did not wait for before. */
function addsDependency(revision: TaskRevision, taskId: string, snapshot: ReplanSnapshot): boolean {
  const before = new Set(snapshot.edges.filter((edge) => edge.task_id === taskId).map((edge) => edge.depends_on_task_id));
  return (revision.depends_on ?? []).some((dependency) => "new_task" in dependency || !before.has(dependency.task_id));
}

function newItemByAlias(plan: ReplanPlan, alias: string): TaskPlanItem | undefined {
  return plan.newItems.find((item, index) => itemAliases(item, index).includes(alias));
}

const kindOf = (criterion: { readonly kind?: string }): string => criterion.kind ?? "work_check";

/**
 * The only ways to repair an Owner criterion the Task cannot prove, without the Owner: another check, one more
 * dependency, or moving the unprovable part to a follow-up Task. Everything else would drop what the Owner asked for.
 */
function ownerCriterionRepairErrors(plan: ReplanPlan, snapshot: ReplanSnapshot, options: ReplanOptions, labelOf: (id: string) => string): string[] {
  const settings = options.qualitySettings ?? DEFAULT_PLAN_QUALITY_SETTINGS;
  const errors: string[] = [];
  for (const [id, revision] of plan.revisions) {
    const task = snapshot.tasks.find((entry) => entry.id === id);
    const originalAliases = [id, task?.manager_task_id];
    for (const { criterion: before, direct } of protectedCriteria(id, options)) {
      const reject = (reason: string): void => {
        errors.push(`Task ${labelOf(id)}: criterion ${before.id} comes from the Owner (or has no origin); ${reason} The stored criterion: text ${JSON.stringify(before.text)}, check ${JSON.stringify(before.check)}, kind ${kindOf(before)}, requirement ${criterionRequirement(before)}. If no repair keeps the wish, ask in owner_needed.`);
      };
      const after = (revision.acceptance_criteria ?? []).find((criterion) => criterion.id === before.id);
      if (after === undefined) {
        reject("keep a criterion with the same id.");
        continue;
      }
      if (kindOf(after) !== kindOf(before) || criterionRequirement(after) !== criterionRequirement(before)) {
        reject("keep its kind and requirement.");
        continue;
      }
      const record = (revision.criteria_relaxations ?? []).find((entry) => entry.criterion_id === before.id);
      const moved = record?.moved_to ?? [];
      const textChanged = after.text !== before.text;
      const checkChanged = after.check !== before.check;
      if (!direct && !textChanged && !checkChanged && moved.length === 0) continue;
      if (record === undefined || record.reason.trim() === "" || record.keeps.trim() === "") {
        reject("record the repair in auto_recovery.criteria_relaxations with a non-empty reason and keeps.");
        continue;
      }
      if (textChanged || checkChanged) {
        const quote = before.origin?.quote ?? "";
        const origin = quote === "" ? { kind: "manager" as const, source: null, quote: "" } : before.origin;
        const blocking = blockingCriterionWarnings(before.id, { ...(after as AcceptanceCriterion), origin }, settings, [quote]);
        if (blocking.length > 0) {
          reject(`the rewritten criterion fails the plan quality check.
${formatPlanQualityReason(blocking)}
`);
          continue;
        }
      }
      if (moved.length > 0) {
        const kept = moved.every((ref) => {
          const item = newItemByAlias(plan, ref.task_id);
          const target = item?.acceptance_criteria?.find((criterion) => criterion.id === ref.criterion_id);
          return item !== undefined && target !== undefined
            && (item.depends_on ?? []).some((dependency) => originalAliases.includes(dependency))
            && kindOf(target) === kindOf(before) && criterionRequirement(target) === criterionRequirement(before);
        });
        if (!kept) reject("every moved_to entry must name a criterion of a new Task of this plan that depends directly on this Task, with the same kind and requirement.");
        else if (!textChanged) reject("narrow its text to what this Task can verify when part of it moves to another Task.");
      } else if (checkChanged) {
        if (textChanged && after.text !== before.origin?.quote) reject("when only the check changes, the text stays as stored or equals origin.quote.");
      } else if (textChanged || !addsDependency(revision, id, snapshot)) {
        reject("change how it is checked, add the Task that produces what it needs to depends_on, or move the unverifiable part to a follow-up Task (moved_to).");
      }
    }
  }
  return errors;
}

/**
 * Puts the stored origin back on the Owner criteria an accepted replan keeps: one answer that relabelled them as the
 * Manager's would end their protection. Criteria the Owner's own request rewrote keep the origin the Manager returned.
 */
function carryOwnerOrigins(plan: ReplanPlan, options: ReplanOptions): ReplanPlan {
  const current = options.currentCriteria;
  if (current === undefined) return plan;
  const newOrigins = new Map<TaskPlanItem, Map<string, StoredAcceptanceCriterion>>();
  const keep = (item: TaskPlanItem | undefined, criterionId: string, stored: StoredAcceptanceCriterion): void => {
    if (item !== undefined) newOrigins.set(item, (newOrigins.get(item) ?? new Map()).set(criterionId, stored));
  };
  const withOrigin = (criterion: AcceptanceCriterion, stored: StoredAcceptanceCriterion | undefined): AcceptanceCriterion => {
    if (stored === undefined) return criterion;
    const { origin: _returned, ...rest } = criterion;
    return stored.origin === undefined ? rest : { ...rest, origin: stored.origin };
  };
  const revisions = new Map(plan.revisions);
  for (const [id, revision] of plan.revisions) {
    const owners = options.automatic === true
      ? (current.get(id) ?? []).filter((criterion) => !isManagerCriterion(criterion))
      : protectedCriteria(id, options).map((entry) => entry.criterion);
    if (owners.length === 0) continue;
    for (const stored of owners) {
      const moved = (revision.criteria_relaxations ?? []).find((entry) => entry.criterion_id === stored.id)?.moved_to ?? [];
      for (const ref of moved) keep(newItemByAlias(plan, ref.task_id), ref.criterion_id, stored);
    }
    if (revision.acceptance_criteria === undefined) continue;
    revisions.set(id, { ...revision, acceptance_criteria: revision.acceptance_criteria.map((criterion) => withOrigin(criterion, owners.find((stored) => stored.id === criterion.id))) });
  }
  if (options.automatic === true) {
    for (const [id, localIds] of plan.supersessions) {
      for (const stored of (current.get(id) ?? []).filter((criterion) => !isManagerCriterion(criterion))) {
        for (const localId of localIds) {
          const item = newItemByAlias(plan, localId);
          for (const criterion of item?.acceptance_criteria ?? []) if (criterion.text === stored.text) keep(item, criterion.id, stored);
        }
      }
    }
  }
  const newItems = plan.newItems.map((item) => {
    const origins = newOrigins.get(item);
    return origins === undefined || item.acceptance_criteria === undefined ? item : { ...item, acceptance_criteria: item.acceptance_criteria.map((criterion) => withOrigin(criterion, origins.get(criterion.id))) };
  });
  return { ...plan, revisions, newItems };
}

/** A new or retried non-design Task with ui_change major must depend directly on a screen design Task (designsScreens), not through a chain. */
function screenDesignDependencyErrors(items: readonly TaskPlanItem[], snapshot: ReplanSnapshot): string[] {
  const screenDesigns = new Set<string>();
  const mark = (aliases: readonly (string | null | undefined)[], designs: boolean): void => {
    for (const alias of aliases) if (alias) void (designs ? screenDesigns.add(alias) : screenDesigns.delete(alias));
  };
  const snapshotByAlias = new Map<string, ReplanSnapshotTask>();
  for (const task of snapshot.tasks) {
    for (const alias of [task.id, task.manager_task_id]) if (alias) snapshotByAlias.set(alias, task);
    if (task.status !== "cancelled") mark([task.id, task.manager_task_id], designsScreens({ type: task.type ?? "", ui_change: task.ui_change, assigned_designer: task.assigned_designer }));
  }
  // The plan's own value wins over the snapshot's; a retried item with a null assigned_designer keeps the stored one.
  items.forEach((item, index) => {
    const aliases = itemAliases(item, index);
    const retried = aliases.map((alias) => snapshotByAlias.get(alias)).find((task) => task !== undefined);
    mark([...aliases, retried?.id, retried?.manager_task_id], designsScreens({ type: item.type, ui_change: item.ui_change, assigned_designer: item.assigned_designer ?? retried?.assigned_designer }));
  });
  return items.flatMap((item, index) => {
    if (item.type === "design" || item.ui_change !== "major" || (item.depends_on ?? []).some((dependency) => screenDesigns.has(dependency))) return [];
    return [`Task ${planItemLocalId(item, index)} (type ${item.type}) has ui_change major but depends directly on no screen design Task (a design Task with ui_change major or assigned_designer lead_designer). Add that design Task's id to depends_on, adding a new design Task if none exists; declare ui_change minor only for wording or a few lines of style.`];
  });
}

/**
 * The Manager rewrote a Manager-made criterion that the Task's acceptance defects name but left out its criteria_relaxations entry:
 * Core writes the entry (reason = the defect's reason, keeps = the new check) so validation does not reject on that formality.
 * Owner-made (or origin-less) criteria and criteria no defect names are never filled; the blocking quality checks still run on the new text.
 */
function fillDefectRelaxations(
  plan: ReplanPlan,
  required: ReadonlyMap<string, string>,
  defects: ReadonlyMap<string, readonly AcceptanceDefect[]>,
  currentCriteria: ReadonlyMap<string, readonly StoredAcceptanceCriterion[]>,
): void {
  for (const id of required.keys()) {
    const revision = plan.revisions.get(id);
    const named = defects.get(id) ?? [];
    if (revision === undefined || named.length === 0) continue;
    const existing = revision.criteria_relaxations ?? [];
    const added: CriteriaRelaxation[] = [];
    for (const before of (currentCriteria.get(id) ?? []).filter(isManagerCriterion)) {
      if (existing.some((entry) => entry.criterion_id === before.id)) continue;
      const after = (revision.acceptance_criteria ?? []).find((criterion) => criterion.id === before.id);
      if (after === undefined || (after.text === before.text && after.check === before.check && criterionRequirement(after) === criterionRequirement(before))) continue;
      const defect = named.find((entry) => defectNames(entry, before));
      if (defect === undefined) continue;
      const reason = defect.reason.trim();
      const keeps = after.check.trim() !== "" ? after.check.trim() : after.text.trim();
      if (reason === "" || keeps === "") continue;
      added.push({ criterion_id: before.id, reason, keeps });
    }
    if (added.length > 0) (plan.revisions as Map<string, TaskRevision>).set(id, { ...revision, criteria_relaxations: [...existing, ...added] });
  }
}

function defectNames(defect: AcceptanceDefect, criterion: StoredAcceptanceCriterion): boolean {
  return defect.criterion_id !== "" ? defect.criterion_id === criterion.id : defect.criterion.trim() === criterion.text.trim();
}

/** Ids of the Task's Manager-made criteria that its acceptance defects name: an automatic replan may move these (and only these) from required to goal. */
function goalAllowedIds(id: string, options: ReplanOptions): Set<string> {
  const named = options.acceptanceDefects?.get(id) ?? [];
  return new Set((options.currentCriteria?.get(id) ?? []).filter((criterion) => isManagerCriterion(criterion) && named.some((defect) => defectNames(defect, criterion))).map((criterion) => criterion.id));
}

/** What an automatic replan may do to criteria: loosen Manager-made ones (recorded), never touch the Owner's (or origin-less) ones. */
function criteriaOwnershipErrors(
  plan: ReplanPlan,
  options: ReplanOptions,
  required: ReadonlyMap<string, string>,
  labelOf: (id: string) => string,
): string[] {
  const current = options.currentCriteria;
  if (current === undefined) return [];
  const errors: string[] = [];
  const settings = options.qualitySettings ?? DEFAULT_PLAN_QUALITY_SETTINGS;
  // A Task planned with a free-text acceptance has one legacy criterion; there is nothing in it to protect or loosen by id.
  const ownerCriteria = (id: string): StoredAcceptanceCriterion[] => (current.get(id) ?? []).filter((criterion) => criterion.legacy !== true && !isManagerCriterion(criterion));
  // The original wording goes into the error so the Manager can copy it as it is.
  const original = (criterion: StoredAcceptanceCriterion): string => `Copy it exactly: id ${JSON.stringify(criterion.id)}, text ${JSON.stringify(criterion.text)}, check ${JSON.stringify(criterion.check)}.`;
  if (options.automatic === true) {
    for (const [id, revision] of plan.revisions) {
      // The criteria an unanswered defect names have their own rules (ownerCriterionRepairErrors).
      const repairable = new Set(protectedCriteria(id, options).map((entry) => entry.criterion.id));
      for (const before of ownerCriteria(id).filter((criterion) => !repairable.has(criterion.id))) {
        const after = (revision.acceptance_criteria ?? []).find((criterion) => criterion.id === before.id);
        if (after === undefined || after.text !== before.text || after.check !== before.check || criterionRequirement(after) !== criterionRequirement(before)) {
          errors.push(`Task ${labelOf(id)}: criterion ${before.id} comes from the Owner (or has no origin); an automatic replan must keep its id, text, check and requirement (${criterionRequirement(before)}) as they are. ${original(before)}`);
        }
      }
      // Manager-made criteria may be loosened, but never moved between required and goal, except required to goal for one an acceptance defect names.
      const goalAllowed = goalAllowedIds(id, options);
      for (const before of (current.get(id) ?? []).filter(isManagerCriterion)) {
        const after = (revision.acceptance_criteria ?? []).find((criterion) => criterion.id === before.id);
        const toGoal = goalAllowed.has(before.id) && criterionRequirement(before) === "required" && after !== undefined && criterionRequirement(after) === "goal";
        if (after !== undefined && criterionRequirement(after) !== criterionRequirement(before) && !toGoal) {
          errors.push(`Task ${labelOf(id)}: criterion ${before.id}: an automatic replan must keep requirement ${criterionRequirement(before)}.`);
        }
      }
    }
    const replacements = new Map(plan.newItems.map((item, index) => [planItemLocalId(item, index), item]));
    for (const [id, localIds] of plan.supersessions) {
      const replacementCriteria = localIds.flatMap((localId) => replacements.get(localId)?.acceptance_criteria ?? []);
      for (const before of ownerCriteria(id)) {
        if (!replacementCriteria.some((criterion) => criterion.text === before.text && criterion.check === before.check && criterionRequirement(criterion) === criterionRequirement(before))) {
          errors.push(`Task ${labelOf(id)}: criterion ${before.id} comes from the Owner (or has no origin); an automatic replan must carry it unchanged into the Task that replaces it. ${original(before)}`);
        }
      }
      for (const before of (current.get(id) ?? []).filter(isManagerCriterion)) {
        if (replacementCriteria.some((criterion) => criterion.text === before.text && criterion.check === before.check && criterionRequirement(criterion) !== criterionRequirement(before))) {
          errors.push(`Task ${labelOf(id)}: criterion ${before.id}: an automatic replan must keep requirement ${criterionRequirement(before)} in the Task that replaces it.`);
        }
      }
    }
  }
  for (const [id, revision] of plan.revisions) {
    const relaxations = revision.criteria_relaxations ?? [];
    if (!required.has(id) && relaxations.length === 0) continue;
    for (const line of evaluateCriteriaRelaxation(current.get(id) ?? [], revision.acceptance_criteria ?? [], relaxations, settings, goalAllowedIds(id, options))) {
      errors.push(`Task ${labelOf(id)}: ${line}`);
    }
  }
  return errors;
}

function validatePlanAgainst(
  items: readonly TaskPlanItem[],
  snapshot: ReplanSnapshot,
  rootFailedIds: readonly string[],
  mode: "plan" | "replan",
  options: { readonly actions: readonly ReplanAction[]; readonly allowOpen: boolean; readonly revisable?: ReadonlyMap<string, string> },
): ReplanPlan | PlanRejection {
  const errors: string[] = [];
  const report = (message: string): void => {
    if (!errors.includes(message)) errors.push(message);
  };
  const existing = new Map<string, ReplanSnapshotTask>();
  for (const task of snapshot.tasks) {
    existing.set(task.id, task);
    if (task.manager_task_id !== null) existing.set(task.manager_task_id, task);
  }
  const label = (task: ReplanSnapshotTask): string => task.manager_task_id ?? task.id;
  const rootFailed = new Set(rootFailedIds);

  // Cancel or complete actions on open Tasks.
  const actions = new Map<string, ReplanAction>();
  for (const action of options.actions) {
    const task = existing.get(action.task_id);
    if (!options.allowOpen) {
      report(`Task ${action.task_id}: cancelling or completing a Task is allowed only in a replan that follows an Owner request.`);
    } else if (task === undefined) {
      report(`Task ${action.task_id} is not a Task in current_plan (unknown Task in task_actions).`);
    } else if (rootFailed.has(task.id)) {
      report(`Task ${label(task)} is a root failed Task; retry or replace it instead of listing it in task_actions.`);
    } else if (!OPEN_TASK_STATUSES.has(task.status)) {
      report(`Task ${label(task)} is ${task.status}, not an open Task; leave it out of task_actions.`);
    } else if (actions.has(task.id)) {
      report(`Task ${label(task)} appears more than once in task_actions.`);
    } else {
      actions.set(task.id, action.task_id === task.id ? action : { ...action, task_id: task.id });
    }
  }
  const cancelled = new Set([...actions.values()].filter((action) => action.action === "cancel").map((action) => action.task_id));

  // Duplicate ids in the output.
  const aliasOwner = new Map<string, number>();
  items.forEach((item, index) => {
    for (const alias of itemAliases(item, index)) {
      const owner = aliasOwner.get(alias);
      if (owner !== undefined && owner !== index) report(`Task id ${alias} appears more than once in the plan (duplicate id).`);
      else aliasOwner.set(alias, index);
    }
  });

  // Retries (an existing id) versus new Tasks.
  const revisions = new Map<string, TaskRevision>();
  const waits = new Map<string, PlanWaitFor>();
  /** wait_for is valid only on a retried Task of a replan; returns it checked, or null when absent or rejected. */
  const checkedWaitFor = (item: TaskPlanItem, localId: string, retriedTask: boolean): PlanWaitFor | null => {
    if (item.wait_for === undefined || item.wait_for === null) return null;
    if (mode === "plan") {
      report(`Task ${localId} has wait_for, but a plan waits for nothing; use null.`);
    } else if (!retriedTask) {
      report(`Task ${localId} has wait_for, which is allowed only on a retried Task (its existing id, replaces []); use null.`);
    } else {
      try {
        return validateWaitFor(item.wait_for);
      } catch (error) {
        if (!(error instanceof PrerequisiteValidationError)) throw error;
        report(`Task ${localId} has an invalid wait_for: ${error.message}`);
      }
    }
    return null;
  };
  const retried: { item: TaskPlanItem; localId: string; taskId: string }[] = [];
  const reviseIds: string[] = [];
  const newItems: { item: TaskPlanItem; index: number; localId: string }[] = [];
  items.forEach((item, index) => {
    const localId = planItemLocalId(item, index);
    const match = itemAliases(item, index).map((alias) => existing.get(alias)).find((task) => task !== undefined);
    if (match === undefined) {
      checkedWaitFor(item, localId, false);
      if (mode === "replan" && item.base_sync_only === true && (item.replaces ?? []).length === 0) {
        report(`Task ${localId} has base_sync_only, which in a replan is allowed only on a retried Task or a NEW Task with replaces; use null.`);
      }
      newItems.push({ item, index, localId });
      return;
    }
    const revising = !rootFailed.has(match.id) && options.revisable?.has(match.id) === true;
    if (rootFailed.has(match.id) || revising) {
      if (revising) {
        if ((item.replaces ?? []).length > 0) report(`Task ${localId} is revised with its existing id, so its replaces must be [] (it lists ${(item.replaces ?? []).join(", ")}).`);
        if (item.wait_for !== undefined && item.wait_for !== null) report(`Task ${localId} is revised in place, so wait_for must be null.`);
        if (item.type !== options.revisable!.get(match.id)) report(`Task ${localId} is revised in place, so its type must stay ${options.revisable!.get(match.id)}.`);
        if (item.base_sync_only === true) report(`Task ${localId} is revised in place, so base_sync_only must be null.`);
        reviseIds.push(match.id);
      }
      if (revisions.has(match.id)) {
        report(`Task ${localId} is retried more than once in the plan (duplicate id).`);
        return;
      }
      if ((item.replaces ?? []).length > 0) {
        report(`Task ${localId} is retried with its existing id, so its replaces must be [] (it lists ${(item.replaces ?? []).join(", ")}).`);
      }
      const wait = revising ? null : checkedWaitFor(item, localId, (item.replaces ?? []).length === 0);
      if (wait !== null) waits.set(match.id, wait);
      revisions.set(match.id, {
        title: item.title,
        acceptance: item.acceptance,
        acceptance_criteria: item.acceptance_criteria,
        context: item.context,
        plan_context: item.plan_context,
        type: item.type,
        review: item.review,
        required_sections: item.required_sections,
        required_tests: item.required_tests,
        base_sync_only: item.base_sync_only,
        assigned_designer: item.assigned_designer,
        ui_change: item.ui_change,
        criteria_relaxations: item.auto_recovery?.criteria_relaxations,
        criterion_checks: item.auto_recovery?.criterion_checks,
        rule_applicability: item.auto_recovery?.rule_applicability,
      });
      retried.push({ item, localId, taskId: match.id });
      return;
    }
    if (match.status === "completed" || match.status === "cancelled") {
      report(`Task ${localId} reuses the id of ${match.status} Task ${label(match)} (id reuse); give a new Task an id that does not appear in current_plan.`);
    } else if (match.status === "failed" && match.failed_by_dependency) {
      report(`Task ${localId} failed only because a dependency failed; do not retry or replace it, it resumes on its own.`);
    } else if (match.status === "failed") {
      report(`Task ${localId} is not one of the failed Tasks of this replan; do not retry or revise it.`);
    } else {
      report(`Task ${localId} is ${match.status}, not a failed Task (revision of a non-failed Task); leave it out of the plan.`);
    }
  });

  // Dependencies of new and retried Tasks, and replacements.
  const newAliases = new Map<string, string>();
  for (const { item, index, localId } of newItems) {
    for (const alias of itemAliases(item, index)) newAliases.set(alias, localId);
  }
  const newNode = (localId: string): string => `new:${localId}`;
  /**
   * Resolve one Task's depends_on to graph nodes (existing Task ids or
   * new:<localId>), reporting unknown, cancelled and self dependencies.
   * `self` is the node of the Task itself.
   */
  const resolveDependencies = (item: TaskPlanItem, localId: string, self: string): { nodes: string[]; refs: ReplanDependency[] } => {
    const nodes: string[] = [];
    const refs: ReplanDependency[] = [];
    for (const dependency of item.depends_on ?? []) {
      const dependencyTask = existing.get(dependency);
      const node = dependencyTask !== undefined
        ? dependencyTask.id
        : newAliases.has(dependency) ? newNode(newAliases.get(dependency)!) : null;
      if (node === null) {
        report(`Task ${localId} depends on ${dependency}, which is neither a Task in current_plan nor a Task of this plan (unknown dependency).`);
        continue;
      }
      if (node === self) {
        report(`Task ${localId} depends on itself (self-dependency).`);
        continue;
      }
      if (dependencyTask !== undefined && (dependencyTask.status === "cancelled" || cancelled.has(dependencyTask.id))) {
        report(`Task ${localId} depends on ${dependency}, which is cancelled (depends on a cancelled Task).`);
        continue;
      }
      if (nodes.includes(node)) continue;
      nodes.push(node);
      refs.push(dependencyTask !== undefined ? { task_id: dependencyTask.id } : { new_task: newAliases.get(dependency)! });
    }
    return { nodes, refs };
  };
  const newEdges = new Map<string, string[]>();
  const supersessions = new Map<string, string[]>();
  for (const { item, localId } of newItems) {
    newEdges.set(newNode(localId), resolveDependencies(item, localId, newNode(localId)).nodes);
    for (const replaced of new Set(item.replaces ?? [])) {
      const replacedTask = existing.get(replaced);
      if (mode === "plan") {
        report(`Task ${localId} lists ${replaced} in replaces, but a plan replaces nothing; use [].`);
        continue;
      }
      if (replacedTask === undefined || actions.has(replacedTask.id) || !(rootFailed.has(replacedTask.id) || (options.allowOpen && (OPEN_TASK_STATUSES.has(replacedTask.status) || (replacedTask.status === "failed" && replacedTask.failed_by_dependency))))) {
        report(`Task ${localId} replaces ${replaced}, which is not a root failed Task of this replan (replaces a Task that is not a root failed Task).`);
        continue;
      }
      const replacements = supersessions.get(replacedTask.id) ?? [];
      if (!replacements.includes(localId)) replacements.push(localId);
      supersessions.set(replacedTask.id, replacements);
    }
  }
  // A Task revised in place keeps its id, so it can be neither replaced nor given a task_action.
  for (const id of new Set(reviseIds)) {
    const name = label(existing.get(id)!);
    if (supersessions.has(id)) report(`Task ${name} is revised in place; do not also replace it.`);
    if (actions.has(id)) report(`Task ${name} is revised in place; leave it out of task_actions.`);
  }
  // L1: a retried Task's depends_on replaces its current dependencies (an
  // item without depends_on keeps them).
  const retriedEdges = new Map<string, string[]>();
  for (const { item, localId, taskId } of retried) {
    if (item.depends_on === undefined) continue;
    const { nodes, refs } = resolveDependencies(item, localId, taskId);
    retriedEdges.set(taskId, nodes);
    const revision = revisions.get(taskId);
    if (revision !== undefined) revisions.set(taskId, { ...revision, depends_on: refs });
  }

  // Every root failed Task is resolved exactly one way.
  const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
  for (const rootId of rootFailedIds) {
    const name = byId.has(rootId) ? label(byId.get(rootId)!) : rootId;
    const retried = revisions.has(rootId);
    const replaced = supersessions.has(rootId);
    if (retried && replaced) report(`Task ${name} is both retried and replaced; do one or the other.`);
    if (!retried && !replaced) report(`Task ${name} is neither retried nor replaced.`);
  }

  // Cycle check on the graph as it will be after the apply: existing edges
  // (a retried Task's replaced by its new depends_on) and the new Tasks'
  // edges, with every edge into a replaced Task re-pointed at that Task's own
  // replacements (WorkflowEngine.applyReplan).
  const graph = new Map<string, string[]>();
  for (const task of snapshot.tasks) graph.set(task.id, []);
  for (const edge of snapshot.edges) graph.get(edge.task_id)?.push(edge.depends_on_task_id);
  for (const [node, edges] of retriedEdges) graph.set(node, [...edges]);
  for (const [node, edges] of newEdges) graph.set(node, [...edges]);
  for (const [node, edges] of graph) {
    const projected: string[] = [];
    for (const dependency of edges) {
      const replacements = supersessions.get(dependency);
      if (replacements === undefined) {
        projected.push(dependency);
        continue;
      }
      for (const replacement of replacements) {
        if (newNode(replacement) !== node) projected.push(newNode(replacement));
      }
    }
    graph.set(node, [...new Set(projected)]);
  }
  // A Task that stays must not wait for a Task this plan cancels.
  for (const [node, dependencies] of graph) {
    const stays = byId.get(node);
    if (stays === undefined || !OPEN_TASK_STATUSES.has(stays.status) || actions.has(node) || supersessions.has(node)) continue;
    for (const dependency of dependencies) {
      if (cancelled.has(dependency)) {
        report(`Task ${label(stays)} depends on ${label(byId.get(dependency)!)}, which this plan cancels; cancel, replace or re-point it too.`);
      }
    }
  }
  const cycle = findDependencyCycle(graph);
  if (cycle) {
    const name = (node: string): string => node.startsWith("new:") ? node.slice(4) : byId.has(node) ? label(byId.get(node)!) : node;
    report(`The plan creates a dependency cycle: ${cycle.map(name).join(" -> ")}.`);
  }

  if (errors.length > 0) return { errors };
  return {
    newItems: newItems.map(({ item }) => item),
    revisions,
    reopenIds: rootFailedIds.filter((rootId) => revisions.has(rootId)),
    supersessions,
    waits,
    actions,
    reviseIds,
  };
}

export function isPlanRejection(value: ReplanPlan | PlanRejection): value is PlanRejection {
  return "errors" in value;
}
