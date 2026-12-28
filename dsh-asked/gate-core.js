/**
 * Pure state machine for the clarify-gate plugin.
 *
 * The host plugin owns transport, tool registration, and user-question calls.
 * This module owns only deterministic policy transitions so it can be tested
 * without booting DeepSeek Harness.
 */

export const TOOL_NAME = 'clarify_gate'
export const ASK_TOOL_NAME = 'ask_user_question'
export const DEFAULT_THRESHOLD = 95
export const CONFIRM_QUESTION_ID = 'clarify_final_confirm'
export const CONFIRM_APPROVE = '开始执行'
export const CONFIRM_CONTINUE = '继续澄清'
export const CONFIRM_CANCEL = '取消任务'
export const MAX_SUMMARY_CHARS = 240
export const MAX_LIST_ITEMS = 4
export const MAX_LIST_ITEM_CHARS = 80
export const MAX_DETAIL_CHARS = 800

/** Dedicated read-only tools allowed before the gate unlocks. */
export const DEFAULT_READONLY_TOOLS = Object.freeze([
  'read',
  'read_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'cordis_inspect',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'list_agents',
  'list_subagent_models',
  'get_goal',
  'load_workspace_dependencies',
])

const APPROVE_ALIASES = new Set([
  '开始执行',
  '确认执行',
  '开始',
  'execute',
  'start',
  'proceed',
  'go',
])

const CANCEL_ALIASES = new Set([
  '取消任务',
  '取消',
  'cancel',
  'stop',
  'abort',
])

export class GateInputError extends Error {
  constructor(message, code = 'INVALID_GATE_INPUT') {
    super(message)
    this.name = 'GateInputError'
    this.code = code
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function emptyTaskFields(now) {
  return {
    confidence: null,
    summary: '',
    confirmedDetails: [],
    assumptions: [],
    unknowns: [],
    sideEffects: [],
    unlockReason: null,
    skipOnce: false,
    updatedAt: now,
  }
}

/**
 * Normalize bundle configuration. Invalid values fall back to safe defaults:
 * gate enabled, threshold 95, and the built-in read-only allowlist.
 */
export function normalizeConfig(raw) {
  const source = isRecord(raw) ? raw : {}
  const enabled = source.enabled !== false
  const candidate = source.threshold
  const threshold = typeof candidate === 'number'
    && Number.isInteger(candidate)
    && candidate >= 1
    && candidate <= 100
    ? candidate
    : DEFAULT_THRESHOLD
  const rawTools = source.readonlyTools ?? source.readonly_tools
  const readonlyTools = Array.isArray(rawTools)
    ? [...new Set(rawTools
      .filter(item => typeof item === 'string')
      .map(item => item.trim())
      .filter(item => item.length > 0))]
    : [...DEFAULT_READONLY_TOOLS]
  return { enabled, threshold, readonlyTools }
}

/** Create a fresh gate state. An already unlocked state is reserved for live agents present before plugin load. */
export function createInitialState(config, phase = 'evaluating', now = Date.now()) {
  const enabled = config.enabled !== false
  const resolvedPhase = enabled
    ? (phase === 'disabled' ? 'evaluating' : phase)
    : 'disabled'
  return {
    enabled,
    phase: resolvedPhase,
    ...emptyTaskFields(now),
    unlockReason: enabled && resolvedPhase === 'unlocked' ? 'legacy' : null,
    epoch: 1,
  }
}

/** A new direct human task always starts locked and clears the previous task's confidence. */
export function beginNewUserTask(state, now = Date.now()) {
  if (!state.enabled) return state
  if (state.skipOnce) {
    return {
      ...state,
      ...emptyTaskFields(now),
      phase: 'unlocked',
      unlockReason: 'skip',
      updatedAt: now,
      epoch: state.epoch + 1,
    }
  }
  return {
    ...state,
    ...emptyTaskFields(now),
    phase: 'evaluating',
    epoch: state.epoch + 1,
  }
}

/** /clarify off: bypass the gate until /clarify on. */
export function disableGate(state, now = Date.now()) {
  if (!state.enabled && state.phase === 'disabled') return state
  return {
    ...state,
    ...emptyTaskFields(now),
    enabled: false,
    phase: 'disabled',
    epoch: state.epoch + 1,
  }
}

/** /clarify on: enable the gate and force the current task through evaluation again. */
export function enableGate(state, now = Date.now()) {
  return {
    ...state,
    ...emptyTaskFields(now),
    enabled: true,
    phase: 'evaluating',
    epoch: state.epoch + 1,
  }
}

/**
 * /clarify skip: unlock the current task, or reserve one bypass for the next
 * task when the agent is idle. After that single task, the next task locks again.
 */
export function skipCurrentTask(state, now = Date.now(), options = {}) {
  if (!state.enabled) return state
  if (options.armNext === true) {
    return {
      ...state,
      phase: 'unlocked',
      confidence: null,
      unknowns: [],
      unlockReason: 'skip',
      skipOnce: true,
      updatedAt: now,
      epoch: state.epoch + 1,
    }
  }
  if (state.phase === 'unlocked' && state.skipOnce !== true) return state
  return {
    ...state,
    phase: 'unlocked',
    confidence: null,
    unknowns: [],
    unlockReason: 'skip',
    skipOnce: false,
    updatedAt: now,
    epoch: state.epoch + 1,
  }
}

function parseConfidence(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new GateInputError('confidence 必须是 0 到 100 的整数。')
  }
  return value
}

function parseSummary(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GateInputError('summary 不能为空，请用 1–3 句话概括你对任务目标与交付物的理解。')
  }
  const summary = value.trim()
  if (summary.length > MAX_SUMMARY_CHARS) {
    throw new GateInputError(
      `summary 过长（${summary.length} 字），上限为 ${MAX_SUMMARY_CHARS} 字；请只保留任务目标、范围与交付物的要点，详细内容放在前文对话。`,
      'SUMMARY_TOO_LONG',
    )
  }
  return summary
}

function parseStringList(value, field, maxItems = MAX_LIST_ITEMS, maxLength = MAX_LIST_ITEM_CHARS) {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new GateInputError(`${field} 必须是字符串数组。`)
  }
  const items = []
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new GateInputError(`${field} 只能包含字符串。`)
    }
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    if (trimmed.length > maxLength) {
      throw new GateInputError(
        `${field} 的第 ${items.length + 1} 项过长（${trimmed.length} 字），每项上限为 ${maxLength} 字；请拆成要点或精简表述。`,
        'LIST_ITEM_TOO_LONG',
      )
    }
    if (items.length >= maxItems) {
      throw new GateInputError(
        `${field} 最多允许 ${maxItems} 项；请合并或精简，不要省略重要信息但也不要堆叠长列表。`,
        'TOO_MANY_LIST_ITEMS',
      )
    }
    items.push(trimmed)
  }
  return items
}

/** Validate one clarify_gate tool input and detach its arrays. */
export function normalizeGateInput(raw) {
  if (!isRecord(raw)) {
    throw new GateInputError('clarify_gate 参数必须是对象。')
  }
  if (raw.action !== 'assess' && raw.action !== 'request_confirmation') {
    throw new GateInputError('action 只能是 "assess" 或 "request_confirmation"。')
  }
  return {
    action: raw.action,
    confidence: parseConfidence(raw.confidence),
    summary: parseSummary(raw.summary),
    confirmedDetails: parseStringList(raw.confirmed_details, 'confirmed_details'),
    assumptions: parseStringList(raw.assumptions, 'assumptions'),
    unknowns: parseStringList(raw.unknowns, 'unknowns'),
    sideEffects: parseStringList(raw.side_effects, 'side_effects'),
  }
}

function stateResult(state, action, status, config, extra = {}) {
  return {
    ok: status !== 'cancelled',
    action,
    status,
    phase: state.phase,
    enabled: state.enabled,
    threshold: config.threshold,
    confidence: state.confidence,
    unlock_reason: state.unlockReason ?? null,
    ...extra,
  }
}

function lockedStateResult(state, action, config) {
  if (!state.enabled) {
    return {
      state,
      result: stateResult(state, action, 'disabled', config, {
        message: '用户已通过 /clarify off 临时关闭本会话门控，无需评估或确认；按正常流程直接执行任务。',
      }),
    }
  }
  if (state.phase === 'unlocked') {
    return {
      state,
      result: stateResult(state, action, 'already_unlocked', config, {
        passed: true,
        message: '当前任务已经解锁，无需再次评估或确认；直接执行任务。',
      }),
    }
  }
  if (state.phase === 'cancelled') {
    return {
      state,
      result: stateResult(state, action, 'cancelled', config, {
        passed: false,
        message: '当前任务已被用户取消。不要调用执行类工具，也不要继续推进该任务；简短说明已停止，等待用户发来新任务。',
      }),
    }
  }
  return null
}

/** Record a confidence assessment. Passing requires both the numeric threshold and zero unknowns. */
export function evaluateAssessment(state, input, config, now = Date.now()) {
  const terminal = lockedStateResult(state, 'assess', config)
  if (terminal !== null) return terminal

  const passed = input.confidence >= config.threshold && input.unknowns.length === 0
  const nextState = {
    ...state,
    phase: passed ? 'ready' : 'clarifying',
    confidence: input.confidence,
    summary: input.summary,
    confirmedDetails: [...input.confirmedDetails],
    assumptions: [...input.assumptions],
    unknowns: [...input.unknowns],
    sideEffects: [...input.sideEffects],
    unlockReason: null,
    skipOnce: false,
    updatedAt: now,
    epoch: state.epoch + 1,
  }

  let message
  if (passed) {
    message = `评估已记录：信心 ${input.confidence}% 已达到 ${config.threshold}% 阈值，且没有未决项。`
      + '请调用 clarify_gate(action="request_confirmation", ...) 展示最终确认卡片；在用户选择“开始执行”前仍不可执行任务。'
  } else if (input.confidence >= config.threshold) {
    message = `信心数值为 ${input.confidence}%，但仍有 ${input.unknowns.length} 个未决项，尚未通过。`
      + '请继续用 ask_user_question 提问或只读核实；只有确认不影响正确性的内容才能放入 assumptions。'
  } else {
    message = `尚未达到 ${config.threshold}% 阈值（当前 ${input.confidence}%）。`
      + '请优先用 ask_user_question 询问会改变执行方案、交付物或风险的关键细节，或先用只读工具自行核实；不要调用执行类工具。'
  }

  return {
    state: nextState,
    result: {
      ok: true,
      action: 'assess',
      status: nextState.phase,
      phase: nextState.phase,
      enabled: true,
      threshold: config.threshold,
      confidence: input.confidence,
      passed,
      unknowns: [...input.unknowns],
      message,
    },
  }
}

/** Move to confirming and return the card question; throws when the evidence does not meet policy. */
export function prepareConfirmation(state, input, config, now = Date.now()) {
  const terminal = lockedStateResult(state, 'request_confirmation', config)
  if (terminal !== null) return { state, result: terminal.result, question: null }

  if (input.confidence < config.threshold) {
    throw new GateInputError(
      `当前信心 ${input.confidence}% 低于阈值 ${config.threshold}%，不能请求最终确认。请继续澄清并重新评估。`,
      'BELOW_THRESHOLD',
    )
  }
  if (input.unknowns.length > 0) {
    throw new GateInputError(
      `仍有 ${input.unknowns.length} 个未决项（${input.unknowns.join('；')}），不能请求最终确认。`
        + '请继续提问或核实；只有不影响正确性的内容才能列为 assumptions。',
      'UNKNOWNS_REMAIN',
    )
  }
  if (input.confirmedDetails.length === 0) {
    throw new GateInputError(
      'request_confirmation 至少需要 1 条 confirmed_details。请明确列出已确认细节；如果确实没有额外细节，请写“原始请求已明确，无需额外确认”。',
      'MISSING_CONFIRMED_DETAILS',
    )
  }
  if (input.assumptions.length === 0) {
    throw new GateInputError(
      'request_confirmation 至少需要 1 条 assumptions。请明确列出关键假设；如果确实没有，请写“无”。',
      'MISSING_ASSUMPTIONS',
    )
  }
  if (input.sideEffects.length === 0) {
    throw new GateInputError(
      'request_confirmation 至少需要 1 条 side_effects。请明确列出可能影响或副作用；如果确实没有，请写“无额外副作用”。',
      'MISSING_SIDE_EFFECTS',
    )
  }

  const nextState = {
    ...state,
    phase: 'confirming',
    confidence: input.confidence,
    summary: input.summary,
    confirmedDetails: [...input.confirmedDetails],
    assumptions: [...input.assumptions],
    unknowns: [],
    sideEffects: [...input.sideEffects],
    unlockReason: null,
    skipOnce: false,
    updatedAt: now,
    epoch: state.epoch + 1,
  }
  const detail = formatConfirmationDetail(nextState, config.threshold)
  if (detail.length > MAX_DETAIL_CHARS) {
    throw new GateInputError(
      `最终确认内容总长 ${detail.length} 字，超过 ${MAX_DETAIL_CHARS} 字上限；请精简 summary 和各列表（各列表最多 ${MAX_LIST_ITEMS} 项、每项最多 ${MAX_LIST_ITEM_CHARS} 字），把展开说明留在前文对话。`,
      'CONFIRMATION_TOO_LONG',
    )
  }
  return {
    state: nextState,
    result: null,
    question: buildConfirmationQuestion(nextState, config.threshold),
  }
}

/** Human-readable markdown detail rendered inside the native question card. */
export function formatConfirmationDetail(state, threshold) {
  const lines = ['**任务理解**', state.summary]
  lines.push('', '**已确认细节**')
  if (state.confirmedDetails.length > 0) {
    lines.push(...state.confirmedDetails.map(item => `- ${item}`))
  } else {
    lines.push('- （模型未提供，请人工核对）')
  }
  lines.push('', '**关键假设**')
  if (state.assumptions.length > 0) {
    lines.push(...state.assumptions.map(item => `- ${item}`))
  } else {
    lines.push('- （模型未提供，请人工核对）')
  }
  lines.push('', '**可能影响 / 副作用**')
  if (state.sideEffects.length > 0) {
    lines.push(...state.sideEffects.map(item => `- ${item}`))
  } else {
    lines.push('- （模型未提供，请人工核对）')
  }
  lines.push('', `**当前信心：${state.confidence}%（阈值 ${threshold}%）**`)
  return lines.join('\n')
}

/** Build the structured question that the built-in Web/Markdown card renders. */
export function buildConfirmationQuestion(state, threshold) {
  return {
    id: CONFIRM_QUESTION_ID,
    header: '开始执行确认',
    question: '是否按以上理解开始执行？',
    detail: formatConfirmationDetail(state, threshold),
    options: [
      {
        label: CONFIRM_APPROVE,
        description: '按上述理解执行，并允许调用执行类工具。',
      },
      {
        label: CONFIRM_CONTINUE,
        description: '暂不执行，先补充或修正细节，随后继续澄清。',
      },
      {
        label: CONFIRM_CANCEL,
        description: '不执行此任务，保持锁定并停止推进。',
      },
    ],
  }
}

function extractConfirmationItem(answer) {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) return null
  const item = answer.answers.find(candidate => isRecord(candidate) && candidate.id === CONFIRM_QUESTION_ID)
  return isRecord(item) ? item : null
}

function classifyConfirmationItem(item) {
  if (item === null) return { outcome: 'skipped', note: '' }
  const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
  if (custom.length > 0) {
    const lower = custom.toLowerCase()
    if (APPROVE_ALIASES.has(custom) || APPROVE_ALIASES.has(lower)) {
      return { outcome: 'approved', note: '' }
    }
    if (CANCEL_ALIASES.has(custom) || CANCEL_ALIASES.has(lower)) {
      return { outcome: 'cancelled', note: '' }
    }
    return { outcome: 'continue', note: custom.slice(0, 2000) }
  }
  const selected = Array.isArray(item.selected)
    ? item.selected.filter(value => typeof value === 'string')
    : []
  const matches = []
  if (selected.includes(CONFIRM_APPROVE)) matches.push('approved')
  if (selected.includes(CONFIRM_CANCEL)) matches.push('cancelled')
  if (selected.includes(CONFIRM_CONTINUE)) matches.push('continue')
  if (matches.length !== 1) return { outcome: 'skipped', note: '' }
  return { outcome: matches[0], note: '' }
}

/**
 * Apply the human's answer only if this exact confirmation request is still current.
 * Only an unambiguous "开始执行" choice unlocks the gate.
 */
export function resolveConfirmation(state, epoch, answer, now = Date.now()) {
  if (state.epoch !== epoch || state.phase !== 'confirming') {
    return { state, outcome: 'superseded', note: '' }
  }
  const item = extractConfirmationItem(answer)
  const { outcome, note } = classifyConfirmationItem(item)

  if (outcome === 'approved') {
    return {
      outcome,
      note: '',
      state: {
        ...state,
        phase: 'unlocked',
        unknowns: [],
        unlockReason: 'confirmed',
        skipOnce: false,
        updatedAt: now,
        epoch: state.epoch + 1,
      },
    }
  }
  if (outcome === 'cancelled') {
    return {
      outcome,
      note: '',
      state: {
        ...state,
        phase: 'cancelled',
        unlockReason: null,
        skipOnce: false,
        updatedAt: now,
        epoch: state.epoch + 1,
      },
    }
  }
  return {
    outcome,
    note,
    state: {
      ...state,
      phase: 'clarifying',
      confidence: null,
      unknowns: [],
      unlockReason: null,
      skipOnce: false,
      updatedAt: now,
      epoch: state.epoch + 1,
    },
  }
}

/** Whether a tool call is allowed in the current state. */
export function canCallTool(state, toolName, config) {
  if (!state.enabled || state.phase === 'unlocked') return true
  if (toolName === TOOL_NAME || toolName === ASK_TOOL_NAME) return true
  return config.readonlyTools.includes(toolName)
}

/** One-line state summary printed by /clarify status and command responses. */
export function describeState(state, threshold) {
  if (!state.enabled) {
    return '先问后做门控：已关闭（仅本会话）。发送 /clarify on 可重新开启。'
  }
  const confidence = state.confidence === null ? '未记录' : `${state.confidence}%`
  switch (state.phase) {
    case 'evaluating':
      return `先问后做门控：已开启；当前任务等待评估（阈值 ${threshold}%，信心${confidence}）。`
    case 'clarifying':
      return `先问后做门控：已开启；需要继续澄清（阈值 ${threshold}%，最近信心 ${confidence}）。`
    case 'ready':
      return `先问后做门控：已开启；评估已通过（信心 ${confidence}），等待最终确认卡片。`
    case 'confirming':
      return `先问后做门控：已开启；正在等待最终确认卡片中的“开始执行”（信心 ${confidence}）。`
    case 'unlocked':
      if (state.unlockReason === 'skip') {
        if (state.skipOnce === true) {
          return '先问后做门控：已预留一次跳过；下一条新任务将直接执行、不进入门控，该任务之后的新任务会重新锁定。'
        }
        return '先问后做门控：已开启；当前任务已通过 /clarify skip 解锁。下一条新任务会自动重新锁定。'
      }
      if (state.unlockReason === 'legacy') {
        return '先问后做门控：已开启；当前会话在插件加载前已在执行，当前任务保持解锁。发送新任务后会重新锁定。'
      }
      return `先问后做门控：已开启；当前任务已由你确认解锁（信心 ${confidence}）。下一条新任务会自动重新锁定。`
    case 'cancelled':
      return '先问后做门控：已开启；当前任务已被取消，不会执行。下一条新任务会重新评估。'
    default:
      return `先问后做门控：已开启（阈值 ${threshold}%）。`
  }
}
