import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONFIRM_APPROVE,
  CONFIRM_CANCEL,
  CONFIRM_CONTINUE,
  CONFIRM_QUESTION_ID,
  DEFAULT_READONLY_TOOLS,
  MAX_DETAIL_CHARS,
  MAX_LIST_ITEMS,
  MAX_LIST_ITEM_CHARS,
  MAX_SUMMARY_CHARS,
  TOOL_NAME,
  beginNewUserTask,
  buildConfirmationQuestion,
  canCallTool,
  createInitialState,
  describeState,
  disableGate,
  enableGate,
  evaluateAssessment,
  formatConfirmationDetail,
  normalizeConfig,
  normalizeGateInput,
  prepareConfirmation,
  resolveConfirmation,
  skipCurrentTask,
} from '../gate-core.js'

const config = normalizeConfig({ enabled: true, threshold: 95 })

function input(overrides = {}) {
  return normalizeGateInput({
    action: 'assess',
    confidence: 95,
    summary: '在指定目录创建一份测试文件并验证内容。',
    confirmed_details: ['文件路径为 D:\\DSH_workspace\\gate-test.txt'],
    assumptions: ['使用 UTF-8 编码'],
    unknowns: [],
    side_effects: ['会新增一个文件'],
    ...overrides,
  })
}

function answerFor(selected = [], custom = undefined) {
  return {
    answers: [{
      id: CONFIRM_QUESTION_ID,
      selected,
      ...(custom === undefined ? {} : { custom }),
    }],
  }
}

test('normalizeConfig uses safe defaults and accepts explicit readonly tools', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.threshold, 95)
  assert.deepEqual(defaults.readonlyTools, [...DEFAULT_READONLY_TOOLS])

  const invalid = normalizeConfig({ threshold: 101, readonlyTools: [' read ', 'read', '', 3, 'grep'] })
  assert.equal(invalid.threshold, 95)
  assert.deepEqual(invalid.readonlyTools, ['read', 'grep'])

  const custom = normalizeConfig({ enabled: false, threshold: 80, readonly_tools: ['glob'] })
  assert.equal(custom.enabled, false)
  assert.equal(custom.threshold, 80)
  assert.deepEqual(custom.readonlyTools, ['glob'])
})

test('new state is locked for execution but allows read-only, asking, and gate control', () => {
  const state = createInitialState(config, 'evaluating', 1)
  assert.equal(state.phase, 'evaluating')
  assert.equal(canCallTool(state, 'read', config), true)
  assert.equal(canCallTool(state, 'grep', config), true)
  assert.equal(canCallTool(state, 'ask_user_question', config), true)
  assert.equal(canCallTool(state, TOOL_NAME, config), true)
  assert.equal(canCallTool(state, 'write', config), false)
  assert.equal(canCallTool(state, 'pwsh', config), false)
  assert.equal(canCallTool(state, 'run_code', config), false)

  const narrow = normalizeConfig({ readonlyTools: ['read'] })
  assert.equal(canCallTool(state, 'read', narrow), true)
  assert.equal(canCallTool(state, 'grep', narrow), false)
  assert.equal(canCallTool(state, 'ask_user_question', narrow), true)
  assert.equal(canCallTool(state, TOOL_NAME, narrow), true)
})

test('assessment requires both threshold and zero unknowns', () => {
  let state = createInitialState(config, 'evaluating', 1)

  let assessed = evaluateAssessment(state, input({ confidence: 94 }), config, 2)
  assert.equal(assessed.result.passed, false)
  assert.equal(assessed.state.phase, 'clarifying')
  assert.equal(assessed.state.confidence, 94)
  state = assessed.state

  assessed = evaluateAssessment(state, input({ confidence: 95, unknowns: ['交付格式尚未确认'] }), config, 3)
  assert.equal(assessed.result.passed, false)
  assert.equal(assessed.state.phase, 'clarifying')
  assert.equal(assessed.state.unknowns.length, 1)
  state = assessed.state

  assessed = evaluateAssessment(state, input({ confidence: 95 }), config, 4)
  assert.equal(assessed.result.passed, true)
  assert.equal(assessed.state.phase, 'ready')
  assert.equal(canCallTool(assessed.state, 'pwsh', config), false)

  const prepared = prepareConfirmation(assessed.state, input({ action: 'request_confirmation' }), config, 5)
  assert.equal(prepared.result, null)
  assert.equal(prepared.state.phase, 'confirming')
  assert.equal(canCallTool(prepared.state, 'write', config), false)
})

test('confirmation rejects low confidence and unresolved unknowns', () => {
  const state = createInitialState(config, 'clarifying', 1)
  assert.throws(
    () => prepareConfirmation(state, input({ action: 'request_confirmation', confidence: 94 }), config, 2),
    error => error.name === 'GateInputError' && error.code === 'BELOW_THRESHOLD',
  )
  assert.throws(
    () => prepareConfirmation(
      state,
      input({ action: 'request_confirmation', confidence: 99, unknowns: ['仍需确认输出目录'] }),
      config,
      2,
    ),
    error => error.name === 'GateInputError' && error.code === 'UNKNOWNS_REMAIN',
  )
})

test('confirmation card contains summary, details, assumptions, side effects, and choices', () => {
  const prepared = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({
      action: 'request_confirmation',
      assumptions: ['使用 UTF-8 编码'],
      side_effects: ['会新增一个文件', '会运行验证命令'],
    }),
    config,
    2,
  )
  const question = prepared.question
  assert.equal(prepared.state.phase, 'confirming')
  assert.equal(question.id, CONFIRM_QUESTION_ID)
  assert.match(question.detail, /任务理解/)
  assert.match(question.detail, /已确认细节/)
  assert.match(question.detail, /关键假设/)
  assert.match(question.detail, /可能影响 \/ 副作用/)
  assert.match(question.detail, /95%/)
  assert.deepEqual(question.options.map(option => option.label), [CONFIRM_APPROVE, CONFIRM_CONTINUE, CONFIRM_CANCEL])

  assert.throws(
    () => prepareConfirmation(
      createInitialState(config, 'ready', 1),
      input({ action: 'request_confirmation', confirmed_details: [] }),
      config,
      2,
    ),
    error => error.name === 'GateInputError' && error.code === 'MISSING_CONFIRMED_DETAILS',
  )
  assert.throws(
    () => prepareConfirmation(
      createInitialState(config, 'ready', 1),
      input({ action: 'request_confirmation', assumptions: [] }),
      config,
      2,
    ),
    error => error.name === 'GateInputError' && error.code === 'MISSING_ASSUMPTIONS',
  )
  assert.throws(
    () => prepareConfirmation(
      createInitialState(config, 'ready', 1),
      input({ action: 'request_confirmation', side_effects: [] }),
      config,
      2,
    ),
    error => error.name === 'GateInputError' && error.code === 'MISSING_SIDE_EFFECTS',
  )

  const fallbackState = {
    ...createInitialState(config, 'ready', 1),
    phase: 'confirming',
    confidence: 95,
    summary: '测试缺失字段的兜底文案。',
    confirmedDetails: [],
    assumptions: [],
    sideEffects: [],
  }
  const fallbackDetail = formatConfirmationDetail(fallbackState, 95)
  assert.match(fallbackDetail, /模型未提供，请人工核对/)
  assert.doesNotMatch(fallbackDetail, /原始请求已足够明确|未识别到额外副作用/)
})

test('confirmation input limits are explicit and never silently truncate', () => {
  assert.throws(
    () => normalizeGateInput({
      action: 'assess',
      confidence: 95,
      summary: '字'.repeat(MAX_SUMMARY_CHARS + 1),
    }),
    error => error.name === 'GateInputError' && error.code === 'SUMMARY_TOO_LONG',
  )
  assert.throws(
    () => normalizeGateInput({
      action: 'assess',
      confidence: 95,
      summary: '概括',
      unknowns: ['未决'].concat(Array.from({ length: MAX_LIST_ITEMS }, (_, i) => `未决${i}`)),
    }),
    error => error.name === 'GateInputError' && error.code === 'TOO_MANY_LIST_ITEMS',
  )
  assert.throws(
    () => normalizeGateInput({
      action: 'assess',
      confidence: 95,
      summary: '概括',
      assumptions: ['长'.repeat(MAX_LIST_ITEM_CHARS + 1)],
    }),
    error => error.name === 'GateInputError' && error.code === 'LIST_ITEM_TOO_LONG',
  )

  const tooLong = input({
    action: 'request_confirmation',
    summary: '概'.repeat(100),
    confirmed_details: Array.from({ length: MAX_LIST_ITEMS }, () => '细'.repeat(60)),
    assumptions: Array.from({ length: MAX_LIST_ITEMS }, () => '假'.repeat(60)),
    side_effects: Array.from({ length: MAX_LIST_ITEMS }, () => '影'.repeat(60)),
  })
  assert.ok(formatConfirmationDetail(
    {
      ...createInitialState(config, 'confirming', 1),
      confidence: 95,
      summary: tooLong.summary,
      confirmedDetails: tooLong.confirmedDetails,
      assumptions: tooLong.assumptions,
      sideEffects: tooLong.sideEffects,
    },
    config.threshold,
  ).length > MAX_DETAIL_CHARS)
  assert.throws(
    () => prepareConfirmation(createInitialState(config, 'ready', 1), tooLong, config, 2),
    error => error.name === 'GateInputError' && error.code === 'CONFIRMATION_TOO_LONG',
  )
})

test('only an unambiguous approval unlocks; next human task locks again', () => {
  const prepared = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({ action: 'request_confirmation' }),
    config,
    2,
  )
  const epoch = prepared.state.epoch
  const resolved = resolveConfirmation(prepared.state, epoch, answerFor([CONFIRM_APPROVE]), 3)
  assert.equal(resolved.outcome, 'approved')
  assert.equal(resolved.state.phase, 'unlocked')
  assert.equal(resolved.state.unlockReason, 'confirmed')
  assert.equal(canCallTool(resolved.state, 'write', config), true)
  assert.equal(canCallTool(resolved.state, 'pwsh', config), true)

  const next = beginNewUserTask(resolved.state, 4)
  assert.equal(next.phase, 'evaluating')
  assert.equal(next.confidence, null)
  assert.equal(next.summary, '')
  assert.equal(canCallTool(next, 'write', config), false)
  assert.equal(next.epoch, resolved.state.epoch + 1)
})

test('custom approval text can approve, but conditional text continues clarification', () => {
  const prepared = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({ action: 'request_confirmation' }),
    config,
    2,
  )
  const approved = resolveConfirmation(prepared.state, prepared.state.epoch, answerFor([], '开始执行'), 3)
  assert.equal(approved.outcome, 'approved')

  const conditional = resolveConfirmation(prepared.state, prepared.state.epoch, answerFor([], '开始执行，但改用 Markdown'), 3)
  assert.equal(conditional.outcome, 'continue')
  assert.equal(conditional.state.phase, 'clarifying')
  assert.equal(conditional.state.confidence, null)
  assert.equal(conditional.note, '开始执行，但改用 Markdown')
  assert.equal(canCallTool(conditional.state, 'write', config), false)
})

test('continue, skip, cancel, and multiline choices never unlock', () => {
  const prepared = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({ action: 'request_confirmation' }),
    config,
    2,
  )
  const before = prepared.state
  const epoch = before.epoch

  const continued = resolveConfirmation(before, epoch, answerFor([CONFIRM_CONTINUE]), 3)
  assert.equal(continued.outcome, 'continue')
  assert.equal(continued.state.phase, 'clarifying')
  assert.equal(continued.state.confidence, null)

  const skipped = resolveConfirmation(before, epoch, answerFor([]), 3)
  assert.equal(skipped.outcome, 'skipped')
  assert.equal(skipped.state.phase, 'clarifying')
  assert.equal(skipped.state.confidence, null)

  const cancelled = resolveConfirmation(before, epoch, answerFor([CONFIRM_CANCEL]), 3)
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal(cancelled.state.phase, 'cancelled')
  assert.equal(canCallTool(cancelled.state, 'write', config), false)
  assert.match(cancelled.state.summary, /测试文件/)

  const malformed = resolveConfirmation(
    before,
    epoch,
    answerFor([CONFIRM_APPROVE, CONFIRM_CANCEL]),
    3,
  )
  assert.equal(malformed.outcome, 'skipped')
  assert.equal(canCallTool(malformed.state, 'write', config), false)
})

test('stale confirmation answers are superseded and cannot unlock', () => {
  const prepared = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({ action: 'request_confirmation' }),
    config,
    2,
  )
  const moved = evaluateAssessment(
    beginNewUserTask(prepared.state, 3),
    input({ confidence: 60 }),
    config,
    4,
  ).state
  const stale = resolveConfirmation(moved, prepared.state.epoch, answerFor([CONFIRM_APPROVE]), 5)
  assert.equal(stale.outcome, 'superseded')
  assert.equal(stale.state.phase, 'clarifying')
  assert.equal(canCallTool(stale.state, 'pwsh', config), false)
})

test('disable, enable, and per-task skip follow the chosen control semantics', () => {
  let state = createInitialState(config, 'evaluating', 1)
  const disabled = disableGate(state, 2)
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.phase, 'disabled')
  assert.equal(canCallTool(disabled, 'write', config), true)
  assert.equal(canCallTool(disabled, 'pwsh', config), true)
  assert.match(describeState(disabled, 95), /已关闭/)

  const enabled = enableGate(disabled, 3)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.phase, 'evaluating')
  assert.equal(canCallTool(enabled, 'write', config), false)

  const skipped = skipCurrentTask(enabled, 4)
  assert.equal(skipped.phase, 'unlocked')
  assert.equal(skipped.unlockReason, 'skip')
  assert.equal(canCallTool(skipped, 'write', config), true)
  assert.equal(skipCurrentTask(skipped, 5), skipped)
  assert.match(describeState(skipped, 95), /clarify skip/)

  const relocked = beginNewUserTask(skipped, 6)
  assert.equal(relocked.phase, 'evaluating')
  assert.equal(canCallTool(relocked, 'write', config), false)
})

test('idle skip arms exactly one next task, then the following task locks again', () => {
  const idle = createInitialState(config, 'evaluating', 1)
  const armed = skipCurrentTask(idle, 2, { armNext: true })
  assert.equal(armed.phase, 'unlocked')
  assert.equal(armed.skipOnce, true)
  assert.match(describeState(armed, 95), /预留一次跳过/)

  const skippedTask = beginNewUserTask(armed, 3)
  assert.equal(skippedTask.phase, 'unlocked')
  assert.equal(skippedTask.skipOnce, false)
  assert.equal(skippedTask.unlockReason, 'skip')
  assert.equal(canCallTool(skippedTask, 'write', config), true)
  assert.match(describeState(skippedTask, 95), /clarify skip/)

  const followingTask = beginNewUserTask(skippedTask, 4)
  assert.equal(followingTask.phase, 'evaluating')
  assert.equal(canCallTool(followingTask, 'write', config), false)

  const disabled = disableGate(armed, 5)
  assert.equal(disabled.skipOnce, false)
  const reenabled = enableGate(disabled, 6)
  assert.equal(reenabled.skipOnce, false)
  assert.equal(reenabled.phase, 'evaluating')
})

test('legacy running agents stay unlocked and the next human message locks them', () => {
  const legacy = createInitialState(config, 'unlocked', 1)
  assert.equal(legacy.phase, 'unlocked')
  assert.equal(legacy.unlockReason, 'legacy')
  assert.equal(canCallTool(legacy, 'pwsh', config), true)
  assert.match(describeState(legacy, 95), /插件加载前/)

  const fresh = beginNewUserTask(legacy, 2)
  assert.equal(fresh.phase, 'evaluating')
  assert.equal(fresh.unlockReason, null)
  assert.equal(canCallTool(fresh, 'pwsh', config), false)
})

test('disabled initial state gates nothing until enabled', () => {
  const disabledConfig = normalizeConfig({ enabled: false })
  const state = createInitialState(disabledConfig, 'evaluating', 1)
  assert.equal(state.enabled, false)
  assert.equal(state.phase, 'disabled')
  assert.equal(beginNewUserTask(state, 2), state)
  assert.equal(canCallTool(state, 'pwsh', disabledConfig), true)
  const assessed = evaluateAssessment(
    state,
    input({ confidence: 10 }),
    disabledConfig,
    3,
  )
  assert.equal(assessed.result.status, 'disabled')
  assert.equal(assessed.state, state)
})

test('input validation rejects malformed confidence and lists', () => {
  assert.throws(() => normalizeGateInput(null), /参数必须是对象/)
  assert.throws(() => normalizeGateInput({ action: 'execute', confidence: 95, summary: 'x' }), /action 只能是/)
  assert.throws(() => normalizeGateInput({ action: 'assess', confidence: 95.5, summary: 'x' }), /0 到 100 的整数/)
  assert.throws(() => normalizeGateInput({ action: 'assess', confidence: 95, summary: '   ' }), /summary 不能为空/)
  assert.throws(() => normalizeGateInput({ action: 'assess', confidence: 95, summary: 'x', unknowns: 'x' }), /必须是字符串数组/)
  assert.throws(() => normalizeGateInput({ action: 'assess', confidence: 95, summary: 'x', unknowns: [1] }), /只能包含字符串/)
  const cleaned = normalizeGateInput({
    action: 'assess',
    confidence: 95,
    summary: '  概括  ',
    unknowns: ['', '  细节  '],
  })
  assert.equal(cleaned.summary, '概括')
  assert.deepEqual(cleaned.unknowns, ['细节'])
})

test('question builder is deterministic and always uses the same three labels', () => {
  const state = prepareConfirmation(
    createInitialState(config, 'ready', 1),
    input({ action: 'request_confirmation' }),
    config,
    2,
  ).state
  const first = buildConfirmationQuestion(state, 95)
  const second = buildConfirmationQuestion(state, 95)
  assert.deepEqual(first, second)
  assert.equal(first.options[0].label, '开始执行')
  assert.equal(first.options[1].label, '继续澄清')
  assert.equal(first.options[2].label, '取消任务')
})
