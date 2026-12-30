// Conservative display width for the single-line fields read back from the PTY.
// Never truncate a reply to fit. The actual displayed text must still match.
export function answerTextIssue(text: string, area?: { columns: number; rows: number }) {
  if (!text || text !== text.trim() || /[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
      /^(?:Type your answer(?: \(optional\))?|Other(?: \(write an answer\))?|Type something(?: else)?[.…]*|Add notes)$/i.test(text))
    return 'answerInvalid'
  if (text.length > 1000) return 'answerLength'
  if (area) {
    const { columns, rows } = area
    let used = 0, line = 1
    // A word that fits on a fresh line can leave unused cells on the last.
    // Longer words can also wrap inside the word.
    for (const token of text.match(/\s+|\S+/gu) ?? []) {
      const widths = Array.from(token, ch => ch.codePointAt(0)! > 0xff ? 2 : 1)
      if (used && !/^\s/u.test(token) && used + widths.reduce((a, b) => a + b, 0) > columns) {
        line++
        used = 0
      }
      for (const width of widths) {
        if (width > columns) return 'answerLength'
        if (used + width > columns) {
          line++
          used = 0
        }
        if (line > rows) return 'answerLength'
        used += width
      }
    }
  }
}

export const answerErrors = {
  answerInvalid: 'Not sent. Enter a single line of plain text different from the answer placeholder.',
  answerLength: 'Not sent. Shorten this answer or widen the terminal so the CLI can show the full text for verification.',
} as const
