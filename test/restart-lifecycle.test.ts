// Restart through Agents and the socket boundary, never a real herdr or CLI. The close refusal models herdr's
// close_pane guard: the parent's last pane must not implicitly close its linked-worktree group.
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentInfo, ProcessInfo } from '../server/live/herdr.ts'

const home = mkdtempSync(join(tmpdir(), 'shep-restart-'))
process.env.SHEPHERDR_HOME = home
process.env.HERDR_SOCKET_PATH = join(home, 'herdr.sock')
delete process.env.SHEPHERDR_BOX
const { Agents } = await import('../server/live/agents.ts')
const { writeJson } = await import('../server/store.ts')

const key = 'p:test:repo'
const name = 'shep-repo'
const cwd = join(home, 'repo')
mkdirSync(cwd)
const spec = { key, name, kind: 'pi', cwd, workspace: 'repo', tab: 'Coordinator' }
const old: AgentInfo = { name, agent: 'pi', agent_status: 'idle', pane_id: 'parent:old', workspace_id: 'parent', tab_id: 'old', cwd, interactive_ready: true }
const sibling: AgentInfo = { ...old, name: 'someone-else', pane_id: 'child:agent', workspace_id: 'child', tab_id: 'child' }
const sockets = new Set<Socket>()
let answer: (method: string, params: Record<string, any>) => unknown
const server = createServer((socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  let buffer = ''
  socket.on('data', (data) => {
    buffer += data
    const end = buffer.indexOf('\n')
    if (end < 0) return
    const { id, method, params } = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    try {
      const result = answer(method, params)
      // A subscription stays open until Agents.stop; no events are needed for these explicit refreshes.
      if (method === 'events.subscribe') socket.write(`${JSON.stringify({ id, result })}\n`)
      else socket.end(`${JSON.stringify({ id, result })}\n`)
    } catch (error) {
      const e = error as { code?: string; message: string }
      socket.end(`${JSON.stringify({ id, error: { code: e.code ?? 'test_error', message: e.message } })}\n`)
    }
  })
})
await new Promise<void>((resolve) => server.listen(process.env.HERDR_SOCKET_PATH, resolve))
afterAll(() => { for (const socket of sockets) socket.destroy(); server.close() })

function world(o: { refuseClose?: boolean } = {}) {
  const panes = new Set([old.pane_id, sibling.pane_id])
  const agents = new Map([[name, { ...old }], ['someone-else', { ...sibling }]])
  const closed: string[] = []
  const started: { pane: string; args: string[] }[] = []
  const messages: { pane: string; text: string }[] = []
  const refused: string[] = []
  let next = 0
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }) }
  answer = (method, p) => {
    switch (method) {
      case 'agent.list': return { agents: [...agents.values()] }
      case 'agent.get':
      case 'agent.wait': return { agent: agents.get(p.target) }
      case 'workspace.list': return { workspaces: [
        { workspace_id: 'parent', label: 'repo', worktree: { checkout_path: cwd, repo_root: cwd, is_linked_worktree: false } },
        { workspace_id: 'child', label: 'task', worktree: { checkout_path: join(home, 'worktree'), repo_root: cwd, is_linked_worktree: true } },
      ] }
      case 'tab.create': {
        if (p.workspace_id !== 'parent') fail('wrong_workspace', 'must preserve the agent workspace')
        const pane = `parent:new-${++next}`
        panes.add(pane)
        return { tab: { tab_id: `new-${next}` }, root_pane: { pane_id: pane } }
      }
      case 'pane.close': {
        if (o.refuseClose && p.pane_id === old.pane_id) fail('confirmation_required', 'closing this pane would close a worktree group')
        if (p.pane_id.startsWith('parent:') && [...panes].filter((id) => id.startsWith('parent:')).length === 1) {
          refused.push(p.pane_id)
          fail('confirmation_required', 'closing this pane would close a worktree group')
        }
        closed.push(p.pane_id)
        panes.delete(p.pane_id)
        for (const [name, agent] of agents) if (agent.pane_id === p.pane_id) agents.delete(name)
        return {}
      }
      case 'agent.start': {
        if (agents.has(p.name)) fail('duplicate_agent_name', 'old agent still owns the name')
        started.push({ pane: p.pane_id, args: p.args })
        const agent = { ...old, agent: p.kind, pane_id: p.pane_id, launch_pending: false }
        agents.set(p.name, agent)
        return { agent }
      }
      case 'pane.process_info': {
        if (!panes.has(p.pane_id)) fail('pane_not_found', 'gone')
        const agent = [...agents.values()].find((a) => a.pane_id === p.pane_id)
        // No real PID: route provisioning must not bind a test to a host process.
        const info: ProcessInfo = { shell_pid: 100, foreground_process_group_id: agent ? 200 : 100, foreground_processes: [{ argv: [agent ? 'pi' : '/bin/sh'] }] }
        return { process_info: info }
      }
      case 'agent.prompt': {
        const agent = agents.get(p.target)
        if (!agent) return fail('agent_not_found', 'gone')
        messages.push({ pane: agent.pane_id, text: p.text })
        return {}
      }
      case 'events.subscribe':
      case 'pane.read': return {}
      default: fail('unexpected_request', method)
    }
  }
  writeJson('agents.json', { [key]: { ...spec, sessionId: 'saved-session', logs: [join(home, 'saved-session.jsonl')], started: 1 } })
  writeJson('outbox.json', [])
  return { a: new Agents(), panes, agents, closed, started, messages, refused }
}

test('restart preserves a parent worktree group, its other agent, and the coordinator session', async () => {
  const w = world()
  try {
    await w.a.refresh()
    const restarted = await w.a.restart(spec)
    expect(restarted?.pane_id).not.toBe(old.pane_id)
    expect(w.refused).toEqual([])
    expect(w.closed).toEqual([old.pane_id])
    expect(w.panes.has(sibling.pane_id)).toBe(true)
    expect(w.agents.get('someone-else')).toEqual(sibling)
    expect(w.started).toEqual([{ pane: restarted!.pane_id, args: ['--session-id', 'saved-session'] }])
    expect(w.a.record(key)?.logs).toEqual([join(home, 'saved-session.jsonl')])
    expect(w.a.record(key)?.finished).toBe(false)
  } finally { w.a.stop() }
})

test('a refused close does not mark the surviving agent finished or strand its waiting message', async () => {
  const w = world({ refuseClose: true })
  try {
    await w.a.refresh()
    w.a.pauseDelivery(key, true)
    const queued = await w.a.send(key, 'Keep my queued words', { cid: 'close-refused' })
    await expect(w.a.restart(spec)).rejects.toThrow('closing this pane would close a worktree group')
    // No refresh-based repair is needed: a failed close never ended this run.
    expect(w.a.record(key)?.finished).not.toBe(true)
    expect(w.a.record(key)?.sessionId).toBe('saved-session')
    expect(w.started).toEqual([])
    expect(w.closed).toEqual([])
    expect(w.a.waiting(key)).toEqual([queued.item])
    const delivered = new Promise<void>((resolve) => w.a.on('sent', (item) => { if (item.cid === 'close-refused') resolve() }))
    w.a.pauseDelivery(key, false)
    await delivered
    expect(w.messages).toEqual([{ pane: old.pane_id, text: 'Keep my queued words' }])
    expect(w.a.holdOf(key)).toBeUndefined()
  } finally { w.a.stop() }
})
