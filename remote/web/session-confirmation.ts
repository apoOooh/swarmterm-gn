import type { Request, Workspace } from '../../src/remote/protocol'
import { workspaceGeneration } from '../../src/remote/close'
import { parseSlash } from '../../src/remote/slash'
import { useConfirmation } from './confirmation'
import { sendOffer } from './drafts'
import type { ReadScreen } from './live-screen'

type Command = Omit<Request, 'id'>

export function recentScope(w: Workspace) {
  return JSON.stringify([w.id, w.name, w.saved, w.panes.map((p) => [p.id, p.agent, p.generation])])
}

// Keep the label from the click. Titles can resolve asynchronously while
// the same pane, conversation and task are still running. Only a workspace
// operation needs every sibling's action token.
function matches(workspace: Workspace, command?: Command) {
  const paneId = command?.paneId
  const scope = command ? workspaceGeneration : recentScope
  const generation = paneId ? undefined : scope(workspace)
  const pane = workspace.panes.find((p) => p.id === paneId)
  return (rows: Workspace[]) => {
    const next = rows.find((w) => w.id === workspace.id)
    if (!next || next.saved !== workspace.saved || next.name !== workspace.name) return false
    if (next.generation !== workspace.generation) return false
    if (!paneId) return scope(next) === generation
    if (command?.op === 'pane.close' && (next.panes.length === 1) !== (workspace.panes.length === 1)) return false
    const p = next.panes.find((candidate) => candidate.id === paneId)
    if (command?.op === 'queue.steer' && (!p?.cliQueue?.steer || p.cliQueue.id !== command.queue ||
      p.cliQueue.count !== pane?.cliQueue?.count)) return false
    if (command?.op === 'pane.resume' || command?.op === 'pane.desktop')
      return !!p && p.generation === command.generation && p.resumeHere === command.action &&
        (command.op !== 'pane.desktop' || !!p.beforeSignIn) &&
        p.name === pane?.name && p.number === pane.number && p.status === 'idle'
    if (command?.op === 'slash.send' && p?.slash !== command.slash) return false
    if ((command?.op.startsWith('pool.') || command?.op === 'account.switch' || command?.op === 'account.cancel' || command?.op === 'account.force') &&
        (!p?.account || p.account.revision !== command.accountRevision || p.name !== pane?.name)) return false
    if (command?.anyway !== undefined) {
      const offer = sendOffer(p)
      // Action tokens, titles and status lines can churn between polls.
      // Both the operation and the screen the user reviewed must still fit.
      return !!pane && !!p && p.agent === pane.agent && p.generation === command.generation &&
        !!offer && offer.id === command.anyway && offer.pinned === pane.anyway?.pinned &&
        !!offer.own === (command.op === 'draft.send')
    }
    // The text or screen itself is pinned. The agent's status may flap.
    const leftover = command?.op === 'draft.send' || command?.op === 'draft.clear'
    if (leftover || (command?.op === 'menu.key' && command.key === 'escape' && p?.menu?.held))
      return !!pane && p?.agent === pane.agent && p.generation === pane.generation &&
        (leftover ? p.draft?.id === command.draft : p.menu?.id === command.menu)
    // Consent follows the exact menu and highlighted view. Background work
    // can change the pane action, input state or history during the same prompt.
    if (command?.op === 'menu.key')
      return !!p && !!pane?.menu && !!p.menu && p.agent === pane.agent &&
        p.generation === pane.generation && p.number === pane.number &&
        p.menu.id === command.menu && p.menu.view === command.view &&
        p.menu.held === pane.menu.held && p.menu.confirm === pane.menu.confirm &&
        p.menu.review === pane.menu.review && p.question === pane.question
    return !!p && !!pane && p.agent === pane.agent && p.generation === pane.generation &&
      p.action === pane.action && p.number === pane.number &&
      p.status === pane.status && p.history === pane.history && p.question === pane.question && p.input === pane.input
  }
}

export function useSessionConfirmation(rows: Workspace[], perform: (command: Command) => void, notify: (message: string) => void) {
  const confirmation = useConfirmation<Workspace[]>()

  function resume(trigger: HTMLButtonElement, workspace: Workspace, name: string, accept: () => void, command?: Command) {
    if (command?.op === 'pane.resume') {
      const pane = workspace.panes.find(p => p.id === command.paneId)
      if (!pane) return
      confirmation.ask({
        trigger, title: 'Replace this session?', action: 'Resume here',
        target: name + ' · ' + workspace.name,
        detail: 'Stop the idle agent in “' + pane.name + '” and restart it with this conversation. The pane keeps its account and launch mode.',
        stillValid: matches(workspace, command), accept,
      })
      return
    }
    confirmation.ask({
      trigger, title: 'Resume session?', action: 'Resume on PC', opensSession: true,
      target: name + ' · ' + workspace.name, detail: 'Open this session in a new background workspace on your PC.',
      stillValid: matches(workspace, command), accept,
    })
  }

  function act(command: Command, trigger: HTMLButtonElement, accountName?: string, submit?: () => void, screen?: ReadScreen) {
    const { op, workspaceId, paneId } = command
    if (op === 'workspace.rename') return perform(command)
    const workspace = rows.find((w) => w.id === workspaceId)
    if (!workspace) return
    const request = { trigger, stillValid: matches(workspace, command), accept: () => perform(command) }
    const count = workspace.panes.length
    const panes = count + (count === 1 ? ' pane' : ' panes')
    if (op === 'workspace.close') {
      const generation = workspaceGeneration(workspace)
      confirmation.ask({
        ...request, title: 'Close workspace?', target: workspace.name, action: 'Close workspace',
        detail: 'Close ' + panes + ' and stop all running processes. Unsaved work may be lost.',
        accept: () => perform({ ...command, generation }),
      })
      return
    }
    if (op === 'workspace.restore') {
      confirmation.ask({
        ...request, title: 'Restore workspace?', target: workspace.name, action: 'Restore workspace',
        opensSession: true, detail: 'Reopen ' + panes + ' on your PC, including saved sessions.',
        accept: () => perform({ ...command, generation: workspace.generation }),
      })
      return
    }

    const pane = workspace.panes.find((p) => p.id === paneId)
    if (!pane) return
    const duplicate = workspace.panes.some((p) => p !== pane && p.name === pane.name)
    const position = pane.number == null ? 'List item ' + (workspace.panes.indexOf(pane) + 1) : 'Pane ' + pane.number
    const name = duplicate ? pane.name + ' · ' + position : pane.name
    const target = name + ' · ' + workspace.name
    if (command.anyway !== undefined) {
      if (!screen) return
      const own = op === 'draft.send'
      confirmation.ask({
        ...request, target, screen, pinnedView: true, title: own ? 'Press Enter anyway?' : 'Send anyway?',
        invalidated: () => notify('The pane changed. Review the screen before trying again.'),
        action: own ? 'Press Enter' : 'Send anyway', accept: submit ?? request.accept,
        detail: 'Check the screen. If a menu is open, cancel and close it first. ' +
          (own ? 'Your text was already pasted, so this only presses Enter.'
            : 'This pastes your message and presses Enter. Text that is already in the field is sent with it.'),
      })
      return
    }
    switch (op) {
      case 'pane.desktop':
        if (pane.beforeSignIn && pane.resumeHere && command.action === pane.resumeHere) confirmation.ask({
          ...request, target, title: 'Move to desktop?', action: 'Move to desktop',
          detail: 'Restart the CLI in your signed-in Windows desktop and resume this conversation on the same account. Unsaved CLI state and undetected background work may be lost.',
        })
        return
      case 'slash.send': {
        const details = parseSlash(pane.agent, command.text)?.confirm
        if (submit && details) confirmation.ask({ ...request, target, command: command.text, ...details, accept: submit })
        break
      }
      case 'menu.key':
        if (!screen) return
        if (submit && pane.menu?.held && command.key === 'enter') confirmation.ask({
          ...request, target, screen, pinnedView: true, title: 'Send Enter?', action: 'Send Enter', accept: submit,
          detail: 'This selects the highlighted answer. It can trust a folder or grant permissions.',
        })
        else if (submit && pane.menu?.held === 'request') confirmation.ask({
          ...request, target, title: 'Decline this request?', action: 'Decline', accept: submit,
          detail: 'Send Esc to the agent. It does not get this approval and may stop its task.',
        })
        else if (submit && pane.menu?.held) confirmation.ask({
          ...request, target, title: 'Press Esc in this pane?', action: 'Press Esc', accept: submit,
          detail: 'Esc closes a menu. It can also decline a request or interrupt the agent. Check Live output first.',
        })
        else if (submit) confirmation.ask({
          ...request, target, screen, pinnedView: true, command: command.text, title: 'Confirm this choice?', action: 'Send to menu', accept: submit,
          detail: 'The highlighted entry answers a yes or no question or concerns permissions. ' +
            'It can let the agent do more without asking you.',
        })
        break
      case 'account.force':
        if (!accountName || !pane.account?.canSwitch || !pane.account.pending?.canForce ||
            pane.account.pending.target !== command.account) return
        confirmation.ask({
          ...request, target: accountName, secondary: target,
          title: 'Switch account now?', action: 'Switch now',
          detail: 'Restart this pane on the queued account. Background commands and helpers may stop and unsent PC input may be lost. Stay connected until it switches.',
          accept: () => perform({ ...command, confirmed: true }),
        })
        break
      case 'account.switch':
      case 'account.cancel': {
        if (!accountName || !pane.account?.canSwitch) return
        const cancel = op === 'account.cancel'
        confirmation.ask({
          ...request, target: accountName, secondary: target, opensSession: !cancel,
          dismiss: cancel ? 'Keep queued' : undefined, neutral: cancel,
          title: cancel ? 'Cancel queued switch?' : 'Switch account?',
          action: cancel ? 'Cancel switch' : 'Switch account',
          detail: cancel ? 'Keep the current account and cancel this queued change.'
            : 'Copy this conversation to the selected account and restart the pane when safe. Stay connected until it switches.' +
              (pane.account.pending ? ' This replaces the queued switch.' : '') +
              (pane.account.pooled ? ' The pane leaves its account pool immediately.' : ''),
        })
        break
      }
      case 'pool.join':
        if (accountName) confirmation.ask({
          ...request, target: accountName, secondary: target, title: 'Use this account pool?', action: 'Use pool',
          opensSession: true,
          detail: 'The pane moves to the pool’s next account when a usage limit is near and continues the conversation there. ' +
            'If its account is not in the pool, the PC switches it when safe, even if the phone disconnects.' +
            (pane.account?.pooled ? ' It leaves its current pool.' : ''),
        })
        break
      case 'pool.leave':
        confirmation.ask({
          ...request, target: accountName ?? target, secondary: accountName && target, title: 'Leave account pool?', action: 'Leave pool',
          detail: 'The pane stays on its current account and no longer rotates.',
        })
        break
      case 'pool.rotate':
        if (command.rotate !== 'switch') return perform(command)
        if (!accountName) return
        confirmation.ask({
          ...request, target: accountName, secondary: target, title: 'Switch when idle?', action: 'Switch when idle', opensSession: true,
          detail: 'Continue this conversation on the pool’s next account. The PC waits until the agent is idle.',
        })
        break
      case 'session.resume':
        resume(trigger, workspace, name, request.accept, command)
        break
      case 'pane.close':
        confirmation.ask({
          ...request, target, title: 'Close pane?', action: 'Close pane',
          accept: () => perform({ ...command, lastPane: count === 1 }),
          detail: count === 1
            ? 'Closing the last pane stops its processes and closes the workspace. Unsaved work may be lost.'
            : 'Stop the processes in this pane. Unsaved work may be lost.',
        })
        break
      case 'draft.send':
      case 'draft.clear': {
        // What the phone itself put there needs no second question.
        if (pane.draft?.own) {
          perform(command)
          return
        }
        if (!screen) return
        const sends = op === 'draft.send'
        confirmation.ask({
          ...request, target, screen, title: sends ? 'Send the text on the PC?' : 'Clear the text on the PC?',
          action: sends ? 'Send PC draft' : 'Clear PC draft', accept: () => perform({ ...command, confirmed: true }),
          detail: sends ? 'Check the PC message field. This sends the whole draft, including any text outside this view.'
            : (pane.draft?.list ? 'It is a list, or numbered text that was typed on the PC and not sent yet.'
              : 'It was typed on the PC and not sent yet.') + ' You can’t get it back.',
        })
        break
      }
      case 'queue.steer':
        if (!screen) return
        confirmation.ask({
          ...request, target, screen, title: 'Send queued messages now?', action: 'Send queued',
          detail: (pane.cliQueue?.count ? pane.cliQueue.count + ' queued in the CLI. ' : '') +
            'This can interrupt the current task and submit all queued messages, including ones typed on the PC.',
          accept: () => perform({ ...command, confirmed: true }),
        })
        break
      case 'agent.interrupt':
        confirmation.ask({
          ...request, target, title: 'Interrupt agent?', action: 'Interrupt',
          detail: 'Stop the current task. The pane stays open and your draft is kept.',
        })
        break
      case 'agent.answer':
        if (!pane.question || command.text !== pane.question) return
        confirmation.ask({
          ...request, target, question: pane.question, title: 'Submit highlighted answer?', action: 'Submit answer',
          detail: 'Submit the highlighted choice to the agent. You can’t take back this answer.',
        })
        break
    }
  }

  return { ...confirmation, act, resume }
}
