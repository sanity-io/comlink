import {
  createConnectionMachine,
  createController,
  createNode,
  createNodeMachine,
  type ChannelInstance,
  type Node,
} from '@sanity/comlink'
import {afterEach, describe, expect, test} from 'vitest'

import {World, type BrowsingContext, type Realm} from '../../comlink/test/sim/world'
import {createCompatibilityActors} from '../src'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {n: number}}
  | {type: 'fetch'; data: {n: number}; response: {n: number}}

interface Peer {
  realm: Realm
  received: number[]
  post: (n: number) => void
}

interface NodePeer extends Peer {
  node: Node<NodeMessage, ControllerMessage>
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

const startNodes = (
  world: World,
  frame: BrowsingContext,
  nodes: Array<{name: string; connectTo: string; compatibility: boolean}>,
): NodePeer[] => {
  const peers: NodePeer[] = []
  const realm = world.load(frame, () => {
    for (const {name, connectTo, compatibility} of nodes) {
      const received: number[] = []
      const node = createNode<NodeMessage, ControllerMessage>(
        {name, connectTo},
        compatibility
          ? createNodeMachine<NodeMessage, ControllerMessage>().provide({
              actors: createCompatibilityActors<NodeMessage>(),
            })
          : undefined,
      )
      node.on('to-node', ({n}) => {
        received.push(n)
      })
      node.start()
      peers.push({realm, received, node, post: (n) => node.post('to-controller', {n})})
    }
  })
  return peers
}

const startChannels = (
  world: World,
  top: BrowsingContext,
  frame: BrowsingContext,
  channels: Array<{name: string; connectTo: string; compatibility: boolean}>,
): Peer[] => {
  const peers: Peer[] = []
  const realm = world.load(top, () => {
    const controller = createController({targetOrigin: 'https://preview.test'})
    controller.addTarget(frame as unknown as MessageEventSource)
    for (const {name, connectTo, compatibility} of channels) {
      const received: number[] = []
      const channel: ChannelInstance<ControllerMessage, NodeMessage> = controller.createChannel<
        ControllerMessage,
        NodeMessage
      >(
        {name, connectTo, heartbeat: true},
        compatibility
          ? createConnectionMachine<ControllerMessage, NodeMessage>().provide({
              actors: createCompatibilityActors<ControllerMessage>(),
            })
          : undefined,
      )
      channel.on('to-controller', ({n}) => {
        received.push(n)
      })
      channel.on('fetch', ({n}) => ({n: n * 2}))
      channel.start()
      peers.push({realm, received, post: (n) => channel.post('to-node', {n})})
    }
  })
  return peers
}

const retained = ({node}: NodePeer) => node.actor.getSnapshot().context.outbox.entries.length

describe('compatibility actors', () => {
  test('deliver and acknowledge messages in both directions when both peers use them', async () => {
    const {world, top, frame} = setup()
    const nodes = startNodes(world, frame, [
      {name: 'visual-editing', connectTo: 'presentation', compatibility: true},
    ])
    const channels = startChannels(world, top, frame, [
      {name: 'presentation', connectTo: 'visual-editing', compatibility: true},
    ])
    await world.advance(1_000)
    const node = nodes[0]!
    const channel = channels[0]!

    const outcomes: string[] = []
    world.exec(channel.realm, () => [0, 1, 2].forEach(channel.post))
    world.exec(node.realm, () => {
      ;[0, 1, 2].forEach(node.post)
      node.node.fetch('fetch', {n: 21}, {suppressWarnings: true}).then(
        (response) => outcomes.push(`resolved ${JSON.stringify(response)}`),
        (error: Error) => outcomes.push(`rejected ${error.message}`),
      )
    })
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(node.received).toEqual([0, 1, 2])
    expect(channel.received).toEqual([0, 1, 2])
    expect(outcomes).toEqual(['resolved {"n":42}'])
    // Messages are retained until acknowledged, which stalls the node once its
    // delivery window fills up
    expect(retained(node)).toBe(0)
  })

  test('leave the messages of other channels in the same windows intact', async () => {
    const {world, top, frame} = setup()
    // The listeners of the peers using the compatibility actors are added first
    const nodes = startNodes(world, frame, [
      {name: 'visual-editing', connectTo: 'presentation', compatibility: true},
      {name: 'loaders', connectTo: 'presentation', compatibility: false},
    ])
    const channels = startChannels(world, top, frame, [
      {name: 'presentation', connectTo: 'visual-editing', compatibility: true},
      {name: 'presentation', connectTo: 'loaders', compatibility: false},
    ])
    await world.advance(1_000)
    const node = nodes[1]!
    const channel = channels[1]!

    world.exec(channel.realm, () => [0, 1, 2].forEach(channel.post))
    world.exec(node.realm, () => [0, 1, 2].forEach(node.post))
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(node.received).toEqual([0, 1, 2])
    expect(channel.received).toEqual([0, 1, 2])
    expect(retained(node)).toBe(0)
  })

  // Visual Editing and the loaders each connect a node named `loaders` in the same window
  test('connect nodes that share a name', async () => {
    const {world, top, frame} = setup()
    const nodes = startNodes(world, frame, [
      {name: 'visual-editing', connectTo: 'presentation', compatibility: true},
      {name: 'loaders', connectTo: 'presentation', compatibility: true},
      {name: 'loaders', connectTo: 'presentation', compatibility: true},
    ])
    const channels = startChannels(world, top, frame, [
      {name: 'presentation', connectTo: 'visual-editing', compatibility: true},
      {name: 'presentation', connectTo: 'loaders', compatibility: true},
    ])
    await world.advance(10_000)
    // Handshakes, and heartbeats with their responses every other second
    expect(world.stats.sent).toBeLessThan(100)

    const [visualEditing, ...loaders] = nodes
    world.exec(top.realm!, () => channels.forEach(({post}) => [0, 1, 2].forEach(post)))
    world.exec(frame.realm!, () => {
      ;[0, 1].forEach(visualEditing!.post)
      ;[10, 11].forEach(loaders[0]!.post)
      ;[20, 21].forEach(loaders[1]!.post)
    })
    await world.advance(30_000)

    expect(world.errors).toEqual([])
    expect(nodes.map(({received}) => received)).toEqual([
      [0, 1, 2],
      [0, 1, 2],
      [0, 1, 2],
    ])
    expect(channels[0]!.received).toEqual([0, 1])
    expect(channels[1]!.received).toEqual([10, 11, 20, 21])
    expect(nodes.map(retained)).toEqual([0, 0, 0])
  })
})
