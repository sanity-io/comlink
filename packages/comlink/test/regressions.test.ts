import {afterEach, describe, expect, test} from 'vitest'

import {
  createConnection,
  createController,
  createNode,
  MSG_HANDSHAKE_ACK,
  type ChannelInstance,
  type Connection,
  type Node,
} from '../src'
import {World, type BrowsingContext} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage = {type: 'to-controller'; data: {n: number}}

const asTarget = (context: BrowsingContext) => context as unknown as MessageEventSource

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

describe('reliable delivery edge cases', () => {
  test('does not redeliver a message when delayed syn-acks from a reloaded iframe arrive', async () => {
    const world = new World({
      seed: 1,
      network: {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false},
    }).install()
    active = world
    const top = world.createContext('top', 'https://studio.test')
    const frame = world.createContext('frame', 'https://preview.test', {parent: top})

    const received: number[] = []
    let conn: Connection<ControllerMessage, NodeMessage> | undefined
    let node2: Node<NodeMessage, ControllerMessage> | undefined

    world.load(top, () => {
      conn = createConnection<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
        target: asTarget(frame),
        targetOrigin: 'https://preview.test',
      })
      conn.on('to-controller', ({n}) => {
        received.push(n)
      })
      conn.start()
      conn.connect()
    })
    world.load(frame, () => {
      createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'}).start()
    })

    // Let SYN reach the first iframe instance, then delay and duplicate its SYN_ACKs
    await world.advance(5)
    world.network = {drop: 0, duplicate: 1, minDelay: 400, maxDelay: 500, stale: false}
    await world.advance(5)

    // Restore a fast link and reload the iframe before the old SYN_ACKs arrive
    world.network = {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false}
    const frame2Realm = world.load(frame, () => {
      node2 = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
      node2.start()
    })

    await world.advance(100)
    expect(conn!.actor.getSnapshot().matches('connected')).toBe(true)

    // Deliver seq=0 from the new instance while dropping its acknowledgement
    world.cut(top, frame, 600)
    world.exec(frame2Realm, () => node2!.post('to-controller', {n: 0}))
    await world.advance(50)
    expect(received).toEqual([0])

    // Old SYN_ACKs arrive while the acknowledgement is still missing; recovery must not redeliver
    await world.advance(10_000)
    expect(received).toEqual([0])
  })

  test('does not redeliver a message when a delayed syn from a replaced controller arrives', async () => {
    const world = new World({
      seed: 1,
      network: {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false},
    }).install()
    active = world
    const top = world.createContext('top', 'https://studio.test')
    const frame = world.createContext('frame', 'https://preview.test', {parent: top})

    const received: number[] = []
    world.load(frame, () => {
      const node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
      node.on('to-node', ({n}) => {
        received.push(n)
      })
      node.start()
    })

    // First controller sends a SYN that is delayed in transit before the page reloads
    world.network = {drop: 0, duplicate: 0, minDelay: 400, maxDelay: 400, stale: false}
    world.load(top, () => {
      const controller = createController({targetOrigin: 'https://preview.test'})
      controller.addTarget(asTarget(frame))
      controller
        .createChannel<ControllerMessage, NodeMessage>({name: 'channel', connectTo: 'node'})
        .start()
    })
    await world.advance(5)

    // Reload the controller page and establish a session on a fast link
    world.network = {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false}
    let channel: ChannelInstance<ControllerMessage, NodeMessage> | undefined
    const top2Realm = world.load(top, () => {
      const controller = createController({targetOrigin: 'https://preview.test'})
      controller.addTarget(asTarget(frame))
      channel = controller.createChannel<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
      })
      channel.start()
    })

    await world.advance(100)

    // Deliver seq=0 to the node while dropping its acknowledgement
    world.cut(frame, top, 600)
    world.exec(top2Realm, () => channel!.post('to-node', {n: 0}))
    await world.advance(50)
    expect(received).toEqual([0])

    // The old controller's delayed SYN arrives before the acknowledgement is retried
    await world.advance(20_000)
    expect(received).toEqual([0])
  })

  test('stops and removes completed request actors instead of retaining their payloads', async () => {
    const world = new World({
      seed: 1,
      network: {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false},
    }).install()
    active = world
    const top = world.createContext('top', 'https://studio.test')
    const frame = world.createContext('frame', 'https://preview.test', {parent: top})

    let conn: Connection<ControllerMessage, NodeMessage> | undefined
    let node: Node<NodeMessage, ControllerMessage> | undefined

    const topRealm = world.load(top, () => {
      conn = createConnection<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
        target: asTarget(frame),
        targetOrigin: 'https://preview.test',
      })
      conn.start()
      conn.connect()
    })
    const frameRealm = world.load(frame, () => {
      node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
      node.start()
    })

    await world.advance(200)
    for (let index = 0; index < 25; index++) {
      world.exec(topRealm, () => conn!.post('to-node', {n: index}))
      world.exec(frameRealm, () => node!.post('to-controller', {n: index}))
    }
    await world.advance(1_000)

    const connRequestChildren = Object.keys(conn!.actor.getSnapshot().children).filter((id) =>
      id.startsWith('req-'),
    )
    const nodeRequestChildren = Object.keys(node!.actor.getSnapshot().children).filter((id) =>
      id.startsWith('req-'),
    )
    expect(connRequestChildren).toEqual([])
    expect(nodeRequestChildren).toEqual([])
  })

  test('ignores non-object message events without stopping connection or node actors', async () => {
    const world = new World({
      seed: 1,
      network: {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false},
    }).install()
    active = world
    const top = world.createContext('top', 'https://studio.test')
    const frame = world.createContext('frame', 'https://preview.test', {parent: top})

    const nodeReceived: number[] = []
    const controllerReceived: number[] = []
    let conn: Connection<ControllerMessage, NodeMessage> | undefined
    let node: Node<NodeMessage, ControllerMessage> | undefined

    const topRealm = world.load(top, () => {
      conn = createConnection<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
        target: asTarget(frame),
        targetOrigin: 'https://preview.test',
      })
      conn.on('to-controller', ({n}) => {
        controllerReceived.push(n)
      })
      conn.start()
      conn.connect()
    })
    const frameRealm = world.load(frame, () => {
      node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
      node.on('to-node', ({n}) => {
        nodeReceived.push(n)
      })
      node.start()
    })

    await world.advance(200)
    world.exec(topRealm, () => conn!.post('to-node', {n: 0}))
    world.exec(frameRealm, () => node!.post('to-controller', {n: 0}))
    await world.advance(200)

    // Third-party scripts may post null, undefined, or primitive payloads to window
    world.exec(topRealm, () => {
      frame.postMessage(null, {targetOrigin: '*'})
      frame.postMessage(undefined, {targetOrigin: '*'})
      frame.postMessage('ping', {targetOrigin: '*'})
    })
    world.exec(frameRealm, () => {
      top.postMessage(null, {targetOrigin: '*'})
      top.postMessage(undefined, {targetOrigin: '*'})
      top.postMessage(42, {targetOrigin: '*'})
    })
    await world.advance(100)

    world.exec(topRealm, () => conn!.post('to-node', {n: 1}))
    world.exec(frameRealm, () => node!.post('to-controller', {n: 1}))
    await world.advance(1_000)

    expect(nodeReceived).toEqual([0, 1])
    expect(controllerReceived).toEqual([0, 1])
    expect(conn!.actor.getSnapshot().status).toBe('active')
    expect(node!.actor.getSnapshot().status).toBe('active')
  })

  test('does not send a handshake ack when disconnecting during handshaking', async () => {
    const world = new World({
      seed: 1,
      network: {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false},
    }).install()
    active = world
    const top = world.createContext('top', 'https://studio.test')
    const frame = world.createContext('frame', 'https://preview.test', {parent: top})

    const sentTypes: string[] = []
    const originalPostMessage = frame.postMessage.bind(frame)
    frame.postMessage = (data: unknown, options) => {
      if (data && typeof data === 'object' && 'type' in data && typeof data.type === 'string') {
        sentTypes.push(data.type)
      }
      originalPostMessage(data, options)
    }

    let conn: Connection<ControllerMessage, NodeMessage> | undefined
    const topRealm = world.load(top, () => {
      conn = createConnection<ControllerMessage, NodeMessage>({
        name: 'channel',
        connectTo: 'node',
        target: asTarget(frame),
        targetOrigin: 'https://preview.test',
      })
      conn.start()
      conn.connect()
    })

    await world.advance(50)
    world.exec(topRealm, () => conn!.disconnect())
    await world.advance(50)

    expect(sentTypes).not.toContain(MSG_HANDSHAKE_ACK)
  })
})
