import {
  DELIVERY_PROTOCOL_VERSION,
  MSG_ACK,
  MSG_DISCONNECT,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HEARTBEAT,
  MSG_RESPONSE,
} from '../src/constants'
import type {Forgery} from './sim/scenario'

/**
 * Messages that arrive from the window of a peer, with its name, but that a
 * correct peer doesn't send at that point or at all: other versions, other
 * scripts of the page, or a peer that lost track. None of them may break a
 * peer, or the messages of the session it is in.
 *
 * Messages that can't be told apart from what a correct peer sends are left
 * out, such as a well formed message that takes the sequence number of another.
 */

const NOT_A_COUNT = [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '1', null]
const NOT_A_SEQUENCE_NUMBER = [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 2 ** 40]
const NOT_A_PROTOCOL = [0, -1, 0.5, Number.NaN, '1', null, true]
const OTHER_CHANNEL = 'chn-forged'
const OTHER_INSTANCE = 'node-forged'

const common: Forgery[] = [
  // Not messages
  () => 'comlink',
  () => 0,
  () => null,
  () => ({}),
  // Acknowledgements of messages that were never sent
  ...[...NOT_A_COUNT, 2 ** 40, undefined].map((ack): Forgery => ({channelId, instanceId}) => ({
    type: MSG_ACK,
    channelId,
    instanceId,
    ack,
  })),
  // Sequence numbers that no message has
  ...NOT_A_SEQUENCE_NUMBER.map((seq): Forgery => ({channelId, instanceId}) => ({
    type: 'forged',
    channelId,
    instanceId,
    seq,
    data: {seq},
  })),
  // Messages of another channel
  ({instanceId}) => ({type: MSG_ACK, channelId: OTHER_CHANNEL, instanceId, ack: 1}),
  ({instanceId}) => ({type: 'forged', channelId: OTHER_CHANNEL, instanceId, seq: 0}),
  // Responses to requests that were never made
  ({channelId}) => ({type: MSG_RESPONSE, channelId, responseTo: 'msg-forged', data: {}}),
  ({channelId}) => ({type: MSG_RESPONSE, channelId}),
  // Messages that no handler is registered for
  ({channelId}) => ({type: 'forged', channelId, data: {forged: true}}),
  ({channelId}) => ({type: 'comlink/forged', channelId}),
]

/** Posted to nodes, as if sent by the connection they are connected to */
export const nodeForgeries: Forgery[] = [
  ...common,
  // Handshakes that advertise reliable delivery without the means to start a session
  ({channelId}) => ({type: MSG_HANDSHAKE_SYN, channelId, protocol: DELIVERY_PROTOCOL_VERSION}),
  () => ({type: MSG_HANDSHAKE_SYN, protocol: DELIVERY_PROTOCOL_VERSION, seq: 0}),
  () => ({type: MSG_HANDSHAKE_SYN, channelId: '', protocol: DELIVERY_PROTOCOL_VERSION, seq: 0}),
  () => ({type: MSG_HANDSHAKE_SYN, channelId: 7, protocol: DELIVERY_PROTOCOL_VERSION, seq: 0}),
  ...NOT_A_COUNT.map((seq): Forgery => ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN,
    channelId,
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq,
  })),
  ...NOT_A_PROTOCOL.map((protocol): Forgery => ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN,
    channelId,
    protocol,
    seq: 0,
  })),
  // Acknowledgements for another node
  ({channelId}) => ({type: MSG_ACK, channelId, instanceId: OTHER_INSTANCE, ack: 1}),
  // Messages of a connection that are sent at any time
  ({channelId}) => ({type: MSG_HANDSHAKE_ACK, channelId}),
  ({channelId}) => ({type: MSG_HEARTBEAT, channelId}),
  ({channelId}) => ({type: MSG_DISCONNECT, channelId}),
]

/** Posted to connections, as if sent by a node they are connected to */
export const connectionForgeries: Forgery[] = [
  ...common,
  // Handshakes that advertise reliable delivery without the means to start a session
  ({channelId, instanceId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    instanceId,
    protocol: DELIVERY_PROTOCOL_VERSION,
  }),
  ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq: 0,
  }),
  ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    instanceId: '',
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq: 0,
  }),
  ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    instanceId: 7,
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq: 0,
  }),
  ...NOT_A_COUNT.map((seq): Forgery => ({channelId, instanceId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    instanceId,
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq,
  })),
  ...NOT_A_PROTOCOL.map((protocol): Forgery => ({channelId, instanceId}) => ({
    type: MSG_HANDSHAKE_SYN_ACK,
    channelId,
    instanceId,
    protocol,
    seq: 0,
  })),
  // Node instances that take no part in the session
  ({channelId}) => ({type: MSG_ACK, channelId, instanceId: OTHER_INSTANCE, ack: 1}),
  ({channelId}) => ({type: 'forged', channelId, instanceId: OTHER_INSTANCE, seq: 0}),
  ({channelId}) => ({type: 'forged', channelId, instanceId: 7, seq: 0}),
  ({channelId}) => ({type: MSG_ACK, channelId, ack: 1}),
  ({channelId}) => ({type: 'forged', channelId, seq: 0}),
  // Announcements of nodes that don't exist
  () => ({type: MSG_HEARTBEAT, instanceId: OTHER_INSTANCE, protocol: DELIVERY_PROTOCOL_VERSION}),
  // Messages that only connections send
  ({channelId}) => ({
    type: MSG_HANDSHAKE_SYN,
    channelId,
    protocol: DELIVERY_PROTOCOL_VERSION,
    seq: 0,
  }),
  ({channelId}) => ({type: MSG_HANDSHAKE_ACK, channelId}),
  ({channelId}) => ({type: MSG_DISCONNECT, channelId}),
]
