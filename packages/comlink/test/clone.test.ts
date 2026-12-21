import {afterEach, expect, test} from 'vitest'

import {createConnection, createNode} from '../src'
import {World} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number; bad?: unknown}}
type NodeMessage = {type: 'to-controller'; data: {n: number; bad?: unknown}}

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

test('a non-cloneable post does not kill the connection or drop the next post', async () => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  const received: number[] = []
  world.load(frame, () => {
    const node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.on('to-node', ({n}) => received.push(n))
    node.start()
  })
  let connection: ReturnType<typeof createConnection<ControllerMessage, NodeMessage>> | undefined
  const topRealm = world.load(top, () => {
    connection = createConnection<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
      target: frame as unknown as MessageEventSource,
      targetOrigin: 'https://preview.test',
    })
    connection.start()
    connection.connect()
  })
  await world.advance(1_000)
  world.exec(topRealm, () => connection!.post('to-node', {n: 1}))
  await world.advance(200)

  world.exec(topRealm, () => {
    try {
      connection!.post('to-node', {n: 2, bad: () => undefined})
    } catch {
      // A rejected payload must not prevent the next post.
    }
  })
  await world.advance(200)
  world.exec(topRealm, () => connection!.post('to-node', {n: 3}))
  await world.advance(2_000)

  expect(connection!.actor.getSnapshot().status).toBe('active')
  expect(received).toEqual([1, 3])
})

test('a non-cloneable node post does not kill the node or drop the next post', async () => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  const received: number[] = []
  let node: ReturnType<typeof createNode<NodeMessage, ControllerMessage>> | undefined
  const frameRealm = world.load(frame, () => {
    node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.start()
  })
  world.load(top, () => {
    const connection = createConnection<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
      target: frame as unknown as MessageEventSource,
      targetOrigin: 'https://preview.test',
    })
    connection.on('to-controller', ({n}) => received.push(n))
    connection.start()
    connection.connect()
  })
  await world.advance(1_000)
  world.exec(frameRealm, () => node!.post('to-controller', {n: 1}))
  await world.advance(200)

  world.exec(frameRealm, () => {
    try {
      node!.post('to-controller', {n: 2, bad: () => undefined})
    } catch {
      // A rejected payload must not prevent the next post.
    }
  })
  world.exec(frameRealm, () => node!.post('to-controller', {n: 3}))
  await world.advance(2_000)

  expect(node!.actor.getSnapshot().status).toBe('active')
  expect(received).toEqual([1, 3])
})

test('mutating a posted payload does not block the next post', async () => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  const received: number[] = []
  world.load(frame, () => {
    const node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.on('to-node', ({n}) => received.push(n))
    node.start()
  })
  let connection: ReturnType<typeof createConnection<ControllerMessage, NodeMessage>> | undefined
  const topRealm = world.load(top, () => {
    connection = createConnection<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
      target: frame as unknown as MessageEventSource,
      targetOrigin: 'https://preview.test',
    })
    connection.start()
    connection.connect()
  })
  await world.advance(1_000)

  const payload: {n: number; bad?: unknown} = {n: 2}
  world.exec(topRealm, () => connection!.post('to-node', payload))
  payload.bad = () => undefined
  world.exec(topRealm, () => connection!.post('to-node', {n: 3}))
  await world.advance(2_000)

  expect(connection!.actor.getSnapshot().status).toBe('active')
  expect(received).toEqual([2, 3])
})
