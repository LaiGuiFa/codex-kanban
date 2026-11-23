export async function readServiceJson(response: Response) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    if (contentType === 'text/html') {
      throw new Error('当前地址返回的是网页，未连接到本地接口。请在 kanban 目录运行 npm run dev，并打开终端显示的完整配对地址。')
    }
    throw new Error(`本地接口返回了非 JSON 响应（HTTP ${response.status}），请检查服务后重试。`)
  }
  try { return await response.json() }
  catch { throw new Error(`本地接口返回的 JSON 无效（HTTP ${response.status}），请检查服务后重试。`) }
}
