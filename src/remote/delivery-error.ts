// Only these fixed messages may cross the channel. IPC errors can include
// command arguments, paths or terminal content and are never forwarded.
const notices = {
  busy: 'Not sent. Another delivery is in progress in this pane.',
  inactive: 'Not sent. The PC could not verify a running agent in this pane.',
  draft: 'Not sent. Finish or clear the draft in the desktop pane first.',
  composing: 'Not sent. Finish composing text on the PC first.',
  input: 'Not sent. The desktop input changed. Review it before sending again.',
  stale: 'Not sent. The task or selection changed. Review the conversation before sending again.',
  invalid: 'Not sent. Enter a message of up to 16,000 characters without a leading slash.',
  slash: 'Not sent. Check the command and wait for an empty, idle CLI prompt on your PC.',
  menu: 'No key sent. The menu closed or changed. Check the live screen.',
  view: 'No key sent. The selection changed. Review it and tap again.',
  key: 'Key delivery uncertain. Check the live screen before tapping again.',
  pasteMode: 'Not sent. The agent has not enabled safe paste. Wait for its prompt and try again.',
  moved: 'No text sent. The selection may have moved. Check the current question before retrying.',
  pasted: 'Enter was not sent. Your text may be in the desktop input. Check it before retrying.',
  submitted: 'Delivery uncertain. Check the conversation before retrying.',
}

class DeliveryError extends Error {
  constructor(readonly reason: keyof typeof notices) {
    super(notices[reason])
  }
}

export function stopDelivery(reason: keyof typeof notices): never {
  throw new DeliveryError(reason)
}

export function deliveryError(error: unknown) {
  return error instanceof DeliveryError ? notices[error.reason] :
    'The pane changed or is unavailable. Reopen it and check the conversation before retrying.'
}
