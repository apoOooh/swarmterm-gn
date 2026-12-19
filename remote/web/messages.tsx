import type { Page } from '../../src/remote/protocol'

export function Messages({ messages, agent }: { messages: Page['messages']; agent: string }) {
  return [...new Map(messages.map((m) => [m.key, m])).values()].map((m) =>
    m.role === 'tool' ? (
      <details key={m.key}>
        <summary>Tool activity</summary>
        <pre>{m.text}</pre>
      </details>
    ) : (
      <div className={m.role} key={m.key}>
        <small>{m.role === 'user' ? 'You' : agent}</small>
        <div>{m.text}</div>
      </div>
    ),
  )
}
