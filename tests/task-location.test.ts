import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readTaskLocation, taskLocationUrl } from '../src/task-location.ts'

test('任务定位白名单解析，非法标识和页签回退，不继承凭证或任意参数', () => {
  assert.equal(readTaskLocation('?key=secret'), null)
  assert.deepEqual(readTaskLocation('?project=p-1&task=KB-002&tab=review&path=C:/private'), { projectId: 'p-1', taskId: 'KB-002', tab: 'review' })
  assert.deepEqual(readTaskLocation('?project=constructor&task=%00bad&tab=unknown'), { projectId: 'all', taskId: null, tab: 'overview' })
  const url = taskLocationUrl('http://user:password@localhost:5189/?key=secret&path=C:/private#body', { projectId: 'p-1', taskId: 'KB-002', tab: 'codex' })
  assert.equal(url, 'http://localhost:5189/?project=p-1&task=KB-002&tab=codex')
  assert.equal(taskLocationUrl(url, { projectId: 'all', taskId: null, tab: 'overview' }), 'http://localhost:5189/')
  for (const id of ['任务-001', 'legacy:001']) {
    const legacy = { projectId: '中文项目', taskId: id, tab: 'review' as const }
    assert.deepEqual(readTaskLocation(new URL(taskLocationUrl(url, legacy)).search), legacy)
  }
})
