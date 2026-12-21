import {v4 as uuid} from 'uuid'
import {
  assertEvent,
  assign,
  createActor,
  emit,
  enqueueActions,
  fromCallback,
  not,
  raise,
  setup,
  type ActorRefFrom,
  type EventObject,
} from 'xstate'

import {createListenLogic, listenInputFromContext} from './common'
import {
  DELIVERY_PROTOCOL_VERSION,
  DOMAIN,
  HANDSHAKE_INTERVAL,
  INTERNAL_MSG_TYPES,
  MSG_ACK,
  MSG_DISCONNECT,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  MSG_HEARTBEAT,
  MSG_RESPONSE,
  RETRANSMIT_ATTEMPTS,
} from './constants'
import {
  acknowledgeBy,
  append,
  backoff,
  conclude,
  createOutbox,
  drain,
  inFlight,
  joinPeers,
  readSession,
  receive,
  retirePeers,
  transmit,
  unacknowledged,
  type Outbox,
  type Peer,
  type Sequenced,
} from './delivery'
import {createRequestMachine, type RequestActorRef} from './request'
import type {
  BufferAddedEmitEvent,
  BufferFlushedEmitEvent,
  Message,
  MessageEmitEvent,
  OutgoingMessage,
  ProtocolMessage,
  RequestData,
  Status,
  StatusEmitEvent,
  WithoutResponse,
} from './types'

/**
 * @public
 */
export type ConnectionActorLogic<TSends extends Message, TReceives extends Message> = ReturnType<
  typeof createConnectionMachine<TSends, TReceives>
>
/**
 * @public
 */
export type ConnectionActor<TSends extends Message, TReceives extends Message> = ActorRefFrom<
  ReturnType<typeof createConnectionMachine<TSends, TReceives>>
>

/**
 * @public
 */
export type Connection<TSends extends Message = Message, TReceives extends Message = Message> = {
  actor: ConnectionActor<TSends, TReceives>
  connect: () => void
  disconnect: () => void
  id: string
  name: string
  machine: ReturnType<typeof createConnectionMachine<TSends, TReceives>>
  on: <TType extends TReceives['type'], TMessage extends Extract<TReceives, {type: TType}>>(
    type: TType,
    handler: (data: TMessage['data']) => Promise<TMessage['response']> | TMessage['response'],
  ) => () => void
  onStatus: (handler: (status: Status) => void, filter?: Status) => () => void
  post: <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    ...params: (TMessage['data'] extends undefined ? [TType] : never) | [TType, TMessage['data']]
  ) => void
  setTarget: (target: MessageEventSource) => void
  start: () => () => void
  stop: () => void
  target: MessageEventSource | undefined
}

/**
 * @public
 */
export interface ConnectionInput {
  connectTo: string
  domain?: string
  heartbeat?: boolean
  name: string
  id?: string
  target?: MessageEventSource
  targetOrigin: string
}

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

const toRequest = <TSends extends Message>({
  seq,
  message,
}: Sequenced<OutgoingMessage>): RequestData<TSends> => ({...message, seq})

/**
 * @public
 */
export const createConnectionMachine = <
  TSends extends Message, // Sends
  TReceives extends Message, // Receives
  TSendsWithoutResponse extends WithoutResponse<TSends> = WithoutResponse<TSends>,
>() => {
  const connectionMachine = setup({
    types: {} as {
      children: {
        'listen for acks': 'listen'
        'listen for handshake': 'listen'
        'listen for heartbeat': 'listen'
        'listen for messages': 'listen'
        'send heartbeat': 'sendBackAtInterval'
        'send syn': 'sendBackAtInterval'
      }
      context: {
        buffer: Array<TSendsWithoutResponse>
        channelId: string
        connectTo: string
        domain: string
        heartbeat: boolean
        id: string
        /** Receive progress of the node instances that took part in earlier sessions */
        inboxHistory: Map<string, number>
        name: string
        /**
         * Reliable delivery protocol version that handshakes advertise. Nodes
         * that speak a version of it that is no longer spoken only do without
         * when none is advertised, to every node with the name connected to.
         */
        offer: number | undefined
        outbox: Outbox<OutgoingMessage>
        /**
         * Node instances taking part in the session. Nodes that share a name
         * in the target window all receive what is sent, and each sequences
         * its own messages.
         */
        peers: Map<string, Peer<ProtocolMessage<TReceives>>>
        /** Reliable delivery protocol version messages are sent with */
        protocol: number | undefined
        requests: Array<RequestActorRef<TSends>>
        retransmits: number
        target: MessageEventSource | undefined
        targetOrigin: string
      }
      emitted:
        | BufferAddedEmitEvent<TSendsWithoutResponse>
        | BufferFlushedEmitEvent<TSendsWithoutResponse>
        | MessageEmitEvent<TReceives>
        | StatusEmitEvent
      events:
        | {type: 'connect'}
        | {type: 'disconnect'}
        | {type: 'heartbeat'}
        | {type: 'message.received'; message: MessageEvent<ProtocolMessage<TReceives>>}
        | {type: 'ack.received'; message: MessageEvent<ProtocolMessage>}
        | {type: 'heartbeat.received'; message: MessageEvent<ProtocolMessage>}
        | {type: 'syn-ack.received'; message: MessageEvent<ProtocolMessage>}
        | {type: 'post'; data: TSendsWithoutResponse}
        | {type: 'response'; respondTo: string; data: Pick<TSends, 'response'>}
        | {type: 'request.aborted'; requestId: string}
        | {type: 'request.failed'; requestId: string}
        | {
            type: 'request.success'
            requestId: string
            response: TSends['response'] | null
            responseTo: string | undefined
          }
        | {type: 'request'; data: RequestData<TSends> | RequestData<TSends>[]}
        | {type: 'retransmit.reset'}
        | {type: 'syn'}
        | {type: 'target.set'; target: MessageEventSource}
      input: ConnectionInput
    },
    actors: {
      requestMachine: createRequestMachine<TSends>(),
      listen: createListenLogic(),
      sendBackAtInterval,
    },
    actions: {
      'buffer message': enqueueActions(({enqueue: enqueueAction, event}) => {
        assertEvent(event, 'post')
        enqueueAction.assign({
          buffer: ({context}) => [...context.buffer, event.data],
          outbox: ({context}) => append(context.outbox, {...event.data, id: `msg-${uuid()}`}),
        })
        enqueueAction.emit({
          type: 'buffer.added',
          message: event.data,
        } satisfies BufferAddedEmitEvent<TSendsWithoutResponse>)
      }),
      'enqueue message': assign({
        outbox: ({context, event}) => {
          assertEvent(event, 'post')
          return append(context.outbox, {...event.data, id: `msg-${uuid()}`})
        },
      }),
      'enqueue response': assign({
        outbox: ({context, event}) => {
          assertEvent(event, 'response')
          return append(context.outbox, {
            id: `msg-${uuid()}`,
            type: MSG_RESPONSE,
            data: event.data,
            responseTo: event.respondTo,
          })
        },
      }),
      'transmit': enqueueActions(({context, enqueue: enqueueAction}) => {
        const {outbox, transmitted} = transmit(context.outbox)
        if (!transmitted.length) return
        enqueueAction.assign({outbox})
        enqueueAction.raise({type: 'request', data: transmitted.map(toRequest<TSends>)})
      }),
      'retransmit': enqueueActions(({context, enqueue: enqueueAction}) => {
        enqueueAction.assign({retransmits: context.retransmits + 1})
        enqueueAction.raise({
          type: 'request',
          data: inFlight(context.outbox).map(toRequest<TSends>),
        })
      }),
      'flush': enqueueActions(({context, enqueue: enqueueAction}) => {
        if (context.protocol) {
          // The peer may be a new instance, so everything unacknowledged is resent
          const {outbox, transmitted} = transmit(context.outbox)
          enqueueAction.assign({outbox, retransmits: 0})
          enqueueAction.raise({
            type: 'request',
            data: [...inFlight(context.outbox), ...transmitted].map(toRequest<TSends>),
          })
        } else {
          const {outbox, drained} = drain(context.outbox)
          enqueueAction.assign({outbox, retransmits: 0})
          enqueueAction.raise({
            type: 'request',
            data: drained.map(({message}) => message),
          })
        }
        enqueueAction.emit({
          type: 'buffer.flushed',
          messages: context.buffer,
        } satisfies BufferFlushedEmitEvent<TSendsWithoutResponse>)
        enqueueAction.assign({buffer: []})
      }),
      // The first reply to a handshake decides how messages are sent
      'establish session': assign(({context, event}) => {
        assertEvent(event, 'syn-ack.received')
        const session = readSession(event.message.data, event.message.data.instanceId)
        if (!session?.reliable) {
          return {protocol: undefined}
        }
        const {peers, history} = joinPeers(
          context.peers,
          context.inboxHistory,
          session.peer,
          session.start,
          unacknowledged(context.outbox),
        )
        return {protocol: session.protocol, peers, inboxHistory: history}
      }),
      // Every node with the name connected to replies to a handshake, and a
      // repeated reply may be the first to tell where a node sends from
      'welcome peer': assign(({context, event}) => {
        assertEvent(event, 'syn-ack.received')
        const session = readSession(event.message.data, event.message.data.instanceId)
        if (!session?.reliable) {
          return {}
        }
        const {peers, history} = joinPeers(
          context.peers,
          context.inboxHistory,
          session.peer,
          session.start,
          unacknowledged(context.outbox),
        )
        return {peers, inboxHistory: history}
      }),
      // Every node received what was transmitted with the protocol, and would
      // receive it twice if it was sent again without it
      'withdraw offer': assign({
        offer: undefined,
        outbox: ({context}) => conclude(context.outbox),
      }),
      'renew offer': assign({offer: DELIVERY_PROTOCOL_VERSION}),
      // A node that speaks the protocol started, which may have replaced the
      // ones that don't
      'read announcement': assign(({event}) => {
        assertEvent(event, 'heartbeat.received')
        const {protocol} = event.message.data
        return typeof protocol === 'number' && protocol >= DELIVERY_PROTOCOL_VERSION
          ? {offer: DELIVERY_PROTOCOL_VERSION}
          : {}
      }),
      'retire peers': assign(({context}) => ({
        inboxHistory: retirePeers(context.peers, context.inboxHistory),
        peers: new Map(),
      })),
      'receive message': enqueueActions(({context, enqueue: enqueueAction, event}) => {
        assertEvent(event, 'message.received')
        const message = event.message.data
        const instanceId = message.instanceId!
        const peer = context.peers.get(instanceId)!
        const {inbox, delivered} = receive(peer.inbox, message.seq!, message)
        enqueueAction.assign({peers: new Map(context.peers).set(instanceId, {...peer, inbox})})
        for (const deliveredMessage of delivered) {
          if (deliveredMessage.type !== MSG_RESPONSE) {
            enqueueAction.emit({type: 'message', message: deliveredMessage})
          }
        }
        // Every node receives the acknowledgement, which is for this one only
        enqueueAction.raise({
          type: 'request',
          data: {type: MSG_ACK, ack: inbox.next, instanceId},
        })
      }),
      'process ack': enqueueActions(({context, enqueue: enqueueAction, event}) => {
        assertEvent(event, 'ack.received')
        const {ack, instanceId} = event.message.data
        const {outbox, peers, progressed} = acknowledgeBy(
          context.outbox,
          context.peers,
          instanceId!,
          ack!,
        )
        enqueueAction.assign({peers})
        if (!progressed) return
        const next = transmit(outbox)
        enqueueAction.assign({outbox: next.outbox, retransmits: 0})
        enqueueAction.raise({type: 'retransmit.reset'})
        if (next.transmitted.length) {
          enqueueAction.raise({type: 'request', data: next.transmitted.map(toRequest<TSends>)})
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
                channelId: context.channelId,
                data: request.data,
                domain: context.domain,
                expectResponse: request.expectResponse,
                from: context.name,
                id: request.id,
                instanceId: request.instanceId,
                parentRef: self,
                protocol: request.protocol,
                responseTo: request.responseTo,
                seq: request.seq,
                sources: context.target!,
                targetOrigin: context.targetOrigin,
                to: context.connectTo,
                type: request.type,
              },
            })
          })
          return [...context.requests, ...requests]
        },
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
      'emit status': emit((_, params: {status: Status}) => {
        return {
          type: 'status',
          status: params.status,
        } satisfies StatusEmitEvent
      }),
      'post message': raise(({event}) => {
        assertEvent(event, 'post')
        return {
          type: 'request' as const,
          data: {
            data: event.data.data,
            expectResponse: true,
            type: event.data.type,
          },
        }
      }),
      'remove request': enqueueActions(({context, enqueue, event}) => {
        assertEvent(event, ['request.success', 'request.failed', 'request.aborted'])
        enqueue.stopChild(event.requestId)
        enqueue.assign({requests: context.requests.filter(({id}) => id !== event.requestId)})
      }),
      'respond': raise(({event}) => {
        assertEvent(event, 'response')
        return {
          type: 'request' as const,
          data: {
            data: event.data,
            type: MSG_RESPONSE,
            responseTo: event.respondTo,
          },
        }
      }),
      'send heartbeat': raise({
        type: 'request',
        data: {type: MSG_HEARTBEAT, expectResponse: true},
      }),
      'send handshake ack': raise({
        type: 'request',
        data: {type: MSG_HANDSHAKE_ACK},
      }),
      'send disconnect': raise(() => {
        return {
          type: 'request' as const,
          data: {type: MSG_DISCONNECT},
        }
      }),
      'send handshake syn': raise(({context}) => ({
        type: 'request' as const,
        data: context.offer
          ? {
              type: MSG_HANDSHAKE_SYN,
              protocol: context.offer,
              seq: unacknowledged(context.outbox),
            }
          : {type: MSG_HANDSHAKE_SYN},
      })),
      'set target': assign({
        offer: DELIVERY_PROTOCOL_VERSION,
        target: ({event}) => {
          assertEvent(event, 'target.set')
          return event.target
        },
      }),
    },
    guards: {
      'has reliable delivery': ({context}) => !!context.protocol,
      'has target': ({context}) => !!context.target,
      'has unacknowledged messages': ({context}) => inFlight(context.outbox).length > 0,
      'is announcement': ({event}) => {
        assertEvent(event, 'heartbeat.received')
        return event.message.data.instanceId !== undefined
      },
      // A handshake that can't start a session must not complete, or replace, one
      'is handshake': ({event}) => {
        assertEvent(event, 'syn-ack.received')
        return !!readSession(event.message.data, event.message.data.instanceId)
      },
      // The reply of a node that takes the protocol advertised to it for a
      // version that is no longer spoken, and expects to be sent messages by it
      'is outdated handshake': ({context, event}) => {
        assertEvent(event, 'syn-ack.received')
        const session = readSession(event.message.data, event.message.data.instanceId)
        return !!context.offer && !!session && !session.reliable && session.outdated
      },
      // A reply to a handshake that advertised the protocol, from before it
      // was withdrawn. Its node replies to the handshake sent since as well.
      'is superseded handshake': ({context, event}) => {
        assertEvent(event, 'syn-ack.received')
        const session = readSession(event.message.data, event.message.data.instanceId)
        return !context.offer && !!session && (session.reliable || session.outdated)
      },
      'is from peer': ({context, event}) => {
        assertEvent(event, ['message.received', 'ack.received'])
        const {channelId, instanceId} = event.message.data
        return (
          channelId === context.channelId &&
          typeof instanceId === 'string' &&
          context.peers.has(instanceId)
        )
      },
      // A node instance that has yet to reply to a handshake, which tells
      // where it sends from. Once the protocol is withdrawn, it is a node that
      // the handshake without it has yet to reach, and sends again after it.
      'is from unknown peer': ({context, event}) => {
        assertEvent(event, ['message.received', 'ack.received'])
        const {channelId, instanceId} = event.message.data
        return !!context.offer && channelId === context.channelId && instanceId !== undefined
      },
      'is sequenced': ({event}) => {
        assertEvent(event, 'message.received')
        return typeof event.message.data.seq === 'number'
      },
      'should handshake again': ({context}) => context.retransmits >= RETRANSMIT_ATTEMPTS,
      'should send heartbeats': ({context}) => context.heartbeat,
    },
    delays: {
      retransmitTimeout: ({context}) => backoff(context.retransmits),
    },
  }).createMachine({
    id: 'connection',
    context: ({input}) => ({
      id: input.id || `${input.name}-${uuid()}`,
      buffer: [],
      channelId: `chn-${uuid()}`,
      connectTo: input.connectTo,
      domain: input.domain ?? DOMAIN,
      heartbeat: input.heartbeat ?? false,
      inboxHistory: new Map(),
      name: input.name,
      offer: DELIVERY_PROTOCOL_VERSION,
      outbox: createOutbox(),
      peers: new Map(),
      protocol: undefined,
      requests: [],
      retransmits: 0,
      target: input.target,
      targetOrigin: input.targetOrigin,
    }),
    on: {
      'target.set': {
        actions: 'set target',
      },
      'request.success': {
        actions: 'remove request',
      },
      'request.failed': {
        actions: 'remove request',
      },
    },
    initial: 'idle',
    states: {
      idle: {
        entry: [{type: 'emit status', params: {status: 'idle'}}],
        on: {
          connect: {
            target: 'handshaking',
            guard: 'has target',
            actions: 'renew offer',
          },
          post: {
            actions: 'buffer message',
          },
          response: {
            actions: 'enqueue response',
          },
        },
      },
      handshaking: {
        id: 'handshaking',
        entry: ['retire peers', {type: 'emit status', params: {status: 'handshaking'}}],
        invoke: [
          {
            id: 'send syn',
            src: 'sendBackAtInterval',
            input: () => ({
              event: {type: 'syn'},
              interval: HANDSHAKE_INTERVAL,
              immediate: true,
            }),
          },
          {
            id: 'listen for handshake',
            src: 'listen',
            // Keeps listening, since a reply that can't be used is ignored
            input: listenInputFromContext({
              include: MSG_HANDSHAKE_SYN_ACK,
              responseType: 'syn-ack.received',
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
            id: 'listen for messages',
            src: 'listen',
            input: listenInputFromContext({
              exclude: INTERNAL_MSG_TYPES,
            }),
          },
        ],
        on: {
          'syn': {
            actions: 'send handshake syn',
          },
          'heartbeat.received': {
            guard: 'is announcement',
            actions: ['read announcement', 'send handshake syn'],
          },
          'request': {
            actions: 'create request',
          },
          'post': {
            actions: 'buffer message',
          },
          'response': {
            actions: 'enqueue response',
          },
          'syn-ack.received': [
            {
              guard: 'is outdated handshake',
              actions: ['withdraw offer', 'send handshake syn'],
            },
            {
              guard: 'is superseded handshake',
            },
            {
              guard: 'is handshake',
              target: 'connected',
              actions: ['establish session', 'send handshake ack'],
            },
          ],
          // Nodes that don't sequence what they send stay connected until a
          // handshake reaches them, and send a message only once. Sequenced
          // messages are sent again until they are acknowledged.
          'message.received': {
            guard: not('is sequenced'),
            actions: 'emit received message',
          },
          'disconnect': {
            target: 'disconnected',
          },
        },
      },
      connected: {
        type: 'parallel',
        entry: ['flush', {type: 'emit status', params: {status: 'connected'}}],
        invoke: [
          {
            id: 'listen for messages',
            src: 'listen',
            input: listenInputFromContext({
              exclude: INTERNAL_MSG_TYPES,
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
            id: 'listen for handshake',
            src: 'listen',
            input: listenInputFromContext({
              include: MSG_HANDSHAKE_SYN_ACK,
              responseType: 'syn-ack.received',
            }),
          },
        ],
        on: {
          'post': [
            {
              guard: 'has reliable delivery',
              actions: ['enqueue message', 'transmit'],
            },
            {
              actions: 'post message',
            },
          ],
          'request': {
            actions: 'create request',
          },
          'response': [
            {
              guard: 'has reliable delivery',
              actions: ['enqueue response', 'transmit'],
            },
            {
              actions: 'respond',
            },
          ],
          'message.received': [
            {
              guard: not('is sequenced'),
              actions: 'emit received message',
            },
            {
              guard: 'is from peer',
              actions: 'receive message',
            },
            {
              guard: 'is from unknown peer',
              target: '#handshaking',
            },
          ],
          'ack.received': [
            {
              guard: 'is from peer',
              actions: 'process ack',
            },
            {
              guard: 'is from unknown peer',
              target: '#handshaking',
            },
          ],
          // Nodes announce themselves when they start, or lose their connection
          'heartbeat.received': {
            guard: 'is announcement',
            actions: 'read announcement',
            target: '#handshaking',
          },
          // Other nodes reply to the handshake too, and a node that missed the
          // handshake ack repeats its syn-ack
          'syn-ack.received': [
            {
              guard: 'is outdated handshake',
              actions: 'withdraw offer',
              target: '#handshaking',
            },
            {
              guard: 'is superseded handshake',
            },
            {
              guard: 'is handshake',
              actions: ['welcome peer', 'send handshake ack'],
            },
          ],
          'disconnect': {
            target: 'disconnected',
          },
        },
        states: {
          heartbeat: {
            initial: 'checking',
            states: {
              checking: {
                always: {
                  guard: 'should send heartbeats',
                  target: 'sending',
                },
              },
              sending: {
                on: {
                  'heartbeat': {
                    actions: 'send heartbeat',
                  },
                  'request.failed': {
                    actions: 'remove request',
                    target: '#handshaking',
                  },
                },
                invoke: {
                  id: 'send heartbeat',
                  src: 'sendBackAtInterval',
                  input: () => ({
                    event: {type: 'heartbeat'},
                    interval: 2000,
                    immediate: false,
                  }),
                },
              },
            },
          },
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
                  retransmitTimeout: [
                    {
                      guard: 'should handshake again',
                      target: '#handshaking',
                    },
                    {
                      actions: 'retransmit',
                      target: 'armed',
                      reenter: true,
                    },
                  ],
                },
              },
            },
          },
        },
      },
      disconnected: {
        id: 'disconnected',
        entry: ['send disconnect', {type: 'emit status', params: {status: 'disconnected'}}],
        on: {
          request: {
            actions: 'create request',
          },
          post: {
            actions: 'buffer message',
          },
          response: {
            actions: 'enqueue response',
          },
          connect: {
            target: 'handshaking',
            guard: 'has target',
            actions: 'renew offer',
          },
        },
      },
    },
  })

  return connectionMachine
}

/**
 * @public
 */
export const createConnection = <TSends extends Message, TReceives extends Message>(
  input: ConnectionInput,
  machine: ConnectionActorLogic<TSends, TReceives> = createConnectionMachine<TSends, TReceives>(),
): Connection<TSends, TReceives> => {
  const id = input.id || `${input.name}-${uuid()}`
  const actor = createActor(machine, {
    input: {...input, id},
  })

  const eventHandlers: Map<
    string,
    Set<(event: TReceives['data']) => Promise<TReceives['response']> | TReceives['response']>
  > = new Map()

  const unhandledMessages: Map<string, Set<ProtocolMessage<Message>>> = new Map()

  const on = <TType extends TReceives['type'], TMessage extends Extract<TReceives, {type: TType}>>(
    type: TType,
    handler: (data: TMessage['data']) => Promise<TMessage['response']> | TMessage['response'],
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
      messagesToReplay.forEach(async ({data, id}) => {
        const response = await handler(data)
        if (response) {
          let cloned: typeof response
          try {
            cloned = structuredClone(response)
          } catch {
            return
          }
          actor.send({
            type: 'response',
            respondTo: id,
            data: cloned,
          })
        }
      })

      // Clear the unhandled messages for this type
      unhandledMessages.delete(type)
    }

    return () => {
      handlers.delete(handler)
    }
  }

  const connect = () => {
    actor.send({type: 'connect'})
  }

  const disconnect = () => {
    actor.send({type: 'disconnect'})
  }

  const onStatus = (handler: (status: Status) => void, filter?: Status) => {
    const subscription = actor.on('status', (event: StatusEmitEvent & {status: Status}) => {
      if (filter && event.status !== filter) {
        return
      }

      handler(event.status)
    })

    return () => subscription.unsubscribe()
  }

  const setTarget = (target: MessageEventSource) => {
    actor.send({type: 'target.set', target})
  }

  const post = <TType extends TSends['type'], TMessage extends Extract<TSends, {type: TType}>>(
    type: TType,
    data?: TMessage['data'],
  ) => {
    const _data = structuredClone({type, data} as WithoutResponse<TMessage>)
    actor.send({type: 'post', data: _data})
  }

  actor.on('message', async ({message}) => {
    const handlers = eventHandlers.get(message.type)

    if (handlers) {
      // Execute all registered handlers for this message type
      handlers.forEach(async (handler) => {
        const response = await handler(message.data)
        if (response) {
          let cloned: typeof response
          try {
            cloned = structuredClone(response)
          } catch {
            return
          }
          actor.send({type: 'response', respondTo: message.id, data: cloned})
        }
      })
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
    actor.stop()
  }

  const start = () => {
    actor.start()
    return stop
  }

  return {
    actor,
    connect,
    disconnect,
    id,
    name: input.name,
    machine,
    on,
    onStatus,
    post,
    setTarget,
    start,
    stop,
    get target() {
      return actor.getSnapshot().context.target
    },
  }
}

// Helper function to cleanup a connection
export const cleanupConnection: (connection: Connection<Message, Message>) => void = (
  connection,
) => {
  connection.disconnect()
  // Necessary to allow disconnect messages to be sent before the connection
  // actor is stopped
  setTimeout(() => {
    connection.stop()
  }, 0)
}
