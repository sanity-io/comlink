import {
  MSG_DISCONNECT,
  type MSG_DELIVERY_ACK,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HEARTBEAT,
  type MSG_RESPONSE,
} from './constants'

/**
 * @public
 */
export type Status = 'idle' | 'handshaking' | 'connected' | 'disconnected'

/**
 * @public
 */
export type StatusEvent = {connection: string; status: Status}

/**
 * @public
 */
export type MessageType = string

/**
 * @public
 */
export type MessageData = Record<string, unknown> | undefined

/**
 * @public
 */
export interface Message {
  type: MessageType
  data?: MessageData
  response?: MessageData
}

/**
 * @public
 */
export interface RequestData<TSends extends Message> {
  data?: MessageData
  expectResponse?: boolean
  messageId?: string
  responseTo?: string
  senderId?: string
  seq?: number
  type: MessageType
  resolvable?: PromiseWithResolvers<TSends['response']>
  options?: {
    responseTimeout?: number
    signal?: AbortSignal
    suppressWarnings?: boolean
  }
}

/**
 * Options controlling reliable delivery of messages sent while a peer may
 * be temporarily unreachable. Messages are retained until the peer
 * acknowledges receipt, retransmitted on an interval, and only discarded
 * once acknowledged, once a bounded pending queue overflows (which is
 * reported, never silent), or once the connection is stopped.
 *
 * @public
 */
export interface DeliveryOptions {
  maxPendingMessages?: number
  maxRetransmits?: number
  retryIntervalMs?: number
}

/**
 * @public
 */
export interface DeliveryAckData {
  ackSeq?: number
  messageId?: string
  senderId?: string
  [key: string]: unknown
}

/**
 * @internal
 */
export interface HandshakeData {
  ackSeq?: number
  handshakeId?: string
  protocolVersion?: number
  senderId?: string
  startSeq?: number
  [key: string]: unknown
}

/**
 * @public
 */
export type WithoutResponse<TMessage extends Message> = Omit<TMessage, 'response'>

/**
 * @public
 */
export interface ListenInput {
  count?: number
  domain: string
  exclude: string[]
  from: string
  include: string[]
  responseType: string
  target: MessageEventSource | undefined
  to: string
}

/**
 * @public
 */
export interface BufferAddedEmitEvent<TMessage extends Message> {
  type: 'buffer.added'
  message: TMessage
}

/**
 * @public
 */
export interface BufferFlushedEmitEvent<TMessage extends Message> {
  type: 'buffer.flushed'
  messages: TMessage[]
}

/**
 * @public
 */
export interface DeliveryDroppedEmitEvent<TMessage extends Message> {
  type: 'delivery.dropped'
  message: TMessage
  reason: 'pending-limit'
}

/**
 * @public
 */
export interface HeartbeatEmitEvent {
  type: 'heartbeat'
}

/**
 * @public
 */
export interface StatusEmitEvent {
  type: 'status'
  status: Status
}

export type MessageEmitEvent<TMessage extends Message> = {
  type: 'message'
  message: ProtocolMessage<TMessage>
}

/**
 * @public
 */
export type InternalEmitEvent<TSends extends Message, TReceives extends Message> =
  | BufferAddedEmitEvent<TSends>
  | BufferFlushedEmitEvent<TReceives>
  | DeliveryDroppedEmitEvent<TSends>
  | MessageEmitEvent<TReceives>
  | StatusEmitEvent

/**
 * @public
 */
export type ProtocolMessage<TMessage extends Message = Message> = {
  id: string
  channelId: string
  data?: TMessage['data']
  domain: string
  from: string
  responseTo?: string
  senderId?: string
  seq?: number
  to: string
  type: TMessage['type']
}

/**
 * @public
 */
export interface ResponseMessage {
  type: typeof MSG_RESPONSE
  data: MessageData
}

/**
 * @public
 */
export interface DeliveryAckMessage {
  type: typeof MSG_DELIVERY_ACK
  data: DeliveryAckData
}

/**
 * @public
 */
export interface HeartbeatMessage {
  type: typeof MSG_HEARTBEAT
  data: undefined
}

/**
 * @internal
 */
export interface DisconnectMessage {
  type: typeof MSG_DISCONNECT
  data: undefined
}

/**
 * @internal
 */
export type HandshakeMessageType =
  | typeof MSG_HANDSHAKE_ACK
  | typeof MSG_HANDSHAKE_SYN
  | typeof MSG_HANDSHAKE_SYN_ACK

/**
 * @internal
 */
export type InternalMessageType =
  | typeof MSG_DELIVERY_ACK
  | typeof MSG_DISCONNECT
  | typeof MSG_HANDSHAKE_ACK
  | typeof MSG_HANDSHAKE_SYN
  | typeof MSG_HANDSHAKE_SYN_ACK
  | typeof MSG_HEARTBEAT
  | typeof MSG_RESPONSE
