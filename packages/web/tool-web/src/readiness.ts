/** Web tools that each Agent sees only while its model route can use them. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-credentials'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Only human input can request Web access. A quoted attachment or a tool result cannot opt in. */
function requestsWeb(text: string, previous: boolean): boolean {
  if (/不要联网|不联网|无需联网|仅用知识库|离线|do not (?:browse|search)|no web/i.test(text)) return false
  if (/https?:\/\/|联网|上网|搜索引擎|网上[查搜]|查一下最新|全网|搜一下|查官网|检索网页/i.test(text)) return true
  if (/最新(?:消息|政策|新闻|进展|版本|行情)|实时(?:行情|天气|价格)|今天.*天气/u.test(text)) return true
  if (/\b(?:browse the web|look up online|search (?:online|the web)|web search)\b/i.test(text)) return true
  if (/\b(?:latest (?:news|version|release)|current weather)\b/i.test(text)) return true
  return previous && /^(?:再查|继续查|换个来源|核实来源|打开链接|search again|check the source)/i.test(text.trim())
}

/**
 * Register a Web tool that each Agent sees only while the route of its next
 * step is ready. The check asks about the provider `agent.model.current()`
 * names and runs when the Agent is created, which awaits it; when its Session
 * records a model selection, a request on another route, or a preset change;
 * when a credential or the set of Web providers changes; and for Agents that
 * exist when the plugin loads. A step that starts while a check runs uses the
 * previous answer, and a newer check for the same Agent discards an older
 * one's answer. A rejected check hides the tool from that Agent and logs one
 * warning per provider until a check for that provider succeeds.
 * @param ctx - plugin context owning the registration and its listeners.
 * @param tool - Web tool definition.
 * @param ready - whether the provider's Web backend can authenticate for the route; `provider` is undefined when the Agent has no route.
 * @returns the registry holding the tool; `get(tool.name, agent)` reports whether that Agent currently has it.
 */
export function addWhenRouteReady(
  ctx: Context, tool: ToolDefinition, ready: (provider: string | undefined) => Promise<boolean>,
): AgentToolRegistry {
  const registry = new AgentToolRegistry()
  const readyAgents = new WeakSet<Agent>()
  const webRequests = new WeakSet<Agent>()
  const refresh = (agent: Agent): void => {
    const onDemand = ctx.get('agentPresets')?.desktopMode(agent) === 'chat'
    const allow = readyAgents.has(agent) && (!onDemand || webRequests.has(agent))
    registry.set(agent, allow ? [tool.name] : [])
  }
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (message.source.kind !== 'user' || ctx.get('agentPresets')?.desktopMode(agent) !== 'chat') return
    const query = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ')
    if (requestsWeb(query, webRequests.has(agent))) webRequests.add(agent)
    else webRequests.delete(agent)
    refresh(agent)
  })
  ctx.effect(() => registry.register(tool), `tool-web.${tool.name}`)
  ctx.tools.include(registry)
  let closed = false
  ctx.effect(() => () => { closed = true }, `tool-web.${tool.name}.checks`)
  // The latest check for each Agent, keyed by identity so a newer check supersedes it.
  const checks = new WeakMap<Agent, { provider: string | undefined }>()
  // Providers whose failed check was already reported; a successful check re-arms the warning.
  const failing = new Set<string | undefined>()
  // An answer that settles after unload is dropped silently.
  const report = (level: 'warn' | 'error', message: string, error: unknown): void => {
    if (!closed) ctx.logger[level](`${message}: %o`, error)
  }
  const check = async (agent: Agent): Promise<void> => {
    const latest = { provider: agent.model.current()?.provider }
    checks.set(agent, latest)
    let available = false
    try {
      available = await ready(latest.provider)
      failing.delete(latest.provider)
    } catch (error: unknown) {
      if (!failing.has(latest.provider)) {
        failing.add(latest.provider)
        report('warn', `tool-web: cannot check whether ${tool.name} is available on provider ${JSON.stringify(latest.provider)} (Session ${agent.id}); Agents on that provider do not see it until a later check succeeds. Check that provider's Web credentials and settings`, error)
      }
    }
    if (!closed && checks.get(agent) === latest) {
      if (available) readyAgents.add(agent)
      else readyAgents.delete(agent)
      refresh(agent)
    }
  }
  const checkInBackground = (agent: Agent): void => {
    check(agent).catch((error: unknown) => { report('error', `tool-web: cannot update ${tool.name} for Session ${agent.id}`, error) })
  }
  const checkAll = (): void => {
    for (const agent of ctx.agents.list()) checkInBackground(agent)
  }
  ctx.on('agent/created', async ({ agent }) => { await check(agent) })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection' && event.type !== 'request/header' && event.type !== 'agent-preset/selected') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    // A recorded selection or request changes the route only when it names another provider.
    if (event.type !== 'agent-preset/selected' && checks.get(agent)?.provider === agent.model.current()?.provider) return
    checkInBackground(agent)
  })
  ctx.on('credentials/reference-updated', checkAll)
  ctx.on('credentials/record-updated', checkAll)
  ctx.on('web/providers-changed', checkAll)
  checkAll()
  return registry
}
