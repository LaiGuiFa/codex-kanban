import test from 'node:test'
import assert from 'node:assert/strict'
import { readServiceJson } from '../src/api-response.ts'

test('静态前端回退的 HTML 200 提示正确启动本地服务', async () => {
  const response = new Response('<!doctype html><html></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  await assert.rejects(readServiceJson(response), /kanban 目录运行 npm run dev.*完整配对地址/)
})

test('非 JSON 错误页和损坏的 JSON 不暴露原生解析异常', async () => {
  await assert.rejects(readServiceJson(new Response('Bad gateway', { status: 502 })), /非 JSON.*502/)
  await assert.rejects(readServiceJson(new Response('{broken', { headers: { 'Content-Type': 'application/json' } })), /JSON 无效/)
})

test('正常响应与业务错误保留 JSON 内容', async () => {
  assert.deepEqual(await readServiceJson(Response.json({ csrf: 'test-token' })), { csrf: 'test-token' })
  assert.deepEqual(await readServiceJson(Response.json({ message: '请重新配对' }, { status: 401 })), { message: '请重新配对' })
})
