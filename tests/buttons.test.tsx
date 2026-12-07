import { expect, test } from 'claude-code/testing'

const props = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }
const ui = { plugin: 'projectpulse', component: 'AbovePrompt', requestId: 'r1', viewport: { columns: 100, rows: 30 }, props, surface: 'terminal' } as const

test('the three buttons open the dashboard on the right route', async ($, on) => {
  const calls: string[][] = []
  on('process.run', ($, e) => {
    calls.push([...e.argv])
    const out = e.argv[0] === 'node' ? JSON.stringify({ url: 'http://127.0.0.1:5000/?t=abc#/usage' }) : ''
    return { value: { exitCode: 0, stdout: out, stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: {} }))
  on('env.get', (_$, e) => ({ value: e.name === 'OS' ? 'Windows_NT' : undefined }))
  const view = await $.ui.mount(ui)
  for (const label of ['Projects', 'Usage', 'Stats']) expect(await view.find({ type: 'Button', text: label })).toBeDefined()

  await view.press({ key: 'usage' })
  expect(calls[0]).toContain('--route')
  expect(calls[0]).toContain('usage')
  expect(calls[1]).toEqual(['cmd', '/c', 'start', '', 'http://127.0.0.1:5000/?t=abc#/usage'])
})

test('rejects a URL that is not the local loopback', async ($, on) => {
  const calls: string[][] = []
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', ($, e) => {
    calls.push([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify({ url: 'http://evil.example/' }), stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: {} }))
  const view = await $.ui.mount(ui)
  await view.press({ key: 'stats' })
  expect(calls.length).toBe(1) // only node; nothing was opened
})

test('slash command opens the dashboard without a model turn', async ($, on) => {
  const calls: string[][] = []
  on('process.run', ($, e) => {
    calls.push([...e.argv])
    const out = e.argv[0] === 'node' ? JSON.stringify({ url: 'http://127.0.0.1:5000/?t=abc#/stats' }) : ''
    return { value: { exitCode: 0, stdout: out, stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: {} }))
  on('env.get', (_$, e) => ({ value: e.name === 'OS' ? 'Windows_NT' : undefined }))
  const result = await $.command.run({ command: 'projectpulse-stats', args: '' })
  expect(JSON.stringify(result)).toContain('opened')
  expect(calls[0]).toContain('stats')
})

test('the buttons row can be turned off in settings', { options: { showButtons: false } }, async ($, on) => {
  const view = await $.ui.mount(ui)
  expect(await view.find({ type: 'Button', text: 'Usage' })).toBeUndefined()
})
