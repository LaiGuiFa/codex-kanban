import type { IncomingMessage, ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { AGENT_SCHEMAS, executeAgentTool, type AgentIdentity, type AgentToolName } from './agents.ts'
import { BoardError, type BoardStore } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { TaskEvidenceStore } from './task-evidence.ts'

export async function handleMcp(request: IncomingMessage, response: ServerResponse, body: unknown, store: BoardStore, actor: AgentIdentity, attachments?: AttachmentStore, evidence?: TaskEvidenceStore) {
  const server = new McpServer({ name: 'kanban-local', version: '0.2.0' })
  for (const name of Object.keys(AGENT_SCHEMAS) as AgentToolName[]) {
    server.registerTool(name, {
      description: `${name}。受项目授权和任务版本限制；不能修改已有需求、验收条件、执行权限，不能审查通过或验收完成。执行反馈为 agent 自述，不代表人工验收。`,
      inputSchema: AGENT_SCHEMAS[name],
      annotations: { readOnlyHint: ['taskboard_list', 'taskboard_get', 'taskboard_comments', 'taskboard_attachments', 'taskboard_attachment_get'].includes(name), destructiveHint: false, openWorldHint: false },
    }, async (args: unknown) => {
      try {
        const result = await executeAgentTool(store, actor, name, args, attachments, evidence)
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: error instanceof BoardError ? error.code : 'invalid_input', message: error instanceof BoardError ? error.message : '工具输入或台账操作失败；请重新查询后核对。' }) }] }
      }
    })
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  response.once('close', () => { void transport.close(); void server.close() })
  await server.connect(transport)
  await transport.handleRequest(request, response, body)
}
