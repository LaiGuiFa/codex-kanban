import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CodexPanel } from '../src/CodexPanel'
import { ReviewPanel } from '../src/ReviewPanel'
import { serviceRequest } from '../src/api'
import { createDemoBoard, type Task } from '../src/data'
import type { CodexRun } from '../src/codex-types'
import type { CodeReviewRun } from '../src/supervisor-types'
import { clearUiPreferences } from '../src/ui-preferences'

vi.mock('../src/api', async (original) => ({ ...await original<typeof import('../src/api')>(), serviceRequest: vi.fn() }))
const request = vi.mocked(serviceRequest)
const demo = createDemoBoard()
const project = { ...demo.projects[0], path: 'E:\\lgf_projects\\kanbantest' }
const task = { ...demo.tasks[0], status: 'todo' as const, version: 3, activity: [] }
const run: CodexRun = {
  id: 'parent-run', taskId: task.id, projectId: project.id, taskVersion: 1,
  title: task.title, cwd: project.path, createdAt: 1, updatedAt: 2, status: 'completed',
  requested: { model: 'default', permission: 'read-only', approval: 'never' },
  threadId: 'same-thread', prompt: '', output: '', truncated: false, events: [], pendingApprovals: [],
}
const review: CodeReviewRun = {
  id: 'latest-review', taskId: task.id, projectId: project.id, taskVersion: 2,
  title: task.title, cwd: project.path, createdAt: 10, updatedAt: 20, status: 'completed', model: 'default', output: '',
  report: { verdict: 'changes_requested', summary: '非有限数值检查遗漏', findings: [{
    severity: 'minor', file: 'src/review-discount.mjs', line: '4-8', issue: 'Infinity 未拒绝',
    reason: '只检查了取值范围', impact: '产生无效价格', suggestion: '增加有限值检查', verification: '运行非有限值测试',
  }], verificationNotes: '仅静态查看现有测试', limitations: '未运行测试' },
}
let reviews: CodeReviewRun[]

beforeEach(() => {
  reviews = [structuredClone(review)]
  request.mockImplementation(async (path, method) => {
    if (path.endsWith('/reviews')) return { reviews }
    if (path.endsWith('/runs')) return method === 'POST' ? { ...run, id: 'continued-run' } : { runs: [run] }
    throw new Error(`Unexpected request: ${path}`)
  })
})
afterEach(() => { cleanup(); clearUiPreferences(); vi.resetAllMocks() })

async function followup(value: Task = task) {
  render(<CodexPanel task={value} project={project} initialModels={[{ id: 'default', name: '默认', isDefault: true }]} />)
  const toggle = await screen.findByRole('checkbox', { name: /继续当前选中的历史会话/ })
  await waitFor(() => expect(toggle.matches(':disabled')).toBe(false))
  fireEvent.click(toggle)
  return screen.getByRole('textbox', { name: '补充消息' }) as HTMLTextAreaElement
}
async function importConclusion() {
  fireEvent.click(screen.getByRole('button', { name: '带入审查结论' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '带入审查结论' }).matches(':disabled')).toBe(false))
}

it('证据不足显示待补依据并带入具体缺口，不要求代码返工', async () => {
  reviews = [{ ...review, report: { verdict: 'needs_evidence', summary: '查询覆盖尚不明确', findings: [], evidenceRequests: ['指出当前字段映射的源码位置'] } }]
  const input = await followup()
  await importConclusion()
  expect(input.value).toContain('待补充依据')
  expect(input.value).toContain('指出当前字段映射的源码位置')
  expect(input.value).not.toContain('需修改')
  cleanup()
  render(<ReviewPanel task={task} project={project} reworkCount={0} maxReworkCycles={3} onOpenSupervisor={vi.fn()} onRefreshSupervisor={async () => {}} />)
  expect(await screen.findByText('待补充依据，保留审查')).toBeTruthy()
  expect(screen.getByText('指出当前字段映射的源码位置')).toBeTruthy()
  expect(screen.getByText(/没有据此要求代码返工/)).toBeTruthy()
  expect(screen.queryByText('发现问题，需修改')).toBeNull()
})

it('KB-030：保留补充草稿、带入完整结论且不重复；编辑后才向原会话发送', async () => {
  const input = await followup()
  fireEvent.change(input, { target: { value: '只修改此问题' } })
  await importConclusion()
  expect(input.value.startsWith('只修改此问题\n\n审查结论：需修改')).toBe(true)
  for (const text of ['latest-review', '非有限数值检查遗漏', '[P2] Infinity 未拒绝', 'src/review-discount.mjs:4-8',
    '原因：只检查了取值范围', '影响：产生无效价格', '建议：增加有限值检查', '建议验证：运行非有限值测试',
    '验证覆盖观察：仅静态查看现有测试', '审查限制：未运行测试']) expect(input.value).toContain(text)
  const imported = input.value
  await importConclusion()
  expect(input.value).toBe(imported)
  expect(request.mock.calls.every(([, method]) => method === undefined)).toBe(true)
  fireEvent.change(input, { target: { value: `${imported}\n按以上结论修复` } })
  await userEvent.setup().click(screen.getByRole('button', { name: '发送并继续会话' }))
  await waitFor(() => expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(true))
  expect(request.mock.calls.find(([, method]) => method === 'POST')).toEqual([
    `/api/tasks/${task.id}/codex/runs`, 'POST', expect.objectContaining({
      expectedVersion: 3, parentRunId: run.id, message: `${imported}\n按以上结论修复`,
      model: 'default', permission: 'read-only', approval: 'never', fullAccessConfirmed: false,
    }),
  ])
})

it('KB-030：每次点击读取最新审查，不带入旧轮次问题，兼容缺少可选字段的报告', async () => {
  const input = await followup()
  const latest = { ...review, id: 'newest-review', report: { verdict: 'pass' as const, summary: '最新审查通过', findings: [] } }
  reviews = [latest, review]
  await importConclusion()
  expect(input.value).toContain('审查结论：通过（审查记录 newest-review）')
  expect(input.value).toContain('最新审查通过')
  expect(input.value).not.toContain('Infinity')
  expect(input.value).not.toContain('undefined')
})

it.each(['empty', 'queued', 'running', 'failed', 'missing-report'] as const)('KB-030：%s 时保留草稿并提示，不回退到旧报告', async (status) => {
  const input = await followup()
  fireEvent.change(input, { target: { value: '已有补充' } })
  reviews = status === 'empty' ? [] : [{ ...review, status: status === 'missing-report' ? 'completed' : status, report: undefined }, review]
  await importConclusion()
  expect(screen.getByRole('alert').textContent).toContain('暂无可带入的已完成审查结论')
  expect(input.value).toBe('已有补充')
})

it('KB-030：读取失败保留输入，可再次点击重试', async () => {
  const input = await followup()
  fireEvent.change(input, { target: { value: '保留我' } })
  request.mockRejectedValueOnce(new Error('审查服务暂不可用'))
  await importConclusion()
  expect(screen.getByRole('alert').textContent).toBe('审查服务暂不可用')
  expect(input.value).toBe('保留我')
  await importConclusion()
  expect(input.value).toContain('保留我\n\n审查结论')
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([false, true])('KB-030：组合内容或报告本身超长时不截断、不覆盖输入（报告超长：%s）', async (longReport) => {
  const input = await followup()
  const draft = longReport ? '保留我' : 'a'.repeat(input.maxLength - 1)
  fireEvent.change(input, { target: { value: draft } })
  if (longReport) reviews = [{ ...review, report: { ...review.report!, summary: 'a'.repeat(input.maxLength + 1) } }]
  await importConclusion()
  expect(screen.getByRole('alert').textContent).toContain('超过 10000 字')
  expect(input.value).toBe(draft)
})

it.each([false, true])('KB-030：使用较新的人工退回结论（有历史自动审查：%s）', async (hasOldReview) => {
  const input = await followup({ ...task, activity: [{ id: 'reject', kind: 'review', text: '审查退回，移至「待办」。\n请补充边界测试', createdAt: 30 }] })
  if (!hasOldReview) reviews = []
  await importConclusion()
  expect(input.value.startsWith('人工审查结论：\n审查退回，移至「待办」。\n请补充边界测试')).toBe(true)
  expect(input.value.includes('Infinity')).toBe(hasOldReview)
})

const humanReview = { id: 'human-review', kind: 'review' as const, text: '人工要求：补充边界测试', createdAt: 30 }
const supervisorReview = {
  id: 'supervisor-review', kind: 'review' as const, text: '主管自动转述：请按报告返工', createdAt: 40,
  source: { kind: 'agent' as const, id: 'supervisor', label: 'Agent 主管' },
}

it.each([
  { name: '只有人工事件', activity: [humanReview], expectedHuman: humanReview.text },
  { name: '只有主管 Agent 事件且晚于报告', activity: [supervisorReview], expectedHuman: '' },
  { name: '混合事件且人工较新', activity: [{ ...supervisorReview, createdAt: 25 }, humanReview], expectedHuman: humanReview.text },
  { name: '主管事件晚于报告和人工', activity: [humanReview, supervisorReview], expectedHuman: humanReview.text },
  { name: '跳过最新主管并选择最新人工', activity: [{ ...humanReview, id: 'old-human', text: '旧人工意见', createdAt: 25 }, humanReview, supervisorReview], expectedHuman: humanReview.text },
  { name: '人工早于报告而主管晚于报告', activity: [{ ...humanReview, createdAt: 15 }, supervisorReview], expectedHuman: '' },
])('KB-030：来源区分——$name', async ({ activity, expectedHuman }) => {
  const input = await followup({ ...task, activity })
  fireEvent.change(input, { target: { value: '已有补充' } })
  await importConclusion()
  const prefix = expectedHuman ? `人工审查结论：\n${expectedHuman}\n\n` : ''
  expect(input.value.startsWith(`已有补充\n\n${prefix}审查结论：需修改（审查记录 latest-review）`)).toBe(true)
  expect(input.value.includes('人工审查结论：')).toBe(Boolean(expectedHuman))
  expect(input.value).toContain(review.report!.summary)
  expect(input.value).not.toContain(supervisorReview.text)
  expect(input.value).not.toContain('旧人工意见')
  if (!expectedHuman) expect(input.value).not.toContain(humanReview.text)
  const imported = input.value
  await importConclusion()
  expect(input.value).toBe(imported)
})

it('KB-030：只有主管 Agent 事件且没有报告时，不冒充人工结论并保留输入', async () => {
  const input = await followup({ ...task, activity: [supervisorReview] })
  reviews = []
  fireEvent.change(input, { target: { value: '保留的人工补充' } })
  await importConclusion()
  expect(input.value).toBe('保留的人工补充')
  expect(screen.getByRole('alert').textContent).toContain('暂无可带入的已完成审查结论')
  expect(input.value).not.toContain('人工审查结论：')
  expect(input.value).not.toContain(supervisorReview.text)
})

it('KB-030：读取期间禁止重复带入和发送，离开组件后不写入新任务', async () => {
  await followup()
  let resolve!: (value: unknown) => void
  request.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
  fireEvent.click(screen.getByRole('button', { name: '带入审查结论' }))
  expect(screen.getByRole('button', { name: '带入审查结论' }).matches(':disabled')).toBe(true)
  expect(screen.getByRole('button', { name: '发送并继续会话' }).matches(':disabled')).toBe(true)
  cleanup()
  await act(async () => { resolve({ reviews }) })
  const input = await followup({ ...task, id: 'other-task' })
  expect(input.value).toBe('')
})

it('KB-030：未选择续聊时不显示带入按钮', async () => {
  render(<CodexPanel task={task} project={project} initialModels={[{ id: 'default', name: '默认', isDefault: true }]} />)
  await screen.findByRole('checkbox', { name: /继续当前选中的历史会话/ })
  expect(screen.queryByRole('button', { name: '带入审查结论' })).toBeNull()
  expect(request.mock.calls.some(([path]) => path.endsWith('/reviews'))).toBe(false)
})
