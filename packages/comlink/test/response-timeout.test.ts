import {afterEach, beforeEach, expect, test} from 'vitest'
import {createActor, createMachine} from 'xstate'

import {createRequestMachine} from '../src/request'

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {configurable: true, value: new EventTarget()})
})

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else delete (globalThis as Record<string, unknown>)['window']
})

// Runs a request that expects a response which never arrives, and reports
// whether it is still waiting after `elapsed` milliseconds
const isStillWaiting = (responseTimeout: number, elapsed: number) =>
  new Promise<boolean>((resolve) => {
    const parent = createActor(createMachine({}))
    parent.start()
    const actor = createActor(
      createRequestMachine<{type: 'fetch'; data: {n: number}; response: {n: number}}>(),
      {
        input: {
          channelId: 'chn',
          domain: 'sanity/comlink',
          expectResponse: true,
          from: 'a',
          id: 'msg-1',
          parentRef: parent,
          responseTimeout,
          sources: {postMessage: () => {}} as unknown as MessageEventSource,
          targetOrigin: '*',
          to: 'b',
          type: 'fetch',
        },
      },
    )
    actor.start()
    setTimeout(() => {
      const waiting = actor.getSnapshot().status === 'active'
      // A request that is still waiting would keep its timer alive for weeks
      actor.stop()
      parent.stop()
      resolve(waiting)
    }, elapsed)
  })

test('keeps waiting for a response when the timeout is longer than setTimeout supports', async () => {
  expect(await isStillWaiting(2 ** 31, 100)).toBe(true)
  expect(await isStillWaiting(Number.MAX_SAFE_INTEGER, 100)).toBe(true)
  expect(await isStillWaiting(Number.POSITIVE_INFINITY, 100)).toBe(true)
})

test('stops waiting for a response once the timeout passes', async () => {
  expect(await isStillWaiting(20, 100)).toBe(false)
})
