import {afterEach, expect, test} from 'vitest'

import {
  createConnectionMachine,
  createController,
  createListenLogic,
  createNode,
  createNodeMachine,
  createRequestMachine,
  DOMAIN,
  type Message,
  type Node,
  type ProtocolMessage,
  type RequestMachineContext,
} from '../src'
import {World, type BrowsingContext} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {n: number}}
  | {type: 'fetch'; data: {n: number}; response: {n: number}}

// The conversions of `@sanity/presentation-comlink@2.2.4`, which exchange the
// messages of `@sanity/channels` and rename their `connectionId` on every pass
const convertToComlinkEvent = (event: MessageEvent): MessageEvent<ProtocolMessage> => {
  const {data} = event
  if (
    data &&
    typeof data === 'object' &&
    'domain' in data &&
    'type' in data &&
    'from' in data &&
    'to' in data
  ) {
    if (data.domain === 'sanity/channels') {
      data.domain = DOMAIN
    }
    data.channelId = data.connectionId
    delete data.connectionId
  }
  return event
}

const sendAsChannelsMessage = <TSends extends Message>(
  {context}: {context: RequestMachineContext<TSends>},
  {message: {channelId, ...rest}}: {message: ProtocolMessage},
): void => {
  const message = {...rest, connectionId: channelId, domain: 'sanity/channels'}
  context.sources.forEach((source) => {
    source.postMessage(message, {targetOrigin: context.targetOrigin})
  })
}

const createCompatibilityActors = <TSends extends Message>() => ({
  listen: createListenLogic(convertToComlinkEvent),
  requestMachine: createRequestMachine<TSends>().provide({
    actions: {'send message': sendAsChannelsMessage},
  }),
})

interface Peer {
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

const setup = (peers: Array<{name: string; connectTo: string; compatibility: boolean}>) => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  const nodes: NodePeer[] = []
  const channels: Peer[] = []
  const frameRealm = world.load(frame, () => {
    for (const {name, connectTo, compatibility} of peers) {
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
      nodes.push({received, node, post: (n) => node.post('to-controller', {n})})
    }
  })
  const topRealm = world.load(top, () => {
    const controller = createController({targetOrigin: 'https://preview.test'})
    controller.addTarget(frame as unknown as MessageEventSource)
    for (const {name, connectTo, compatibility} of peers) {
      const received: number[] = []
      const channel = controller.createChannel<ControllerMessage, NodeMessage>(
        {name: connectTo, connectTo: name, heartbeat: true},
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
      channels.push({received, post: (n) => channel.post('to-node', {n})})
    }
  })
  return {world, top, frame, topRealm, frameRealm, nodes, channels}
}

const exchange = async (
  {world, topRealm, frameRealm}: ReturnType<typeof setup>,
  node: NodePeer,
  channel: Peer,
) => {
  const outcomes: string[] = []
  world.exec(topRealm, () => [0, 1, 2].forEach(channel.post))
  world.exec(frameRealm, () => {
    ;[0, 1, 2].forEach(node.post)
    node.node.fetch('fetch', {n: 21}, {suppressWarnings: true}).then(
      (response) => outcomes.push(`resolved ${JSON.stringify(response)}`),
      (error: Error) => outcomes.push(`rejected ${error.message}`),
    )
  })
  await world.advance(30_000)
  return {
    errors: world.errors,
    node: node.received,
    channel: channel.received,
    outcomes,
    unacknowledged: node.node.actor.getSnapshot().context.outbox.entries.length,
  }
}

const delivered = {
  errors: [],
  node: [0, 1, 2],
  channel: [0, 1, 2],
  outcomes: ['resolved {"n":42}'],
  unacknowledged: 0,
}

// The domains of the messages posted to a window
const domainsPostedTo = (context: BrowsingContext) => {
  const domains = new Set<unknown>()
  const post = context.postMessage.bind(context)
  context.postMessage = (data, options) => {
    domains.add((data as {domain?: unknown}).domain)
    post(data, options)
  }
  return domains
}

test('delivers between peers whose compatibility map erases the channel id of converted messages', async () => {
  const peers = setup([{name: 'visual-editing', connectTo: 'presentation', compatibility: true}])
  const domains = domainsPostedTo(peers.frame)
  await peers.world.advance(1_000)

  expect(await exchange(peers, peers.nodes[0]!, peers.channels[0]!)).toEqual(delivered)
  expect([...domains]).toEqual(['sanity/channels'])
})

test('delivers on channels that share their windows with such a compatibility map', async () => {
  // The listeners of the peers with the compatibility map are added first
  const peers = setup([
    {name: 'visual-editing', connectTo: 'presentation', compatibility: true},
    {name: 'loaders', connectTo: 'presentation', compatibility: false},
  ])
  await peers.world.advance(1_000)

  expect(await exchange(peers, peers.nodes[1]!, peers.channels[1]!)).toEqual(delivered)
  expect(await exchange(peers, peers.nodes[0]!, peers.channels[0]!)).toEqual(delivered)
})
