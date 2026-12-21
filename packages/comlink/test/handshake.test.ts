import {afterEach, describe, expect, test} from 'vitest'

import {
  createConnection,
  createNode,
  DELIVERY_PROTOCOL_VERSION,
  MSG_HANDSHAKE_ACK,
  MSG_HANDSHAKE_SYN,
  MSG_HANDSHAKE_SYN_ACK,
  type Connection,
  type Node,
} from '../src'
import {Realm, World, type BrowsingContext} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage = {type: 'to-controller'; data: {n: number}}
type Wire = Record<string, unknown>

const NETWORK = {drop: 0, duplicate: 0, minDelay: 5, maxDelay: 5, stale: false}

// Handshakes that advertise reliable delivery, but can't be used to start a session
const MALFORMED: Array<[string, Wire]> = [
  [
    'an infinite sequence number',
    {protocol: DELIVERY_PROTOCOL_VERSION, seq: Number.POSITIVE_INFINITY},
  ],
  ['a negative sequence number', {protocol: DELIVERY_PROTOCOL_VERSION, seq: -1}],
  ['a fractional sequence number', {protocol: DELIVERY_PROTOCOL_VERSION, seq: 0.5}],
  ['a sequence number that is not a number', {protocol: DELIVERY_PROTOCOL_VERSION, seq: '0'}],
  ['no sequence number', {protocol: DELIVERY_PROTOCOL_VERSION}],
  ['a protocol version that is not a number', {protocol: 1n, seq: 0}],
  ['a negative protocol version', {protocol: -1, seq: 0}],
  ['a fractional protocol version', {protocol: 0.5, seq: 0}],
]

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

// Records the messages posted to a window, and posts forged ones that are not recorded
const tap = (world: World, context: BrowsingContext) => {
  const messages: Wire[] = []
  const post = context.postMessage.bind(context)
  context.postMessage = (data, options) => {
    if (data && typeof data === 'object') messages.push(data as Wire)
    post(data, options)
  }
  return {
    messages,
    ofType: (type: string) => messages.filter((message) => message['type'] === type),
    forge: (from: Realm, data: Wire) => world.exec(from, () => post(data, {targetOrigin: '*'})),
  }
}

const setup = () => {
  const world = new World({seed: 1, network: NETWORK}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  return {world, top, frame, toTop: tap(world, top), toFrame: tap(world, frame)}
}

const startConnection = (world: World, top: BrowsingContext, frame: BrowsingContext) => {
  const state = {
    received: [] as number[],
    statuses: [] as string[],
    conn: undefined as Connection<ControllerMessage, NodeMessage> | undefined,
  }
  const realm = world.load(top, () => {
    const conn = createConnection<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
      target: frame as unknown as MessageEventSource,
      targetOrigin: 'https://preview.test',
    })
    conn.on('to-controller', ({n}) => {
      state.received.push(n)
    })
    conn.onStatus((status) => state.statuses.push(status))
    conn.start()
    state.conn = conn
  })
  return {realm, state}
}

const startNode = (world: World, frame: BrowsingContext | Realm) => {
  const state = {
    received: [] as number[],
    statuses: [] as string[],
    node: undefined as Node<NodeMessage, ControllerMessage> | undefined,
  }
  const script = () => {
    const node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.on('to-node', ({n}) => {
      state.received.push(n)
    })
    node.onStatus((status) => state.statuses.push(status))
    node.start()
    state.node = node
  }
  if (frame instanceof Realm) {
    world.exec(frame, script)
    return {realm: frame, state}
  }
  return {realm: world.load(frame, script), state}
}

const syn = (channelId: unknown, fields: Wire): Wire => ({
  type: MSG_HANDSHAKE_SYN,
  domain: 'sanity/comlink',
  from: 'channel',
  to: 'node',
  id: 'msg-forged',
  channelId,
  ...fields,
})

const synAck = (channelId: unknown, fields: Wire): Wire => ({
  type: MSG_HANDSHAKE_SYN_ACK,
  domain: 'sanity/comlink',
  from: 'node',
  to: 'channel',
  id: 'msg-forged',
  channelId,
  instanceId: 'node-forged',
  ...fields,
})

describe('a node', () => {
  test.each(MALFORMED)('keeps its session when it receives a syn with %s', async (_, fields) => {
    const {world, top, frame, toTop, toFrame} = setup()
    const controller = startConnection(world, top, frame)
    const node = startNode(world, frame)
    await world.advance(10)
    world.exec(controller.realm, () => controller.state.conn!.connect())
    await world.advance(100)
    expect(node.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
    const {channelId} = node.state.node!.actor.getSnapshot().context

    // A message is delivered, but its acknowledgement is lost
    world.cut(top, frame, 50)
    world.exec(node.realm, () => node.state.node!.post('to-controller', {n: 0}))
    await world.advance(100)
    expect(controller.state.received).toEqual([0])

    toFrame.forge(controller.realm, syn('chn-forged', fields))
    await world.advance(200)
    world.exec(controller.realm, () => controller.state.conn!.post('to-node', {n: 0}))
    world.exec(node.realm, () => node.state.node!.post('to-controller', {n: 1}))
    await world.advance(20_000)

    expect(world.errors).toEqual([])
    expect(node.state.node!.actor.getSnapshot().status).toBe('active')
    expect(node.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
    expect(node.state.node!.actor.getSnapshot().context).toMatchObject({
      channelId,
      protocol: DELIVERY_PROTOCOL_VERSION,
    })
    expect(toTop.ofType(MSG_HANDSHAKE_SYN_ACK)).toHaveLength(1)
    expect(controller.state.received).toEqual([0, 1])
    expect(node.state.received).toEqual([0])
  })

  test.each([
    ...MALFORMED,
    ['a channel id that is not a string', {protocol: DELIVERY_PROTOCOL_VERSION, seq: 0}],
  ] as Array<[string, Wire]>)(
    'stays idle when it receives a syn with %s',
    async (description, fields) => {
      const {world, top, frame, toTop, toFrame} = setup()
      const stranger = world.load(top, () => {})
      const node = startNode(world, frame)
      await world.advance(10)
      world.exec(node.realm, () => node.state.node!.post('to-controller', {n: 0}))

      const channelId = description.startsWith('a channel id') ? 42 : 'chn-forged'
      toFrame.forge(stranger, syn(channelId, fields))
      await world.advance(5_000)

      expect(world.errors).toEqual([])
      expect(node.state.node!.actor.getSnapshot().status).toBe('active')
      expect(node.state.statuses).toEqual(['idle'])
      expect(node.state.node!.actor.getSnapshot().context).toMatchObject({
        channelId: null,
        target: undefined,
        targetOrigin: null,
      })
      expect(toTop.ofType(MSG_HANDSHAKE_SYN_ACK)).toEqual([])

      // The message it retained is delivered once a controller shows up
      const controller = startConnection(world, top, frame)
      await world.advance(10)
      world.exec(controller.realm, () => controller.state.conn!.connect())
      await world.advance(5_000)
      expect(controller.state.received).toEqual([0])
    },
  )

  test('still connects to a controller that does not advertise reliable delivery', async () => {
    const {world, top, frame, toTop, toFrame} = setup()
    const stranger = world.load(top, () => {})
    const node = startNode(world, frame)
    await world.advance(10)
    world.exec(node.realm, () => node.state.node!.post('to-controller', {n: 0}))

    toFrame.forge(stranger, syn('chn-legacy', {}))
    await world.advance(10)
    expect(node.state.statuses).toEqual(['idle', 'handshaking'])
    const [reply] = toTop.ofType(MSG_HANDSHAKE_SYN_ACK)
    expect(reply).toMatchObject({channelId: 'chn-legacy'})
    expect(reply).not.toHaveProperty('protocol')

    toFrame.forge(stranger, {...syn('chn-legacy', {}), type: MSG_HANDSHAKE_ACK})
    await world.advance(10)
    expect(node.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
    const [message] = toTop.ofType('to-controller')
    expect(message).toMatchObject({channelId: 'chn-legacy', data: {n: 0}})
    expect(message).not.toHaveProperty('seq')
    expect(world.errors).toEqual([])
  })
})

describe('a connection', () => {
  test.each([
    ...MALFORMED,
    ['no instance id', {protocol: DELIVERY_PROTOCOL_VERSION, seq: 0, instanceId: undefined}],
    [
      'an instance id that is not a string',
      {protocol: DELIVERY_PROTOCOL_VERSION, seq: 0, instanceId: 42},
    ],
  ] as Array<[string, Wire]>)(
    'keeps handshaking when it receives a syn-ack with %s',
    async (_, fields) => {
      const {world, top, frame, toFrame, toTop} = setup()
      const controller = startConnection(world, top, frame)
      const frameRealm = world.load(frame, () => {})
      await world.advance(10)
      world.exec(controller.realm, () => {
        const conn = controller.state.conn!
        conn.post('to-node', {n: 0})
        conn.post('to-node', {n: 1})
        conn.connect()
      })
      await world.advance(10)
      const {channelId} = controller.state.conn!.actor.getSnapshot().context

      toTop.forge(frameRealm, synAck(channelId, fields))
      await world.advance(5_000)

      expect(world.errors).toEqual([])
      expect(controller.state.conn!.actor.getSnapshot().status).toBe('active')
      expect(controller.state.statuses).toEqual(['idle', 'handshaking'])
      expect(toFrame.ofType(MSG_HANDSHAKE_ACK)).toEqual([])
      expect(toFrame.ofType('to-node')).toEqual([])

      // The handshake still completes with a node that replies properly
      const node = startNode(world, frameRealm)
      await world.advance(5_000)
      expect(controller.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
      expect(node.state.received).toEqual([0, 1])
      expect(world.errors).toEqual([])
    },
  )

  test.each(MALFORMED)(
    'keeps its session when it receives a syn-ack with %s',
    async (_, fields) => {
      const {world, top, frame, toFrame, toTop} = setup()
      const controller = startConnection(world, top, frame)
      const node = startNode(world, frame)
      await world.advance(10)
      world.exec(controller.realm, () => controller.state.conn!.connect())
      await world.advance(100)
      expect(controller.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
      const {channelId} = controller.state.conn!.actor.getSnapshot().context

      toTop.forge(node.realm, synAck(channelId, fields))
      await world.advance(200)
      world.exec(controller.realm, () => controller.state.conn!.post('to-node', {n: 0}))
      world.exec(node.realm, () => node.state.node!.post('to-controller', {n: 0}))
      await world.advance(20_000)

      expect(world.errors).toEqual([])
      expect(controller.state.conn!.actor.getSnapshot().status).toBe('active')
      expect(controller.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
      expect(toFrame.ofType(MSG_HANDSHAKE_ACK)).toHaveLength(1)
      expect(controller.state.received).toEqual([0])
      expect(node.state.received).toEqual([0])
    },
  )

  test('still connects to a node that does not advertise reliable delivery', async () => {
    const {world, top, frame, toFrame, toTop} = setup()
    const controller = startConnection(world, top, frame)
    const frameRealm = world.load(frame, () => {})
    await world.advance(10)
    world.exec(controller.realm, () => {
      controller.state.conn!.post('to-node', {n: 0})
      controller.state.conn!.connect()
    })
    await world.advance(10)
    const {channelId} = controller.state.conn!.actor.getSnapshot().context

    toTop.forge(frameRealm, synAck(channelId, {instanceId: undefined}))
    await world.advance(10)

    expect(controller.state.statuses).toEqual(['idle', 'handshaking', 'connected'])
    expect(toFrame.ofType(MSG_HANDSHAKE_ACK)).toHaveLength(1)
    const [message] = toFrame.ofType('to-node')
    expect(message).toMatchObject({channelId, data: {n: 0}})
    expect(message).not.toHaveProperty('seq')
    expect(world.errors).toEqual([])
  })
})
