import type { Client } from './client'
import type { TaskControlRequest, TaskControlResponse, TaskItem } from '../../src/remote/task-control-protocol'

export async function control(client: Client, taskControl: TaskControlRequest): Promise<TaskControlResponse> {
  const reply = await client.request({ op: 'tasks.control', taskControl })
  return reply.taskControl ?? { message: reply.error || 'Task information unavailable.' }
}

export function validTitle(text: string) {
  return !!text && !/[\p{Cc}\p{Cf}]/u.test(text) && new TextEncoder().encode(text).length <= 320 &&
    (Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(text)) : Array.from(text)).length <= 80
}

export function title(row: TaskItem) {
  const text = row.title?.trim()
  if (text && validTitle(text)) return text
  return row.kind === 'build' ? 'Build' : 'Test'
}

export function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[unit]
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
    : minutes ? minutes + 'm ' + seconds % 60 + 's' : seconds + 's'
}

export function usage(row: TaskItem) {
  return [
    row.cores != null ? row.cores + ' cores' : row.cpus + ' logical CPUs',
    row.privateBytes != null && (row.privateAgeMs ?? Infinity) < 10000 && bytes(row.privateBytes),
    row.mode, row.target != null && row.target !== row.cores && 'Target ' + row.target,
  ].filter(Boolean).join(' · ')
}
