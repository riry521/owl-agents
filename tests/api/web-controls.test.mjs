import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { repoRoot } from '../helpers/paths.mjs';

import {
  asReportEnvelope,
  humanizeWorkDetailError,
  normalizeWorkDetailData,
} from '../../apps/web/lib/work-detail-safety.mjs';
import * as decisionSections from '../../apps/web/lib/decision-sections.mjs';
import * as apiErrorKeys from '../../apps/web/lib/api-error-keys.mjs';

const webRequire = createRequire(join(repoRoot, 'apps/web/package.json'));
const React = webRequire('react');

// Hooks are driven by a tiny deterministic harness so a single render shows a chosen state.
let hookState = [];
let hookIndex = 0;
const componentReact = {
  ...React,
  useState: (initial) => {
    const index = hookIndex++;
    if (index >= hookState.length) hookState[index] = initial;
    return [hookState[index], (next) => {
      hookState[index] = typeof next === 'function' ? next(hookState[index]) : next;
    }];
  },
  useEffect: () => {},
  useCallback: (callback) => callback,
  useRef: (value) => ({ current: value }),
};

const en = JSON.parse(readFileSync(join(repoRoot, 'apps/web/lib/i18n/en.json'), 'utf8'));
function translate(key, values = {}) {
  const value = key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), en);
  if (typeof value !== 'string') return key;
  return value.replace(/\{\{(\w+)\}\}/gu, (_, name) => values[name] ?? '');
}

function compile(modulePath, overrides) {
  const source = readFileSync(modulePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const loaded = new Module(modulePath);
  loaded.filename = modulePath;
  loaded.paths = Module._nodeModulePaths(dirname(modulePath));
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'react') return componentReact;
    if (Object.hasOwn(overrides, request)) return overrides[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    loaded._compile(outputText, modulePath);
  } finally {
    Module._load = originalLoad;
  }
  return loaded.exports;
}

const apiCalls = [];
const apiClient = {
  getWorkDetail: async () => null,
  getDecision: async () => null,
  getWorkCoreActivity: async () => null,
  answerDecision: async (...args) => { apiCalls.push(['answerDecision', ...args]); return { resumed_task_ids: [] }; },
  startWork: async (...args) => { apiCalls.push(['startWork', ...args]); return {}; },
  pauseWork: async (...args) => { apiCalls.push(['pauseWork', ...args]); return {}; },
  resumeWork: async (...args) => { apiCalls.push(['resumeWork', ...args]); return {}; },
  cancelWork: async (...args) => { apiCalls.push(['cancelWork', ...args]); return {}; },
  reopenWork: async (...args) => { apiCalls.push(['reopenWork', ...args]); return {}; },
  subscribeToUpdates: () => () => {},
};
let viewData;
const viewLoader = {
  useView: () => ({ data: viewData, error: null, loading: false, refresh: async () => {} }),
  useRealtimeStatus: () => 'connected',
};
const i18n = { useLocale: () => ({ locale: 'en', t: translate }) };
const link = { __esModule: true, default: ({ href, children, ...props }) => React.createElement('a', { ...props, href }, children) };
const badges = {
  ResultBadge: () => null,
  TaskStateBadge: () => null,
  WorkStateBadge: ({ state }) => React.createElement('span', null, state),
};
const format = {
  taskStateLabels: () => ({}),
  safeEnumLabel: (_labels, value) => String(value),
  asReportEnvelope,
  formatAgentLabel: () => 'Agent',
  formatRelative: () => 'just now',
  roleDisplayName: (role) => role,
  runOrdinals: () => new Map(),
  workDisplayNumber: () => null,
};
const workRemoval = { removeWorks: async () => {}, cancelCleanupFailure: () => null, cleanupFailureReason: () => null };
const icons = {
  TrashIcon: () => null,
  ArchiveBoxIcon: () => null,
  RestoreIcon: () => null,
};

const archiveActions = compile(join(repoRoot, 'apps/web/components/WorkArchiveActions.tsx'), {
  '@/lib/api-client': apiClient,
  '@/lib/i18n': i18n,
  '@/lib/work-removal': workRemoval,
  '@/components/icons': icons,
});

const { WorkDetailView } = compile(join(repoRoot, 'apps/web/components/WorkDetailView.tsx'), {
  'next/link': link,
  'next/navigation': {
    useRouter: () => ({ replace: () => {} }),
    useSearchParams: () => new URLSearchParams('id=01J00000000000000000000000'),
  },
  '@/lib/api-client': apiClient,
  '@/lib/format': format,
  '@/lib/view-loader': viewLoader,
  '@/lib/work-removal': workRemoval,
  '@/components/StateBadge': badges,
  '@/components/WorkArchiveActions': archiveActions,
  '@/components/DesignDocumentsSection': { DesignDocumentsSection: () => null },
  '@/components/DesignMocksSection': { DesignMocksSection: () => null },
  '@/components/WorkBacklogSection': { WorkBacklogSection: () => null },
  '@/components/WorkConversation': { WorkConversation: () => null },
  '@/components/WorkProjectMove': { WorkProjectMove: () => null },
'@/components/WorkPrerequisitesSection': { WorkPrerequisitesSection: () => null },
  '@/components/ActivityLog': { WorkPostMergeEvents: () => null },
  '@/components/WorkAssurancePanel': { WorkAssurancePanel: () => null },
'@/components/WorkFinalReportPanel': { WorkFinalReportPanel: () => null },
  '@/components/WorkSummaryHistory': { WorkSummaryHistory: () => null },
  '@/components/CoreActivityRows': { CoreActivityRows: () => null },
  '@/lib/i18n': i18n,
  '@/lib/work-detail-safety.mjs': { asReportEnvelope, humanizeWorkDetailError, normalizeWorkDetailData },
  '@/components/WorkSummaryBlock': compile(join(repoRoot, 'apps/web/components/WorkSummaryBlock.tsx'), { '@/lib/i18n': i18n }),
});
const { DecisionView } = compile(join(repoRoot, 'apps/web/components/DecisionView.tsx'), {
  'next/link': link,
  'next/navigation': { useSearchParams: () => new URLSearchParams('id=01J00000000000000000000009') },
  '@/lib/api-client': apiClient,
  '@/lib/format': format,
  '@/lib/view-loader': viewLoader,
  '@/components/StateBadge': badges,
  '@/lib/decision-sections.mjs': decisionSections,
  '@/lib/api-error-keys.mjs': apiErrorKeys,
  '@/lib/i18n': i18n,
});

function renderWith(Component, state) {
  [viewData, ...hookState] = state;
  hookIndex = 0;
  return { tree: Component({}) };
}

/** Collect intrinsic <button> elements from an unrendered element tree (function components are expanded). */
function buttons(node, found = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return found;
  if (Array.isArray(node)) {
    for (const child of node) buttons(child, found);
    return found;
  }
  if (typeof node !== 'object') return found;
  if (typeof node.type === 'function') {
    return buttons(node.type(node.props), found);
  }
  if (node.type === 'button') found.push(node);
  buttons(node.props?.children, found);
  return found;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

function workDetailState(state, size = 'normal') {
  const data = normalizeWorkDetailData({
    work: {
      id: '01J00000000000000000000000',
      title: `Work ${state}`,
      state,
      state_version: 3,
      updated_at: '2026-09-23T00:00:00.000Z',
      owner_id: 'owner:default',
      project_id: null,
      summary: 'summary',
      size,
      plan_revision: 0,
    },
  }, '01J00000000000000000000000');
  // data (from useView), now, deleted, operationPending, operationError
  return [data, 0, false, false, null];
}

function workButtons(state, size) {
  const { tree } = renderWith(WorkDetailView, workDetailState(state, size));
  const list = buttons(tree);
  return { byLabel: new Map(list.map((button) => [textOf(button.props.children), button])) };
}

test('Work detail offers Start for memo/ready Works and starts with the Work version and size mode', async () => {
  for (const [state, size, mode] of [['memo', 'small', 'small'], ['ready', 'normal', 'normal'], ['memo', 'large', 'normal']]) {
    apiCalls.length = 0;
    const { byLabel } = workButtons(state, size);
    const start = byLabel.get(en.work.start);
    assert.ok(start, `${state} Work should show a Start button`);
    assert.equal(byLabel.has(en.work.abort), false);
    start.props.onClick();
    await new Promise((resolveNext) => setImmediate(resolveNext));
    assert.deepEqual(apiCalls, [['startWork', '01J00000000000000000000000', 3, mode]]);
  }
});

test('Work detail allows cancelling a judgement_waiting Work', async () => {
  apiCalls.length = 0;
  const { byLabel } = workButtons('judgement_waiting');
  assert.ok(byLabel.get(en.work.abort));
  assert.equal(byLabel.has(en.work.pause), false);
  assert.equal(byLabel.has(en.work.resume), false);
  const originalWindow = globalThis.window;
  globalThis.window = { confirm: () => true };
  try {
    byLabel.get(en.work.abort).props.onClick();
  } finally {
    globalThis.window = originalWindow;
  }
  await new Promise((resolveNext) => setImmediate(resolveNext));
  assert.deepEqual(apiCalls, [['cancelWork', '01J00000000000000000000000', 3, en.work.abortReason]]);
});

test('Work detail offers Reopen for completed Works only', async () => {
  apiCalls.length = 0;
  const completed = workButtons('completed');
  const reopen = completed.byLabel.get(en.work.reopen);
  assert.ok(reopen);
  assert.equal(completed.byLabel.has(en.work.abort), false);
  reopen.props.onClick();
  await new Promise((resolveNext) => setImmediate(resolveNext));
  assert.deepEqual(apiCalls, [['reopenWork', '01J00000000000000000000000', 3, en.work.reopenReason]]);
  for (const state of ['running', 'cancelled', 'memo']) {
    assert.equal(workButtons(state).byLabel.has(en.work.reopen), false, state);
  }
  const cancelled = workButtons('cancelled').byLabel;
  assert.ok(cancelled.has(en.work.archive));
  assert.ok(cancelled.has(en.work.delete));
});

function decisionState({ allowFreeText, options }) {
  const data = {
    decision: {
      id: '01J00000000000000000000009',
      work_id: '01J00000000000000000000000',
      scope: 'work',
      status: 'open',
      reason: 'The Work stopped',
      question: 'Pick one',
      current_state: 'Waiting',
      tried: 'Nothing yet',
      options,
      recommended: options[0]?.key ?? null,
      allow_free_text: allowFreeText,
      blocked_task_ids: [],
      state_version: 1,
    },
    work: { id: '01J00000000000000000000000', title: 'Work' },
    blocked_tasks: [],
  };
  // data (from useView), freeText, busy, result, error
  return [data, '', false, null, null];
}

const ID26 = '01ARZ3NDEKTSV4RRFFQ69TASK1';
const stateOptions = [
  { key: 'retry', label: 'Run again', description: 'Stored description of retry.' },
  { key: 'cancel', label: 'Stop', description: 'Stored description of cancel.' },
];
const explanations = {
  ready: { kind: 'work_prerequisite', status: 'ready', summary: 'Why summary text.', cause_kind: 'work', next_steps: 'Next steps text.',
    option_notes: [{ key: 'retry', note: 'Note for retry.' }, { key: 'cancel', note: 'Note for cancel.' }] },
  pending: { kind: 'work_prerequisite', status: 'pending', summary: null, cause_kind: null },
  failed: { kind: 'work_prerequisite', status: 'failed', summary: null, cause_kind: null },
  none: null,
};

/** A Work #13 shaped Decision: the reason ends with a bare id and the tried lines repeat the reason. */
function explainedState(name) {
  const state = decisionState({ allowFreeText: true, options: stateOptions });
  const d = state[0].decision;
  d.reason = `Waiting for A / Detail: A is not done. / （${ID26}）`;
  d.tried = 'Waiting for A\n- Detail: A is not done';
  d.recommended = 'retry';
  d.explanation = explanations[name];
  return state;
}

function findForm(node) {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) return node.map(findForm).find(Boolean) ?? null;
  if (typeof node.type === 'function') return findForm(node.type(node.props));
  return node.type === 'form' ? node : findForm(node.props?.children);
}

test('Decision answers with option_key for a button and null for free text in every state', async () => {
  for (const name of ['ready', 'pending', 'failed', 'none']) {
    apiCalls.length = 0;
    const choose = buttons(renderWith(DecisionView, explainedState(name)).tree).filter((b) => textOf(b.props.children) === en.decision.choose);
    assert.equal(choose.length, 2, `${name}: both option buttons`);
    choose[1].props.onClick();
    await new Promise((resolveNext) => setImmediate(resolveNext));
    assert.deepEqual(apiCalls[0].slice(0, 2), ['answerDecision', '01J00000000000000000000009']);
    assert.equal(apiCalls[0][2].option_key, 'cancel', name);

    apiCalls.length = 0;
    const state = explainedState(name);
    state[1] = 'My own answer';
    findForm(renderWith(DecisionView, state).tree).props.onSubmit({ preventDefault() {} });
    await new Promise((resolveNext) => setImmediate(resolveNext));
    assert.equal(apiCalls[0][2].option_key, null, name);
    assert.equal(apiCalls[0][2].answer, 'My own answer', name);
  }
});
