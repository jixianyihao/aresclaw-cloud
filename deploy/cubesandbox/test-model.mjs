// Runs only on the MicroVM loopback interface. DSH executes the tool itself.
import http from 'node:http'
import { randomUUID } from 'node:crypto'

const marker = process.env.MARKER
if (!/^ARES_[a-f0-9]{12}$/.test(marker)) throw Error('Unexpected test marker')
http
  .createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const { messages = [], tools = [] } = JSON.parse(Buffer.concat(parts).toString())
    const text = JSON.stringify(messages)
    const shell = tools.find((tool) => /^bash$/i.test(tool.name))
    const toolResult = text.includes('tool_result')
    const useShell = !!shell && text.includes(marker) && !toolResult
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (type, data = {}) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    send('message_start', {
      message: {
        id: 'msg_' + randomUUID(),
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'deepseek-v4-flash',
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 1 },
      },
    })
    if (useShell) {
      const properties = shell.input_schema?.properties || {}
      const input = {
        ['cmd' in properties ? 'cmd' : 'command']:
          "printf '%s\\n' " + marker + ' > report.txt && cat report.txt',
      }
      if ('description' in properties) input.description = 'Write and read a test marker'
      send('content_block_start', {
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_' + randomUUID(), name: shell.name, input: {} },
      })
      send('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
      })
    } else {
      let reply = 'E2E Workspace Ready'
      if (toolResult) {
        reply = 'DONE_WITH_REAL_SHELL'
        if (text.includes('Check again and confirm completion.')) reply = 'FOLLOWUP_PROVED'
        if (text.includes('Continue this session after restore.')) reply = 'RESTORED_FOLLOWUP_PROVED'
      }
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } })
    }
    send('content_block_stop', { index: 0 })
    send('message_delta', {
      delta: { stop_reason: useShell ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 12 },
    })
    send('message_stop')
    res.end()
  })
  .listen(18818, '127.0.0.1')
