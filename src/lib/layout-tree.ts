/**
 * Pure functions over the binary split-tree layout model.
 *
 * A workspace layout is a binary tree: every node is either a `leaf`
 * (one terminal) or a `split` (two children, divided horizontally or
 * vertically). All functions here are pure and return new trees — they
 * never mutate their input.
 */

import type { ShellId } from '@/lib/terminal-pref'

export type Direction = 'horizontal' | 'vertical'

export type ContinueHow = 'last' | 'pick'

export interface LeafNode {
  type: 'leaf'
  id: string
  terminalId: string
  /** One-shot desktop restart, even if the resume command stays identical. */
  desktopMoveFrom?: string
  /** Stable attachment owner across saved workspace restoration and PTY replacement. */
  uploadOwner?: string
  /** Plain-shell file runner; derived from a root-scoped explorer file. */
  startupCommand?: string
  /**
   * Agent this pane runs — a template id from the agent catalog. Absent means
   * the default 'terminal' agent (a plain shell). The pane's startup command is
   * derived from this at spawn time.
   */
  agentId?: string
  /** CLI configuration profile; absent uses its normal default configuration. */
  accountId?: string
  /** Account pool the pane rotates in (SWA-111/112); `accountId` is the
   *  member it runs on now. Absent = a fixed account. An unknown pool id is
   *  harmless: the pane simply stays on its account. */
  poolId?: string
  /** Per-pane working-directory override. Absent means use the workspace cwd. */
  cwd?: string
  /** Per-pane shell override. Absent means use the global default shell. */
  shellId?: ShellId
  /** Branch of the git worktree this pane was spawned into via worktree.spawn. */
  worktreeBranch?: string
  /** One-shot task brief appended (shell-quoted) to the agent command at spawn. */
  initialPrompt?: string
  /** Session id this pane resumes at spawn (claude/codex/opencode session
   *  recorded on disk by the CLI itself). Cleared on agent switch. */
  resumeSessionId?: string
  /** Observed CLI session metadata; changing this must never respawn the PTY. */
  sessionId?: string
  /** Last CLI report. Only for a read-only transcript on the exact surviving process. */
  reportedThread?: { spawn: string; id: string }
  /** A surviving process may have changed conversations while detached.
   * Never treat it as an empty pane until its own hook reports a session. */
  unverifiedSession?: true
  /** Launch mode id from the agent's template (templates.ts launchModes).
   *  Absent means the template's default mode. Cleared on agent switch. */
  launchMode?: string
  /** Continue a session at spawn: 'last' = the latest one (mode switch
   *  without a known session id), 'pick' = the CLI's own session picker.
   *  Cleared on agent/folder switch. */
  continueSession?: ContinueHow
  /** User-given pane name (BUZ-5): shown instead of the automatic title and
   *  addressable by voice. Never a pure number (that would shadow the pane
   *  number). Changing it must never respawn the PTY. */
  name?: string
  /** Identity icon (lib/pane-identity: curated lucide id or one emoji), shown
   *  before the name. Cosmetic only — never respawns. */
  icon?: string
  /** Identity color from PANE_COLORS, tints the icon. */
  color?: string
  /** Also tint the pane's top bar with `color` (lib/pane-identity). */
  headerTint?: boolean
}

export interface SplitNode {
  type: 'split'
  id: string
  direction: Direction
  sizes: [number, number]
  children: [LayoutNode, LayoutNode]
}

export type LayoutNode = LeafNode | SplitNode

/** Depth-first search for the leaf with `leafId`. Returns `null` if absent. */
export function findLeaf(tree: LayoutNode, leafId: string): LeafNode | null {
  if (tree.type === 'leaf') {
    return tree.id === leafId ? tree : null
  }
  return findLeaf(tree.children[0], leafId) ?? findLeaf(tree.children[1], leafId)
}

/**
 * Return a new tree with `patch` merged into the leaf `leafId`. Patching a field
 * to `undefined` clears that per-pane override. Returns the tree unchanged when
 * `leafId` is not found; never mutates its input.
 */
export function updateLeaf(
  tree: LayoutNode,
  leafId: string,
  patch: Partial<
    Pick<
      LeafNode,
      | 'startupCommand'
      | 'agentId'
      | 'accountId'
      | 'poolId'
      | 'cwd'
      | 'shellId'
      | 'worktreeBranch'
      | 'initialPrompt'
      | 'resumeSessionId'
      | 'sessionId'
      | 'reportedThread'
      | 'unverifiedSession'
      | 'launchMode'
      | 'continueSession'
      | 'name'
      | 'icon'
      | 'color'
      | 'headerTint'
      | 'desktopMoveFrom'
    >
  >
): LayoutNode {
  if (tree.type === 'leaf') {
    return tree.id === leafId ? { ...tree, ...patch } : tree
  }
  return {
    ...tree,
    children: [
      updateLeaf(tree.children[0], leafId, patch),
      updateLeaf(tree.children[1], leafId, patch)
    ]
  }
}

/** All leaves of the tree, in left-to-right depth-first order. */
export function collectLeaves(tree: LayoutNode): LeafNode[] {
  if (tree.type === 'leaf') return [tree]
  return [...collectLeaves(tree.children[0]), ...collectLeaves(tree.children[1])]
}

/**
 * Re-place `leaves` into the slots of `tree` in depth-first order — the split
 * skeleton (every split's id, direction, and `sizes`) is preserved exactly;
 * only which leaf sits in each slot changes. `leaves` must hold exactly one
 * entry per leaf slot, in the order the slots are visited. `cursor` threads the
 * read position through the recursion; callers pass `{ i: 0 }`.
 */
function placeLeaves(tree: LayoutNode, leaves: LeafNode[], cursor: { i: number }): LayoutNode {
  if (tree.type === 'leaf') return leaves[cursor.i++]
  return {
    ...tree,
    children: [
      placeLeaves(tree.children[0], leaves, cursor),
      placeLeaves(tree.children[1], leaves, cursor)
    ]
  }
}

/**
 * Move the leaf `fromId` to the slot currently held by `toId`, shifting the
 * panes in between to fill (array-move over the depth-first leaf order), then
 * re-place every leaf into the *unchanged* slot skeleton in the new order. This
 * is reorder-with-reflow, not a 1:1 swap: dragging A onto C in `[A,B,C,D]`
 * yields `[B,C,A,D]`, not `[C,B,A,D]`.
 *
 * Moving whole leaf nodes (with their `terminalId` and per-pane overrides) means
 * anything keyed by leaf id — focus, broadcast membership — follows the terminal
 * for free, and the live xterm (keyed by terminalId in the registry) is only
 * re-parented between slots, never killed. Returns the input unchanged (same
 * reference) when `fromId === toId` or either leaf is absent; never mutates it.
 */
export function reorderLeaves(tree: LayoutNode, fromId: string, toId: string): LayoutNode {
  if (fromId === toId) return tree
  const leaves = collectLeaves(tree)
  const from = leaves.findIndex((l) => l.id === fromId)
  const to = leaves.findIndex((l) => l.id === toId)
  if (from === -1 || to === -1) return tree
  const reordered = leaves.slice()
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved)
  return placeLeaves(tree, reordered, { i: 0 })
}

/**
 * Replace the leaf `leafId` with a new split node (`splitId`) holding the
 * original leaf and `newLeaf`, divided along `direction` at 50/50. `position`
 * says which side `newLeaf` takes: 'after' (right/below, the default) or
 * 'before' (left/above). Returns the tree unchanged if `leafId` is not found.
 */
export function splitLeaf(
  tree: LayoutNode,
  leafId: string,
  direction: Direction,
  newLeaf: LeafNode,
  splitId: string,
  position: 'before' | 'after' = 'after'
): LayoutNode {
  if (tree.type === 'leaf') {
    if (tree.id !== leafId) return tree
    return {
      type: 'split',
      id: splitId,
      direction,
      sizes: [50, 50],
      children: position === 'before' ? [newLeaf, tree] : [tree, newLeaf]
    }
  }
  return {
    ...tree,
    children: [
      splitLeaf(tree.children[0], leafId, direction, newLeaf, splitId, position),
      splitLeaf(tree.children[1], leafId, direction, newLeaf, splitId, position)
    ]
  }
}

/** Assumed width of a workspace relative to its height. */
const LANDSCAPE = 1.6

/**
 * Where a new pane gets the most usable space: the split whose halves have the
 * longest shorter side. That divides a large pane along its longer side and
 * leaves slivers alone. Between equals `preferredId` wins, then layout order.
 * Pass the visible layout, hidden panes take no space.
 */
export function roomiestSplit(tree: LayoutNode, preferredId: string): { leafId: string; direction: Direction } {
  let best = { leafId: preferredId, direction: 'horizontal' as Direction, side: 0 }
  const walk = (node: LayoutNode, width: number, height: number): void => {
    if (node.type === 'split') {
      const share = node.sizes[0] / (node.sizes[0] + node.sizes[1])
      const across = node.direction === 'horizontal'
      walk(node.children[0], across ? width * share : width, across ? height : height * share)
      walk(node.children[1], across ? width * (1 - share) : width, across ? height : height * (1 - share))
      return
    }
    const direction: Direction = width >= height ? 'horizontal' : 'vertical'
    const side = direction === 'horizontal' ? Math.min(width / 2, height) : Math.min(width, height / 2)
    // Shares are rounded, so equal panes can differ in the last digits.
    const ahead = side - best.side
    if (ahead > 1e-6 || (ahead > -1e-6 && node.id === preferredId)) best = { leafId: node.id, direction, side }
  }
  walk(tree, LANDSCAPE, 1)
  return { leafId: best.leafId, direction: best.direction }
}

/** Which edge of a target pane a dragged pane docks onto. */
export type DockSide = 'left' | 'right' | 'top' | 'bottom'

/**
 * Dock the leaf `fromId` onto `side` of the leaf `toId`: the dragged leaf is
 * removed first (its parent split collapses, so its old neighbour grows into
 * the gap), then the target's slot is split 50/50 between the two. Removing
 * before splitting matters — the target may be the dragged leaf's sibling, and
 * the split must land on the *collapsed* tree or the old parent lingers.
 *
 * The whole leaf node moves, so the live terminal (keyed by terminalId) is only
 * re-parented and per-leaf state (focus, broadcast) follows it. Returns the
 * input unchanged (same reference) when `fromId === toId` or either leaf is
 * absent; never mutates it.
 */
export function moveLeafBeside(
  tree: LayoutNode,
  fromId: string,
  toId: string,
  side: DockSide,
  splitId: string
): LayoutNode {
  if (fromId === toId) return tree
  const moving = findLeaf(tree, fromId)
  if (!moving || !findLeaf(tree, toId)) return tree
  // Non-null: the tree holds both leaves, so removing one leaves the other.
  const without = closeLeaf(tree, fromId)!
  const direction: Direction = side === 'left' || side === 'right' ? 'horizontal' : 'vertical'
  const position = side === 'left' || side === 'top' ? 'before' : 'after'
  return splitLeaf(without, toId, direction, moving, splitId, position)
}

/**
 * Remove the leaf `leafId`. The parent split collapses, promoting the
 * sibling subtree in its place. Returns `null` when the removed leaf is
 * the whole tree, and the tree unchanged when `leafId` is not found.
 */
export function closeLeaf(tree: LayoutNode, leafId: string): LayoutNode | null {
  if (tree.type === 'leaf') {
    return tree.id === leafId ? null : tree
  }
  const [left, right] = tree.children
  // A `null` from a child means that child *was* the target leaf, so this
  // split collapses to the surviving sibling. Splits never collapse to
  // `null` (they always keep at least one of two children).
  const newLeft = closeLeaf(left, leafId)
  if (newLeft === null) return right
  const newRight = closeLeaf(right, leafId)
  if (newRight === null) return left
  return { ...tree, children: [newLeft, newRight] }
}

/**
 * Update the `sizes` of the split node `splitId`. Returns the tree
 * unchanged if `splitId` is not found.
 */
export function resizeSplit(
  tree: LayoutNode,
  splitId: string,
  sizes: [number, number]
): LayoutNode {
  if (tree.type === 'leaf') return tree
  if (tree.id === splitId) {
    return { ...tree, sizes: [sizes[0], sizes[1]] }
  }
  return {
    ...tree,
    children: [
      resizeSplit(tree.children[0], splitId, sizes),
      resizeSplit(tree.children[1], splitId, sizes)
    ]
  }
}

/**
 * How many pane columns (`axis` horizontal) or rows (vertical) `node` spans
 * along `axis`, skipping `hidden` leaves; 0 when nothing in it is visible.
 *
 * Splits running along the axis add their sides up. A split across the axis
 * counts as ONE unit — its panes are stacked, so they share a single column —
 * unless one of its sides is hidden: the split then collapses at render time
 * (lib/pane-drawer.ts) and the surviving side stands in for it, so its own
 * units are what count.
 */
function axisUnits(node: LayoutNode, axis: Direction, hidden: ReadonlySet<string>): number {
  if (node.type === 'leaf') return hidden.has(node.id) ? 0 : 1
  const first = axisUnits(node.children[0], axis, hidden)
  const second = axisUnits(node.children[1], axis, hidden)
  if (first === 0 || second === 0) return first + second
  return node.direction === axis ? first + second : 1
}

/** Stored percentages closer than this are already "the same" (no no-op writes). */
const TIDY_EPSILON = 0.01

/**
 * Even out the layout by geometry: every pane in a row (or column) ends up the
 * same size, even when the split tree is lopsided — `[A | [B | C]]` becomes
 * 33.3 % / 66.7 % outside and 50 / 50 inside, so A, B and C get a third each,
 * not the 50 / 25 / 25 a blanket 50 % per split would give.
 *
 * Each split is sized by the units its sides span along its own axis
 * (see `axisUnits`). `hiddenLeafIds` (drawered or floating panes) take no space
 * on screen, so they do not count; a split with a hidden side is not rendered
 * as a split at all, so its sizes are left alone — restoring the pane then
 * lands back in the proportions it was parked with.
 *
 * Only `sizes` change: ids, directions, leaves and their order are untouched,
 * which keeps every terminal alive and the mounted split groups in place.
 * Returns the input (and every untouched subtree) by reference, so callers can
 * tell a no-op with `===`; never mutates its input.
 *
 * Separator gutters are not in the maths: nested panes can differ from their
 * outer neighbour by a few pixels per nesting level.
 */
export function tidyLayout(tree: LayoutNode, hiddenLeafIds: readonly string[] = []): LayoutNode {
  const hidden = new Set(hiddenLeafIds)
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === 'leaf') return node
    const left = walk(node.children[0])
    const right = walk(node.children[1])
    const a = axisUnits(node.children[0], node.direction, hidden)
    const b = axisUnits(node.children[1], node.direction, hidden)
    let sizes = node.sizes
    if (a > 0 && b > 0) {
      const share = (a / (a + b)) * 100
      if (Math.abs(share - sizes[0]) > TIDY_EPSILON || Math.abs(100 - share - sizes[1]) > TIDY_EPSILON) {
        sizes = [share, 100 - share]
      }
    }
    if (sizes === node.sizes && left === node.children[0] && right === node.children[1]) return node
    return { ...node, sizes, children: [left, right] }
  }
  return walk(tree)
}

/**
 * Even out one split, the one whose separator was double-clicked: its sides are
 * sized by the units they span along its axis (as in `tidyLayout`), so every
 * pane beside that separator ends up the same size. Nested splits keep their
 * own sizes. Returns the input by reference when nothing changes (unknown id,
 * a hidden side, or already even).
 */
export function equalizeSplit(
  tree: LayoutNode,
  splitId: string,
  hiddenLeafIds: readonly string[] = []
): LayoutNode {
  const hidden = new Set(hiddenLeafIds)
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === 'leaf') return node
    if (node.id === splitId) {
      const a = axisUnits(node.children[0], node.direction, hidden)
      const b = axisUnits(node.children[1], node.direction, hidden)
      if (a === 0 || b === 0) return node
      const share = (a / (a + b)) * 100
      if (Math.abs(share - node.sizes[0]) <= TIDY_EPSILON && Math.abs(100 - share - node.sizes[1]) <= TIDY_EPSILON) {
        return node
      }
      return { ...node, sizes: [share, 100 - share] }
    }
    const left = walk(node.children[0])
    const right = walk(node.children[1])
    if (left === node.children[0] && right === node.children[1]) return node
    return { ...node, children: [left, right] }
  }
  return walk(tree)
}

/** A terminal grid: `rows` stacked rows, each holding `cols` columns. */
export interface GridShape {
  rows: number
  cols: number
}

/** The supported explicit terminal counts for the workspace composer tile selector. */
export const TERMINAL_COUNTS = [1, 2, 4, 6, 8, 10, 12] as const

const GRID_BY_COUNT: Record<number, GridShape> = {
  1: { rows: 1, cols: 1 },
  2: { rows: 1, cols: 2 },
  4: { rows: 2, cols: 2 },
  6: { rows: 2, cols: 3 },
  8: { rows: 2, cols: 4 },
  10: { rows: 2, cols: 5 },
  12: { rows: 3, cols: 4 }
}

/** Grid shape for a supported terminal count. Throws on unsupported counts. */
export function gridFor(count: number): GridShape {
  const grid = GRID_BY_COUNT[count]
  if (!grid) throw new Error(`Unsupported terminal count: ${count}`)
  return grid
}

/**
 * Fold a non-empty list of nodes into a balanced binary tree along `direction`.
 * Each split's `sizes` is proportional to the leaf count of its two sides, so
 * every leaf ends up roughly the same size. A one-item list returns that item.
 */
export function buildBalancedTree(
  items: LayoutNode[],
  direction: Direction,
  makeSplitId: () => string
): LayoutNode {
  if (items.length === 1) return items[0]
  const mid = Math.ceil(items.length / 2)
  const left = buildBalancedTree(items.slice(0, mid), direction, makeSplitId)
  const right = buildBalancedTree(items.slice(mid), direction, makeSplitId)
  const leftLeaves = collectLeaves(left).length
  const total = leftLeaves + collectLeaves(right).length
  const leftSize = (leftLeaves / total) * 100
  return {
    type: 'split',
    id: makeSplitId(),
    direction,
    sizes: [leftSize, 100 - leftSize],
    children: [left, right]
  }
}

/**
 * Build a layout tree of `count` terminals arranged as the grid `gridFor`
 * picks: each row is `cols` leaves joined horizontally, and the rows are
 * joined vertically. `makeLeaf` is called once per terminal.
 */
export function buildGridLayout(
  count: number,
  makeLeaf: () => LeafNode,
  makeSplitId: () => string
): LayoutNode {
  const { rows, cols } = gridFor(count)
  const rowNodes: LayoutNode[] = []
  for (let r = 0; r < rows; r++) {
    const leaves: LayoutNode[] = []
    for (let c = 0; c < cols; c++) leaves.push(makeLeaf())
    rowNodes.push(buildBalancedTree(leaves, 'horizontal', makeSplitId))
  }
  return buildBalancedTree(rowNodes, 'vertical', makeSplitId)
}

/**
 * Layout tree for `count` panes, derived from the squad size. Supported grid
 * counts ({1,2,4,6,8,10,12}) get the uniform `buildGridLayout` grid; any other
 * count is laid out as a roughly-square ragged grid (rows of ~⌈√count⌉, last
 * row short), so 3/5/7/9/11 panes still read as a balanced 2-D arrangement
 * rather than a thin single row. `makeLeaf` is called exactly `count` times,
 * row-major, so the caller's agent order maps onto leaves in order.
 */
export function paneLayoutFor(
  count: number,
  makeLeaf: () => LeafNode,
  makeSplitId: () => string
): LayoutNode {
  if (count < 1) throw new Error(`paneLayoutFor: count must be >= 1, got ${count}`)
  if (GRID_BY_COUNT[count]) return buildGridLayout(count, makeLeaf, makeSplitId)

  const cols = Math.ceil(Math.sqrt(count))
  const rowNodes: LayoutNode[] = []
  let made = 0
  while (made < count) {
    const inThisRow = Math.min(cols, count - made)
    const leaves: LayoutNode[] = []
    for (let c = 0; c < inThisRow; c++) {
      leaves.push(makeLeaf())
      made++
    }
    rowNodes.push(buildBalancedTree(leaves, 'horizontal', makeSplitId))
  }
  return buildBalancedTree(rowNodes, 'vertical', makeSplitId)
}

/**
 * Human caption for a derived layout: `"1 pane"`, `"4 panes · 2×2"` for grid
 * counts, or `"3 panes"` for ragged-grid counts (no clean R×C to name).
 */
export function layoutSummary(count: number): string {
  const noun = count === 1 ? 'pane' : 'panes'
  const grid = count === 1 ? undefined : GRID_BY_COUNT[count]
  return grid ? `${count} ${noun} · ${grid.rows}×${grid.cols}` : `${count} ${noun}`
}
