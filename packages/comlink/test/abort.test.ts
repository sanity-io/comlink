import {afterEach, expect, test} from 'vitest'

import {createController, createNode, type Node} from '../src'
import {World} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {n: number}}
  | {type: 'fetch'; data: {n: number}; response: {n: number}}

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

// The iframe loads right away, the main window only after `controllerDelay`
const setup = (controllerDelay: number) => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  const handled: number[] = []
  const received: number[] = []
  let node: Node<NodeMessage, ControllerMessage> | undefined

  const frameRealm = world.load(frame, () => {
    node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.start()
  })
  world.load(
    top,
    () => {
      const controller = createController({targetOrigin: 'https://preview.test'})
      controller.addTarget(frame as unknown as MessageEventSource)
      const channel = controller.createChannel<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
      })
      channel.on('fetch', ({n}) => {
        handled.push(n)
        return {n}
      })
      channel.on('to-controller', ({n}) => {
        received.push(n)
      })
      channel.start()
    },
    controllerDelay,
  )
  return {world, frameRealm, handled, received, node: () => node!}
}

test('withdraws fetches aborted before they are transmitted', async () => {
  const {world, frameRealm, handled, received, node} = setup(1_000)
  await world.advance(100)

  const controller = new AbortController()
  const outcome = world.exec(frameRealm, () => {
    const result = node()
      .fetch('fetch', {n: 0}, {signal: controller.signal})
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      )
    node().post('to-controller', {n: 1})
    return result
  })
  world.exec(frameRealm, () => controller.abort())

  await world.advance(10_000)
  expect(await outcome).toBe('Request aborted')
  expect(handled).toEqual([])
  expect(received).toEqual([1])
})

test('rejects fetches with signals that are already aborted', async () => {
  const {world, frameRealm, handled, node} = setup(0)
  await world.advance(1_000)

  const outcome = world.exec(frameRealm, () =>
    node()
      .fetch('fetch', {n: 0}, {signal: AbortSignal.abort()})
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      ),
  )

  await world.advance(10_000)
  expect(await outcome).toBe('Request aborted')
  expect(handled).toEqual([])
})

test('stops awaiting fetches aborted after they are transmitted', async () => {
  const {world, frameRealm, handled, node} = setup(0)
  await world.advance(1_000)

  const controller = new AbortController()
  const outcome = world.exec(frameRealm, () =>
    node()
      .fetch('fetch', {n: 0}, {signal: controller.signal})
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      ),
  )
  // The fetch was sent, but its response has not arrived yet
  await world.advance(0)
  world.exec(frameRealm, () => controller.abort())

  await world.advance(10_000)
  expect(await outcome).toBe('Request aborted')
  expect(handled).toEqual([0])
})

test('rejects in-flight fetches when the node is stopped', async () => {
  const {world, frameRealm, node} = setup(0)
  await world.advance(1_000)

  const outcome = world.exec(frameRealm, () =>
    node()
      .fetch('fetch', {n: 0})
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      ),
  )
  // The fetch was sent, but its response has not arrived yet
  await world.advance(0)
  world.exec(frameRealm, () => node().stop())

  await world.advance(10_000)
  expect(await outcome).toBe('Request stopped')
})

test('rejects fetches aborted right after they were transmitted, before they await a response', async () => {
  const {world, frameRealm, handled, node} = setup(0)
  await world.advance(1_000)

  const controller = new AbortController()
  const outcome = world.exec(frameRealm, () => {
    const result = node()
      .fetch('fetch', {n: 0}, {signal: controller.signal})
      .then(
        () => 'resolved',
        (error: Error) => error.message,
      )
    controller.abort()
    return result
  })

  await world.advance(10_000)
  expect(await outcome).toBe('Request aborted')
  expect(handled).toEqual([0])
})
