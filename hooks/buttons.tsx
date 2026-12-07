import type { EngineInterface, Register } from 'claude-code'

const ROUTES = [
  { route: 'projects', label: 'Projects' },
  { route: 'usage', label: 'Usage' },
  { route: 'stats', label: 'Stats' },
] as const

// We only open what our own local server returned: loopback, no shell metacharacters.
const LOCAL_URL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[\w?=&#/.-]*$/

type Options = { readonly [field: string]: unknown }

async function open($: EngineInterface, route: string, options: Options) {
  const cli = `${$.plugin.root}/src/cli.mjs`
  const env = { ...(await $.process.hookEnv()) }
  // User settings reach the detached server through its environment.
  if (Number(options.ttlSeconds) > 0) env.PROJECTPULSE_TTL_SECONDS = String(Number(options.ttlSeconds))
  if (Number(options.idleMinutes) > 0) env.PROJECTPULSE_IDLE_MINUTES = String(Number(options.idleMinutes))
  // `--detach` starts the server detached and returns in < 1 s: $.process.run has no detached mode and would kill a live child on timeout.
  const ran = await $.process.run(['node', cli, 'serve', '--detach', '--no-open', '--route', route], { env, timeoutMs: 15_000 })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim().split('\n').pop() || `exit ${ran.exitCode}`)
  const { url } = JSON.parse(ran.stdout.trim().split('\n').pop() ?? '') as { url?: string }
  if (typeof url !== 'string' || !LOCAL_URL.test(url)) throw new Error('unexpected server response')

  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const mac = !windows && (await $.process.run(['uname'])).stdout.trim() === 'Darwin'
  await $.process.run(windows ? ['cmd', '/c', 'start', '', url] : [mac ? 'open' : 'xdg-open', url])
}

export const register: Register = (on, options) => {
  // Slash commands run inside the mod, so they cost no model tokens.
  on('session.start', async ($, e, next) => {
    for (const r of ROUTES) {
      await $.command.register({ name: `projectpulse-${r.route}`, description: `Open the ProjectPulse ${r.label} dashboard in your browser` })
    }
    return next(e)
  })

  for (const r of ROUTES) {
    on('command.run', { command: `projectpulse-${r.route}` }, async $ => {
      try {
        await open($, r.route, options)
        return { text: `ProjectPulse ${r.label} opened in your browser.` }
      } catch (error) {
        return { text: `ProjectPulse could not open: ${error instanceof Error ? error.message : String(error)}` }
      }
    })
  }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || options.showButtons === false) return next(e)
    // Other mods (Ponytail) share the slot: our row goes in together, theirs follows below.
    const below = await next(e).catch(() => undefined)
    const { Box, Text, Button } = $.ui.resolve(e)

    const go = (route: string) => async () => {
      try {
        await open($, route, options)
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
