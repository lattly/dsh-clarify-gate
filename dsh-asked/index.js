import {
  ASK_TOOL_NAME,
  TOOL_NAME,
  beginNewUserTask,
  canCallTool,
  createInitialState,
  describeState,
  disableGate,
  enableGate,
  evaluateAssessment,
  normalizeConfig,
  normalizeGateInput,
  prepareConfirmation,
  resolveConfirmation,
  skipCurrentTask,
} from './gate-core.js'

export const name = 'clarify-gate'
export const inject = ['tools', 'systemPrompt', 'userQuestions', 'commands', 'agents']

const SECTION_NAME = 'clarify-gate:policy'

function isSubagent(agent) {
  return agent?.session?.header?.origin === 'subagent'
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

function enabledPrompt(threshold) {
  return [
    '## 先问后做门控（宿主强制，阈值 ' + threshold + '%）',
    '',
    '本会话已启用“先问后做”硬门控。每个新任务默认锁定：在门控解锁前，宿主只按名称白名单放行部分专用只读工具（如 read、glob、grep、web_search、web_fetch 等）、ask_user_question 和 clarify_gate；其他工具（包括不在白名单里的只读工具）一律拦截。不要重试被拦截的工具，也不要尝试绕过。',
    '',
    '每个新任务按以下流程执行：',
    '1. 先判断任务目标、范围、交付物和关键约束。能通过只读工具从上下文、文件或公开资料自行核实的事实，先自行核实，不要问用户已经能确定的信息。',
    '2. 只询问会改变执行方案、交付物或风险的关键细节。使用 ask_user_question 原生卡片提问，一轮 1–4 个问题；每题尽量提供 2–4 个具体选项并允许自定义输入，推荐项放第一位并在标签末尾加“(Recommended)”。不要问“还有什么要求”这类空泛问题。',
    '3. 每轮提问或只读核实后，调用 clarify_gate 记录评估：action="assess"，并提供 confidence（0–100 整数）、summary（任务理解，≤240 字）、confirmed_details、assumptions、unknowns、side_effects（四个列表各最多 4 项、每项 ≤80 字）。confidence 表示“按当前理解执行一次就能符合用户真实意图、无需返工”的把握。',
    '4. 只有 confidence ≥ ' + threshold + ' 且 unknowns 为空时才通过。通过后调用 clarify_gate action="request_confirmation" 展示最终确认卡片；此时 confirmed_details、assumptions、side_effects 都必须至少填写 1 项（没有就明确写“无”或“无额外副作用”，不要留空），summary ≤240 字、各列表 ≤4 项且每项 ≤80 字、确认内容总长 ≤800 字，超限会被拒绝并需精简。卡片需写清任务理解、已确认细节、关键假设和可能影响/副作用。若初始信息已经足够明确、信心已达 ' + threshold + '%，不必为问而问，可直接评估通过并进入最终确认。',
    '5. 只有用户最终确认卡片中明确选择“开始执行”，clarify_gate 才会返回 phase="unlocked"。用户选择“继续澄清”或给出自定义补充时，按反馈继续提问并重新评估；选择“取消任务”则停止推进，不调用执行类工具。卡片底部的“跳过”表示不作答、不解锁，关闭卡片也不是同意，门控保持锁定；只有用户主动发送 /clarify skip 才会绕过门控。',
    '6. 在 clarify_gate 返回 phase="unlocked" 之前，不要调用任何执行类工具，也不要声称任务已开始或完成。被门控拦截时，按拦截提示继续只读核实、提问、评估或请求确认。',
    '',
    '用户可发送 /clarify off 临时关闭本会话门控、/clarify on 重新开启并锁定当前任务、/clarify skip 绕过当前任务或空闲时的下一条任务、/clarify status 查看状态。注意：卡片底部的“跳过”不解锁，不等同于 /clarify skip。',
  ].join('\n')
}

const DISABLED_PROMPT = [
  '## 先问后做门控（本会话已关闭）',
  '',
  '用户已在本会话通过 /clarify off 临时关闭“先问后做”门控。直接按正常流程执行任务，无需调用 clarify_gate，也无需等待最终确认；用户仍可发送 /clarify on 重新开启。',
].join('\n')

const UNLOCKED_PROMPT = [
  '## 先问后做门控（当前任务已解锁）',
  '',
  '当前任务的“先问后做”门控已经解锁（可能来自用户最终确认、/clarify skip，或该任务在插件加载前已开始）。请直接按已确认的任务理解执行，不要再次调用 clarify_gate 请求确认，也不要重复提问已经确认的细节。下一条新的用户任务会自动重新锁定。',
].join('\n')

const CANCELLED_PROMPT = [
  '## 先问后做门控（当前任务已取消）',
  '',
  '用户已在最终确认卡片中取消当前任务。不要调用执行类工具，也不要继续推进该任务；请简短确认已取消并停止，等待用户的新任务。下一条新的用户任务会自动重新进入门控。',
].join('\n')

function blockReason(state, toolName, config) {
  const prefix = '“先问后做”门控已拦截执行类工具 ' + toolName + '：'
  let body
  switch (state.phase) {
    case 'ready':
      body = '当前任务已完成评估（信心 ' + state.confidence + '%），但还没有获得用户确认。请立即调用 clarify_gate(action="request_confirmation", ...) 展示最终确认卡片；在返回 phase="unlocked" 之前禁止执行。'
      break
    case 'confirming':
      body = '正在等待用户在最终确认卡片中选择“开始执行”。在门控解锁前不得调用执行类工具，也不要重复请求确认。'
      break
    case 'cancelled':
      body = '当前任务已被用户在最终确认卡片中取消，不得执行。请简短确认已取消并停止推进，等待用户的新任务。'
      break
    default:
      body = '当前任务尚未达到 ' + config.threshold + '% 信心并获得用户确认。请只使用专用只读工具、ask_user_question 和 clarify_gate：继续只读核实或向用户提问，用 clarify_gate(action="assess", ...) 记录信心；达到阈值且无未决项后，再用 clarify_gate(action="request_confirmation", ...) 请求确认。不要重试该工具或尝试绕过。'
      break
  }
  const programNote = toolName === 'run_code'
    ? '（run_code 是 PTC 程序入口，程序代码可以直接使用 Node、文件或网络能力产生副作用，不必调用任何常规工具，因此未解锁前按执行类工具整体拦截。若当前处于 PTC 模式，请切换到“标准模式”（原生工具预设），或由用户发送 /clarify off 临时关闭。）'
    : ''
  return prefix + body + programNote
}

function gateToolSchema(ctx, config, ensureState, states) {
  const stringList = {
    type: 'array',
    items: { type: 'string' },
    description: '字符串列表；忽略空字符串，每项最多 80 字，最多 4 项；超限会报错。',
  }
  return {
    name: TOOL_NAME,
    host: 'independent',
    description: '“先问后做”门控的专用评估与最终确认工具。每个新任务先只读核实和提问，再用 action="assess" 记录 0–100 的信心、任务理解、已确认细节、关键假设和未决项；只有信心达到阈值且无未决项时，才能用 action="request_confirmation" 展示包含任务理解、已确认细节、假设和可能副作用的原生最终确认卡片（卡片只放要点：summary ≤240 字，各列表 1–4 项、每项 ≤80 字，总长 ≤800 字，超限会报错）。只有用户在卡片中明确选择“开始执行”，工具才返回已解锁；选择“继续澄清”、自定义补充、卡片“跳过”或关闭卡片都不会解锁。门控锁定期间宿主只按名称白名单放行专用只读工具，执行类工具一律拦截，不要尝试绕过本工具。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'confidence', 'summary'],
      properties: {
        action: {
          type: 'string',
          enum: ['assess', 'request_confirmation'],
          description: '"assess" 记录当前理解与信心；"request_confirmation" 校验阈值后展示最终确认卡片并等待用户选择“开始执行 / 继续澄清 / 取消任务”。',
        },
        confidence: {
          type: 'integer',
          description: '0–100 的整数，表示按当前理解执行一次即符合用户真实意图、无需返工的把握。request_confirmation 时必须 ≥ 配置阈值。',
        },
        summary: {
          type: 'string',
          description: '1–3 句话概括任务目标、范围与预期交付物，不超过 240 字；会显示在最终确认卡片顶部，详细说明留在前文对话。',
        },
        confirmed_details: {
          ...stringList,
          description: '已确认的细节列表，每项一句话；request_confirmation 时至少 1 项（没有就写“原始请求已明确，无需额外确认”），最多 4 项、每项不超过 80 字。',
        },
        assumptions: {
          ...stringList,
          description: '关键假设列表；只放不影响正确性的假设；request_confirmation 时至少 1 项（没有就写“无”），最多 4 项、每项不超过 80 字。',
        },
        unknowns: {
          ...stringList,
          description: '仍会改变执行结果的未决项列表；非空时不能通过评估，也不能请求最终确认。',
        },
        side_effects: {
          ...stringList,
          description: '执行可能造成的副作用、改动范围或影响列表；request_confirmation 时至少 1 项（没有就写“无额外副作用”），最多 4 项、每项不超过 80 字。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          status: { type: 'string' },
          phase: { type: 'string' },
          enabled: { type: 'boolean' },
          threshold: { type: 'integer' },
          confidence: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          passed: { type: 'boolean' },
          unlock_reason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          user_note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          unknowns: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      const rawAction = args && typeof args === 'object' && typeof args.action === 'string' ? args.action : 'unknown'
      if (agent === undefined) {
        throw new Error('clarify_gate 只能在会话智能体的工具调用中使用。')
      }
      if (isSubagent(agent)) {
        return {
          ok: false,
          action: rawAction,
          status: 'delegated_unavailable',
          phase: 'evaluating',
          enabled: false,
          threshold: config.threshold,
          confidence: null,
          error: 'DELEGATED_CALLER',
          message: '子智能体不能向用户发起确认；请把未决问题交回父智能体处理，不要自行执行需要用户确认的操作。',
        }
      }

      const input = normalizeGateInput(args)
      let state = ensureState(agent, 'evaluating')

      if (input.action === 'assess') {
        const assessed = evaluateAssessment(state, input, config, Date.now())
        if (assessed.state !== state) states.set(agent, assessed.state)
        return assessed.result
      }

      const prepared = prepareConfirmation(state, input, config, Date.now())
      if (prepared.result !== null) {
        if (prepared.state !== state) states.set(agent, prepared.state)
        return prepared.result
      }

      const confirming = prepared.state
      states.set(agent, confirming)
      const epoch = confirming.epoch
      let answer
      try {
        answer = await ctx.userQuestions.ask({
          questions: [prepared.question],
          agent,
          signal: exec.signal,
        })
      } catch (error) {
        if (exec.signal?.aborted) throw error
        const current = states.get(agent)
        if (current !== undefined && current.epoch === epoch && current.phase === 'confirming') {
          states.set(agent, {
            ...current,
            phase: 'clarifying',
            confidence: null,
            epoch: current.epoch + 1,
            updatedAt: Date.now(),
          })
        }
        const after = states.get(agent) ?? confirming
        return {
          ok: false,
          action: 'request_confirmation',
          status: 'confirmation_unavailable',
          phase: after.phase,
          enabled: after.enabled,
          threshold: config.threshold,
          confidence: after.confidence,
          error: errorMessage(error),
          message: '未收到用户确认（卡片被关闭、被中断或当前界面不可用），门控保持锁定。禁止执行任务；请向用户说明情况，或在需要时重新请求确认。',
        }
      }

      const current = states.get(agent)
      if (current === undefined) {
        return {
          ok: false,
          action: 'request_confirmation',
          status: 'agent_disposed',
          phase: 'evaluating',
          enabled: true,
          threshold: config.threshold,
          confidence: null,
          message: '会话已结束，确认未生效，禁止执行任务。',
        }
      }

      const resolved = resolveConfirmation(current, epoch, answer, Date.now())
      if (resolved.state !== current) states.set(agent, resolved.state)

      let ok = false
      let message
      switch (resolved.outcome) {
        case 'approved':
          ok = true
          message = '用户已在最终确认卡片明确选择“开始执行”，当前任务已解锁。现在可以调用执行类工具，按确认的任务理解执行。'
          break
        case 'cancelled':
          message = '用户已在最终确认卡片选择“取消任务”。不要调用执行类工具，也不要继续推进该任务；简短确认已取消，等待用户的新任务。'
          break
        case 'continue':
          message = '用户选择继续澄清或补充了反馈，尚未授权执行。请根据反馈先用 ask_user_question 继续询问关键细节，再重新评估并请求确认；不要调用执行类工具。'
            + (resolved.note.length > 0 ? '用户反馈：' + resolved.note : '')
          break
        case 'skipped':
          message = '用户点击了确认卡片底部的“跳过”或关闭了卡片；卡片“跳过”表示不作答、不解锁，不等于 /clarify skip，门控保持锁定。请先澄清用户的顾虑，或在仍有 ≥ ' + config.threshold + '% 信心且无未决项时重新请求确认；不要执行任务。如用户明确要求绕过门控，请让用户发送 /clarify skip。'
          break
        default:
          message = '这次确认请求已失效（任务状态已变化或已有新输入），门控未解锁。请依据最新状态重新评估，不要执行任务。'
          break
      }

      return {
        ok,
        action: 'request_confirmation',
        status: resolved.outcome,
        phase: resolved.state.phase,
        enabled: resolved.state.enabled,
        threshold: config.threshold,
        confidence: resolved.state.confidence,
        unlock_reason: resolved.state.unlockReason ?? null,
        user_note: resolved.note.length > 0 ? resolved.note : null,
        message,
      }
    },
  }
}

/** Register the clarify-gate Host plugin. */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const states = new Map()

  const freshState = (phase = 'evaluating') => createInitialState(config, phase, Date.now())
  const ensureState = (agent, initialPhase = 'unlocked') => {
    let state = states.get(agent)
    if (state === undefined) {
      state = freshState(initialPhase)
      states.set(agent, state)
    }
    return state
  }

  // Hot-install safety: already-running tasks keep executing. The next direct
  // human message is claimed from the inbox before prompt assembly and locks
  // the gate again.
  for (const agent of ctx.agents.list()) {
    if (!isSubagent(agent) && !states.has(agent)) {
      states.set(agent, freshState('unlocked'))
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (!states.has(agent)) states.set(agent, freshState('evaluating'))
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent)
  }, { global: true })

  // Claiming happens before system-prompt assembly for the step, so the model
  // sees the locked prompt on its very first step of a new task.
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (!isSubagent(agent) && message?.source?.kind === 'user') {
      const current = ensureState(agent, 'unlocked')
      if (current.enabled) {
        states.set(agent, beginNewUserTask(current, Date.now()))
      }
    }
  }, { global: true })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec?.agent
    if (agent === undefined || isSubagent(agent)) return next()
    const state = ensureState(agent, 'unlocked')
    if (canCallTool(state, exec.name, config)) return next()
    return {
      kind: 'deny',
      reason: blockReason(state, exec.name, config),
      info: { name: 'ClarifyGateBlocked', code: 'CLARIFY_GATE_LOCKED' },
    }
  }, { global: true })

  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 150,
    interpolate: false,
    text: (context) => {
      const agent = context?.agent
      if (agent === undefined || isSubagent(agent)) return ''
      const state = ensureState(agent, 'unlocked')
      if (!state.enabled) return DISABLED_PROMPT
      if (state.phase === 'unlocked') return UNLOCKED_PROMPT
      if (state.phase === 'cancelled') return CANCELLED_PROMPT
      return enabledPrompt(config.threshold)
    },
    retirement: '“先问后做”门控插件已停用，之前的门控提示不再适用；按正常流程执行任务。',
  }), 'clarify-gate.prompt')

  const tool = gateToolSchema(ctx, config, ensureState, states)
  ctx.effect(() => ctx.tools.register(tool), 'clarify-gate.tool')

  ctx.effect(() => ctx.commands.register({
    name: 'clarify',
    description: '控制“先问后做”门控：on | off | skip | status',
    input: { hint: 'on | off | skip | status' },
    handler({ agent, rawInput }) {
      const current = ensureState(agent, 'unlocked')
      const argument = rawInput.trim().toLowerCase()
      if (argument === '' || argument === 'status' || argument === '状态') {
        return { kind: 'success', text: describeState(current, config.threshold) }
      }
      if (argument === 'off' || argument === '关闭') {
        if (!current.enabled) {
          return { kind: 'success', text: '先问后做门控已经处于关闭状态。' }
        }
        states.set(agent, disableGate(current, Date.now()))
        return {
          kind: 'success',
          text: '已临时关闭本会话的“先问后做”门控；后续任务将直接执行，模型不再被要求评估或等待确认。发送 /clarify on 可重新开启。',
        }
      }
      if (argument === 'on' || argument === '开启') {
        states.set(agent, enableGate(current, Date.now()))
        return {
          kind: 'success',
          text: '已开启本会话的“先问后做”门控，并将当前任务重新锁定（阈值 ' + config.threshold + '%）。当前任务需要重新评估并用最终确认卡片解锁。',
        }
      }
      if (argument === 'skip' || argument === '跳过') {
        if (!current.enabled) {
          return { kind: 'success', text: '门控当前已关闭，无需跳过；发送 /clarify on 可重新开启。' }
        }
        const running = agent.status === 'running'
        if (running) {
          if (current.phase === 'unlocked' && current.skipOnce !== true) {
            return { kind: 'success', text: '当前正在进行的任务已经解锁，无需再次跳过；下一条新任务会自动重新锁定。' }
          }
          states.set(agent, skipCurrentTask(current, Date.now()))
          return {
            kind: 'success',
            text: '已跳过当前正在进行的任务的“先问后做”门控并解锁执行（注意：卡片底部的“跳过”不解锁，只有本命令才会绕过门控）。此操作仅对当前任务生效，下一条新任务会自动重新锁定。',
          }
        }
        states.set(agent, skipCurrentTask(current, Date.now(), { armNext: true }))
        return {
          kind: 'success',
          text: '当前没有正在运行的任务，已为下一条新任务预留一次跳过（卡片底部的“跳过”不解锁，只有本命令才会绕过门控）：该任务会直接执行，不再询问或等待确认；再下一条新任务会自动重新锁定。',
        }
      }
      return { kind: 'error', text: '用法：/clarify [on|off|skip|status]' }
    },
  }), 'clarify-gate.command')
}
