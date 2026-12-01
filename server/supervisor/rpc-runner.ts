import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { BoardError } from '../store.ts'
import { samePath } from '../fs-atomic.ts'
import type { CodexConnection, CodexConnector, RpcMessage } from '../codex-rpc.ts'
import { MAX_OUTPUT } from './schemas.ts'

export async function validProjectDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || dirname(resolve(path)) === resolve(path)) {
    throw new BoardError(400, 'codex_path', '请选择已有项目的绝对目录，不允许使用磁盘根目录。')
  }
  let canonical: string
  try {
    canonical = await realpath(path)
    if (!(await stat(canonical)).isDirectory()) throw new Error()
  } catch {
    throw new BoardError(400, 'codex_path', '项目目录不存在或不可访问。')
  }
  if (!samePath(canonical, resolve(path))) {
    throw new BoardError(400, 'codex_path', '项目路径包含链接或 junction，请使用真实目录。')
  }
  return canonical
}

export class ReadOnlyTurnError extends Error {
  readonly partialResult: {
    threadId?: string; effectiveModel?: string; output: string; observedCommands: string[]
  }

  constructor(error: unknown, partialResult: ReadOnlyTurnError['partialResult']) {
    super(error instanceof Error ? error.message : '只读会话执行失败。', { cause: error })
    this.partialResult = partialResult
  }
}

export class ReadOnlyRpcRunner {
  private connect: CodexConnector
  private turnTimeoutMs: number
  private activeConnections = new Set<CodexConnection>()
  private activeTurns = new Set<(error: Error) => void>()

  constructor(connect: CodexConnector, turnTimeoutMs: number) {
    this.connect = connect
    this.turnTimeoutMs = turnTimeoutMs
  }

  async runTurn(options: {
    cwd: string
    model: string
    resumeThreadId?: string
    allowFallbackToNewThread: boolean
    resetTimeoutOnActivity?: boolean
    developerInstructions: string
    prompt: string
    isClosing: () => boolean
  }): Promise<{ threadId: string; effectiveModel: string; output: string; observedCommands: string[] }> {
    let rpc: CodexConnection | undefined
    let activeThreadId = options.resumeThreadId
    let effectiveModel: string | undefined
    let turnId: string | undefined
    let output = ''
    const observedCommands: string[] = []
    let settled = false
    let turnFailure: Error | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    let resolveTurn!: () => void
    let rejectTurn!: (error: Error) => void
    const turnDone = new Promise<void>((resolvePromise, rejectPromise) => {
      resolveTurn = resolvePromise
      rejectTurn = rejectPromise
    })
    // 提前挂载 noop catch，避免 connect/初始化阶段断连触发未处理的 Promise Rejection。
    turnDone.catch(() => {})

    const finishOk = () => {
      if (!settled) { settled = true; resolveTurn() }
    }
    const finishErr = (error: Error) => {
      if (!settled) { settled = true; turnFailure = error; rejectTurn(error) }
    }
    const resetTimer = () => {
      if (timer) clearTimeout(timer)
      if (settled) return
      timer = setTimeout(() => finishErr(new Error(options.resetTimeoutOnActivity
        ? '只读会话长时间未收到本轮活动，等待响应超时。'
        : '只读会话等待响应超时。')), this.turnTimeoutMs)
    }

    const onMessage = (message: RpcMessage) => {
      // 主管和审查 Agent 严禁提权审批，任何审批请求一律拒绝。
      if (message.id !== undefined) {
        rpc?.reject(message.id)
        return
      }
      const params = message.params ?? {}
      if (!activeThreadId || params.threadId !== activeThreadId) return
      const eventTurnId = params.turnId ?? params.turn?.id
      if (message.method === 'turn/started') {
        if (typeof eventTurnId === 'string' && !turnId) turnId = eventTurnId
      }
      if (turnId && eventTurnId && eventTurnId !== turnId) return
      // 审查仍有本轮推理、输出或工具活动时继续等待；其他会话和旧轮次不能续期。
      if (timer && options.resetTimeoutOnActivity && eventTurnId === turnId && typeof eventTurnId === 'string') resetTimer()
      if (message.method === 'item/completed') {
        const item = params.item
        if (item?.type === 'commandExecution' && typeof item.command === 'string' && observedCommands.length < 100) {
          observedCommands.push(item.command.slice(0, 2000))
        }
        if (item?.type === 'agentMessage' && typeof item.text === 'string') {
          output = (output + (output ? '\n\n' : '') + item.text).slice(0, MAX_OUTPUT)
        }
      }
      if (message.method === 'turn/completed') {
        const status = params.turn?.status
        if (status === 'completed') finishOk()
        else finishErr(new Error(params.turn?.error?.message ?? `只读会话未正常完成（状态：${status ?? 'unknown'}）。`))
      }
    }

    this.activeTurns.add(finishErr)
    try {
      if (options.isClosing()) throw new Error('看板服务正在关闭，未启动只读会话。')
      rpc = await this.connect(options.cwd, onMessage, (error) => finishErr(error))
      this.activeConnections.add(rpc)
      if (turnFailure) throw turnFailure
      const startParams = {
        cwd: options.cwd,
        model: options.model === 'default' ? null : options.model,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        developerInstructions: options.developerInstructions,
        config: {
          'sandbox_workspace_write.network_access': false,
          'sandbox_workspace_write.writable_roots': [],
          'sandbox_workspace_write.exclude_tmpdir_env_var': true,
          'sandbox_workspace_write.exclude_slash_tmp': true,
        },
      }
      let threadResult: any
      if (activeThreadId) {
        try {
          threadResult = await rpc.request('thread/resume', { threadId: activeThreadId, ...startParams })
        } catch (error) {
          if (!options.allowFallbackToNewThread || options.isClosing() || turnFailure) throw error
          activeThreadId = undefined
          threadResult = await rpc.request('thread/start', { ephemeral: false, ...startParams })
        }
      } else {
        threadResult = await rpc.request('thread/start', { ephemeral: !options.allowFallbackToNewThread, ...startParams })
      }
      const sandbox = threadResult.sandbox ?? threadResult.sandboxPolicy
      if (
        !threadResult.thread?.id ||
        !samePath(threadResult.cwd ?? '', options.cwd) ||
        threadResult.approvalPolicy !== 'never' ||
        threadResult.approvalsReviewer !== 'user' ||
        sandbox?.type !== 'readOnly' ||
        sandbox?.networkAccess !== false ||
        typeof threadResult.model !== 'string' ||
        (options.model !== 'default' && threadResult.model !== options.model)
      ) {
        throw new Error('只读会话权限核验失败（模型、目录或只读边界与请求不符），未发送消息。')
      }
      activeThreadId = threadResult.thread.id
      effectiveModel = threadResult.model
      if (turnFailure) throw turnFailure
      const started = await rpc.request('turn/start', {
        threadId: activeThreadId,
        cwd: options.cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        input: [{ type: 'text', text: options.prompt }],
      })
      if (typeof started.turn?.id === 'string') turnId = started.turn.id
      resetTimer()
      await turnDone
      return { threadId: activeThreadId!, effectiveModel: effectiveModel!, output, observedCommands }
    } catch (error) {
      // 失败也保留已取得的诊断信息，不能把已建立的会话误报为“未建立”。
      throw new ReadOnlyTurnError(error, { threadId: activeThreadId, effectiveModel, output, observedCommands: [...observedCommands] })
    } finally {
      this.activeTurns.delete(finishErr)
      if (timer) clearTimeout(timer)
      if (rpc) {
        this.activeConnections.delete(rpc)
        await rpc.close().catch(() => {})
      }
    }
  }

  async abortAll(reason = '看板服务正在关闭，已取消本轮只读会话。'): Promise<void> {
    const aborts = [...this.activeTurns]
    this.activeTurns.clear()
    for (const abort of aborts) abort(new Error(reason))
    const connections = [...this.activeConnections]
    this.activeConnections.clear()
    await Promise.allSettled(connections.map((rpc) => rpc.close()))
  }
}
