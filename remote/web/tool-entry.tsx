import { useContext, useId } from 'react'
import { ArrowDownLeft, ArrowUpRight, ChevronDown, TriangleAlert } from 'lucide-react'
import type { ToolBlock, ToolDetail } from '../../src/remote/protocol'
import type { Item } from './activity'
import { CodeBlock } from './answer'
import { ToolDetails } from './tool-details'
import './tool-entry.css'

/** A tool row the PC can explain. Rows from older PCs have no handle and stay plain. */
export function ToolEntry({ item }: { item: Item }) {
  const { open, toggle, retry } = useContext(ToolDetails)
  const id = useId()
  const { key, action, label, summary, detail } = item
  const entry = open.get(key)
  const Icon = action === 'error' ? TriangleAlert : action === 'result' ? ArrowDownLeft : ArrowUpRight
  return (
    <li className="tool-entry" data-tool={key} data-action={action}>
      <button type="button" aria-expanded={!!entry} aria-controls={entry && id} onClick={() => toggle(key, detail!)}>
        <Icon aria-hidden="true" size={15} />
        <span className="tool-line">
          <bdi className="tool-name">
            {action === 'error' ? 'Tool error' : action === 'result' ? 'Tool result' : label || 'Tool call'}
          </bdi>
          {summary && <>{' '}<bdi className="tool-summary">{summary}</bdi></>}
        </span>
        <ChevronDown aria-hidden="true" size={16} />
      </button>
      {entry && (
        <div id={id} className="tool-detail answer" role="group" aria-label={(label || 'Tool') + ' details'}>
          {entry.content ? <Detail content={entry.content} named={action === 'call'} />
            : entry.error ? (
              <p role="alert">
                {entry.error}{' '}
                <button type="button" onClick={(e) => {
                  // This button disappears. Keep the keyboard on its row.
                  e.currentTarget.closest('.tool-entry')?.querySelector('button')?.focus({ preventScroll: true })
                  retry(key)
                }}>Try again</button>
              </p>
            ) : <p role="status">Loading details…</p>}
        </div>
      )}
    </li>
  )
}

function Detail({ content: { name, input, state, result, truncated }, named }: {
  content: ToolDetail
  /** The row itself already shows the tool's name. */
  named: boolean
}) {
  return (
    <>
      {!named && name && <p className="tool-field"><span>Tool</span> <bdi>{name}</bdi></p>}
      {input ? <Blocks blocks={input} /> : <p>The call for this result was not found.</p>}
      {state === 'error' && (
        <p className="tool-failed"><TriangleAlert aria-hidden="true" size={14} />Failed</p>
      )}
      {state === 'pending' && <p>No result recorded yet.</p>}
      {state === 'missing' && <p>No matching result was found in the nearby conversation.</p>}
      <Blocks blocks={result} />
      {truncated && <p>This entry is too long to show in full. Open it on your PC to see the rest.</p>}
    </>
  )
}

function Blocks({ blocks }: { blocks: ToolBlock[] }) {
  return blocks.map((block, i) => <Block key={i} block={block} />)
}

// The PC decides what each part is. Unknown kinds from a newer PC are
// still text and use the plain block.
function Block({ block: { kind, label, text, omitted } }: { block: ToolBlock }) {
  if (kind === 'note') return <p>{text}</p>
  if (kind === 'field') {
    return <p className="tool-field">{label && <span>{label}</span>} <bdi>{text}</bdi></p>
  }
  const name = label || 'Output'
  return (
    <>
      <CodeBlock source={text} language={name}>
        {kind === 'diff' ? <Diff text={text} />
          : kind === 'command' || kind === 'code' || kind === 'json' ? undefined : text}
      </CodeBlock>
      {!!omitted && <p>Truncated: {omitted.toLocaleString()} characters not shown.</p>}
    </>
  )
}

// The signs stay in the text, so colour is never the only difference.
function Diff({ text }: { text: string }) {
  return text.replace(/\n$/, '').split('\n').map((line, i) => {
    const kind = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed'
      : /^(?:@@|\*\*\* )/.test(line) ? 'hunk' : undefined
    return <span key={i} className="diff-line" data-diff={kind}>{line + '\n'}</span>
  })
}
