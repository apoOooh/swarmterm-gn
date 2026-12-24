import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const first = 'Offline reviewer'
const second = 'Offline researcher'
const timestamp = '2026-01-01T10:01:00.000Z'
const jsonl = rows => rows.map(row => JSON.stringify({ timestamp, ...row })).join('\n') + '\n'

// Use CLI-shaped session records under the harness's private profile.
// Neither child is a pane or a resumable main session.
export async function seedCodexAgents(dir, cwd, root) {
  let parent = root
  for (const [i, title] of [first, second].entries()) {
    const id = randomUUID()
    const agent_path = '/root/' + (i ? first + '/' : '') + title
    const thread_spawn = { parent_thread_id: parent, depth: i + 1, agent_path, agent_nickname: title, agent_role: 'tester' }
    const rows = [
      { type: 'session_meta', payload: { id, cwd, parent_thread_id: parent, agent_nickname: title,
        agent_path, source: { subagent: { thread_spawn } }, subagent_history_start_ordinal: 0 } },
      { type: 'response_item', payload: { type: 'agent_message', author: '/root', recipient: agent_path,
        content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
          { type: 'encrypted_content', encrypted_content: 'hidden-sentinel' }] } },
      { type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'medium' } },
      ...['user', 'assistant'].map(role => ({ type: 'response_item', payload: { role, type: 'message',
        content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: title + ' ' + role }] } })),
    ]
    await writeFile(join(dir, 'rollout-2026-01-01T10-01-00-' + id + '.jsonl'), jsonl(rows), { flag: 'wx' })
    parent = id
  }
}

export async function seedClaudeAgents(dir, cwd, sessionId) {
  const sub = join(dir, sessionId, 'subagents')
  await mkdir(sub, { recursive: true })
  // A branched session resumes a copied agent, which then starts a new child.
  const ancestor = randomUUID()
  await appendFile(join(dir, sessionId + '.jsonl'), jsonl([{ type: 'derived-from', v: 1, sessionId,
    sessions: [{ type: 'claude_code_session', via: 'branch', id: ancestor }] }]))
  let parentAgentId
  for (const description of [first, second]) {
    const agentId = 'a' + randomUUID().replaceAll('-', '').slice(0, 16)
    const file = join(sub, 'agent-' + agentId)
    await writeFile(file + '.meta.json', JSON.stringify({ agentType: 'tester', description,
      model: 'opus', effort: 'medium', finished: true, parentAgentId }), { flag: 'wx' })
    const rows = ['user', 'assistant'].map(role => ({
      type: role, agentId, sessionId: !parentAgentId && role === 'user' ? ancestor : sessionId, cwd, isSidechain: true, uuid: randomUUID(),
      message: { role, content: [{ type: 'text', text: description + ' ' + role }] },
    }))
    await writeFile(file + '.jsonl', jsonl(rows), { flag: 'wx' })
    parentAgentId = agentId
  }
}

export async function checkAgents(mobile, step, agent) {
  step('read nested ' + agent + ' conversations through the paired phone')
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const visit = async (count, name) => {
    if (agent === 'claude-code') count = 0
    await button(mobile, count ? 'Agents (' + count + ')' : 'Agents (0 active)').click()
    const dialog = mobile.getByRole('dialog', { name: 'Agents' })
    if (!count) await dialog.getByRole('switch', { name: 'Show completed' }).click()
    await button(dialog, name).click()
    await mobile.getByText(name + ' assistant', { exact: true }).waitFor()
    await mobile.getByText(name + ' user', { exact: true }).waitFor()
    if (agent === 'codex') {
      await mobile.getByText('Message body unavailable (encrypted by Codex).', { exact: true }).waitFor()
      assert.equal(await mobile.getByText('hidden-sentinel').count(), 0)
    }
    assert.equal(await mobile.getByLabel('Message ' + agent).isVisible(), false)
  }
  await visit(2, first)
  await visit(1, second)
  const trail = mobile.getByRole('navigation', { name: 'Agent breadcrumb' })
  await button(trail, first).click()
  await mobile.getByText(first + ' assistant', { exact: true }).waitFor()
  await button(trail, 'Main chat').click()
  await mobile.getByLabel('Message ' + agent).waitFor()
}
