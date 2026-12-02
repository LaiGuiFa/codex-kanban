import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { samePath } from '../fs-atomic.ts'
import { REVIEW_PRIORITY, type CodeReviewRun } from '../../src/supervisor-types.ts'

/** 服务端留存报告，审查 Agent 本身始终只读；每个轮次独立文件，不清理历史。 */
export async function writeReviewLog(directory: string, review: CodeReviewRun): Promise<string> {
  await mkdir(directory, { recursive: true })
  if (!samePath(await realpath(directory), resolve(directory))) throw new Error('review_log 目录包含链接，请使用真实目录。')
  const date = new Date(review.startedAt ?? review.createdAt)
  const pad = (value: number, length = 2) => String(value).padStart(length, '0')
  const time = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
  const title = review.title.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 100) || '未命名任务'
  const report = review.report
  const lines = [
    '# 任务代码审查', '', `任务：${review.taskId} ${review.title}`, `审查轮次：${review.id}`,
    `任务版本：${review.taskVersion}`, `项目目录：${review.cwd}`,
    `开始时间：${date.toISOString()}`, `结束时间：${new Date(review.updatedAt).toISOString()}`,
    `模型：${review.effectiveModel ?? review.model}`, `会话：${review.threadId ?? '未建立或未取得会话 ID'}`,
    `状态：${review.status === 'failed' ? '审查失败，不能视为通过' : report?.verdict === 'pass' ? '静态审查未发现可报告问题（不代表人工验收通过）' : report?.verdict === 'needs_evidence' ? '待补充依据，保留审查，不计代码返工' : '发现代码问题，需要修改'}`, '',
    `内容快照：${review.contentEvidence ? `${review.contentEvidence.id} / ${review.contentEvidence.version}（仅采集范围）` : '未绑定，适用内容未知'}`,
    `结束时内容核对：${review.evidenceCheck?.reason ?? '旧记录无内容版本核对'}`, '',
    ...(report?.evidenceRequests ?? []).map((request) => `待补依据：${request}`), '',
  ]
  if (review.error) lines.push(`失败原因：${review.error}`, '')
  if (report) {
    lines.push(report.summary, '')
    if (!report.findings.length) lines.push('未发现需要报告的问题。', '')
    for (const finding of report.findings) {
      const title = finding.issue.replace(/^\s*\[P\d\]\s*/, '')
      lines.push(`## [P${REVIEW_PRIORITY[finding.severity]}] ${title}`, '', `位置：${[finding.file, finding.line].filter(Boolean).join(':') || '未提供'}`, '',
        `原因：${finding.reason ?? finding.issue}`, '', `影响：${finding.impact ?? '旧版报告未单独提供，请人工核对。'}`, '',
        `建议验证：${finding.verification ?? '旧版报告未单独提供，请人工验证。'}`, '', `修改建议：${finding.suggestion}`, '')
    }
    if (report.verificationNotes) lines.push('## 验证证据观察', '', report.verificationNotes, '')
  }
  if (review.observedCommands?.length) {
    lines.push('## 已观察到的命令', '', '仅记录 App Server 返回的已完成命令（最多 100 条，每条最多 2,000 字符）；不代表完整工具历史。', '')
    for (const command of review.observedCommands) lines.push(...command.split(/\r?\n/).map((line) => `    ${line}`), '')
  }
  lines.push('## 审查限制', '', report?.limitations ?? '审查未完成，不能视为审查通过。', '',
    '本轮要求仅静态只读审查，禁止编译、构建或运行项目及测试；这是工作规则，不等同于服务已独立验证全部工具行为。已观察命令见上方，不代表完整工具历史。结论仅适用于本轮所见内容，不代替最终人工验收。', '')
  const content = lines.join('\r\n')
  // 独占创建，避免同毫秒同标题覆盖已有报告；碰撞时只在标题后附轮次标识。
  for (let suffix = 0; suffix < 3; suffix++) {
    const path = join(directory, `${time}-${title}${suffix ? `-${review.id}-${suffix}` : ''}-审查结果.md`)
    try {
      await writeFile(path, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('审查报告文件名冲突，未覆盖已有报告。')
}
