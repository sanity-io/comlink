import {EMPTY, filter, fromEvent, map, take, takeUntil, type Observable} from 'rxjs'
import {v4 as uuid} from 'uuid'
import {
  assign,
  fromCallback,
  fromEventObservable,
  sendTo,
  setup,
  type ActorRefFrom,
  type AnyActorRef,
  type AnyEventObject,
} from 'xstate'

import {MSG_RESPONSE, RESPONSE_TIMEOUT_DEFAULT} from './constants'
import type {
  DeliveryMetadata,
  Message,
  MessageData,
  MessageType,
  ProtocolMessage,
  ResponseMessage,
} from './types'

const MAX_TIMEOUT_DELAY = 2 ** 31 - 1

const throwOnEvent =
  <T>(message?: string) =>
  (source: Observable<T>) =>
    source.pipe(
      take(1),
      map(() => {
        throw new Error(message)
      }),
    )

/**
 * @public
 */
export interface RequestMachineContext<TSends extends Message> extends DeliveryMetadata {
  channelId: string
  data: MessageData | undefined
  domain: string
  expectResponse: boolean
  from: string
  id: string
  parentRef: AnyActorRef
  resolvable: PromiseWithResolvers<TSends['response']> | undefined
  response: TSends['response'] | null
  responseTimeout: number | undefined
  responseTo: string | undefined
  signal: AbortSignal | undefined
  suppressWarnings: boolean | undefined
  sources: Set<MessageEventSource>
  targetOrigin: string
  to: string
  type: MessageType
}

/**
 * @public
 */
export type RequestActorRef<TSends extends Message> = ActorRefFrom<
  ReturnType<typeof createRequestMachine<TSends>>
>

/**
 * @public
 */
export const createRequestMachine = <TSends extends Message>() => {
  return setup({
    types: {} as {
      children: {
        'listen for response': 'listen'
      }
      context: RequestMachineContext<TSends>
      // @todo Should response types be specified?
      events: {type: 'message'; data: ProtocolMessage<ResponseMessage>} | {type: 'abort'}
      emitted:
        | {type: 'request.failed'; requestId: string}
        | {type: 'request.aborted'; requestId: string}
        | {
            type: 'request.success'
            requestId: string
            response: MessageData | null
            responseTo: string | undefined
          }
      input: DeliveryMetadata & {
        channelId: string
        data?: TSends['data']
        domain: string
        expectResponse?: boolean
        from: string
        id?: string
        parentRef: AnyActorRef
        resolvable?: PromiseWithResolvers<TSends['response']>
        responseTimeout?: number
        responseTo?: string
        signal?: AbortSignal
        sources: Set<MessageEventSource> | MessageEventSource
        suppressWarnings?: boolean
        targetOrigin: string
        to: string
        type: TSends['type']
      }
      output: {
        requestId: string
        response: TSends['response'] | null
        responseTo: string | undefined
      }
    },
    actors: {
      // Stopping the actor skips exit actions, so a request that is stopped while
      // in flight (e.g. by its parent) must settle its promise on teardown.
      'reject on stop': fromCallback<
        AnyEventObject,
        {requestRef: AnyActorRef; reject: (reason: Error) => void}
      >(({input}) => {
        return () => {
          if (input.requestRef.getSnapshot().status === 'stopped') {
            input.reject(new Error('Request stopped'))
          }
        }
      }),
      'listen': fromEventObservable(
        ({
          input,
        }: {
          input: {
            requestId: string
            sources: Set<MessageEventSource>
            signal?: AbortSignal
          }
        }) => {
          const abortSignal$ = input.signal
            ? fromEvent(input.signal, 'abort').pipe(
                throwOnEvent(`Request ${input.requestId} aborted`),
              )
            : EMPTY

          const messageFilter = (event: MessageEvent<ProtocolMessage<ResponseMessage>>) =>
            event.data?.type === MSG_RESPONSE &&
            event.data?.responseTo === input.requestId &&
            !!event.source &&
            input.sources.has(event.source)

          return fromEvent<MessageEvent<ProtocolMessage<ResponseMessage>>>(window, 'message').pipe(
            filter(messageFilter),
            take(input.sources.size),
            takeUntil(abortSignal$),
          )
        },
      ),
    },
    actions: {
      'send message': ({context}, params: {message: ProtocolMessage}) => {
        const {sources, targetOrigin} = context
        const {message} = params

        sources.forEach((source) => {
          try {
            source.postMessage(message, {targetOrigin})
          } catch {
            // Keep the actor alive so a later cloneable message can still be sent.
          }
        })
      },
      'on success': sendTo(
        ({context}) => context.parentRef,
        ({context, self}) => {
          // A response may carry no data, which must not leave the request pending
          if (context.expectResponse) {
            context.resolvable?.resolve(context.response ?? undefined)
          }
          return {
            type: 'request.success',
            requestId: self.id,
            response: context.response,
            responseTo: context.responseTo,
          }
        },
      ),
      'on fail': sendTo(
        ({context}) => context.parentRef,
        ({context, self}) => {
          if (!context.suppressWarnings) {
            console.warn(
              `[@sanity/comlink] Received no response to message '${context.type}' on client '${context.from}' (ID: '${context.id}').`,
            )
          }
          context.resolvable?.reject(new Error('No response received'))
          return {type: 'request.failed', requestId: self.id}
        },
      ),
      'on abort': sendTo(
        ({context}) => context.parentRef,
        ({context, self}) => {
          context.resolvable?.reject(new Error('Request aborted'))
          return {type: 'request.aborted', requestId: self.id}
        },
      ),
    },
    guards: {
      'expectsResponse': ({context}) => context.expectResponse,
      'is aborted': ({context}) => !!context.signal?.aborted,
    },
    delays: {
      initialTimeout: 0,
      // Longer delays overflow `setTimeout`, which then fires immediately
      responseTimeout: ({context}) =>
        Math.min(context.responseTimeout ?? RESPONSE_TIMEOUT_DEFAULT, MAX_TIMEOUT_DELAY),
    },
  }).createMachine({
    /** @xstate-layout N4IgpgJg5mDOIC5QAoC2BDAxgCwJYDswBKAOlwgBswBiAD1gBd0GwT0AzFgJ2QNwdzoKAFVyowAewCuDItTRY8hUuSoBtAAwBdRKAAOE2P1wT8ukLUQBGAEwBWEgBYAnK+eOAzB7sB2DzY8rABoQAE9rDQc3V0cNTw8fAA4NHwBfVJCFHAJiElgwfAgCKGpNHSQQAyMBU3NLBDsrDxI7DTaAjQA2OOcNDxDwhHsNJx9Ou0TOq2cJxP9HdMyMbOU8gqL8ErUrcv1DY1qK+sbm1vaPLp6+gcRnGydo9wDGycWQLKVc9AB3dGNN6jiWCwdAwMrmKoHMxHRCJRKOEiJHwuZKBZwXKzBMKIGyYkhtAkXOweTqOHw2RJvD45Ug-P4CAH0JgsNicMA8LhwAz4fKicTSWTyZafWm-f5QcEVSE1aGgepwhFIlF9aYYrGDC4+JzEppjGzOUkeGbpDIgfASCBwczU5QQ-YyuqIAC0nRuCBd+IJXu9KSpwppZEoYDt1RMsosiEcNjdVjiJEeGisiSTHkcVgWpptuXyhWKIahjqGzi1BqRJINnVcdkcbuTLS9VYC8ISfsUAbp4vzDphCHJIyjBvJNlxNmRNexQ3sJGH43GPj8jWJrZWuXYfyoEC7YcLsbrgRsjkcvkmdgNbopVhIPhVfnsh8ClMz-tWsCkmEwcHgUvt257u8v+6Hse4xnhOdZnImVidPqCRNB4JqpEAA */
    context: ({input}) => {
      return {
        channelId: input.channelId,
        data: input.data,
        domain: input.domain,
        expectResponse: input.expectResponse ?? false,
        from: input.from,
        id: input.id ?? `msg-${uuid()}`,
        ack: input.ack,
        instanceId: input.instanceId,
        protocol: input.protocol,
        seq: input.seq,
        parentRef: input.parentRef,
        resolvable: input.resolvable,
        response: null,
        responseTimeout: input.responseTimeout,
        responseTo: input.responseTo,
        signal: input.signal,
        sources: input.sources instanceof Set ? input.sources : new Set([input.sources]),
        suppressWarnings: input.suppressWarnings,
        targetOrigin: input.targetOrigin,
        to: input.to,
        type: input.type,
      }
    },
    invoke: {
      src: 'reject on stop',
      input: ({context, self}) => ({
        requestRef: self,
        reject: (reason: Error) => context.resolvable?.reject(reason),
      }),
    },
    initial: 'idle',
    on: {
      abort: '.aborted',
    },
    states: {
      idle: {
        after: {
          initialTimeout: [
            {
              target: 'sending',
            },
          ],
        },
      },
      sending: {
        entry: {
          type: 'send message',
          params: ({context}) => {
            const {
              ack,
              channelId,
              data,
              domain,
              from,
              id,
              instanceId,
              protocol,
              responseTo,
              seq,
              to,
              type,
            } = context
            // Messages to peers without reliable delivery stay unchanged on the wire
            const metadata: DeliveryMetadata = Object.fromEntries(
              Object.entries({ack, instanceId, protocol, seq}).filter(
                ([, value]) => value !== undefined,
              ),
            )
            const message: ProtocolMessage = {
              channelId,
              data,
              domain,
              from,
              id,
              to,
              type,
              responseTo,
              ...metadata,
            }
            return {message}
          },
        },
        always: [
          {
            guard: 'expectsResponse',
            target: 'awaiting',
          },
          'success',
        ],
      },
      awaiting: {
        // A signal aborted before the response was awaited would never emit its abort event
        always: {
          guard: 'is aborted',
          target: 'aborted',
        },
        invoke: {
          id: 'listen for response',
          src: 'listen',
          input: ({context}) => ({
            requestId: context.id,
            sources: context.sources,
            signal: context.signal,
          }),
          onError: 'aborted',
        },
        after: {
          responseTimeout: 'failed',
        },
        on: {
          message: {
            actions: assign({
              response: ({event}) => event.data.data,
              responseTo: ({event}) => event.data.responseTo,
            }),
            target: 'success',
          },
        },
      },
      failed: {
        type: 'final',
        entry: 'on fail',
      },
      success: {
        type: 'final',
        entry: 'on success',
      },
      aborted: {
        type: 'final',
        entry: 'on abort',
      },
    },
    output: ({context, self}) => {
      const output = {
        requestId: self.id,
        response: context.response,
        responseTo: context.responseTo,
      }
      return output
    },
  })
}

// export const delayedRequestMachine = requestMachine.provide({
//   delays: {
//     initialTimeout: 500,
//   },
// })
