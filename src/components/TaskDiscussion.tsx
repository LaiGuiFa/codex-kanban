import { useEffect, useState } from 'react'
import { Circle, MessageSquare, Send } from 'lucide-react'
import { ACTIVITY_LABELS, MAX_COMMENT_TEXT, type Task } from '../data'
import { loadUiPreferences, saveUiPreferences, type DiscussionFilter } from '../ui-preferences'
import { relativeTime } from './ui'
import { ExecutionReport } from './ExecutionReport'
import { MarkdownView } from './MarkdownView'

export function TaskDiscussion({ task, onComment }: { task: Task; onComment: (body: string) => Promise<boolean> }) {
  const [body, setBody] = useState('')
  const [error, setError] = useState('')
  const [activityFilter, setActivityFilter] = useState<DiscussionFilter>(() => loadUiPreferences().discussionFilter)
  useEffect(() => {
    saveUiPreferences({ discussionFilter: activityFilter })
  }, [activityFilter])
  const events = task.activity.filter((event) => activityFilter === 'all' || event.kind === activityFilter).slice().reverse()
  return (
    <section className="discussion-workspace" aria-label="评论与任务动态">
      <div className="detail-card">
        <form className="comment-composer" aria-label="发表评论" onSubmit={async (e) => {
          e.preventDefault()
          if (!body.trim()) { setError('评论不能为空，请填写内容。'); return }
          if (await onComment(body.trim())) { setBody(''); setError('') }
        }}>
          <label className="field">
            <span>发表评论或补充说明<small>{body.length.toLocaleString()}/{MAX_COMMENT_TEXT.toLocaleString()}</small></span>
            <textarea
              rows={3}
              maxLength={MAX_COMMENT_TEXT}
              placeholder="追加需求、记录进展，或留下交接说明…"
              value={body}
              onChange={(e) => { setBody(e.target.value); setError('') }}
            />
          </label>
          <div className="comment-composer-footer">
            <span>评论和操作记录随任务保存在本机台账</span>
            <button className="button primary compact-btn" type="submit"><Send size={13} />发表评论</button>
          </div>
          {error && <p className="form-error" role="alert">{error}</p>}
        </form>
      </div>

      <div className="detail-card">
        <div className="detail-card-header">
          <div className="detail-card-title">
            <MessageSquare size={15} />
            <h4>历史记录</h4>
            <span className="section-count-badge">{events.length}</span>
          </div>
          <div className="activity-filters" aria-label="动态筛选">
            <button type="button" aria-pressed={activityFilter === 'all'} onClick={() => setActivityFilter('all')}>全部动态</button>
            <button type="button" aria-pressed={activityFilter === 'comment'} onClick={() => setActivityFilter('comment')}>仅评论</button>
            <button type="button" aria-pressed={activityFilter === 'status'} onClick={() => setActivityFilter('status')}>{ACTIVITY_LABELS.status}</button>
          </div>
        </div>
        {events.length > 0 ? (
          <ol className="activity-list" aria-label={activityFilter === 'comment' ? '任务评论' : activityFilter === 'status' ? '状态变更记录' : '任务动态'}>
            {events.map((event) => (
              <li key={event.id} className={event.kind === 'comment' ? 'activity-comment' : ''}>
                <span className="activity-marker">{event.kind === 'comment' ? <MessageSquare size={12} /> : <Circle size={8} />}</span>
                <div className="activity-content">
                  <div className="activity-meta">
                    <strong>{ACTIVITY_LABELS[event.kind]}{event.source?.kind === 'agent' ? ` · Agent ${event.source.label}` : ' · 人工/历史'}</strong>
                    <time dateTime={new Date(event.createdAt).toISOString()} title={new Date(event.createdAt).toLocaleString('zh-CN')}>
                      {relativeTime(event.createdAt)}
                    </time>
                  </div>
                  {event.kind === 'comment' || event.kind === 'review' || event.kind === 'acceptance' ? (
                    <div className="activity-markdown">
                      <MarkdownView content={event.text} />
                    </div>
                  ) : (
                    <p>{event.text}</p>
                  )}
                  <ExecutionReport event={event} task={task} />
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="detail-empty compact-empty">{activityFilter === 'comment' ? '还没有评论，在上方留下第一条补充说明。' : activityFilter === 'status' ? '暂无状态变更记录。' : '暂无历史记录，后续评论与操作将在这里显示。'}</p>
        )}
      </div>
    </section>
  )
}
