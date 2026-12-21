import {
  DELIVERY_PROTOCOL_VERSION,
  DELIVERY_WINDOW,
  RETRANSMIT_TIMEOUT,
  RETRANSMIT_TIMEOUT_MAX,
} from './constants'

/**
 * A message paired with the sequence number it was assigned by its sender.
 * @public
 */
export interface Sequenced<T> {
  seq: number
  message: T
}

/**
 * Messages retained by a sender until the peer acknowledges them.
 * @public
 */
export interface Outbox<T> {
  /** Sequence number assigned to the next enqueued message */
  next: number
  /** Lowest sequence number that has never been transmitted */
  sent: number
  /** Unacknowledged messages, in sequence order */
  entries: Sequenced<T>[]
}

/**
 * Receive state for messages sequenced by a single peer instance.
 * @public
 */
export interface Inbox<T> {
  /** Identifies the peer instance the sequence numbers belong to */
  peer: string | undefined
  /** Next sequence number to deliver */
  next: number
  /** Messages received ahead of `next`, in sequence order */
  pending: Sequenced<T>[]
}

/**
 * Receive state and acknowledgements of one of the peers that receive what a
 * sender transmits, such as nodes that share a name in the same window.
 * @public
 */
export interface Peer<T> {
  inbox: Inbox<T>
  /** Cumulative acknowledgement of the sender's messages by this peer */
  acked: number
}

/**
 * The session a handshake proposes. Peers that predate reliable delivery don't
 * advertise a protocol, and are sent messages without acknowledgements. So are
 * the peers that advertise a version of it that is no longer spoken, which are
 * `outdated`: they only do without when no protocol is advertised to them.
 */
export type Session =
  | {reliable: false; outdated: boolean}
  | {reliable: true; protocol: number; peer: string; start: number}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * Reads the session proposed by a handshake, where `peer` identifies the
 * instance that sent it. Returns `undefined` for a handshake that advertises
 * reliable delivery without the means to start a session, which is neither
 * safe to accept nor to treat as coming from a peer that doesn't support it.
 */
export const readSession = (
  handshake: {protocol?: unknown; seq?: unknown},
  peer: unknown,
): Session | undefined => {
  const {protocol, seq} = handshake
  if (protocol === undefined) {
    return {reliable: false, outdated: false}
  }
  if (!isCount(protocol) || !protocol || !isCount(seq) || typeof peer !== 'string' || !peer) {
    return undefined
  }
  if (protocol < DELIVERY_PROTOCOL_VERSION) {
    return {reliable: false, outdated: true}
  }
  return {
    reliable: true,
    protocol: Math.min(protocol, DELIVERY_PROTOCOL_VERSION),
    peer,
    start: seq,
  }
}

export const createOutbox = <T>(): Outbox<T> => ({next: 0, sent: 0, entries: []})

export const createInbox = <T>(): Inbox<T> => ({peer: undefined, next: 0, pending: []})

/** Lowest unacknowledged sequence number, which is where a peer starts expecting messages */
export const unacknowledged = <T>(outbox: Outbox<T>): number =>
  outbox.entries[0]?.seq ?? outbox.next

export const append = <T>(outbox: Outbox<T>, message: T): Outbox<T> => ({
  ...outbox,
  next: outbox.next + 1,
  entries: [...outbox.entries, {seq: outbox.next, message}],
})

/** Messages that were transmitted but are not acknowledged yet */
export const inFlight = <T>(outbox: Outbox<T>): Sequenced<T>[] =>
  outbox.entries.filter(({seq}) => seq < outbox.sent)

/**
 * Takes the messages that have never been transmitted and fit in the window
 * of unacknowledged messages, and marks them as transmitted.
 */
export const transmit = <T>(
  outbox: Outbox<T>,
  window = DELIVERY_WINDOW,
): {outbox: Outbox<T>; transmitted: Sequenced<T>[]} => {
  const limit = unacknowledged(outbox) + window
  const transmitted = outbox.entries.filter(({seq}) => seq >= outbox.sent && seq < limit)
  if (!transmitted.length) {
    return {outbox, transmitted}
  }
  return {outbox: {...outbox, sent: transmitted[transmitted.length - 1]!.seq + 1}, transmitted}
}

/**
 * Removes the first message matching `predicate` that was never transmitted.
 * Later messages were never transmitted either, so they take over its
 * sequence number to keep the sequence contiguous. Transmitted messages can't
 * be withdrawn, since the peer may already have received them.
 */
export const withdraw = <T>(
  outbox: Outbox<T>,
  predicate: (message: T) => boolean,
): {outbox: Outbox<T>; withdrawn: T | undefined} => {
  const index = outbox.entries.findIndex(
    ({seq, message}) => seq >= outbox.sent && predicate(message),
  )
  if (index === -1) {
    return {outbox, withdrawn: undefined}
  }
  const entries = outbox.entries
    .filter((_, position) => position !== index)
    .map((entry, position) =>
      position < index ? entry : {seq: entry.seq - 1, message: entry.message},
    )
  return {
    outbox: {...outbox, next: outbox.next - 1, entries},
    withdrawn: outbox.entries[index]!.message,
  }
}

/**
 * Applies a cumulative acknowledgement, which confirms every message with a
 * lower sequence number. Acknowledgements for messages that were never
 * transmitted are invalid and ignored.
 */
export const acknowledge = <T>(
  outbox: Outbox<T>,
  ack: number,
): {outbox: Outbox<T>; progressed: boolean} => {
  if (!Number.isSafeInteger(ack) || ack <= unacknowledged(outbox) || ack > outbox.sent) {
    return {outbox, progressed: false}
  }
  return {
    outbox: {...outbox, entries: outbox.entries.filter(({seq}) => seq >= ack)},
    progressed: true,
  }
}

/**
 * Removes and returns every retained message, for delivery to a peer that
 * doesn't acknowledge messages.
 */
export const drain = <T>(
  outbox: Outbox<T>,
): {outbox: Outbox<T>; drained: Array<Sequenced<T> & {transmitted: boolean}>} => ({
  outbox: {...outbox, sent: outbox.next, entries: []},
  drained: outbox.entries.map((entry) => ({...entry, transmitted: entry.seq < outbox.sent})),
})

/**
 * Removes the messages that were transmitted, for peers that stop
 * acknowledging messages and would otherwise receive them a second time.
 */
export const conclude = <T>(outbox: Outbox<T>): Outbox<T> => ({
  ...outbox,
  entries: outbox.entries.filter(({seq}) => seq >= outbox.sent),
})

const MAX_REMEMBERED_PEERS = 64

/**
 * Prepares an inbox for a session with `peer`, which will start sending
 * messages from sequence number `start`. Receive state is kept when the peer
 * instance is unchanged, so retransmitted messages are not delivered twice.
 *
 * A peer only skips messages that were acknowledged. A `start` beyond what was
 * delivered means a previous instance of the receiver acknowledged them, and
 * that an outdated handshake was the first to reach this one. The peer won't
 * send those messages again, and retransmits everything after them.
 */
export const resetInbox = <T>(inbox: Inbox<T>, peer: string, start: number): Inbox<T> =>
  inbox.peer === peer && start <= inbox.next ? inbox : {peer, next: start, pending: []}

/**
 * Switches an inbox to `peer` while remembering the previous peer's progress,
 * so a stale handshake from a replaced peer cannot reset an active peer's
 * sequence position and cause already-delivered messages to be delivered again.
 */
export const switchInboxPeer = <T>(
  inbox: Inbox<T>,
  history: Map<string, number>,
  peer: string,
  start: number,
  maxRemembered = MAX_REMEMBERED_PEERS,
): {inbox: Inbox<T>; history: Map<string, number>} => {
  if (inbox.peer === peer) {
    return {inbox: resetInbox(inbox, peer, start), history}
  }
  const nextHistory = new Map(history)
  // Read before making room for the previous peer, which may evict this one
  const remembered = nextHistory.get(peer) ?? 0
  nextHistory.delete(peer)
  if (inbox.peer !== undefined) {
    remember(nextHistory, inbox.peer, inbox.next, maxRemembered)
  }
  return {
    inbox: resetInbox(inbox, peer, Math.max(start, remembered)),
    history: nextHistory,
  }
}

const remember = (
  history: Map<string, number>,
  peer: string,
  next: number,
  maxRemembered: number,
): void => {
  history.delete(peer)
  history.set(peer, next)
  if (history.size > maxRemembered) {
    const oldest = history.keys().next().value
    if (oldest !== undefined) {
      history.delete(oldest)
    }
  }
}

/**
 * Adds `peer` to the peers of a session, or catches up with it when it takes
 * part already. It will send messages from sequence number `start`, and has
 * yet to acknowledge messages from `acked`. Progress remembered from an
 * earlier session is kept, so its retransmissions are not delivered twice.
 */
export const joinPeers = <T>(
  peers: Map<string, Peer<T>>,
  history: Map<string, number>,
  peer: string,
  start: number,
  acked: number,
): {peers: Map<string, Peer<T>>; history: Map<string, number>} => {
  const current = peers.get(peer)
  const nextPeers = new Map(peers)
  if (current) {
    nextPeers.set(peer, {...current, inbox: resetInbox(current.inbox, peer, start)})
    return {peers: nextPeers, history}
  }
  const nextHistory = new Map(history)
  const remembered = nextHistory.get(peer) ?? 0
  nextHistory.delete(peer)
  nextPeers.set(peer, {
    inbox: {peer, next: Math.max(start, remembered), pending: []},
    acked,
  })
  return {peers: nextPeers, history: nextHistory}
}

/**
 * Ends a session while remembering the progress of its peers, for the ones
 * that take part in the next session.
 */
export const retirePeers = <T>(
  peers: Map<string, Peer<T>>,
  history: Map<string, number>,
  maxRemembered = MAX_REMEMBERED_PEERS,
): Map<string, number> => {
  if (!peers.size) {
    return history
  }
  const nextHistory = new Map(history)
  for (const [peer, {inbox}] of peers) {
    remember(nextHistory, peer, inbox.next, maxRemembered)
  }
  return nextHistory
}

/**
 * Applies a cumulative acknowledgement by one of the peers of a session.
 * Messages are retained until every peer acknowledged them.
 */
export const acknowledgeBy = <T, TReceived>(
  outbox: Outbox<T>,
  peers: Map<string, Peer<TReceived>>,
  peer: string,
  ack: number,
): {outbox: Outbox<T>; peers: Map<string, Peer<TReceived>>; progressed: boolean} => {
  const current = peers.get(peer)
  if (!current || !Number.isSafeInteger(ack) || ack <= current.acked || ack > outbox.sent) {
    return {outbox, peers, progressed: false}
  }
  const nextPeers = new Map(peers).set(peer, {...current, acked: ack})
  const lowest = Math.min(...Array.from(nextPeers.values(), ({acked}) => acked))
  return {...acknowledge(outbox, lowest), peers: nextPeers}
}

/**
 * Accepts a sequenced message and returns the messages that can now be
 * delivered in order. Duplicates, and messages too far ahead to be buffered,
 * are discarded; the sender retransmits until they are acknowledged.
 */
export const receive = <T>(
  inbox: Inbox<T>,
  seq: number,
  message: T,
  window = DELIVERY_WINDOW,
): {inbox: Inbox<T>; delivered: T[]} => {
  if (!Number.isSafeInteger(seq) || seq < inbox.next || seq >= inbox.next + window) {
    return {inbox, delivered: []}
  }
  if (inbox.pending.some((entry) => entry.seq === seq)) {
    return {inbox, delivered: []}
  }
  const index = inbox.pending.findIndex((entry) => entry.seq > seq)
  const pending = [...inbox.pending]
  pending.splice(index === -1 ? pending.length : index, 0, {seq, message})
  return deliverPending({...inbox, pending})
}

const deliverPending = <T>(inbox: Inbox<T>): {inbox: Inbox<T>; delivered: T[]} => {
  const delivered: T[] = []
  let {next} = inbox
  let index = 0
  while (index < inbox.pending.length && inbox.pending[index]!.seq === next) {
    delivered.push(inbox.pending[index]!.message)
    next++
    index++
  }
  if (!index) {
    return {inbox, delivered}
  }
  return {inbox: {...inbox, next, pending: inbox.pending.slice(index)}, delivered}
}

/** Exponential backoff for retries, starting at {@link RETRANSMIT_TIMEOUT} */
export const backoff = (attempt: number): number =>
  Math.min(RETRANSMIT_TIMEOUT * 2 ** attempt, RETRANSMIT_TIMEOUT_MAX)
