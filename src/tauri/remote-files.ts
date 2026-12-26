import { invoke } from '@tauri-apps/api/core'
import type { FileMatch } from '@/remote/protocol'

export type FileTarget = { terminalId: string; spawnId: string; expectedCwd: string }
export type PhoneFile = { extension: string; chunks: string[] }

export function searchProject(target: FileTarget, query: string) {
  return invoke<FileMatch[]>('remote_file_search', { ...target, query })
}

export function saveAttachment(target: FileTarget, file: PhoneFile, paneId?: string) {
  return invoke<string>('remote_attachment', { ...target, file, paneId })
}

export const readAttachmentImage = (paneId: string, path: string) =>
  invoke<ArrayBuffer>('remote_attachment_image', { paneId, path })

export const reconcileAttachments = (panes: string[]) =>
  invoke<void>('remote_attachment_panes', { panes })
