import { invoke } from '@tauri-apps/api/core'
import type { TaskSnapshot } from '@/lib/tasks'

export function tasksSnapshot(): Promise<TaskSnapshot> {
  return invoke('tasks_snapshot')
}

export function remoteTaskSample(): Promise<import('@/remote/tasks').Sample> {
  return invoke('remote_task_sample')
}
