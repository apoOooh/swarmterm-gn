import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import type { TaskSnapshot } from '@/lib/tasks'

export function tasksSnapshot(): Promise<TaskSnapshot> {
  return invoke('tasks_snapshot')
}

export function remoteTaskSample(): Promise<import('@/remote/tasks').Sample> {
  return invoke('remote_task_sample')
}

type Request =
  | { op: 'control'; id: string; action: 'cancel' | 'abort' }
  | { op: 'history' | 'settings' | 'disable' }
  | { op: 'configure'; policy: import('@/lib/tasks').TaskPolicy }
  | { op: 'enroll'; directory: string; script: string; confirmed: true }

export function manageTasks<T = void>(request: Request): Promise<T> {
  return invoke('tasks_manage', { request })
}

export function taskRequests(): Promise<import('@/lib/task-requests').TaskRequest[]> {
  return invoke('task_requests')
}

export function decideTask(taskId: string, approve: boolean, leadConfirmed: boolean): Promise<void> {
  return invoke('task_decide', { taskId, approve, leadConfirmed })
}

export function onTaskInbox(refresh: () => void): Promise<() => void> {
  return listen('task-inbox-changed', refresh)
}
