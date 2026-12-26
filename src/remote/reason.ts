// Only these fixed texts may cross the channel. IPC errors can name paths,
// so a caller picks a reason and never forwards the cause. Input delivery
// has its own list in delivery-error.ts.
const reasons = {
  attachmentMissing: 'Attachment unavailable. The PC copy expired or was removed.',
  attachmentModified: 'Attachment changed. The original preview is unavailable.',
  attachmentDecode: 'This image could not be decoded.',
  media: 'Preview unavailable. The file may have changed or closed on your PC.',
  uploadType: 'Not sent. Your PC does not accept this file type, name or size.',
  uploadChanged: 'Not sent. The pane changed during the upload. Check it and send again.',
  uploadLost: 'Not sent. The upload expired. Send the files again.',
  uploadLimit: 'Not sent. PC attachment storage is full. Closed panes release files after one hour.',
  uploadStorage: 'Not sent. Your PC could not store the file. Check its free space and application data folder.',
}

class RemoteReason extends Error {
  constructor(readonly code: keyof typeof reasons) {
    super(reasons[code])
  }
}

export function refuse(name: keyof typeof reasons): never {
  throw new RemoteReason(name)
}

/** The fixed text of a known reason, for the phone. */
export function reason(error: unknown) {
  return error instanceof RemoteReason ? error.message : undefined
}

/** Its name, for the diagnostics log. */
export function reasonCode(error: unknown) {
  return error instanceof RemoteReason ? error.code : undefined
}
