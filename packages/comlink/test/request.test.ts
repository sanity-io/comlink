import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {assign, createActor, fromPromise, setup, type AnyActorRef} from 'xstate'

import {createRequestMachine} from '../src/request'
import type {Message} from '../src/types'

type TestMessage = {type: 'fetch'; data: {n: number}; response: {n: number}}

const requestInput = (
  parentRef: AnyActorRef,
  resolvable: PromiseWithResolvers<TestMessage['response']>,
) => ({
  channelId: 'channel',
  data: {n: 0},
  domain: 'sanity/comlink',
  expectResponse: true,
  from: 'node',
  parentRef,
  resolvable,
  sources: new Set<MessageEventSource>([{postMessage: vi.fn()} as unknown as MessageEventSource]),
  targetOrigin: '*',
  to: 'channel',
  type: 'fetch' as const,
})

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('rejects the pending promise when an in-flight request is stopped', async () => {
  vi.useFakeTimers()
  const resolvable = Promise.withResolvers<TestMessage['response']>()
  const outcome = resolvable.promise.then(
    () => 'resolved',
    (error: Error) => error.message,
  )
  const parent = createActor(setup({}).createMachine({}))
  parent.start()
  const request = createActor(createRequestMachine<TestMessage & Message>(), {
    input: requestInput(parent, resolvable),
  })
  request.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(request.getSnapshot().value).toBe('awaiting')

  request.stop()

  expect(await outcome).toBe('Request stopped')
})

test('rejects the pending promise when the parent stops after an unhandled error', async () => {
  vi.useFakeTimers()
  const resolvable = Promise.withResolvers<TestMessage['response']>()
  const outcome = resolvable.promise.then(
    () => 'resolved',
    (error: Error) => error.message,
  )
  const requestMachine = createRequestMachine<TestMessage & Message>()
  const parentMachine = setup({
    actors: {
      failing: fromPromise(
        () => new Promise<never>((_, reject) => setTimeout(reject, 1000, new Error('boom'))),
      ),
      requestMachine,
    },
  }).createMachine({
    invoke: {src: 'failing'},
    entry: assign({
      request: ({self, spawn}) => spawn('requestMachine', {input: requestInput(self, resolvable)}),
    }),
  })
  const parent = createActor(parentMachine)
  parent.subscribe({error: () => {}})
  parent.start()
  await vi.advanceTimersByTimeAsync(10)

  await vi.advanceTimersByTimeAsync(1000)

  expect(parent.getSnapshot().status).toBe('error')
  expect(await outcome).toBe('Request stopped')
})

test('does not reject a request that already succeeded or timed out', async () => {
  vi.useFakeTimers()
  const resolvable = Promise.withResolvers<TestMessage['response']>()
  const outcome = resolvable.promise.then(
    () => 'resolved',
    (error: Error) => error.message,
  )
  const parent = createActor(setup({}).createMachine({}))
  parent.start()
  const request = createActor(createRequestMachine<TestMessage & Message>(), {
    input: {...requestInput(parent, resolvable), suppressWarnings: true, responseTimeout: 50},
  })
  request.start()

  await vi.advanceTimersByTimeAsync(1000)

  expect(request.getSnapshot().status).toBe('done')
  expect(await outcome).toBe('No response received')
})
