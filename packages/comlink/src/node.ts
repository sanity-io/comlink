import {v4 as uuid} from 'uuid'
import {
  assertEvent,
  assign,
  createActor,
  emit,
  enqueueActions,
  fromCallback,
  raise,
  setup,
  stopChild,
  type ActorRefFrom,
  type EventObject,
} from 'xstate'

import {createListenLogic, listenInputFromContext} from './common'
import {
  DELIVERY_MAX_RETRANSMITS,
  DELIVERY_PROTOCOL_VERSION,
  DELIVERY_RETRY_INTERVAL,
  DOMAIN,
  FETCH_TIMEOUT_DEFAULT,
  MAX_PENDING_MESSAGES,
  MAX_UNHANDLED_MESSAGES,
  MSG_DELIVERY_ACK,
  MSG_DELIVERY_SKIP,
  MSG_DISCONNECT,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HEARTBEAT,
  MSG_RESPONSE,
} from './constants'
import {
  classifyIncoming,
  createInboxState,
  firstPendingSeq,
  resetInboxForSession,
  type InboxState,
  type PendingDelivery,
} from './reliable'
import {createRequestMachine, type RequestActorRef} from './request'
import type {
  BufferAddedEmitEvent,
  BufferFlushedEmitEvent,
  DeliveryAckMessage,
  DeliveryDroppedEmitEvent,
  DeliveryOptions,
  HandshakeData,
  HeartbeatEmitEvent,
  HeartbeatMessage,
  Message,
  MessageEmitEvent,
  ProtocolMessage,
  RequestData,
  ResponseMessage,
  Status,
  StatusEmitEvent,
  WithoutResponse,
} from './types'
import {createPromiseWithResolvers} from './util'

const sendBackAtInterval = fromCallback<
  EventObject,
  {event: EventObject; immediate?: boolean; interval: number}
>(({sendBack, input}) => {
  const send = () => {
    sendBack(input.event)
  }

  if (input.immediate) {
    send()
  }

  const interval = setInterval(send, input.interval)

  return () => {
    clearInterval(interval)
  }
})

/**
 * @public
 */
export interface NodeInput {
  name: string
  connectTo: string
  delivery?: DeliveryOptions
  domain?: string
}

type NodePendingDelivery<TSends extends Message> = PendingDelivery & {
  deadlineAt: number | null
  resolvable?: PromiseWithResolvers<TSends['response']>
  responseTimeout?: number
  suppressWarnings?: boolean
}

/**
 * @public
 */
export type NodeActorLogic<TSends extends Message, TReceives extends Message> = ReturnType<
  typeof createNodeMachine<TSends, TReceives>
>

/**
 * @public
 */
export type NodeActor<TSends extends Message, TReceives extends Message> = ActorRefFrom<
  NodeActorLogic<TSends, TReceives>
>

/**
 * @public
 */
export type Node<TSends extends Message, TReceives extends Message> = {
  actor: NodeActor<TSends, TReceives>
  fetch: <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    ...params:
      | (TMessage['data'] extends undefined ? [TType] : never)
      | [TType, TMessage['data']]
      | [TType, TMessage['data'], {signal?: AbortSignal; suppressWarnings?: boolean}]
  ) => TSends extends TMessage
    ? TSends['type'] extends TType
      ? Promise<TSends['response']>
      : never
    : never
  machine: NodeActorLogic<TSends, TReceives>
  on: <TType extends TReceives['type'], TMessage extends Extract<TReceives, {type: TType}>>(
    type: TType,
    handler: (event: TMessage['data']) => TMessage['response'],
  ) => () => void
  onStatus: (
    handler: (status: Exclude<Status, 'disconnected'>) => void,
    filter?: Exclude<Status, 'disconnected'>,
  ) => () => void
  post: <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    ...params: (TMessage['data'] extends undefined ? [TType] : never) | [TType, TMessage['data']]
  ) => void
  start: () => () => void
  stop: () => void
}

/**
 * @public
 */
export const createNodeMachine = <
  TSends extends Message, // Sends
  TReceives extends Message, // Receives
  TSendsWithoutResponse extends WithoutResponse<TSends> = WithoutResponse<TSends>,
>() => {
  const createPending = (
    context: {nextSeq: number},
    data: TSendsWithoutResponse,
    extra: {
      messageId?: string
      resolvable?: PromiseWithResolvers<TSends['response']>
      options?: {responseTimeout?: number; suppressWarnings?: boolean}
    },
  ): NodePendingDelivery<TSends> => ({
    attempts: 0,
    data: data.data,
    deadlineAt: null,
    delivered: false,
    id: extra.messageId ?? `msg-${uuid()}`,
    resolvable: extra.resolvable,
    responseTimeout: extra.options?.responseTimeout,
    seq: context.nextSeq,
    suppressWarnings: extra.options?.suppressWarnings,
    type: data.type,
  })

  const pendingToRequest = (
    senderId: string,
    entry: NodePendingDelivery<TSends>,
  ): RequestData<TSends> =>
    ({
      data: entry.data,
      expectResponse: false,
      messageId: entry.id,
      senderId,
      seq: entry.seq,
      type: entry.type,
    }) as RequestData<TSends>

  const handshakeData = (context: {
    buffer: Array<NodePendingDelivery<TSends>>
    inbox: InboxState
    nextSeq: number
    peerHandshakeNonce: string | null
    senderId: string
  }): HandshakeData => ({
    ackSeq: context.inbox.expectedSeq === null ? undefined : context.inbox.expectedSeq - 1,
    handshakeId: context.peerHandshakeNonce ?? undefined,
    protocolVersion: DELIVERY_PROTOCOL_VERSION,
    senderId: context.senderId,
    startSeq: firstPendingSeq(context.buffer, context.nextSeq),
  })

  const nodeMachine = setup({
    types: {} as {
      children: {
        'listen for delivery acks': 'listen'
        'listen for disconnect': 'listen'
        'listen for handshake ack': 'listen'
        'listen for handshake syn': 'listen'
        'listen for heartbeat': 'listen'
        'listen for messages': 'listen'
        'listen for responses': 'listen'
        'send delivery deadline': 'sendBackAtInterval'
        'send delivery retry': 'sendBackAtInterval'
      }
      context: {
        buffer: Array<NodePendingDelivery<TSends>>
        channelId: string | null
        connectTo: string
        domain: string
        inbox: InboxState
        maxPendingMessages: number
        maxRetransmits: number
        nextSeq: number
        peerHandshakeNonce: string | null
        peerReliable: boolean
        retryIntervalMs: number
        senderId: string
        // The handshake buffer is a workaround to maintain backwards
        // compatibility with the Sanity channels package, which may incorrectly
        // send buffered messages _before_ it completes the handshake (i.e.
        // sends an ack message). It should be removed in the next major.
        handshakeBuffer: Array<{
          type: 'message.received'
          message: MessageEvent<ProtocolMessage<TReceives>>
        }>
        name: string
        requests: Array<RequestActorRef<TSends>>
        target: MessageEventSource | undefined
        targetOrigin: string | null
      }
      emitted:
        | BufferAddedEmitEvent<TSendsWithoutResponse>
        | BufferFlushedEmitEvent<TSendsWithoutResponse>
        | DeliveryDroppedEmitEvent<TSendsWithoutResponse>
        | HeartbeatEmitEvent
        | MessageEmitEvent<TReceives>
        | (StatusEmitEvent & {status: Exclude<Status, 'disconnected'>})
      events:
        | {type: 'delivery.ack'; message: MessageEvent<ProtocolMessage<DeliveryAckMessage>>}
        | {type: 'delivery.deadline'}
        | {type: 'delivery.retry'}
        | {type: 'heartbeat.received'; message: MessageEvent<ProtocolMessage<HeartbeatMessage>>}
        | {type: 'message.received'; message: MessageEvent<ProtocolMessage<TReceives>>}
        | {type: 'handshake.syn'; message: MessageEvent<ProtocolMessage<TReceives>>}
        | {type: 'outbox.remove'; messageId: string}
        | {
            type: 'post'
            data: TSendsWithoutResponse
            messageId?: string
            resolvable?: PromiseWithResolvers<TSends['response']>
            options?: {
              responseTimeout?: number
              signal?: AbortSignal
              suppressWarnings?: boolean
            }
          }
        | {type: 'response.received'; message: MessageEvent<ProtocolMessage<ResponseMessage>>}
        | {type: 'request.aborted'; requestId: string}
        | {type: 'request.failed'; requestId: string}
        | {
            type: 'request.success'
            requestId: string
            response: TSends['response'] | null
            responseTo: string | undefined
          }
        | {type: 'request'; data: RequestData<TSends> | RequestData<TSends>[]} // @todo align with 'post' type
      input: NodeInput
    },
    actors: {
      requestMachine: createRequestMachine<TSends>(),
      listen: createListenLogic(),
      sendBackAtInterval,
    },
    actions: {
      'buffer handshake': assign({
        handshakeBuffer: ({event, context}) => {
          assertEvent(event, 'message.received')
          return [...context.handshakeBuffer, event]
        },
      }),
      'buffer message': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'post')
        if (context.buffer.length >= context.maxPendingMessages) {
          console.warn(
            `[@sanity/comlink] Dropping message '${event.data.type}' on client '${context.name}': pending message limit reached.`,
          )
          event.resolvable?.reject(new Error('Pending message limit reached'))
          enqueue.emit({
            type: 'delivery.dropped',
            message: event.data,
            reason: 'pending-limit',
          } satisfies DeliveryDroppedEmitEvent<TSendsWithoutResponse>)
          return
        }
        const entry = createPending(context, event.data, event)
        enqueue.assign({
          buffer: [...context.buffer, entry],
          nextSeq: context.nextSeq + 1,
        })
        enqueue.emit({
          type: 'buffer.added',
          message: event.data,
        } satisfies BufferAddedEmitEvent<TSendsWithoutResponse>)
      }),
      'create request': assign({
        requests: ({context, event, self, spawn}) => {
          assertEvent(event, 'request')
          const arr = Array.isArray(event.data) ? event.data : [event.data]
          const requests = arr.map((request) => {
            const id = `req-${uuid()}`
            return spawn('requestMachine', {
              id,
              input: {
                channelId: context.channelId!,
                data: request.data,
                domain: context.domain!,
                expectResponse: request.expectResponse,
                from: context.name,
                messageId: request.messageId,
                parentRef: self,
                resolvable: request.resolvable,
                responseTimeout: request.options?.responseTimeout,
                responseTo: request.responseTo,
                senderId: request.senderId,
                seq: request.seq,
                signal: request.options?.signal,
                sources: context.target!,
                suppressWarnings: request.options?.suppressWarnings,
                targetOrigin: context.targetOrigin!,
                to: context.connectTo,
                type: request.type,
              },
            })
          })
          return [...context.requests, ...requests]
        },
      }),
      'emit heartbeat': emit(() => {
        return {
          type: 'heartbeat',
        } satisfies HeartbeatEmitEvent
      }),
      'emit received message': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'message.received')
        const classified = classifyIncoming(context.inbox, event.message.data)
        enqueue.assign({inbox: classified.inbox})
        classified.deliver
          .filter((message) => message.type !== MSG_DELIVERY_SKIP)
          .forEach((message) => {
            enqueue.emit({type: 'message', message} satisfies MessageEmitEvent<TReceives>)
            enqueue.raise({
              type: 'request',
              data: {data: undefined, responseTo: message.id, type: MSG_RESPONSE},
            })
          })
        if (classified.ackSeq !== null) {
          enqueue.raise({
            type: 'request',
            data: {
              data: {ackSeq: classified.ackSeq, senderId: event.message.data.senderId},
              type: MSG_DELIVERY_ACK,
            },
          })
        }
      }),
      'handle delivery ack': assign({
        buffer: ({context, event}) => {
          assertEvent(event, 'delivery.ack')
          const {ackSeq, messageId, senderId} = event.message.data.data ?? {}
          if (typeof senderId === 'string' && senderId !== context.senderId) {
            return context.buffer
          }
          return context.buffer.flatMap((entry) => {
            const acknowledged =
              (messageId && entry.id === messageId) ||
              (typeof ackSeq === 'number' && entry.seq <= ackSeq)
            if (!acknowledged) {
              return [entry]
            }
            return entry.resolvable ? [{...entry, delivered: true}] : []
          })
        },
      }),
      'handle response': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'response.received')
        const entry = context.buffer.find(
          (candidate) => candidate.id === event.message.data.responseTo,
        )
        if (!entry) {
          return
        }
        entry.resolvable?.resolve(event.message.data.data as TSends['response'])
        enqueue.assign({
          buffer: context.buffer.filter((candidate) => candidate.id !== entry.id),
        })
      }),
      'note peer handshake': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'handshake.syn')
        const data = (event.message.data.data ?? {}) as HandshakeData
        const key =
          data.senderId && event.message.data.channelId
            ? `${event.message.data.channelId}:${data.senderId}`
            : null
        const sessionChanged =
          key !== null && context.inbox.key !== null && key !== context.inbox.key
        enqueue.assign({
          buffer: context.buffer.flatMap((entry) => {
            if (typeof data.ackSeq === 'number' && entry.seq <= (data.ackSeq as number)) {
              return entry.resolvable ? [{...entry, delivered: true}] : []
            }
            // A replacement peer never saw requests the previous
            // incarnation acknowledged, so they must be sent again.
            if (sessionChanged && entry.delivered && entry.resolvable) {
              return [{...entry, attempts: 0, deadlineAt: null, delivered: false}]
            }
            return [entry]
          }),
          inbox: resetInboxForSession(context.inbox, key, data.startSeq),
          peerReliable:
            typeof data.protocolVersion === 'number' &&
            data.protocolVersion >= DELIVERY_PROTOCOL_VERSION &&
            typeof data.senderId === 'string',
        })
      }),
      'remove outbox entry': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'outbox.remove')
        const entry = context.buffer.find((candidate) => candidate.id === event.messageId)
        if (!entry) {
          return
        }
        if (!context.peerReliable || entry.delivered) {
          enqueue.assign({
            buffer: context.buffer.filter((candidate) => candidate.id !== entry.id),
          })
          return
        }
        // The sequence number was already assigned, so abandoning the
        // request must not leave a gap the peer waits on forever: a
        // sequenced skip takes its place and is retained until acked.
        const tombstone: NodePendingDelivery<TSends> = {
          ...entry,
          data: undefined,
          deadlineAt: null,
          resolvable: undefined,
          responseTimeout: undefined,
          type: MSG_DELIVERY_SKIP,
        }
        enqueue.assign({
          buffer: context.buffer.map((candidate) =>
            candidate.id === entry.id ? tombstone : candidate,
          ),
        })
        enqueue.raise({
          type: 'request',
          data: pendingToRequest(context.senderId, tombstone),
        })
      }),
      'expire pending fetches': enqueueActions(({context, enqueue}) => {
        const now = Date.now()
        const expired = context.buffer.filter(
          (entry) => entry.resolvable && entry.deadlineAt !== null && now >= entry.deadlineAt,
        )
        if (!expired.length) {
          return
        }
        const tombstones: Array<NodePendingDelivery<TSends>> = []
        const buffer: Array<NodePendingDelivery<TSends>> = []
        for (const entry of context.buffer) {
          if (!expired.includes(entry)) {
            buffer.push(entry)
            continue
          }
          if (!entry.suppressWarnings) {
            console.warn(
              `[@sanity/comlink] Received no response to message '${entry.type}' on client '${context.name}' (ID: '${entry.id}').`,
            )
          }
          entry.resolvable?.reject(new Error('No response received'))
          if (context.peerReliable && !entry.delivered) {
            const tombstone: NodePendingDelivery<TSends> = {
              ...entry,
              data: undefined,
              deadlineAt: null,
              resolvable: undefined,
              responseTimeout: undefined,
              type: MSG_DELIVERY_SKIP,
            }
            tombstones.push(tombstone)
            buffer.push(tombstone)
          }
        }
        enqueue.assign({buffer})
        tombstones.forEach((tombstone) => {
          enqueue.raise({
            type: 'request',
            data: pendingToRequest(context.senderId, tombstone),
          })
        })
      }),
      'retransmit pending messages': enqueueActions(({context, enqueue}) => {
        const now = Date.now()
        const expired = context.buffer.filter(
          (entry) => entry.resolvable && entry.deadlineAt !== null && now >= entry.deadlineAt,
        )
        expired.forEach((entry) => {
          if (!entry.suppressWarnings) {
            console.warn(
              `[@sanity/comlink] Received no response to message '${entry.type}' on client '${context.name}' (ID: '${entry.id}').`,
            )
          }
          entry.resolvable?.reject(new Error('No response received'))
        })
        const remaining = context.buffer.filter((entry) => !expired.includes(entry))
        const pending = context.peerReliable ? remaining.filter((entry) => !entry.delivered) : []
        if (pending.length) {
          enqueue.raise({
            type: 'request',
            data: pending.map((entry) => pendingToRequest(context.senderId, entry)),
          })
        }
        const updated: Array<NodePendingDelivery<TSends>> = []
        for (const entry of remaining) {
          updated.push(pending.includes(entry) ? {...entry, attempts: entry.attempts + 1} : entry)
        }
        enqueue.assign({buffer: updated})
      }),
      'emit status': emit((_, params: {status: Exclude<Status, 'disconnected'>}) => {
        return {
          type: 'status',
          status: params.status,
        } satisfies StatusEmitEvent & {status: Exclude<Status, 'disconnected'>}
      }),
      'post message': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, 'post')
        if (context.buffer.length >= context.maxPendingMessages) {
          console.warn(
            `[@sanity/comlink] Dropping message '${event.data.type}' on client '${context.name}': pending message limit reached.`,
          )
          event.resolvable?.reject(new Error('Pending message limit reached'))
          enqueue.emit({
            type: 'delivery.dropped',
            message: event.data,
            reason: 'pending-limit',
          } satisfies DeliveryDroppedEmitEvent<TSendsWithoutResponse>)
          return
        }
        const pending = createPending(context, event.data, event)
        const entry: NodePendingDelivery<TSends> = {
          ...pending,
          attempts: 1,
          deadlineAt: pending.resolvable
            ? Date.now() + (pending.responseTimeout ?? FETCH_TIMEOUT_DEFAULT)
            : null,
          // Peers that never acknowledge delivery cannot be retried
          // against: they would receive duplicates. Their messages are
          // sent once; requests stay only until their response arrives.
          delivered: !context.peerReliable,
        }
        enqueue.assign({
          buffer:
            context.peerReliable || entry.resolvable ? [...context.buffer, entry] : context.buffer,
          nextSeq: context.nextSeq + 1,
        })
        enqueue.raise({
          type: 'request',
          data: pendingToRequest(context.senderId, entry),
        })
      }),
      'process pending handshakes': enqueueActions(({context, enqueue}) => {
        context.handshakeBuffer.forEach((event) => enqueue.raise(event))
        enqueue.assign({
          handshakeBuffer: [],
        })
      }),
      'remove request': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, ['request.success', 'request.failed', 'request.aborted'])
        stopChild(event.requestId)
        enqueue.assign({requests: context.requests.filter(({id}) => id !== event.requestId)})
      }),
      'send response': raise(({event}) => {
        assertEvent(event, ['message.received', 'heartbeat.received'])
        return {
          type: 'request' as const,
          data: {
            type: MSG_RESPONSE,
            responseTo: event.message.data.id,
            data: undefined,
          },
        }
      }),
      'send handshake syn ack': raise(({context}) => ({
        type: 'request',
        data: {data: handshakeData(context), type: MSG_HANDSHAKE_SYN_ACK},
      })),
      'send pending messages': enqueueActions(({context, enqueue}) => {
        const pending = context.buffer.filter((entry) => !entry.delivered)
        if (pending.length) {
          enqueue.raise({
            type: 'request',
            data: pending.map((entry) => pendingToRequest(context.senderId, entry)),
          })
        }
        enqueue.emit({
          type: 'buffer.flushed',
          messages: context.buffer.map(
            ({data, type}) => ({data, type}) as unknown as TSendsWithoutResponse,
          ),
        } satisfies BufferFlushedEmitEvent<TSendsWithoutResponse>)
        enqueue.assign({
          buffer: context.buffer.flatMap((entry) => {
            if (entry.delivered) {
              return [entry]
            }
            const sent: NodePendingDelivery<TSends> = {
              ...entry,
              attempts: 1,
              deadlineAt:
                entry.deadlineAt ??
                (entry.resolvable
                  ? Date.now() + (entry.responseTimeout ?? FETCH_TIMEOUT_DEFAULT)
                  : null),
            }
            if (context.peerReliable) {
              return [sent]
            }
            return entry.resolvable ? [{...sent, delivered: true}] : []
          }),
        })
      }),
      'set connection config': assign({
        channelId: ({event}) => {
          assertEvent(event, 'handshake.syn')
          return event.message.data.channelId
        },
        peerHandshakeNonce: ({event}) => {
          assertEvent(event, 'handshake.syn')
          const data = (event.message.data.data ?? {}) as HandshakeData
          return typeof data.handshakeId === 'string' ? data.handshakeId : null
        },
        target: ({event}) => {
          assertEvent(event, 'handshake.syn')
          return event.message.source || undefined
        },
        targetOrigin: ({event}) => {
          assertEvent(event, 'handshake.syn')
          return event.message.origin
        },
      }),
    },
    guards: {
      'delivery exhausted': ({context}) =>
        context.peerReliable &&
        context.buffer.some(
          (entry) => !entry.delivered && entry.attempts >= context.maxRetransmits,
        ),
      'is current session': ({context, event}) => {
        assertEvent(event, 'handshake.syn')
        const data = (event.message.data.data ?? {}) as HandshakeData
        return (
          typeof data.senderId === 'string' &&
          context.channelId === event.message.data.channelId &&
          context.inbox.key === `${event.message.data.channelId}:${data.senderId}`
        )
      },
      'hasSource': ({context}) => context.target !== null,
    },
  }).createMachine({
    /** @xstate-layout N4IgpgJg5mDOIC5QDsD2EwGIBOYCOArnAC4B0sBAxpXLANoAMAuoqAA6qwCWxXqyrEAA9EAVgYAWUgEYJDUQA4JAZmUSJC0coDsAGhABPRNIYLSErdOkBOAGzbx227YUBfV-rQYc+IrDIAZgCGXAA2kIwsSCAc3Lz8giIIoiakqgBMDKbp2tYS0srp+kYI0ununuhgpFwQ4ZgQ-NVcyABuqADW1V7NdWAILe2UQfHIkZGCsTx8AtFJ6aKipAzWOtrpC7Z5BUWGiNoK6aS26RLW2tLaqkqqFSA9NX2YALa0QTCkuDRcrRHMk5xpgk5ogJLZSNZIVDoVCFLZiohbIVSLkXLZRHZDgxbHcHrV6rFiBNolNRolEVJbCsdGUzsoyhiEcllOC1DowelVmVrOUPPcqqQABZBZAQWDCjotKANJo1NqdboC4Wi8VBSXIKADeXDUbjf4kwFkkEILbg8RZMHKOzWKzKJkHJa086Xa4qZS4pUisUSqU+QgkYnsQ0zcnJaRLDbpZwKNQSBYspm2MEyC5KTnaDSSd18h7K71q32EwMxYPA0BJFLKY5yZxIrKSURM0RnFHSBTrQqQ9babQejBCr2q9XSiBcWCUfjIMCUIn6oNxEPGtTWFFR0RUy7iGzt+3Ip0XURXVZKPvVCfIKczyB+vyzqLzoGzcuIG0MGTyCztjRtjaJjbHVMNAUTdu1PUhz0vYhryLOcSwXMthBfK0ZGsLQGBZekCi0Jso1IdI23WG04zOE4wIg6coIgBox3Imdi1JRdnxNOxSHNSQkWtW0mTjMxMQ7fDzgcbNKn7WjKJeN4Pi+MAfj+e84MfUMFHbZZwxOHZNDyO09gQOQjmAhZJCM9IMjIycKOvQUwCCbBiAAI2sshpNkiB6NLJ9EIQBQbWOdJlMhYCUjbJkchXGsFmsJQMVsWl3BzKp4GiHoAXgjykgAWmkZZ6xy3LZF2EobCy6xsQWJQ42kE4FjA-EwBSxTjSRUhDgqkzgO2BxdykU4AvXFQ-KjMC8yHKV6qNJi6WOdcypcZsXGxe0JG0XySKjM5lKsMyLwsiAxsYzylDfONznUEqrmi+1ThkHqXDONbULi1wgA */
    id: 'node',
    context: ({input}) => ({
      buffer: [],
      channelId: null,
      connectTo: input.connectTo,
      domain: input.domain ?? DOMAIN,
      handshakeBuffer: [],
      inbox: createInboxState(),
      maxPendingMessages: input.delivery?.maxPendingMessages ?? MAX_PENDING_MESSAGES,
      maxRetransmits: input.delivery?.maxRetransmits ?? DELIVERY_MAX_RETRANSMITS,
      name: input.name,
      nextSeq: 1,
      peerHandshakeNonce: null,
      peerReliable: false,
      requests: [],
      retryIntervalMs: input.delivery?.retryIntervalMs ?? DELIVERY_RETRY_INTERVAL,
      senderId: `snd-${uuid()}`,
      target: undefined,
      targetOrigin: null,
    }),
    // Always listen for handshake syn messages. The channel could have
    // disconnected without being able to notify the node, and so need to
    // re-establish the connection.
    invoke: [
      {
        id: 'listen for handshake syn',
        src: 'listen',
        input: listenInputFromContext({
          include: MSG_HANDSHAKE_SYN,
          responseType: 'handshake.syn',
        }),
      },
      {
        id: 'send delivery deadline',
        src: 'sendBackAtInterval',
        input: ({context}) => ({
          event: {type: 'delivery.deadline'},
          interval: context.retryIntervalMs,
        }),
      },
    ],
    on: {
      'request.success': {
        actions: 'remove request',
      },
      'request.failed': {
        actions: 'remove request',
      },
      'request.aborted': {
        actions: 'remove request',
      },
      'delivery.deadline': {
        actions: 'expire pending fetches',
      },
      'handshake.syn': {
        actions: ['set connection config', 'note peer handshake'],
        target: '.handshaking',
      },
      'outbox.remove': {
        actions: 'remove outbox entry',
      },
    },
    initial: 'idle',
    states: {
      idle: {
        entry: [{type: 'emit status', params: {status: 'idle'}}],
        on: {
          post: {
            actions: 'buffer message',
          },
        },
      },
      handshaking: {
        guard: 'hasSource',
        entry: ['send handshake syn ack', {type: 'emit status', params: {status: 'handshaking'}}],
        invoke: [
          {
            id: 'listen for handshake ack',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_HANDSHAKE_ACK,
              count: 1,
              // Override the default `message.received` responseType to prevent
              // buffering the ack message. We transition to the connected state
              // using onDone instead of listening to this event using `on`
              responseType: 'handshake.complete',
            }),
            onDone: 'connected',
          },
          {
            id: 'listen for disconnect',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_DISCONNECT,
              count: 1,
              responseType: 'disconnect',
            }),
          },
          {
            id: 'listen for messages',
            src: 'listen',
            input: listenInputFromContext({
              exclude: [
                MSG_DISCONNECT,
                MSG_DELIVERY_ACK,
                MSG_HANDSHAKE_SYN,
                MSG_HANDSHAKE_ACK,
                MSG_HEARTBEAT,
                MSG_RESPONSE,
              ],
            }),
          },
        ],
        on: {
          'request': {
            actions: 'create request',
          },
          'post': {
            actions: 'buffer message',
          },
          'message.received': {
            actions: 'buffer handshake',
          },
          'disconnect': {
            target: 'idle',
          },
        },
      },
      connected: {
        entry: [
          'process pending handshakes',
          'send pending messages',
          {type: 'emit status', params: {status: 'connected'}},
        ],
        invoke: [
          {
            id: 'listen for messages',
            src: 'listen',
            input: listenInputFromContext({
              exclude: [
                MSG_DISCONNECT,
                MSG_DELIVERY_ACK,
                MSG_HANDSHAKE_SYN,
                MSG_HANDSHAKE_ACK,
                MSG_HEARTBEAT,
                MSG_RESPONSE,
              ],
            }),
          },
          {
            id: 'listen for delivery acks',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_DELIVERY_ACK,
              responseType: 'delivery.ack',
            }),
          },
          {
            id: 'listen for responses',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_RESPONSE,
              responseType: 'response.received',
            }),
          },
          {
            id: 'send delivery retry',
            src: 'sendBackAtInterval',
            input: ({context}) => ({
              event: {type: 'delivery.retry'},
              interval: context.retryIntervalMs,
            }),
          },
          {
            id: 'listen for heartbeat',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_HEARTBEAT,
              responseType: 'heartbeat.received',
            }),
          },
          {
            id: 'listen for disconnect',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_DISCONNECT,
              count: 1,
              responseType: 'disconnect',
            }),
          },
        ],
        on: {
          'request': {
            actions: 'create request',
          },
          'post': {
            actions: 'post message',
          },
          'delivery.ack': {
            actions: 'handle delivery ack',
          },
          'delivery.retry': [
            {
              guard: 'delivery exhausted',
              target: 'idle',
            },
            {
              actions: 'retransmit pending messages',
            },
          ],
          'handshake.syn': [
            {
              // Session probes from a channel that already shares this
              // session are answered in place, without a reconnect. A
              // SYN seen in any other state (re)starts the handshake.
              guard: 'is current session',
              actions: ['set connection config', 'send handshake syn ack'],
            },
            {
              actions: ['set connection config', 'note peer handshake'],
              target: 'handshaking',
            },
          ],
          'response.received': {
            actions: 'handle response',
          },
          'disconnect': {
            target: 'idle',
          },
          'message.received': {
            actions: 'emit received message',
          },
          'heartbeat.received': {
            actions: ['send response', 'emit heartbeat'],
          },
        },
      },
    },
  })
  return nodeMachine
}

/**
 * @public
 */
export const createNode = <TSends extends Message, TReceives extends Message>(
  input: NodeInput,
  machine: NodeActorLogic<TSends, TReceives> = createNodeMachine<TSends, TReceives>(),
): Node<TSends, TReceives> => {
  const actor = createActor(machine, {
    input,
  })

  const eventHandlers: Map<
    string,
    Set<(event: TReceives['data']) => TReceives['response']>
  > = new Map()

  const unhandledMessages: Map<string, Set<ProtocolMessage<Message>>> = new Map()

  const on = <TType extends TReceives['type'], TMessage extends Extract<TReceives, {type: TType}>>(
    type: TType,
    handler: (event: TMessage['data']) => TMessage['response'],
    options?: {replay?: number},
  ) => {
    const handlers = eventHandlers.get(type) || new Set()

    if (!eventHandlers.has(type)) {
      eventHandlers.set(type, handlers)
    }

    // Register the new handler
    handlers.add(handler)

    // Process any unhandled messages for this type
    const unhandledMessagesForType = unhandledMessages.get(type)
    if (unhandledMessagesForType) {
      const replayCount = options?.replay ?? 1
      const messagesToReplay = Array.from(unhandledMessagesForType).slice(-replayCount)

      // Replay messages to the new handler
      messagesToReplay.forEach(({data}) => handler(data))

      // Clear the unhandled messages for this type
      unhandledMessages.delete(type)
    }

    return () => {
      handlers.delete(handler)
    }
  }

  let cachedStatus: Exclude<Status, 'disconnected'>
  const onStatus = (
    handler: (status: Exclude<Status, 'disconnected'>) => void,
    filter?: Exclude<Status, 'disconnected'>,
  ) => {
    const subscription = actor.on(
      'status',
      (event: StatusEmitEvent & {status: Exclude<Status, 'disconnected'>}) => {
        cachedStatus = event.status
        if (filter && event.status !== filter) {
          return
        }

        handler(event.status)
      },
    )

    // Call the handler immediately with the current status, if we have one
    if (cachedStatus) {
      handler(cachedStatus)
    }

    return () => subscription.unsubscribe()
  }

  const post = <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    type: TType,
    data?: TMessage['data'],
  ) => {
    const _data = {type, data} as WithoutResponse<TMessage>
    actor.send({type: 'post', data: _data})
  }

  const fetch = <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    type: TType,
    data?: TMessage['data'],
    options?: {
      responseTimeout?: number
      signal?: AbortSignal
      suppressWarnings?: boolean
    },
  ) => {
    const {responseTimeout = FETCH_TIMEOUT_DEFAULT, signal, suppressWarnings} = options || {}

    const resolvable = createPromiseWithResolvers<TSends['response']>()
    const _data = {type, data} as WithoutResponse<TMessage>
    const messageId = `msg-${uuid()}`

    if (signal) {
      const onAbort = () => {
        resolvable.reject(new Error('Request aborted'))
        actor.send({type: 'outbox.remove', messageId})
      }
      if (signal.aborted) {
        onAbort()
        return resolvable.promise as never
      }
      signal.addEventListener('abort', onAbort, {once: true})
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      resolvable.promise.then(cleanup, cleanup)
    }

    actor.send({
      type: 'post',
      data: _data,
      messageId,
      resolvable,
      options: {responseTimeout, suppressWarnings},
    })
    return resolvable.promise as never
  }

  actor.on('message', ({message}) => {
    const handlers = eventHandlers.get(message.type)

    if (handlers) {
      // Execute all registered handlers for this message type
      handlers.forEach((handler) => handler(message.data))
      return
    }

    // Store unhandled messages for potential replay
    const unhandledMessagesForType = unhandledMessages.get(message.type)
    if (unhandledMessagesForType) {
      if (unhandledMessagesForType.size >= MAX_UNHANDLED_MESSAGES) {
        const oldest = unhandledMessagesForType.values().next().value
        if (oldest) {
          unhandledMessagesForType.delete(oldest)
        }
      }
      unhandledMessagesForType.add(message)
    } else {
      unhandledMessages.set(message.type, new Set([message]))
    }
  })

  const stop = () => {
    actor.stop()
  }

  const start = () => {
    actor.start()
    return stop
  }

  return {
    actor,
    fetch,
    machine,
    on,
    onStatus,
    post,
    start,
    stop,
  }
}
