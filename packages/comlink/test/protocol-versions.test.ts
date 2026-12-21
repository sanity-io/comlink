import {afterEach, describe, expect, test} from 'vitest'

import {DELIVERY_PROTOCOL_VERSION, DELIVERY_WINDOW, type Connection, type Node} from '../src'
import {converting, current, outdated, previous} from './implementations'
import type {Implementation} from './sim/scenario'
import {World, type BrowsingContext} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {src: number; n: number}}
  | {type: 'fetch'; data: {src: number}; response: {src: number}}

interface NodePeer {
  node: Node<NodeMessage, ControllerMessage>
  received: number[]
  statuses: string[]
  fetched: string[]
}

// More messages than are in flight at once, which stop being sent when the
// ones before them are never acknowledged
const MESSAGES = Array.from({length: DELIVERY_WINDOW + 72}, (_, n) => n)
// Messages are retained until a handshake completes, and sent all at once then
type Timing = 'once connected' | 'while connecting'
const TIMINGS: Timing[] = ['once connected', 'while connecting']
// A heartbeat every other second, and the response of every node to it
const HEARTBEATS_IN_30_SECONDS = 15
// A connection handshakes once more when it withdraws the protocol it advertised
const SETTLED = ['idle', 'handshaking', 'connected', 'handshaking', 'connected']

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

// Peers that handshake over and over would never let time pass
const setup = (budget = 20_000) => {
  const world = new World({seed: 1}).install()
  active = world
  world.budget = budget
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  return {world, top, frame}
}

const loadNodes = (
  world: World,
  frame: BrowsingContext,
  implementations: Implementation[],
  timing: Timing = 'once connected',
) => {
  const nodes: NodePeer[] = []
  const post = () =>
    nodes.forEach(({node, fetched}, src) => {
      for (const n of MESSAGES) node.post('to-controller', {src, n})
      node.fetch('fetch', {src}, {suppressWarnings: true}).then(
        (response) => fetched.push(`resolved ${response.src}`),
        (error: Error) => fetched.push(`rejected ${error.message}`),
      )
    })
  const realm = world.load(frame, () => {
    for (const implementation of implementations) {
      const peer: NodePeer = {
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
    if (timing === 'while connecting') post()
  })
  return {nodes, realm, send: () => world.exec(realm, post)}
}

const loadChannel = (
  world: World,
  top: BrowsingContext,
  frame: BrowsingContext,
  implementation: Implementation,
  timing: Timing = 'once connected',
) => {
  const received: number[][] = []
  const statuses: string[] = []
  let post = () => {}
  const realm = world.load(top, () => {
    const controller = implementation.createController({targetOrigin: 'https://preview.test'})
    controller.addTarget(frame as unknown as MessageEventSource)
    const channel = controller.createChannel<ControllerMessage, NodeMessage>({
      name: 'presentation',
      connectTo: 'loaders',
      heartbeat: true,
    })
    channel.on('to-controller', ({src, n}) => {
      ;(received[src] ??= []).push(n)
    })
    channel.on('fetch', (data) => data)
    channel.onStatus(({status}) => statuses.push(status))
    channel.start()
    post = () => MESSAGES.forEach((n) => channel.post('to-node', {n}))
    if (timing === 'while connecting') post()
  })
  return {received, statuses, send: () => world.exec(realm, () => post())}
}

const exchange = async (
  controller: Implementation,
  implementations: Implementation[],
  timing: Timing = 'once connected',
) => {
  const {world, top, frame} = setup()
  const {nodes, send} = loadNodes(world, frame, implementations, timing)
  const channel = loadChannel(world, top, frame, controller, timing)
  if (timing === 'once connected') {
    await world.advance(1_000)
    channel.send()
    send()
  }
  await world.advance(30_000)
  const settled = world.stats.sent
  await world.advance(30_000)
  return {
    errors: world.errors,
    nodes: nodes.map(({received, fetched}) => ({received, fetched})),
    channel: channel.received,
    // Whether peers kept handshaking, or sending what is never acknowledged
    quiet: world.stats.sent - settled <= HEARTBEATS_IN_30_SECONDS * (1 + nodes.length),
    connected:
      [channel.statuses, ...nodes.map(({statuses}) => statuses)].every(
        (statuses) => statuses.at(-1) === 'connected',
      ) && channel.statuses.length <= SETTLED.length,
  }
}

const delivered = (nodes: number) => ({
  errors: [],
  nodes: Array.from({length: nodes}, (_, src) => ({
    received: MESSAGES,
    fetched: [`resolved ${src}`],
  })),
  channel: Array.from({length: nodes}, () => MESSAGES),
  quiet: true,
  connected: true,
})

describe('the releases that speak version 1 of the reliable delivery protocol', () => {
  test('handshake over and over with nodes that share a name', async () => {
    const {world, top, frame} = setup(500)
    loadNodes(world, frame, [outdated, outdated])
    loadChannel(world, top, frame, outdated)
    await world.advance(1_000)

    expect(world.exhausted).toBe(true)
  })

  test('discard what they are sent once its channel id is erased', async () => {
    const {nodes, channel} = await exchange(converting.outdated, [converting.outdated])

    expect(nodes[0]!.received).toEqual([])
    expect(channel[0]).toEqual(MESSAGES.slice(0, DELIVERY_WINDOW))
    // They send what is never acknowledged again for as long as they run
  }, 30_000)

  describe.each(TIMINGS)('are sent messages without it, %s', (timing) => {
    test.each<[string, Implementation, Implementation[]]>([
      ['a node of theirs', current, [outdated]],
      ['nodes of theirs that share a name', current, [outdated, outdated]],
      ['a node of theirs before one that speaks it', current, [outdated, current]],
      ['a node of theirs after one that speaks it', current, [current, outdated]],
      ['a node of theirs before one that predates it', current, [outdated, previous]],
      ['a node of theirs after one that predates it', current, [previous, outdated]],
      ['a node of theirs among others', current, [previous, outdated, current]],
      ['a node of theirs after the others', current, [current, previous, outdated]],
      ['a node of theirs whose channel ids are erased', converting.current, [converting.outdated]],
      [
        'a node of theirs whose channel ids are erased, before one that speaks it',
        converting.current,
        [converting.outdated, converting.current],
      ],
      [
        'a node of theirs whose channel ids are erased, after one that speaks it',
        converting.current,
        [converting.current, converting.outdated],
      ],
    ])('by a connection, to %s', async (_, controller, nodes) => {
      expect(await exchange(controller, nodes, timing)).toEqual(delivered(nodes.length))
    })

    test.each<[string, Implementation, Implementation[]]>([
      ['a node', outdated, [current]],
      ['nodes that share a name', outdated, [current, current, current]],
      ['a node, when its channel ids are erased', converting.outdated, [converting.current]],
      [
        'nodes that share a name, when its channel ids are erased',
        converting.outdated,
        [converting.current, converting.current],
      ],
    ])('by %s, to a connection of theirs', async (_, controller, nodes) => {
      expect(await exchange(controller, nodes, timing)).toEqual(delivered(nodes.length))
    })
  })
})

describe('a connection', () => {
  const start = (world: World, top: BrowsingContext, frame: BrowsingContext) => {
    let connection: Connection<ControllerMessage, NodeMessage> | undefined
    const handshakes: Array<number | undefined> = []
    const post = frame.postMessage.bind(frame)
    frame.postMessage = (data, options) => {
      const {type, protocol} = data as {type?: string; protocol?: number}
      if (type === 'comlink/handshake/syn') handshakes.push(protocol)
      post(data, options)
    }
    world.load(top, () => {
      connection = current.createConnection<ControllerMessage, NodeMessage>({
        name: 'presentation',
        connectTo: 'loaders',
        heartbeat: true,
        target: frame as unknown as MessageEventSource,
        targetOrigin: 'https://preview.test',
      })
      connection.start()
      connection.connect()
    })
    return {handshakes, session: () => connection!.actor.getSnapshot().context.protocol}
  }

  test('advertises the protocol until a node replies with a version that is no longer spoken', async () => {
    const {world, top, frame} = setup()
    loadNodes(world, frame, [outdated])
    const {handshakes, session} = start(world, top, frame)
    await world.advance(10_000)

    const last = handshakes.pop()
    expect(last).toBeUndefined()
    expect(handshakes.length).toBeLessThan(4)
    expect(handshakes.every((protocol) => protocol === DELIVERY_PROTOCOL_VERSION)).toBe(true)
    expect(session()).toBeUndefined()
  })

  test('keeps doing without it for the nodes of that release which start later', async () => {
    const {world, top, frame} = setup()
    loadNodes(world, frame, [outdated])
    const {handshakes, session} = start(world, top, frame)
    await world.advance(10_000)
    const before = handshakes.length
    loadNodes(world, frame, [outdated, outdated])
    await world.advance(10_000)

    const since = handshakes.slice(before)
    expect(since.length).toBeGreaterThan(0)
    expect(since.length).toBeLessThan(4)
    expect(since.every((protocol) => protocol === undefined)).toBe(true)
    expect(session()).toBeUndefined()
  })

  test('delivers what a node that predates the protocol sends while it handshakes', async () => {
    const {world, top, frame} = setup()
    const {nodes, realm} = loadNodes(world, frame, [previous])
    const channel = loadChannel(world, top, frame, current)
    await world.advance(10_000)
    world.exec(realm, () => {
      // A connection handshakes again when a node announces itself
      current
        .createNode<NodeMessage, ControllerMessage>({name: 'loaders', connectTo: 'presentation'})
        .start()
      nodes[0]!.node.post('to-controller', {src: 0, n: 0})
    })
    await world.advance(10_000)

    expect(channel.statuses.slice(-3)).toEqual(['connected', 'handshaking', 'connected'])
    expect(channel.received[0]).toEqual([0])
  })

  test('advertises the protocol again once a node that speaks it starts', async () => {
    const {world, top, frame} = setup()
    loadNodes(world, frame, [outdated])
    const {handshakes, session} = start(world, top, frame)
    await world.advance(10_000)
    const {nodes} = loadNodes(world, frame, [current])
    await world.advance(10_000)

    expect(handshakes.at(-1)).toBe(DELIVERY_PROTOCOL_VERSION)
    expect(session()).toBe(DELIVERY_PROTOCOL_VERSION)
    expect(nodes[0]!.node.actor.getSnapshot().context.protocol).toBe(DELIVERY_PROTOCOL_VERSION)
  })
})
