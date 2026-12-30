import { DatabaseSync } from 'node:sqlite'
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { readingTools } from '../../server/agent/reading-tools.js'
import { buildGroupMapDetail } from '../../server/reading-agent/map.js'
import { sampleBundle } from '../../server/sample.js'

const bundle = sampleBundle()
const findSource = readingTools(bundle).tools.find(tool => tool.name === 'find_source')!
const database = new DatabaseSync(':memory:')
const { map } = buildGroupMapDetail(database, bundle)
database.close()
// Give the client a way to discover valid ids without giving away the source text.
const concepts = bundle.group.concepts.map(({ id, title, bookId, citations }) => ({
  id, title, bookId, references: citations.map(citationId => ({
    citationId, label: bundle.group.citations[citationId].label,
  })),
}))

const server = new McpServer({ name: 'zhimo-p80', version: '0.1.0' })
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

server.registerTool('get_group_map', {
  description: '查看公版试读书组的书目、章节和概念。每个概念的 references 提供回查原文用的 citationId。',
  inputSchema: z.strictObject({}),
  annotations,
}, () => ({ content: [{ type: 'text', text: JSON.stringify({ ...map, concepts }) }] }))

server.registerTool('find_source', {
  description: '从公版试读书组回查已核验的引文。参数 citationId 来自该书组。',
  inputSchema: z.strictObject({ citationId: z.string().min(1).max(160) }),
  annotations,
}, async ({ citationId }) => {
  if (!Object.hasOwn(bundle.group.citations, citationId)) {
    return { isError: true, content: [{ type: 'text', text: '引文不在试读书组内。' }] }
  }
  const result = await findSource.execute('p80', { query: citationId }, undefined, undefined, {} as never)
  const text = result.content.find(item => item.type === 'text')?.text
  if (!text) throw new Error('引文回查没有返回文本。')
  return { content: [{ type: 'text', text }] }
})

await server.connect(new StdioServerTransport())
