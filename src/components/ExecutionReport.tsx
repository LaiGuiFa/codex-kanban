import type { Task, TaskActivity } from '../data'
import { EvidenceStatus } from './EvidenceStatus'

export function ExecutionReport({ event, task }: { event: TaskActivity; task: Task }) {
  if (!event.report) return null
  const report = event.report
  const laterChange = task.activity.some((item) => item.createdAt > event.createdAt && ['updated', 'checklist', 'status'].includes(item.kind))
  return <section className="execution-report" aria-label="结构化执行反馈">
    <strong>{event.source?.kind === 'agent' ? `Agent ${event.source.label} 自述` : '人工/历史提交的反馈'}</strong>
    <p>以下结果由报告提交者提供，服务未独立执行或验证这些命令；不代表审查或验收通过。</p>
    <p role="status">{laterChange ? '报告后任务已变化，报告可能过期，须重新核对。' : report.contentEvidence ? '本报告关联提交时的内容观察，不证明验证命令在此版本执行。' : '报告未绑定代码内容版本，对当前工作区的适用性未知。'}</p>
    {report.contentEvidence && <EvidenceStatus taskId={task.id} evidence={report.contentEvidence} />}
    <h5>执行摘要</h5><p>{report.summary}</p>
    <h5>报告中的改动文件</h5>{report.changedFiles.length ? <ul>{report.changedFiles.map((file, i) => <li key={i}><code>{file}</code></li>)}</ul> : <p>未提供文件清单。</p>}
    <h5>报告中的验证</h5>{report.verification.length ? <ul>{report.verification.map((item, i) => <li key={i}><code>{item.command}</code><strong> · {item.result === 'passed' ? '报告称通过（未独立验证）' : item.result === 'failed' ? '报告称失败' : '未运行'}</strong><p>{item.details}</p></li>)}</ul> : <p>未提供验证记录，验证状态未知。</p>}
    <h5>剩余问题与未知</h5>{report.remainingIssues.length ? <ul>{report.remainingIssues.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p>未报告剩余问题；这不证明没有问题。</p>}
    <p>验收依据：可引用本条动态编号 <code>{event.id}</code> 及具体命令或人工说明，逐项人工核对验收清单；不会自动勾选。</p>
  </section>
}
