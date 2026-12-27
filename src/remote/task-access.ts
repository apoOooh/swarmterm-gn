export const grants = {
  titles: 'Show task titles',
  origins: 'Link tasks to chats and agents',
  logs: 'Stream captured output',
  commands: 'Reveal shared commands',
  schedule: 'Reorder, start and resize tasks',
  stop: 'Cancel, abort and restart eligible tasks',
}
export type TaskAccess = Record<keyof typeof grants, boolean>
// Only apply defaults to an approved pairing that has no saved choices.
export function pairedTaskAccess(saved?: unknown): TaskAccess | undefined {
  if (saved !== undefined) return validAccess(saved) ? saved : undefined
  return { titles: true, origins: true, logs: true, commands: true, schedule: true, stop: true }
}
export function validAccess(v: unknown): v is TaskAccess {
  return (
    !!v &&
    typeof v === 'object' &&
    Object.keys(grants).every((k) => typeof (v as Record<string, unknown>)[k] === 'boolean')
  )
}
export let access: Partial<TaskAccess> = {}
export function resetTaskAccess(next?: TaskAccess) {
  access = { ...next }
}
