import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime, mountRuntime } from './runtime.mjs'
import { createProvisioner } from './provision.mjs'

export const name = 'dsbot-viking'
export const inject = ['tools', 'credentials', 'dsBotPlugins']

export function apply(ctx, config = {}) {
  if (config.enabled !== true) return
  const mode = config.ownerMode ?? 'host'
  if (!['host', 'pilot-sessions'].includes(mode)) throw new Error('Unknown DS Bot ownership mode')
  let hostRuntime
  const hostOwnerOf = sessionId => hostRuntime?.selfOf(sessionId)
  const hostInput = (session, text) => {
    if (!hostRuntime || hostRuntime.groupVaultUnavailable()) return ''
    return hostRuntime.redactGroupVault(session.id, hostRuntime.redactSecrets(text), { storage: true })
  }
  const isPrivateChat = session => {
    const botId = hostOwnerOf(session.id)
    return botId !== undefined && hostRuntime.chatOf(botId) === session.id
      && !hostRuntime.groupOwners.has(session.id) && !hostRuntime.taskOwners.has(session.id)
  }
  const root = ctx.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
  const runtime = createRuntime(config, {
    ownerOf: mode === 'host' ? hostOwnerOf : undefined,
    allowCapture: mode === 'host' ? isPrivateChat : undefined,
    projectText: mode === 'host' ? hostInput : undefined,
    resolveCredential: async ref => (await ctx.credentials.resolve(credentialRef(ref)))?.value,
    stateDir: root ? join(root, 'dsbot-viking-state-v1') : undefined,
    warn: message => ctx.logger?.warn?.(`[dsbot-viking] ${message}`),
  })
  mountRuntime(ctx, runtime, defineTool, createUserMessage)

  const warn = message => ctx.logger?.warn?.(`[dsbot-viking] ${message}`)
  let provisioner
  try {
    provisioner = createProvisioner(config, {
      resolveCredential: async ref => (await ctx.credentials.resolve(credentialRef(ref)))?.value,
      saveCredential: async (ref, value) => { await ctx.credentials.set(credentialRef(ref), value) },
      describeCredential: async ref => await ctx.credentials.describe(credentialRef(ref)),
    })
  } catch (error) {
    warn(`provisioning disabled: ${error.message}`)
  }
  if (mode === 'host' && runtime.size) {
    ctx.effect(() => ctx.dsBotPlugins.registerPlugin({
      id: 'dsbot-viking-memory', name: 'DS Bot project memory', packageName: '@local/dsbot-viking',
      category: 'data', execution: 'trusted-worker', supportsPerBot: false,
      mount(host) {
        const rt = host.rt
        if (!['selfOf', 'chatOf', 'redactSecrets', 'redactGroupVault', 'groupVaultUnavailable'].every(name => typeof rt?.[name] === 'function')
          || !rt.groupOwners || !rt.taskOwners) throw new Error('DS Bot owner and vault interfaces are unavailable')
        hostRuntime = rt
        return {
          async openVikingSettings({ botId, projectId, bind, signal }) {
            const target = provisioner?.targets.find(item => item.botId === botId)
            if (!target || hostRuntime !== rt || rt.botOf?.(botId) === undefined) return { status: 'unconfigured' }
            const view = { projectId: target.projectId, user: target.user }
            if (!bind) {
              const [entry] = await provisioner.status(signal, botId)
              return { ...view, status: entry.status }
            }
            if (projectId !== target.projectId) return { ...view, status: 'project-changed' }
            // Closing Settings must not interrupt storing a key after user creation.
            const result = await provisioner.run({ only: [botId], botExists: id => hostRuntime === rt && rt.botOf(id) !== undefined })
            return { ...view, status: result.ok ? 'bound' : result.report[0].status }
          },
          dispose() { if (hostRuntime === rt) hostRuntime = undefined },
        }
      },
    }), 'dsbotViking.registerNativePlugin')
  }
  if (provisioner) {
    const canProvision = session => Boolean(session) && mode === 'host' && hostRuntime !== undefined
      && typeof hostRuntime.isMain === 'function' && hostRuntime.isMain(hostOwnerOf(session.id)) === true
      && isPrivateChat(session)
    const botExists = botId => mode === 'host' ? hostRuntime?.botOf?.(botId) !== undefined : true
    ctx.tools.register(defineTool({
      name: 'dsbot_viking_provision',
      description: 'Create or verify one ordinary OpenViking user per bound project Bot and store each User Key in the host credential store. Main-Bot private chat only. Keys stay in the credential store. Use provisioned references exclusively during binding.',
      parameters: {
        action: { type: 'string', description: 'status (read-only, default) or bind' },
        bots: { type: 'array', items: { type: 'string' }, description: 'Optional bound Bot IDs to limit this run' },
        confirm: { type: 'string', description: 'Must be exactly "bind" to perform a bind run' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        if (!canProvision(session)) throw new Error('Provisioning is limited to the Main Bot private chat')
        const action = args.action ?? 'status'
        if (action === 'status') return JSON.stringify(await provisioner.status(exec.signal), null, 2)
        if (action !== 'bind') throw new Error('Unknown provisioning action')
        if (args.confirm !== 'bind') throw new Error('Provisioning needs confirm: "bind"')
        const only = Array.isArray(args.bots) ? args.bots.map(String) : []
        return JSON.stringify(await provisioner.run({ only, signal: exec.signal, botExists }), null, 2)
      },
    }), { when: ({ agent }) => canProvision(agent?.session) })
  }
}
