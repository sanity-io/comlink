import {MAX_INBOX_BUFFERED_MESSAGES, MAX_REMEMBERED_MESSAGE_IDS} from './constants'
import type {MessageData, ProtocolMessage} from './types'

/**
 * A message retained by the sender until the peer acknowledges it.
 *
 * @internal
 */
export interface PendingDelivery {
  attempts: number
  data: MessageData
  delivered: boolean
  id: string
  seq: number
  type: string
}

/**
 * Receiver-side state used to deliver sequenced messages exactly once and
 * in the order they were sent, despite duplicates and reordering on the
 * underlying transport.
 *
 * @internal
 */
export interface InboxState {
  buffered: Array<ProtocolMessage>
  expectedSeq: number | null
  key: string | null
  seenIds: string[]
}

/**
 * @internal
 */
export const createInboxState = (): InboxState => ({
  buffered: [],
  expectedSeq: null,
  key: null,
  seenIds: [],
})

/**
 * @internal
 */
export const inboxKeyFor = (message: ProtocolMessage): string | null =>
  typeof message.seq === 'number' && message.senderId
    ? `${message.channelId}:${message.senderId}`
    : null

/**
 * Reset the inbox for a new sender session announced during the handshake.
 * A session that is already known keeps its progress, so a re-handshake
 * with the same live peer never causes redelivery.
 *
 * @internal
 */
export const resetInboxForSession = (
  inbox: InboxState,
  key: string | null,
  startSeq: number | undefined,
): InboxState => {
  if (!key || inbox.key === key) {
    return inbox
  }
  return {
    buffered: [],
    expectedSeq: typeof startSeq === 'number' ? startSeq : null,
    key,
    seenIds: [],
  }
}

/**
 * @internal
 */
export interface ClassifiedMessage {
  ackSeq: number | null
  deliver: Array<ProtocolMessage>
  duplicate: boolean
  inbox: InboxState
}

const rememberId = (seenIds: string[], id: string): string[] =>
  seenIds.includes(id) ? seenIds : [...seenIds, id].slice(-MAX_REMEMBERED_MESSAGE_IDS)

/**
 * Classify an incoming message against the inbox. Sequenced messages are
 * delivered only when every earlier sequence number has been delivered;
 * later arrivals are held, earlier arrivals are reported as duplicates so
 * the caller can acknowledge them again without delivering them twice.
 * Messages without sequence information (peers that predate reliable
 * delivery) are delivered immediately and deduplicated by message id.
 *
 * @internal
 */
export const classifyIncoming = (
  inbox: InboxState,
  message: ProtocolMessage,
): ClassifiedMessage => {
  const key = inboxKeyFor(message)

  if (!key || typeof message.seq !== 'number') {
    if (inbox.seenIds.includes(message.id)) {
      return {ackSeq: null, deliver: [], duplicate: true, inbox}
    }
    return {
      ackSeq: null,
      deliver: [message],
      duplicate: false,
      inbox: {...inbox, seenIds: rememberId(inbox.seenIds, message.id)},
    }
  }

  // Once a session has been negotiated in the handshake, sequenced
  // messages from any other session are stale (for example packets left
  // on the wire by a previous incarnation of the peer) and must neither
  // be delivered nor reset the current stream.
  if (inbox.key !== null && inbox.key !== key) {
    return {ackSeq: null, deliver: [], duplicate: true, inbox}
  }

  let state: InboxState =
    inbox.key === key
      ? inbox
      : {buffered: [], expectedSeq: message.seq, key, seenIds: inbox.seenIds}

  if (state.expectedSeq === null) {
    state = {...state, expectedSeq: message.seq}
  }

  const expectedSeq = state.expectedSeq

  if (message.seq < expectedSeq) {
    return {ackSeq: expectedSeq - 1, deliver: [], duplicate: true, inbox: state}
  }

  if (message.seq > expectedSeq) {
    if (state.buffered.some((buffered) => buffered.seq === message.seq)) {
      return {ackSeq: expectedSeq - 1, deliver: [], duplicate: true, inbox: state}
    }
    const buffered =
      state.buffered.length >= MAX_INBOX_BUFFERED_MESSAGES
        ? state.buffered
        : [...state.buffered, message].toSorted((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    return {ackSeq: expectedSeq - 1, deliver: [], duplicate: false, inbox: {...state, buffered}}
  }

  const deliver: Array<ProtocolMessage> = [message]
  let nextSeq = expectedSeq + 1
  const buffered = [...state.buffered]
  for (;;) {
    const index = buffered.findIndex((candidate) => candidate.seq === nextSeq)
    if (index === -1) {
      break
    }
    const [next] = buffered.splice(index, 1)
    if (next) {
      deliver.push(next)
    }
    nextSeq += 1
  }

  return {
    ackSeq: nextSeq - 1,
    deliver,
    duplicate: false,
    inbox: {
      buffered,
      expectedSeq: nextSeq,
      key,
      seenIds: rememberId(state.seenIds, message.id),
    },
  }
}

/**
 * The sequence number a sender should announce as its resumption point:
 * the oldest retained message, or the next number it will assign.
 *
 * @internal
 */
export const firstPendingSeq = (pending: Array<PendingDelivery>, nextSeq: number): number => {
  const first = pending.find((entry) => !entry.delivered)
  return first ? first.seq : nextSeq
}
