import { MAX_ALIAS_LENGTH } from './protocol'

// Only short user-assigned aliases are eligible. Never consult login status
// (email, plan, usage) or use a profile path or identifier as a fallback.
export function displayAlias(raw: string | undefined, ids: string[]): string | undefined {
  const name = raw?.normalize('NFKC').trim()
  if (!name || name.length > MAX_ALIAS_LENGTH || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()'-]*$/u.test(name)) return
  if (/\b(?:bearer|password|secret|token|key)\b|\b(?:sk-|ghp_|github_pat_)|[a-z0-9_.-]{24}|(?:\d\D*){7}/i.test(name)) return
  if (ids.some(id => name.toLowerCase().includes(id))) return
  return name
}
