import type { Message } from '../../src/remote/protocol'
import { MediaLink, MediaPreview } from './media'
import { createContext, useContext, memo, useEffect, useState, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import './answer.css'

// Cap parser nesting, delimiter work and rectangular GFM table expansion.
// Preserve the entire original answer when it exceeds the rendering budget.
function withinBudget(text: string) {
  if (text.length > 24000 || (text.match(/[>*_[~`|]/g)?.length ?? 0) > 1600) return false
  const lines = text.split(/\r\n?|\n/)
  if (lines.length > 500) return false
  return lines.every((line) =>
    (line.match(/>/g)?.length ?? 0) <= 32 &&
    (line.match(/\|/g)?.length ?? 0) * lines.length <= 5000 &&
    !/^(?:[ \t]|[-+*>]|\d{1,9}[.)]){96}/.test(line))
}

// The renderer receives a handle or basename for local references. Never put
// a local address into an HTML attribute or a request.
function markdownUrl(value: string, paths: undefined | Map<string, string>) {
  if (!/^https?:/i.test(value)) {
    try {
      const path = decodeURIComponent(value).replaceAll('\\', '/')
      if (paths && /^[a-z]:\//i.test(path)) {
        const id = paths.get(path.toLowerCase())
        return id ? 'registered:' + id : ''
      }
      if (/^[a-z]:\//i.test(path) || !/^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(path)) {
        const name = path.split('/').pop()
        if (name && !/[?#]/.test(path)) return 'gallery:' + name
      }
    } catch { /* malformed escapes stay inert */ }
    return ''
  }
  if (!/^https?:\/\/[^/\\\s]/i.test(value)) return ''
  try {
    return new URL(value).href
  } catch {
    return ''
  }
}

// A lexical accent pass for common scripting and programming languages.
// Each match consumes a complete token, including unterminated strings.
function highlight(source: string) {
  if (source.length > 12000) return source
  const tokens = /\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\b(?:as|async|await|break|case|class|const|def|else|export|false|fn|for|from|function|if|import|in|let|new|null|pub|return|struct|throw|true|type|var|while|\d+(?:\.\d+)?)\b/g
  const parts: ReactNode[] = []
  let offset = 0
  for (const match of source.matchAll(tokens)) {
    if (parts.length >= 1000) break
    const token = match[0]
    const kind = /^[/#]/.test(token) ? 'comment' : /^["']/.test(token) ? 'string'
      : /^\d/.test(token) ? 'number' : 'keyword'
    parts.push(source.slice(offset, match.index), <span className={kind} key={match.index}>{token}</span>)
    offset = match.index! + token.length
  }
  return [...parts, source.slice(offset)]
}

export function CodeBlock({ source, language, children }: {
  source: string
  language: string
  /** Replaces the lexical colours, e.g. for output or a diff. */
  children?: ReactNode
}) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 2400)
    return () => window.clearTimeout(timer)
  }, [feedback])
  async function copy() {
    try {
      await navigator.clipboard.writeText(source)
      setFeedback('Copied')
    } catch {
      setFeedback('Copy failed')
    }
  }
  return (
    <div className="snippet">
      <div className="snippet-bar">
        <span>{language || 'Code'}</span>
        <button type="button" onClick={copy} aria-live="polite">{feedback || 'Copy'}</button>
      </div>
      <pre tabIndex={0} aria-label={language || 'Code'}><code>{children ?? highlight(source)}</code></pre>
    </div>
  )
}

const InsideLink = createContext(false)
const components: Components = {
  p: ({ node, children }) => {
    // react-markdown has already applied markdownUrl. Only collect the same
    // local basenames as the inline labels, and skip images nested in links.
    const names = new Set<string>()
    function collect(parent: NonNullable<typeof node>) {
      for (const child of parent.children) {
        if (child.type !== 'element') continue
        if (child.tagName === 'a' || child.tagName === 'img') {
          const ref = child.properties[child.tagName === 'a' ? 'href' : 'src']
          if (typeof ref === 'string' && ref.startsWith('gallery:')) names.add(ref.slice(8))
        } else collect(child)
      }
    }
    if (node) collect(node)
    return <>
      <p>{children}</p>
      {[...names].map(name => <MediaPreview key={name} name={name} />)}
    </>
  },
  a: ({ href, children }) => (
    <InsideLink.Provider value={true}>
      {href?.startsWith('registered:') ? <MediaLink id={href.slice(11)}>{children}</MediaLink>
        : href?.startsWith('gallery:') ? <MediaLink name={href.slice(8)}>{children}</MediaLink>
        : href ? <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{children}</a>
        : children}
    </InsideLink.Provider>
  ),
  img: function ImageLabel({ src, alt }) {
    const label = <span className="image-label">{alt || 'Image'}</span>
    if (useContext(InsideLink) || typeof src !== 'string') return label
    if (src.startsWith('registered:')) return <MediaLink id={src.slice(11)}>{label}</MediaLink>
    return src.startsWith('gallery:')
      ? <MediaLink name={src.slice(8)}>{label}</MediaLink> : label
  },
  table: ({ children }) => (
    <div className="table-scroll" role="region" aria-label="Table" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  // Discard inline alignment styles generated by GFM under the remote CSP.
  th: ({ children }) => <th scope="col">{children}</th>,
  td: ({ children }) => <td>{children}</td>,
  pre: ({ node }) => {
    const code = node?.children[0]
    if (code?.type !== 'element') return null
    const text = code.children[0]
    const source = text?.type === 'text' ? text.value.replace(/\n$/, '') : ''
    const language = /^language-([\w.+#-]{1,32})$/.exec(String(code.properties.className))?.[1] ?? ''
    return <CodeBlock key={source} source={source} language={language} />
  },
}

export const Answer = memo(function Answer({ text, media }: Pick<Message, 'text' | 'media'>) {
  const paths = new Map<string, string>()
  const previews = media?.map(({ start, end, id }) => {
    let raw = text.slice(start, end)
    if (/\]\(\s*<?$/.test(text.slice(Math.max(0, start - 64), start))) {
      try { raw = decodeURIComponent(raw) } catch { /* malformed escapes */ }
    }
    paths.set(raw.replaceAll('\\', '/').toLowerCase(), id)
    return <MediaPreview key={id} id={id} />
  })
  if (!withinBudget(text)) return <div>{text}{previews}</div>
  return (
    <div className="answer">
      <Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={value => markdownUrl(value, media ? paths : undefined)}>
        {text}
      </Markdown>
      {previews}
    </div>
  )
})
