import {v4 as uuid} from 'uuid'
import {
  and,
  assertEvent,
  assign,
  createActor,
  emit,
  enqueueActions,
  not,
  raise,
  setup,
  type ActorRefFrom,
} from 'xstate'

import {createListenLogic, listenInputFromContext} from './common'
import {
  DELIVERY_PROTOCOL_VERSION,
  DOMAIN,
  FETCH_TIMEOUT_DEFAULT,
  MSG_ACK,
  MSG_DISCONNECT,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HEARTBEAT,
  MSG_RESPONSE,
} from './constants'
import {
  acknowledge,
  append,
  backoff,
  createInbox,
  createOutbox,
  drain,
  inFlight,
  readSession,
  receive,
  switchInboxPeer,
  transmit,
  unacknowledged,
  withdraw,
  type Inbox,
  type Outbox,
  type Sequenced,
} from './delivery'
import {createRequestMachine, type RequestActorRef} from './request'
import type {
  BufferAddedEmitEvent,
  BufferFlushedEmitEvent,
  HeartbeatEmitEvent,
  HeartbeatMessage,
  Message,
  MessageEmitEvent,
  OutgoingMessage,
  ProtocolMessage,
  RequestData,
  Status,
  StatusEmitEvent,
  WithoutResponse,
} from './types'
import {createPromiseWithResolvers} from './util'

/**
 * @public
 */
export interface NodeInput {
  name: string
  connectTo: string
  domain?: string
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

interface NodeRequestOptions {
  responseTimeout?: number
  signal?: AbortSignal
  suppressWarnings?: boolean
}

/**
 * @public
 */
export type Node<TSends extends Message, TReceives extends Message> = {
  actor: NodeActor<TSends, TReceives>
  fetch: <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    ...params:
      | (TMessage['data'] extends undefined ? [TType] : never)
      | [TType, TMessage['data']]
      | [TType, TMessage['data'], NodeRequestOptions]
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
 * A message retained by a node until acknowledged, along with the pending
 * response of a fetch.
 * @public
 */
export interface NodeOutgoingMessage<TSends extends Message> extends OutgoingMessage {
  resolvable?: PromiseWithResolvers<TSends['response']>
  options?: NodeRequestOptions
}

// Messages of the main window that a node may announce itself to. Announcements
// carry no data, and old controllers ignore them.
const announcementTargets = (): Set<MessageEventSource> => {
  const targets = new Set<MessageEventSource>()
  if (typeof window === 'undefined') {
    return targets
  }
  if (window.parent && window.parent !== window) {
    targets.add(window.parent)
  }
  if (window.opener) {
    targets.add(window.opener)
  }
  return targets
}

// Only the first transmission of a fetch awaits its response, retransmissions
// reuse its message id so the response resolves the original request
const toRequest =
  <TSends extends Message>(first: boolean) =>
  ({seq, message}: Sequenced<NodeOutgoingMessage<TSends>>): RequestData<TSends> => {
    const {resolvable, options, ...rest} = message
    return first && resolvable
      ? {...rest, seq, expectResponse: true, resolvable, options}
      : {...rest, seq}
  }

const MESSAGE_EXCLUDES = [
  MSG_ACK,
  MSG_DISCONNECT,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HANDSHAKE_ACK,
  MSG_HEARTBEAT,
]

/**
 * @public
 */
export const createNodeMachine = <
  TSends extends Message, // Sends
  TReceives extends Message, // Receives
  TSendsWithoutResponse extends WithoutResponse<TSends> = WithoutResponse<TSends>,
>() => {
  const nodeMachine = setup({
    types: {} as {
      children: {
        'listen for acks': 'listen'
        'listen for disconnect': 'listen'
        'listen for handshake ack': 'listen'
        'listen for handshake syn': 'listen'
        'listen for heartbeat': 'listen'
        'listen for messages': 'listen'
      }
      context: {
        /** Consecutive announcements or handshake replies without a response */
        attempts: number
        buffer: Array<{
          data: TSendsWithoutResponse
          resolvable?: PromiseWithResolvers<TSends['response']>
          options?: {
            signal?: AbortSignal
            suppressWarnings?: boolean
          }
        }>
        channelId: string | null
        connectTo: string
        domain: string
        // The handshake buffer is a workaround to maintain backwards
        // compatibility with the Sanity channels package, which may incorrectly
        // send buffered messages _before_ it completes the handshake (i.e.
        // sends an ack message). It should be removed in the next major.
        handshakeBuffer: Array<{
          type: 'message.received'
          message: MessageEvent<ProtocolMessage<TReceives>>
        }>
        inbox: Inbox<ProtocolMessage<TReceives>>
        inboxHistory: Map<string, number>
        instanceId: string
        name: string
        outbox: Outbox<NodeOutgoingMessage<TSends>>
        /** Reliable delivery protocol version negotiated with the current peer */
        protocol: number | undefined
        requests: Array<RequestActorRef<TSends>>
        retransmits: number
        target: MessageEventSource | undefined
        targetOrigin: string | null
      }
      emitted:
        | BufferAddedEmitEvent<TSendsWithoutResponse>
        | BufferFlushedEmitEvent<TSendsWithoutResponse>
        | HeartbeatEmitEvent
        | MessageEmitEvent<TReceives>
        | (StatusEmitEvent & {status: Exclude<Status, 'disconnected'>})
      events:
        | {type: 'ack.received'; message: MessageEvent<ProtocolMessage>}
        | {type: 'heartbeat.received'; message: MessageEvent<ProtocolMessage<HeartbeatMessage>>}
        | {type: 'message.received'; message: MessageEvent<ProtocolMessage<TReceives>>}
        | {type: 'handshake.syn'; message: MessageEvent<ProtocolMessage<TReceives>>}
        | {
            type: 'post'
            data: TSendsWithoutResponse
            resolvable?: PromiseWithResolvers<TSends['response']>
            options?: NodeRequestOptions
          }
        | {type: 'request.aborted'; requestId: string}
        | {type: 'request.failed'; requestId: string}
        | {
            type: 'request.success'
            requestId: string
            response: TSends['response'] | null
            responseTo: string | undefined
          }
        | {type: 'request'; data: RequestData<TSends> | RequestData<TSends>[]} // @todo align with 'post' type
        | {type: 'retransmit.reset'}
        | {type: 'fetch.aborted'; resolvable: PromiseWithResolvers<TSends['response']>}
      input: NodeInput
    },
    actors: {
      requestMachine: createRequestMachine<TSends>(),
      listen: createListenLogic(),
    },
    actions: {
      'announce': assign({
        requests: ({context, self, spawn}) => {
          const sources = announcementTargets()
          if (!sources.size) {
            return context.requests
          }
          const request = spawn('requestMachine', {
            id: `req-${uuid()}`,
            input: {
              channelId: context.channelId ?? '',
              domain: context.domain,
              from: context.name,
              instanceId: context.instanceId,
              parentRef: self,
              protocol: DELIVERY_PROTOCOL_VERSION,
              sources,
              targetOrigin: '*',
              to: context.connectTo,
              type: MSG_HEARTBEAT,
            },
          })
          return [...context.requests, request]
        },
      }),
      'buffer handshake': assign({
        handshakeBuffer: ({event, context}) => {
          assertEvent(event, 'message.received')
          return [...context.handshakeBuffer, event]
        },
      }),
      'buffer message': enqueueActions(({enqueue: enqueueAction, event}) => {
        assertEvent(event, 'post')
        enqueueAction.assign({
          buffer: ({context}) => [
            ...context.buffer,
            {
              data: event.data,
              resolvable: event.resolvable,
              options: event.options,
            },
          ],
          outbox: ({context}) =>
            append(context.outbox, {
              ...event.data,
              id: `msg-${uuid()}`,
              resolvable: event.resolvable,
              options: event.options,
            }),
        })
        enqueueAction.emit({
          type: 'buffer.added',
          message: event.data,
        } satisfies BufferAddedEmitEvent<TSendsWithoutResponse>)
      }),
      'enqueue message': assign({
        outbox: ({context, event}) => {
          assertEvent(event, 'post')
          return append(context.outbox, {
            ...event.data,
            id: `msg-${uuid()}`,
            resolvable: event.resolvable,
            options: event.options,
          })
        },
      }),
      'transmit': enqueueActions(({context, enqueue: enqueueAction}) => {
        const {outbox, transmitted} = transmit(context.outbox)
        if (!transmitted.length) return
        enqueueAction.assign({outbox})
        enqueueAction.raise({type: 'request', data: transmitted.map(toRequest<TSends>(true))})
      }),
      'retransmit': enqueueActions(({context, enqueue: enqueueAction}) => {
        enqueueAction.assign({retransmits: context.retransmits + 1})
        enqueueAction.raise({
          type: 'request',
          data: inFlight(context.outbox).map(toRequest<TSends>(false)),
        })
      }),
      'flush': enqueueActions(({context, enqueue: enqueueAction}) => {
        if (context.protocol) {
          // The peer may be a new instance, so everything unacknowledged is resent
          const {outbox, transmitted} = transmit(context.outbox)
          enqueueAction.assign({outbox, retransmits: 0})
          enqueueAction.raise({
            type: 'request',
            data: [
              ...inFlight(context.outbox).map(toRequest<TSends>(false)),
              ...transmitted.map(toRequest<TSends>(true)),
            ],
          })
        } else {
          const {outbox, drained} = drain(context.outbox)
          enqueueAction.assign({outbox, retransmits: 0})
          enqueueAction.raise({
            type: 'request',
            data: drained.map(({seq, message, transmitted}) => {
              const {seq: _, ...request} = toRequest<TSends>(!transmitted)({seq, message})
              return request
            }),
          })
        }
        enqueueAction.emit({
          type: 'buffer.flushed',
          messages: context.buffer.map(({data}) => data),
        } satisfies BufferFlushedEmitEvent<TSendsWithoutResponse>)
        enqueueAction.assign({buffer: []})
      }),
      'establish session': assign(({context, event}) => {
        assertEvent(event, 'handshake.syn')
        const session = readSession(event.message.data, event.message.data.channelId)
        if (!session?.reliable) {
          return {protocol: undefined}
        }
        const {inbox, history} = switchInboxPeer(
          context.inbox,
          context.inboxHistory,
          session.peer,
          session.start,
        )
        return {protocol: session.protocol, inbox, inboxHistory: history}
      }),
      'receive message': enqueueActions(({context, enqueue: enqueueAction, event}) => {
        assertEvent(event, 'message.received')
        const message = event.message.data
        const {inbox, delivered} = receive(context.inbox, message.seq!, message)
        enqueueAction.assign({inbox})
        for (const deliveredMessage of delivered) {
          if (deliveredMessage.type !== MSG_RESPONSE) {
            enqueueAction.emit({type: 'message', message: deliveredMessage})
          }
        }
        enqueueAction.raise({type: 'request', data: {type: MSG_ACK, ack: inbox.next}})
      }),
      'process ack': enqueueActions(({context, enqueue: enqueueAction, event}) => {
        assertEvent(event, 'ack.received')
        const {outbox, progressed} = acknowledge(context.outbox, event.message.data.ack!)
        if (!progressed) return
        const next = transmit(outbox)
        enqueueAction.assign({outbox: next.outbox, retransmits: 0})
        enqueueAction.raise({type: 'retransmit.reset'})
        if (next.transmitted.length) {
          enqueueAction.raise({
            type: 'request',
            data: next.transmitted.map(toRequest<TSends>(true)),
          })
        }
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
                ack: request.ack,
                channelId: context.channelId!,
                data: request.data,
                domain: context.domain!,
                expectResponse: request.expectResponse,
                from: context.name,
                id: request.id,
                instanceId: context.protocol ? context.instanceId : undefined,
                parentRef: self,
                protocol: request.protocol,
                resolvable: request.resolvable,
                responseTimeout: request.options?.responseTimeout,
                responseTo: request.responseTo,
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
      'emit received message': enqueueActions(({enqueue}) => {
        enqueue.emit(({event}) => {
          assertEvent(event, 'message.received')
          return {
            type: 'message',
            message: event.message.data,
          }
        })
      }),
      'emit status': emit((_, params: {status: Exclude<Status, 'disconnected'>}) => {
        return {
          type: 'status',
          status: params.status,
        } satisfies StatusEmitEvent & {status: Exclude<Status, 'disconnected'>}
      }),
      'post message': raise(({event}) => {
        assertEvent(event, 'post')
        return {
          type: 'request' as const,
          data: {
            data: event.data.data,
            expectResponse: event.resolvable ? true : false,
            type: event.data.type,
            resolvable: event.resolvable,
            options: event.options,
          },
        }
      }),
      'process pending handshakes': enqueueActions(({context, enqueue}) => {
        context.handshakeBuffer.forEach((event) => enqueue.raise(event))
        enqueue.assign({
          handshakeBuffer: [],
        })
      }),
      // Aborted fetches are only withdrawn while they were never transmitted,
      // afterwards the request stops awaiting the response
      'withdraw message': enqueueActions(({context, enqueue: enqueueAction, event}) => {
        assertEvent(event, 'fetch.aborted')
        const {outbox, withdrawn} = withdraw(
          context.outbox,
          ({resolvable}) => resolvable === event.resolvable,
        )
        if (!withdrawn) return
        enqueueAction.assign({
          outbox,
          buffer: context.buffer.filter(({resolvable}) => resolvable !== event.resolvable),
        })
        enqueueAction(() => withdrawn.resolvable?.reject(new Error('Request aborted')))
      }),
      'remove request': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, ['request.success', 'request.failed', 'request.aborted'])
        enqueue.stopChild(event.requestId)
        enqueue.assign({requests: context.requests.filter(({id}) => id !== event.requestId)})
      }),
      'reset attempts': assign({attempts: 0}),
      'increment attempts': assign({attempts: ({context}) => context.attempts + 1}),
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
        type: 'request' as const,
        data: context.protocol
          ? {
              type: MSG_HANDSHAKE_SYN_ACK,
              protocol: DELIVERY_PROTOCOL_VERSION,
              seq: unacknowledged(context.outbox),
            }
          : {type: MSG_HANDSHAKE_SYN_ACK},
      })),
      'set connection config': assign({
        channelId: ({event}) => {
          assertEvent(event, 'handshake.syn')
          return event.message.data.channelId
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
      'has source': ({event}) => {
        assertEvent(event, 'handshake.syn')
        return !!event.message.source
      },
      'has reliable delivery': ({context}) => !!context.protocol,
      'has unacknowledged messages': ({context}) => inFlight(context.outbox).length > 0,
      'is from peer': ({context, event}) => {
        assertEvent(event, ['message.received', 'ack.received'])
        return !!context.protocol && event.message.data.channelId === context.channelId
      },
      // Nodes that share a name all receive the acknowledgements of a connection
      'is for this node': ({context, event}) => {
        assertEvent(event, 'ack.received')
        const {instanceId} = event.message.data
        return instanceId === undefined || instanceId === context.instanceId
      },
      // A handshake that can't start a session must not replace the current one
      'is handshake': ({event}) => {
        assertEvent(event, 'handshake.syn')
        return !!readSession(event.message.data, event.message.data.channelId)
      },
      'is response': ({event}) => {
        assertEvent(event, 'message.received')
        return event.message.data.type === MSG_RESPONSE
      },
      'is sequenced': ({event}) => {
        assertEvent(event, 'message.received')
        return typeof event.message.data.seq === 'number'
      },
    },
    delays: {
      retransmitTimeout: ({context}) => backoff(context.retransmits),
      retryTimeout: ({context}) => backoff(context.attempts),
    },
  }).createMachine({
    id: 'node',
    context: ({input}) => ({
      attempts: 0,
      buffer: [],
      channelId: null,
      connectTo: input.connectTo,
      domain: input.domain ?? DOMAIN,
      handshakeBuffer: [],
      inbox: createInbox(),
      inboxHistory: new Map(),
      instanceId: `node-${uuid()}`,
      name: input.name,
      outbox: createOutbox(),
      protocol: undefined,
      requests: [],
      retransmits: 0,
      target: undefined,
      targetOrigin: null,
    }),
    // Always listen for handshake syn messages. The channel could have
    // disconnected without being able to notify the node, and so need to
    // re-establish the connection.
    invoke: {
      id: 'listen for handshake syn',
      src: 'listen',
      input: listenInputFromContext({
        include: MSG_HANDSHAKE_SYN,
        responseType: 'handshake.syn',
      }),
    },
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
      'fetch.aborted': {
        actions: 'withdraw message',
      },
      'handshake.syn': {
        guard: and(['has source', 'is handshake']),
        actions: ['set connection config', 'establish session'],
        target: '.handshaking',
      },
    },
    initial: 'idle',
    states: {
      idle: {
        entry: ['reset attempts', {type: 'emit status', params: {status: 'idle'}}],
        on: {
          post: [
            {
              // Announce right away when the first message is buffered
              guard: ({context}) => !context.outbox.entries.length,
              actions: ['buffer message', 'reset attempts'],
              target: '.announcing',
            },
            {
              actions: 'buffer message',
            },
          ],
        },
        // Controllers handshake again when a node announces itself, which
        // recovers connections a reloaded node can't otherwise reach. Nodes
        // keep announcing with backoff until a controller responds.
        initial: 'announcing',
        states: {
          announcing: {
            entry: 'announce',
            always: 'waiting',
          },
          waiting: {
            after: {
              retryTimeout: {
                actions: 'increment attempts',
                target: 'announcing',
              },
            },
          },
        },
      },
      handshaking: {
        entry: [
          'reset attempts',
          'send handshake syn ack',
          {type: 'emit status', params: {status: 'handshaking'}},
        ],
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
              exclude: MESSAGE_EXCLUDES,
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
          'message.received': [
            {
              // Sequenced messages from the peer mean it completed the
              // handshake, even if its ack was lost
              guard: 'is from peer',
              actions: 'buffer handshake',
              target: 'connected',
            },
            {
              actions: 'buffer handshake',
            },
          ],
          'disconnect': {
            target: 'idle',
          },
        },
        // Repeat the syn-ack in case it, or the ack replying to it, was lost
        initial: 'waiting',
        states: {
          waiting: {
            after: {
              retryTimeout: {
                guard: 'has reliable delivery',
                actions: ['increment attempts', 'send handshake syn ack'],
                target: 'waiting',
                reenter: true,
              },
            },
          },
        },
      },
      connected: {
        entry: [
          'process pending handshakes',
          'flush',
          {type: 'emit status', params: {status: 'connected'}},
        ],
        invoke: [
          {
            id: 'listen for messages',
            src: 'listen',
            input: listenInputFromContext({
              exclude: MESSAGE_EXCLUDES,
            }),
          },
          {
            id: 'listen for acks',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_ACK,
              responseType: 'ack.received',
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
          'post': [
            {
              guard: 'has reliable delivery',
              actions: ['enqueue message', 'transmit'],
            },
            {
              actions: 'post message',
            },
          ],
          'disconnect': {
            target: 'idle',
          },
          'message.received': [
            {
              guard: and(['is sequenced', 'is from peer']),
              actions: 'receive message',
            },
            {
              // Sequenced messages from other peers are not acknowledged
              guard: 'is sequenced',
            },
            {
              // Unsequenced responses are handled by the requests awaiting them
              guard: 'is response',
            },
            {
              actions: ['send response', 'emit received message'],
            },
          ],
          'ack.received': {
            guard: and(['is from peer', 'is for this node']),
            actions: 'process ack',
          },
          'heartbeat.received': {
            actions: ['send response', 'emit heartbeat'],
          },
        },
        initial: 'retransmit',
        states: {
          retransmit: {
            initial: 'idle',
            states: {
              idle: {
                always: {
                  guard: 'has unacknowledged messages',
                  target: 'armed',
                },
              },
              armed: {
                always: {
                  guard: not('has unacknowledged messages'),
                  target: 'idle',
                },
                on: {
                  'retransmit.reset': {
                    target: 'armed',
                    reenter: true,
                  },
                },
                after: {
                  retransmitTimeout: {
                    actions: 'retransmit',
                    target: 'armed',
                    reenter: true,
                  },
                },
              },
            },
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

  let cachedStatus: Exclude<Status, 'disconnected'> | undefined
  actor.on('status', (event: StatusEmitEvent & {status: Exclude<Status, 'disconnected'>}) => {
    cachedStatus = event.status
  })
  const onStatus = (
    handler: (status: Exclude<Status, 'disconnected'>) => void,
    filter?: Exclude<Status, 'disconnected'>,
  ) => {
    const subscription = actor.on(
      'status',
      (event: StatusEmitEvent & {status: Exclude<Status, 'disconnected'>}) => {
        if (filter && event.status !== filter) {
          return
        }

        handler(event.status)
      },
    )

    // Call the handler immediately with the current status, if it matches the filter
    if (cachedStatus && (!filter || cachedStatus === filter)) {
      handler(cachedStatus)
    }

    return () => subscription.unsubscribe()
  }

  const post = <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    type: TType,
    data?: TMessage['data'],
  ) => {
    const _data = structuredClone({type, data} as WithoutResponse<TMessage>)
    actor.send({type: 'post', data: _data})
  }

  const fetch = <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    type: TType,
    data?: TMessage['data'],
    options?: NodeRequestOptions,
  ) => {
    const {responseTimeout = FETCH_TIMEOUT_DEFAULT, signal, suppressWarnings} = options || {}

    const resolvable = createPromiseWithResolvers<TSends['response']>()
    let _data: WithoutResponse<TMessage>
    try {
      _data = structuredClone({type, data} as WithoutResponse<TMessage>)
    } catch (error) {
      resolvable.reject(error)
      return resolvable.promise as never
    }
    // A stopped node drops what it is sent, and would never settle the fetch
    if (actor.getSnapshot().status !== 'active') {
      resolvable.reject(new Error('Request stopped'))
      return resolvable.promise as never
    }
    if (signal?.aborted) {
      resolvable.reject(new Error('Request aborted'))
    } else if (signal) {
      const onAbort = () => {
        if (actor.getSnapshot().status === 'active') {
          actor.send({type: 'fetch.aborted', resolvable})
        }
      }
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, {once: true})
      resolvable.promise.then(cleanup, cleanup)
    }
    if (!signal?.aborted) {
      actor.send({
        type: 'post',
        data: _data,
        resolvable,
        options: {responseTimeout, signal, suppressWarnings},
      })
    }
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
      unhandledMessagesForType.add(message)
    } else {
      unhandledMessages.set(message.type, new Set([message]))
    }
  })

  const stop = () => {
    const {buffer, outbox} = actor.getSnapshot().context
    actor.stop()
    // Messages beyond the delivery window have no request actor to settle them
    const pending = [...buffer, ...outbox.entries.map(({message}) => message)]
    pending.forEach(({resolvable}) => resolvable?.reject(new Error('Request stopped')))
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
