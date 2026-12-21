import {afterEach, describe, expect, test} from 'vitest'

import {createConnection, MSG_ACK, type Connection, type Node} from '../src'
import {current, previous} from './implementations'
import type {Implementation} from './sim/scenario'
import {World, type BrowsingContext, type Realm} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {src: string; n: number}}
  | {type: 'fetch'; data: {src: string; n: number}; response: {src: string; n: number}}

interface NodePeer {
  src: string
  node: Node<NodeMessage, ControllerMessage>
  received: number[]
  statuses: string[]
  fetched: string[]
}

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

const setup = () => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  return {world, top, frame}
}

const startConnection = (world: World, top: BrowsingContext, frame: BrowsingContext) => {
  const state = {
    received: [] as string[],
    statuses: [] as string[],
    conn: undefined as Connection<ControllerMessage, NodeMessage> | undefined,
  }
  const realm = world.load(top, () => {
    const conn = createConnection<ControllerMessage, NodeMessage>({
      name: 'presentation',
      connectTo: 'loaders',
      heartbeat: true,
      target: frame as unknown as MessageEventSource,
      targetOrigin: 'https://preview.test',
    })
    conn.on('to-controller', ({src, n}) => {
      state.received.push(`${src}/${n}`)
    })
    conn.on('fetch', (data) => data)
    conn.onStatus((status) => state.statuses.push(status))
    conn.start()
    conn.connect()
    state.conn = conn
  })
  return {
    realm,
    state,
    post: (...values: number[]) =>
      world.exec(realm, () => values.forEach((n) => state.conn!.post('to-node', {n}))),
    unacknowledged: () => state.conn!.actor.getSnapshot().context.outbox.entries.length,
  }
}

// Nodes that all have the same name, and connect to the same connection
const startNodes = (world: World, nodes: NodePeer[], implementations: Implementation[]) => {
  for (const implementation of implementations) {
    const peer: NodePeer = {
      src: `node-${nodes.length}`,
      node: implementation.createNode<NodeMessage, ControllerMessage>({
        name: 'loaders',
        connectTo: 'presentation',
      }),
      received: [],
      statuses: [],
      fetched: [],
    }
    peer.node.on('to-node', ({n}) => {
      peer.received.push(n)
    })
    peer.node.onStatus((status) => peer.statuses.push(status))
    peer.node.start()
    nodes.push(peer)
  }
}

const loadNodes = (world: World, frame: BrowsingContext, implementations: Implementation[]) => {
  const nodes: NodePeer[] = []
  const realm = world.load(frame, () => startNodes(world, nodes, implementations))
  return {realm, nodes}
}

const send = (world: World, realm: Realm, {src, node, fetched}: NodePeer, ...values: number[]) =>
  world.exec(realm, () => {
    for (const n of values) {
      node.post('to-controller', {src, n})
      node.fetch('fetch', {src, n}, {suppressWarnings: true}).then(
        (response) => fetched.push(`${response.src}/${response.n}`),
        (error: Error) => fetched.push(error.message),
      )
    }
  })

const retained = ({node}: NodePeer) => node.actor.getSnapshot().context.outbox.entries.length

describe('nodes that share a name', () => {
  test('connect without handshaking over and over', async () => {
    const {world, top, frame} = setup()
    const {nodes} = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(10_000)

    expect(world.errors).toEqual([])
    expect(connection.state.statuses.at(-1)).toBe('connected')
    expect(connection.state.statuses.length).toBeLessThan(6)
    for (const {statuses} of nodes) {
      expect(statuses.at(-1)).toBe('connected')
      expect(statuses.length).toBeLessThan(8)
    }
    // Handshakes, and a heartbeat with a response from each node every other second
    expect(world.stats.sent).toBeLessThan(60)
  })

  test('all receive what the connection sends, and are all received from', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)

    connection.post(0, 1, 2)
    nodes.forEach((node) => send(world, realm, node, 0, 1, 2))
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    for (const node of nodes) {
      expect(node.received).toEqual([0, 1, 2])
      expect(node.fetched).toEqual([0, 1, 2].map((n) => `${node.src}/${n}`))
      expect(retained(node)).toBe(0)
    }
    expect(connection.state.received.toSorted()).toEqual(
      ['node-0/0', 'node-0/1', 'node-0/2', 'node-1/0', 'node-1/1', 'node-1/2'].toSorted(),
    )
    expect(connection.unacknowledged()).toBe(0)
  })

  test('connect when they start after the others', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)
    connection.post(0)
    send(world, realm, nodes[0]!, 0)
    await world.advance(5_000)

    world.exec(realm, () => startNodes(world, nodes, [current]))
    await world.advance(1_000)
    connection.post(1, 2)
    nodes.forEach((node) => send(world, realm, node, 1))
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(nodes.map(({received}) => received)).toEqual([
      [0, 1, 2],
      [1, 2],
    ])
    expect(nodes.map(({fetched}) => fetched)).toEqual([['node-0/0', 'node-0/1'], ['node-1/1']])
    expect(connection.state.received).toEqual(['node-0/0', 'node-0/1', 'node-1/1'])
    expect(nodes.map(retained)).toEqual([0, 0])
    expect(connection.unacknowledged()).toBe(0)
  })

  test('keep receiving when one of them stops', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)

    world.exec(realm, () => nodes[1]!.node.stop())
    connection.post(0, 1, 2)
    send(world, realm, nodes[0]!, 0)
    await world.advance(100)
    expect(nodes[0]!.received).toEqual([0, 1, 2])
    expect(connection.state.received).toEqual(['node-0/0'])

    // The node that stopped is given up on once it fails to acknowledge
    await world.advance(30_000)
    connection.post(3)
    await world.advance(5_000)

    expect(world.errors).toEqual([])
    expect(nodes[0]!.received).toEqual([0, 1, 2, 3])
    expect(nodes[1]!.received).toEqual([])
    expect(connection.state.statuses.at(-1)).toBe('connected')
    expect(connection.unacknowledged()).toBe(0)
  })

  test('hand over to the nodes that take their place', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)
    connection.post(0)
    await world.advance(100)

    // Like an effect that runs again
    world.exec(realm, () => {
      nodes[1]!.node.stop()
      startNodes(world, nodes, [current])
    })
    connection.post(1, 2)
    send(world, realm, nodes[2]!, 0)
    await world.advance(5_000)

    expect(world.errors).toEqual([])
    expect(nodes.map(({received}) => received)).toEqual([[0, 1, 2], [0], [1, 2]])
    expect(nodes[2]!.fetched).toEqual(['node-2/0'])
    expect(connection.state.received).toEqual(['node-2/0'])
    expect(connection.state.statuses.at(-1)).toBe('connected')
    expect(connection.unacknowledged()).toBe(0)
  })

  test('all receive what was sent while their iframe reloaded', async () => {
    const {world, top, frame} = setup()
    const before = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)
    connection.post(0, 1)
    await world.advance(1_000)

    const after = loadNodes(world, frame, [current, current])
    connection.post(2, 3)
    await world.advance(1_000)
    after.nodes.forEach((node) => send(world, after.realm, node, 0))
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(before.nodes.map(({received}) => received)).toEqual([
      [0, 1],
      [0, 1],
    ])
    expect(after.nodes.map(({received}) => received)).toEqual([
      [2, 3],
      [2, 3],
    ])
    expect(after.nodes.map(({fetched}) => fetched)).toEqual([['node-0/0'], ['node-1/0']])
    expect(connection.state.received.toSorted()).toEqual(['node-0/0', 'node-1/0'])
    expect(connection.unacknowledged()).toBe(0)
  })

  test.each([
    ['is added before', [previous, current]],
    ['is added after', [current, previous]],
  ])('connect when one of the previous release %s a current one', async (_, implementations) => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, implementations)
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)

    connection.post(0, 1, 2)
    nodes.forEach((node) => send(world, realm, node, 0, 1, 2))
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(connection.state.statuses.length).toBeLessThan(6)
    for (const node of nodes) {
      expect(node.received).toEqual([0, 1, 2])
      expect(node.fetched).toEqual([0, 1, 2].map((n) => `${node.src}/${n}`))
    }
    expect(connection.state.received.toSorted()).toEqual(
      ['node-0/0', 'node-0/1', 'node-0/2', 'node-1/0', 'node-1/1', 'node-1/2'].toSorted(),
    )
    expect(connection.unacknowledged()).toBe(0)
  })

  test('are each acknowledged for what they sent', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current, current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)

    // What the first node sends is lost, and what the second sends afterwards arrives
    world.cut(frame, top, 10)
    world.exec(realm, () => nodes[0]!.node.post('to-controller', {src: 'node-0', n: 0}))
    await world.advance(20)
    world.exec(realm, () => nodes[1]!.node.post('to-controller', {src: 'node-1', n: 0}))
    await world.advance(100)
    expect(connection.state.received).toEqual(['node-1/0'])
    expect(nodes.map(retained)).toEqual([1, 0])

    // The first node sends it again, since the acknowledgement was not for it
    await world.advance(5_000)
    expect(world.errors).toEqual([])
    expect(connection.state.received).toEqual(['node-1/0', 'node-0/0'])
    expect(nodes.map(retained)).toEqual([0, 0])
  })

  test('only apply the acknowledgements that are for them', async () => {
    const {world, top, frame} = setup()
    const {realm, nodes} = loadNodes(world, frame, [current])
    const connection = startConnection(world, top, frame)
    await world.advance(1_000)
    const node = nodes[0]!
    const {channelId, instanceId} = node.node.actor.getSnapshot().context
    const acknowledge = (to: string | undefined) =>
      world.exec(connection.realm, () =>
        frame.postMessage(
          {
            type: MSG_ACK,
            domain: 'sanity/comlink',
            from: 'presentation',
            to: 'loaders',
            id: 'msg-ack',
            channelId,
            ack: 2,
            ...(to ? {instanceId: to} : {}),
          },
          {targetOrigin: '*'},
        ),
      )

    // What the node sends is lost, along with the acknowledgement it would get
    world.cut(frame, top, 500)
    world.exec(realm, () => [0, 1].forEach((n) => node.node.post('to-controller', {src: 'a', n})))
    await world.advance(100)
    expect(retained(node)).toBe(2)

    acknowledge('node-of-another-instance')
    await world.advance(100)
    expect(retained(node)).toBe(2)

    acknowledge(instanceId)
    await world.advance(100)
    expect(retained(node)).toBe(0)
  })
})
