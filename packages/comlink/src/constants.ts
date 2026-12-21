import type {MessageType} from './types'

/** @internal */
export const DOMAIN = 'sanity/comlink'

/** @internal */
export const RESPONSE_TIMEOUT_DEFAULT = 3_000

/** @internal */
export const FETCH_TIMEOUT_DEFAULT = 10_000

/** @internal */
export const HEARTBEAT_INTERVAL = 1000

/** @internal */
export const HANDSHAKE_INTERVAL = 500

/**
 * Version of the reliable delivery protocol, advertised during the handshake.
 * Peers that don't advertise it are sent messages without acknowledgements.
 *
 * So are the peers that advertise version 1, which 4.1.0 and 4.1.1 speak. It
 * has a connection take part with a single node, while every node with the
 * name it connects to replies to its handshakes, and those releases discard
 * what they are sent when a compatibility map of
 * `@sanity/presentation-comlink` erased its channel id.
 * @internal
 */
export const DELIVERY_PROTOCOL_VERSION = 2

/**
 * Maximum number of unacknowledged messages in flight, and of out of order
 * messages buffered by a receiver.
 * @internal
 */
export const DELIVERY_WINDOW = 128

/**
 * Time to wait for an acknowledgement before retransmitting, doubled on every
 * consecutive attempt.
 * @internal
 */
export const RETRANSMIT_TIMEOUT = 1_000

/** @internal */
export const RETRANSMIT_TIMEOUT_MAX = 8_000

/**
 * Consecutive retransmissions without an acknowledgement after which a
 * connection assumes its peer was replaced, and handshakes again.
 * @internal
 */
export const RETRANSMIT_ATTEMPTS = 3

/**
 * @public
 */
export const MSG_RESPONSE = 'comlink/response'

/**
 * @public
 */
export const MSG_HEARTBEAT = 'comlink/heartbeat'

/** @internal */
export const MSG_ACK = 'comlink/ack'

/** @internal */
export const MSG_DISCONNECT = 'comlink/disconnect'

/** @internal */
export const MSG_HANDSHAKE_SYN = 'comlink/handshake/syn'

/** @internal */
export const MSG_HANDSHAKE_SYN_ACK = 'comlink/handshake/syn-ack'

/** @internal */
export const MSG_HANDSHAKE_ACK = 'comlink/handshake/ack'

/** @internal */
export const HANDSHAKE_MSG_TYPES = [
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HANDSHAKE_ACK,
] satisfies MessageType[]

/** @internal */
export const INTERNAL_MSG_TYPES = [
  MSG_ACK,
  MSG_RESPONSE,
  MSG_DISCONNECT,
  MSG_HEARTBEAT,
  ...HANDSHAKE_MSG_TYPES,
] satisfies MessageType[]
