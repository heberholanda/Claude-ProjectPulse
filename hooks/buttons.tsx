import type { EngineInterface, Register } from 'claude-code'

const ROUTES = [
  { route: 'projects', label: 'Projects' },
  { route: 'usage', label: 'Usage' },
  { route: 'stats', label: 'Stats' },
] as const

// We only open what our own local server returned: loopback, no shell metacharacters.
const LOCAL_URL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[\w?=&#/.-]*$/

async function open($: EngineInterface, route: string) {
  const cli = `${$.plugin.root}/src/cli.mjs`
  // `--detach` starts the server detached and returns in < 1 s: $.process.run has no detached mode and would kill a live child on timeout.
  const ran = await $.process.run(['node', cli, 'serve', '--detach', '--no-open', '--route', route], {
    env: await $.process.hookEnv(),
    timeoutMs: 15_000,
  })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim().split('\n').pop() || `exit ${ran.exitCode}`)
  const { url } = JSON.parse(ran.stdout.trim().split('\n').pop() ?? '') as { url?: string }
  if (typeof url !== 'string' || !LOCAL_URL.test(url)) throw new Error('unexpected server response')

  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const mac = !windows && (await $.process.run(['uname'])).stdout.trim() === 'Darwin'
  await $.process.run(windows ? ['cmd', '/c', 'start', '', url] : [mac ? 'open' : 'xdg-open', url])
}

export const register: Register = on => {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // Other mods (Ponytail) share the slot: our row goes in together, theirs follows below.
    const below = await next(e).catch(() => undefined)
    const { Box, Text, Button } = $.ui.resolve(e)

    const go = (route: string) => async () => {
      try {
        await open($, route)
      } catch (error) {
        $.ui.toast(`ProjectPulse: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const row = (
      <Box flexDirection="row" alignItems="center" gap={2} width={e.props.bodyColumns}>
        <Text dimColor>ProjectPulse</Text>
        <Box flexGrow={1} />
        {ROUTES.map(r => (
          <Button key={r.route} plain label={r.label} onPress={go(r.route)} />
        ))}
      </Box>
    )
    return below ? <Box flexDirection="column">{row}{below}</Box> : row
  }).catch(($, e, next) => next(e))
}
