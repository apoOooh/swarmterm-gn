import { answerErrors } from './answer-text'
import type { Delivery } from './protocol'

// Only these fixed messages may cross the channel. IPC errors can include
// command arguments, paths or terminal content and are never forwarded.
// Preserve prefixes for phones predating the typed delivery outcome.
const notices = {
  ...answerErrors,
  questionUnverified: 'Could not confirm the answer. Selections may have changed. Check Live output before continuing.',
  busy: 'Not sent. Another delivery is in progress in this pane.',
  gone: 'Not sent. The pane changed or was closed. Reopen it and try again.',
  inactive: 'Not sent. The PC could not verify a running agent in this pane. If it has exited, start a new session.',
  draft: 'Not sent. There is unsent text in the message field on the PC. Send or clear it first.',
  held: 'Not sent. A menu or dialog is open in this pane. Close it with Esc, then send again.',
  unread: 'Not sent. The PC cannot read the message field. Check Live output. You can use Send anyway for a message.',
  composing: 'Not sent. Finish composing text on the PC first.',
  input: 'Not sent. Somebody is typing on the PC. Try again in a moment.',
  stale: 'Not sent. The task or selection changed. Review the conversation before sending again.',
  late: 'Not sent. The PC took too long. Try again.',
  invalid: 'Not sent. Enter a message of up to 16,000 characters without a leading slash.',
  codexPrompt: 'Not sent. The PC could not verify the Codex prompt. Check Live output, then retry when the prompt is ready.',
  slash: 'Not sent. Use one line with a valid command, short enough to fit the pane.',
  files: 'Not sent. The attached files could not be used. Attach them again.',
  menu: 'No key sent. The menu closed or changed. Check the live screen.',
  view: 'No key sent. The selection changed. Review it and tap again.',
  request: 'No key sent. This screen does not accept that key.',
  consent: 'No key sent. This key needs a confirmation here. Reload this page and try again.',
  key: 'Key delivery uncertain. Check the live screen before tapping again.',
  left: 'Nothing changed. The text in the message field is different now. Review it and tap again.',
  uncleared: 'Could not clear the whole message field. Check Live output and try again.',
  pasteMode: 'Not sent. The agent has not enabled safe paste. Wait for its prompt and try again.',
  moved: 'No text sent. The selection may have moved. Check the current question before retrying.',
  pasted: 'Enter was not sent. Your text may be in the message field on the PC. Send or clear it below, or on the PC.',
  covered: 'Enter was not sent. A menu opened in this pane. Close it with Esc, then check the message field.',
  unproven: 'Enter was not sent. The PC cannot read the message field, and your text may be in it. Check Live output, then use Press Enter anyway.',
  unsubmitted: 'Enter was not accepted. Your text is still in the message field on the PC. Send or clear it below, or on the PC.',
  submitted: 'Delivery uncertain. Check the conversation before retrying.',
  unseen: 'Delivery uncertain. The PC cannot read the message field. Check the conversation before retrying.',
  hidden: 'Delivery uncertain. A menu opened in this pane right after Enter. Check the conversation before retrying.',
}

export type Reason = keyof typeof notices

export class DeliveryError extends Error {
  /** `check` is the check that failed first, for the diagnostics log only. */
  constructor(readonly reason: Reason, readonly check: Reason | undefined = undefined) {
    super(notices[reason])
  }
}

export function stopDelivery(reason: Reason, check?: Reason): never {
  throw new DeliveryError(reason, check)
}

export function deliveryError(error: unknown) {
  return notices[error instanceof DeliveryError ? error.reason : 'submitted']
}

/** Keep retry safety independent of user-facing copy. New reasons must
 * explicitly account for any side effects before the failure. */
export function deliveryOutcome(error: unknown): Delivery {
  if (!(error instanceof DeliveryError)) return 'unknown'
  const code = error.reason
  switch (code) {
    case 'pasted': case 'covered': case 'unproven': case 'unsubmitted':
      return 'left'
    case 'questionUnverified': case 'key': case 'uncleared': case 'submitted': case 'unseen': case 'hidden':
      return 'unknown'
    case 'busy': case 'gone': case 'inactive': case 'draft': case 'held': case 'unread':
    case 'composing': case 'input': case 'stale': case 'late': case 'invalid': case 'answerInvalid': case 'answerLength': case 'codexPrompt':
    case 'slash': case 'files': case 'menu': case 'view': case 'request': case 'consent':
    case 'left': case 'pasteMode': case 'moved':
      return 'unsent'
    default:
      return code satisfies never
  }
}
