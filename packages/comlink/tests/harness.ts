/* oxlint-disable eslint/no-await-in-loop -- virtual time must advance sequentially */
import {setMaxListeners} from 'node:events'

import {
  createConnection,
  createNode,
  type Connection,
  type DeliveryOptions,
  type Node,
} from '../src/index'

/**
 * Deterministic PRNG so every fuzz run is reproducible from its seed.
 */
export const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

export class CountingEventTarget extends EventTarget {
  listenerCount = 0

  constructor() {
    super()
    // Many library listeners legitimately share the one simulated window.
    setMaxListeners(0, this)
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    this.listenerCount += 1
    super.addEventListener(type, listener, options)
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    this.listenerCount -= 1
    super.removeEventListener(type, listener, options)
  }
}

export interface Endpoint {
  origin: string
}

interface Packet {
  data: unknown
  origin: string
  source: WindowHandle
}

/**
 * A handle to a remote window, mirroring how a `WindowProxy` stays valid
 * (and keeps addressing the same frame) across reloads of its document.
 */
export class WindowHandle {
  constructor(
    private hub: Hub,
    readonly from: Endpoint,
    readonly to: Endpoint,
  ) {}

  postMessage(message: unknown, _options?: {targetOrigin?: string}): void {
    this.hub.enqueue({
      data: structuredClone(message),
      origin: this.from.origin,
      source: this.hub.handle(this.to, this.from),
    })
  }
}

/**
 * An adversarial transport. Nothing is delivered unless a test (or the
 * fuzzer) explicitly delivers it, and queued packets can be dropped,
 * duplicated, delayed or reordered.
 */
export class Hub {
  readonly bus = new CountingEventTarget()
  queue: Packet[] = []
  droppedCount = 0
  duplicatedCount = 0
  deliveredCount = 0

  private handles = new Map<string, WindowHandle>()
  private endpoints = new Map<string, Endpoint>()

  endpoint(origin: string): Endpoint {
    const existing = this.endpoints.get(origin)
    if (existing) {
      return existing
    }
    const endpoint = {origin}
    this.endpoints.set(origin, endpoint)
    return endpoint
  }

  handle(from: Endpoint, to: Endpoint): WindowHandle {
    const key = `${from.origin}->${to.origin}`
    const existing = this.handles.get(key)
    if (existing) {
      return existing
    }
    const handle = new WindowHandle(this, from, to)
    this.handles.set(key, handle)
    return handle
  }

  install(): void {
    const global = globalThis as {window?: unknown}
    global.window = this.bus
  }

  enqueue(packet: Packet): void {
    this.queue.push(packet)
  }

  deliverPacket(packet: Packet): void {
    this.deliveredCount += 1
    const event = new Event('message')
    Object.assign(event, {
      data: packet.data,
      origin: packet.origin,
      source: packet.source,
    })
    this.bus.dispatchEvent(event)
  }

  deliverOne(index = 0): boolean {
    const [packet] = this.queue.splice(index, 1)
    if (!packet) {
      return false
    }
    this.deliverPacket(packet)
    return true
  }

  deliverAll(): void {
    while (this.queue.length) {
      this.deliverOne()
    }
  }

  dropOne(index = 0): boolean {
    const [packet] = this.queue.splice(index, 1)
    if (!packet) {
      return false
    }
    this.droppedCount += 1
    return true
  }

  duplicateOne(index = 0): boolean {
    const packet = this.queue[index]
    if (!packet) {
      return false
    }
    this.duplicatedCount += 1
    this.queue.splice(index + 1, 0, structuredClone(packet))
    return true
  }

  shuffle(random: () => number): void {
    for (let i = this.queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1))
      const a = this.queue[i]
      const b = this.queue[j]
      if (a && b) {
        this.queue[i] = b
        this.queue[j] = a
      }
    }
  }
}

export type ParentMessage = {type: 'to-node'; data: {n: number}}
export type ChildMessage =
  | {type: 'to-parent'; data: {n: number}}
  | {type: 'fetch-echo'; data: {n: number}; response: {echo: number}}
  | {type: 'fetch-silent'; data: {n: number}; response: {echo: number}}

export interface Pair {
  channel: Connection<ParentMessage, ChildMessage>
  channelEndpoint: Endpoint
  channelIncarnations: number[][]
  hub: Hub
  node: Node<ChildMessage, ParentMessage>
  nodeEndpoint: Endpoint
  nodeIncarnations: number[][]
  receivedByChannel: number[]
  receivedByNode: number[]
  reloadChannel: () => void
  reloadNode: () => void
  stop: () => void
}

export const createPair = (
  hub: Hub,
  options: {delivery?: DeliveryOptions; heartbeat?: boolean; names?: [string, string]} = {},
): Pair => {
  const [parentName, childName] = options.names ?? ['parent', 'child']
  const channelEndpoint = hub.endpoint(`https://${parentName}.test`)
  const nodeEndpoint = hub.endpoint(`https://${childName}.test`)
  const receivedByChannel: number[] = []
  const receivedByNode: number[] = []
  const channelIncarnations: number[][] = [[]]
  const nodeIncarnations: number[][] = [[]]

  const pair = {
    channelEndpoint,
    channelIncarnations,
    hub,
    nodeEndpoint,
    nodeIncarnations,
    receivedByChannel,
    receivedByNode,
  } as Pair

  const attachChannel = (channel: Connection<ParentMessage, ChildMessage>) => {
    channel.on('to-parent', (data) => {
      receivedByChannel.push(data.n)
      channelIncarnations[channelIncarnations.length - 1]?.push(data.n)
    })
    channel.on('fetch-echo', (data) => ({echo: data.n}))
    channel.on('fetch-silent', () => undefined)
  }

  const attachNode = (node: Node<ChildMessage, ParentMessage>) => {
    node.on('to-node', (data) => {
      receivedByNode.push(data.n)
      nodeIncarnations[nodeIncarnations.length - 1]?.push(data.n)
    })
  }

  const createChannel = () => {
    const channel = createConnection<ParentMessage, ChildMessage>({
      connectTo: childName,
      delivery: options.delivery,
      heartbeat: options.heartbeat,
      name: parentName,
      target: hub.handle(channelEndpoint, nodeEndpoint) as unknown as MessageEventSource,
      targetOrigin: nodeEndpoint.origin,
    })
    attachChannel(channel)
    return channel
  }

  const createFreshNode = () => {
    const node = createNode<ChildMessage, ParentMessage>({
      connectTo: parentName,
      delivery: options.delivery,
      name: childName,
    })
    attachNode(node)
    return node
  }

  pair.channel = createChannel()
  pair.node = createFreshNode()

  pair.reloadNode = () => {
    pair.node.stop()
    nodeIncarnations.push([])
    pair.node = createFreshNode()
    pair.node.start()
  }

  pair.reloadChannel = () => {
    pair.channel.stop()
    channelIncarnations.push([])
    pair.channel = createChannel()
    pair.channel.start()
    pair.channel.connect()
  }

  pair.stop = () => {
    pair.channel.stop()
    pair.node.stop()
  }

  pair.channel.start()
  pair.node.start()
  pair.channel.connect()

  return pair
}

/**
 * Alternate simulated time passing with packet delivery until `ms` of
 * virtual time elapsed, so timers (handshake, retry, heartbeat) and the
 * messages they produce interleave the way they would in a browser.
 */
export const drive = async (
  hub: Hub,
  advance: (ms: number) => Promise<void>,
  ms: number,
): Promise<void> => {
  const step = 100
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await advance(Math.min(step, ms - elapsed))
    hub.deliverAll()
  }
  hub.deliverAll()
  await advance(0)
  hub.deliverAll()
}
