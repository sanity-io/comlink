import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createConnection, createNode} from '../src/index'
import {createPair, drive, Hub, type Pair} from './harness'

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('reliable delivery', () => {
  let hub: Hub
  let pair: Pair | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    hub = new Hub()
    hub.install()
  })

  afterEach(() => {
    pair?.stop()
    pair = undefined
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  const connect = async (options?: Parameters<typeof createPair>[1]) => {
    pair = createPair(hub, options)
    await drive(hub, advance, 3_000)
    expect(pair.channel.actor.getSnapshot().status === 'active').toBe(true)
    return pair
  }

  it('delivers messages posted before the connection is established', async () => {
    pair = createPair(hub)
    pair.channel.post('to-node', {n: 1})
    pair.channel.post('to-node', {n: 2})
    pair.node.post('to-parent', {n: 1})
    await drive(hub, advance, 3_000)
    expect(pair.receivedByNode).toEqual([1, 2])
    expect(pair.receivedByChannel).toEqual([1])
  })

  it('delivers messages in both directions once connected', async () => {
    const connected = await connect()
    connected.channel.post('to-node', {n: 1})
    connected.node.post('to-parent', {n: 7})
    await drive(hub, advance, 1_000)
    expect(connected.receivedByNode).toEqual([1])
    expect(connected.receivedByChannel).toEqual([7])

    await expect(
      (async () => {
        const promise = connected.node.fetch('fetch-echo', {n: 42})
        await drive(hub, advance, 2_000)
        return promise
      })(),
    ).resolves.toEqual({echo: 42})
  })

  it('does not lose messages posted while an iframe reloads with heartbeats disabled', async () => {
    const connected = await connect({heartbeat: false})
    connected.channel.post('to-node', {n: 1})
    await drive(hub, advance, 1_000)
    expect(connected.receivedByNode).toEqual([1])

    connected.reloadNode()
    // The channel still believes it is connected to the previous document.
    connected.channel.post('to-node', {n: 2})
    connected.channel.post('to-node', {n: 3})
    connected.channel.post('to-node', {n: 4})

    await drive(hub, advance, 30_000)
    expect(connected.receivedByNode).toEqual([1, 2, 3, 4])
  })

  it('does not lose node messages when the channel reloads', async () => {
    const connected = await connect()
    connected.node.post('to-parent', {n: 1})
    await drive(hub, advance, 1_000)
    expect(connected.receivedByChannel).toEqual([1])

    connected.reloadChannel()
    connected.node.post('to-parent', {n: 2})
    connected.node.post('to-parent', {n: 3})

    await drive(hub, advance, 30_000)
    expect(connected.receivedByChannel).toEqual([1, 2, 3])
  })

  it('survives a reload in the middle of the handshake', async () => {
    pair = createPair(hub)
    pair.channel.post('to-node', {n: 1})
    // Deliver only part of the handshake, then reload the frame.
    await advance(600)
    hub.deliverOne()
    pair.reloadNode()
    pair.channel.post('to-node', {n: 2})
    await drive(hub, advance, 30_000)
    expect(pair.receivedByNode).toEqual([1, 2])
  })

  it('survives back-to-back reloads with messages in flight', async () => {
    const connected = await connect()
    connected.channel.post('to-node', {n: 1})
    connected.reloadNode()
    connected.channel.post('to-node', {n: 2})
    await drive(hub, advance, 700)
    connected.reloadNode()
    connected.channel.post('to-node', {n: 3})
    await drive(hub, advance, 700)
    connected.reloadNode()
    await drive(hub, advance, 30_000)
    expect(connected.receivedByNode).toEqual([1, 2, 3])
  })

  it('delivers exactly once in order despite dropped, duplicated and reordered packets', async () => {
    const connected = await connect()
    for (let n = 1; n <= 6; n += 1) {
      connected.channel.post('to-node', {n})
    }
    // Adversarially mangle everything currently on the wire.
    hub.duplicateOne(0)
    hub.dropOne(1)
    const queue = hub.queue
    queue.reverse()
    await drive(hub, advance, 30_000)
    expect(connected.receivedByNode).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('resolves fetches issued while disconnected once reconnected', async () => {
    const connected = await connect()
    connected.reloadNode()
    const promise = connected.node.fetch('fetch-echo', {n: 9})
    const expectation = expect(promise).resolves.toEqual({echo: 9})
    // With no channel traffic and heartbeats off, the channel discovers
    // the new document through its session probe and re-handshakes.
    await drive(hub, advance, 90_000)
    await expectation
    expect(connected.receivedByChannel).toEqual([])
  })

  it('rejects fetches that never receive a response instead of hanging', async () => {
    const connected = await connect()
    const promise = connected.node.fetch(
      'fetch-silent',
      {n: 1},
      {responseTimeout: 2_000, suppressWarnings: true},
    )
    const expectation = expect(promise).rejects.toThrow('No response received')
    await drive(hub, advance, 10_000)
    await expectation
  })

  it('rejects aborted fetches and does not deliver them later', async () => {
    pair = createPair(hub)
    const controller = new AbortController()
    const promise = pair.node.fetch(
      'fetch-echo',
      {n: 5},
      {signal: controller.signal, suppressWarnings: true},
    )
    const expectation = expect(promise).rejects.toThrow('Request aborted')
    controller.abort()
    await expectation
    await drive(hub, advance, 5_000)
    expect(pair.receivedByChannel).toEqual([])
  })

  it('reports, rather than silently drops, messages beyond the pending limit', async () => {
    pair = createPair(hub, {delivery: {maxPendingMessages: 3}})
    const dropped: string[] = []
    pair.channel.actor.on('delivery.dropped', (event) => {
      dropped.push(event.message.type)
    })
    for (let n = 1; n <= 5; n += 1) {
      pair.channel.post('to-node', {n})
    }
    expect(dropped).toEqual(['to-node', 'to-node'])
    await drive(hub, advance, 5_000)
    expect(pair.receivedByNode).toEqual([1, 2, 3])
  })

  it('does not let an aborted fetch block later messages', async () => {
    const connected = await connect()
    const controller = new AbortController()
    const promise = connected.node.fetch(
      'fetch-silent',
      {n: 1},
      {signal: controller.signal, suppressWarnings: true},
    )
    const expectation = expect(promise).rejects.toThrow('Request aborted')
    await drive(hub, advance, 500)
    controller.abort()
    await expectation

    connected.node.post('to-parent', {n: 2})
    connected.node.post('to-parent', {n: 3})
    await drive(hub, advance, 10_000)
    expect(connected.receivedByChannel).toEqual([2, 3])
    expect(connected.node.actor.getSnapshot().context.buffer).toEqual([])
  })

  it('does not let a timed-out fetch block later messages', async () => {
    const connected = await connect()
    const promise = connected.node.fetch(
      'fetch-silent',
      {n: 1},
      {responseTimeout: 2_000, suppressWarnings: true},
    )
    const expectation = expect(promise).rejects.toThrow('No response received')
    await drive(hub, advance, 10_000)
    await expectation

    connected.node.post('to-parent', {n: 2})
    await drive(hub, advance, 10_000)
    expect(connected.receivedByChannel).toEqual([2])
  })

  it('expires fetches even while disconnected from the peer', async () => {
    const connected = await connect()
    const promise = connected.node.fetch(
      'fetch-silent',
      {n: 1},
      {responseTimeout: 2_000, suppressWarnings: true},
    )
    const expectation = expect(promise).rejects.toThrow('No response received')
    await drive(hub, advance, 500)
    // The peer vanishes entirely; the deadline must still be honored.
    connected.channel.stop()
    await drive(hub, advance, 10_000)
    await expectation
  })

  it('reconnects when the same channel disconnects and connects again', async () => {
    const connected = await connect()
    connected.channel.disconnect()
    await drive(hub, advance, 2_000)
    connected.channel.connect()
    await drive(hub, advance, 10_000)
    connected.channel.post('to-node', {n: 1})
    connected.node.post('to-parent', {n: 2})
    await drive(hub, advance, 10_000)
    expect(connected.receivedByNode).toEqual([1])
    expect(connected.receivedByChannel).toEqual([2])
  })

  it('resends an acknowledged fetch to a replacement channel when its response was lost', async () => {
    const connected = await connect()
    const promise = connected.node.fetch('fetch-echo', {n: 21})
    const expectation = expect(promise).resolves.toEqual({echo: 21})
    // Walk the exchange packet by packet until the response is on the
    // wire, then lose it after the request itself was acknowledged.
    await advance(0)
    hub.deliverAll()
    await advance(0)
    await advance(0)
    const responseIndex = hub.queue.findIndex(
      (packet) => (packet.data as {type?: string}).type === 'comlink/response',
    )
    expect(responseIndex).toBeGreaterThanOrEqual(0)
    hub.dropOne(responseIndex)
    hub.deliverAll()
    await advance(0)
    hub.deliverAll()

    connected.reloadChannel()
    await drive(hub, advance, 30_000)
    await expectation
  })

  it('ignores stale handshake replies from a previous peer incarnation', async () => {
    const connected = await connect()
    const channelId = connected.channel.actor.getSnapshot().context.channelId
    hub.handle(connected.nodeEndpoint, connected.channelEndpoint).postMessage(
      {
        channelId,
        data: {
          handshakeId: 'hs-stale',
          protocolVersion: 2,
          senderId: 'snd-previous-incarnation',
          startSeq: 1,
        },
        domain: 'sanity/comlink',
        from: 'child',
        id: 'stale-syn-ack',
        to: 'parent',
        type: 'comlink/handshake/syn-ack',
      },
      {targetOrigin: connected.channelEndpoint.origin},
    )
    hub.deliverAll()
    await advance(0)
    hub.deliverAll()

    connected.channel.post('to-node', {n: 8})
    connected.node.post('to-parent', {n: 9})
    await drive(hub, advance, 10_000)
    expect(connected.receivedByNode).toEqual([8])
    expect(connected.receivedByChannel).toEqual([9])
  })

  it('supports multiple channels sharing one transport without cross-talk', async () => {
    const first = await connect({names: ['parent-a', 'child-a']})
    const secondHubPair = createPair(hub, {names: ['parent-b', 'child-b']})
    await drive(hub, advance, 3_000)

    first.channel.post('to-node', {n: 1})
    secondHubPair.channel.post('to-node', {n: 2})
    secondHubPair.node.post('to-parent', {n: 3})
    first.node.post('to-parent', {n: 4})
    await drive(hub, advance, 5_000)

    expect(first.receivedByNode).toEqual([1])
    expect(secondHubPair.receivedByNode).toEqual([2])
    expect(secondHubPair.receivedByChannel).toEqual([3])
    expect(first.receivedByChannel).toEqual([4])
    secondHubPair.stop()
  })

  it('stops without leaking timers or listeners', async () => {
    const connected = await connect()
    connected.channel.post('to-node', {n: 1})
    await drive(hub, advance, 1_000)

    const listenersBefore = hub.bus.listenerCount
    expect(listenersBefore).toBeGreaterThan(0)
    connected.stop()
    pair = undefined
    await advance(0)
    expect(hub.bus.listenerCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps working through a controller-style target replacement', async () => {
    // A fresh connection to the same target window (as happens when a
    // controller adds a target for a reloaded frame) must converge with
    // the surviving node.
    const connected = await connect()
    connected.node.post('to-parent', {n: 1})
    await drive(hub, advance, 1_000)

    const replacement = createConnection({
      connectTo: 'child',
      name: 'parent',
      target: hub.handle(
        connected.channelEndpoint,
        connected.nodeEndpoint,
      ) as unknown as MessageEventSource,
      targetOrigin: connected.nodeEndpoint.origin,
    })
    const received: number[] = []
    replacement.on('to-parent', (data) => {
      received.push(data.n)
    })
    replacement.start()
    connected.channel.stop()
    connected.channel = replacement as Pair['channel']
    replacement.connect()

    connected.node.post('to-parent', {n: 2})
    await drive(hub, advance, 30_000)
    expect(received).toEqual([2])
  })
})

describe('peers without delivery acknowledgements', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('still delivers to a legacy node that only answers with responses', async () => {
    const hub = new Hub()
    hub.install()
    const parent = hub.endpoint('https://parent.test')
    const child = hub.endpoint('https://child.test')
    const toChild = hub.handle(parent, child)
    const toParent = hub.handle(child, parent)

    const received: number[] = []
    let channelId = ''
    let synCount = 0
    // A minimal peer implementing the pre-reliability handshake: it
    // acknowledges messages with a plain response and never sends
    // delivery acknowledgements or sequence numbers.
    const legacyListener = (event: Event) => {
      const messageEvent = event as MessageEvent
      const data = messageEvent.data as {
        channelId: string
        id: string
        type: string
      }
      if (!data || typeof data !== 'object' || data.type === undefined) {
        return
      }
      if (data.type === 'comlink/handshake/syn') {
        synCount += 1
        channelId = data.channelId
        toParent.postMessage(
          {
            channelId,
            data: undefined,
            domain: 'sanity/comlink',
            from: 'child',
            id: 'legacy-syn-ack',
            to: 'parent',
            type: 'comlink/handshake/syn-ack',
          },
          {targetOrigin: parent.origin},
        )
        return
      }
      if (data.type === 'to-node') {
        received.push((data as unknown as {data: {n: number}}).data.n)
        toParent.postMessage(
          {
            channelId,
            data: undefined,
            domain: 'sanity/comlink',
            from: 'child',
            id: `legacy-response-${data.id}`,
            responseTo: data.id,
            to: 'parent',
            type: 'comlink/response',
          },
          {targetOrigin: parent.origin},
        )
      }
    }
    hub.bus.addEventListener('message', legacyListener)

    const channel = createConnection<{type: 'to-node'; data: {n: number}}, never>({
      connectTo: 'child',
      name: 'parent',
      target: toChild as unknown as MessageEventSource,
      targetOrigin: child.origin,
    })
    channel.start()
    channel.connect()
    channel.post('to-node', {n: 1})
    await drive(hub, advance, 5_000)
    channel.post('to-node', {n: 2})
    await drive(hub, advance, 5_000)
    expect(received).toEqual([1, 2])
    // Session probes must not be sent to peers that never advertised
    // reliable delivery: a legacy peer would treat each one as a fresh
    // handshake and tear the connection down.
    const synsAfterConnect = synCount
    await drive(hub, advance, 65_000)
    expect(synCount).toBe(synsAfterConnect)
    channel.post('to-node', {n: 3})
    await drive(hub, advance, 5_000)
    expect(received).toEqual([1, 2, 3])
    channel.stop()
    hub.bus.removeEventListener('message', legacyListener)
  })

  it('a legacy channel can still fetch from a hardened node', async () => {
    const hub = new Hub()
    hub.install()
    const parent = hub.endpoint('https://parent.test')
    const child = hub.endpoint('https://child.test')
    const node = createNode<
      {type: 'to-parent'; data: {n: number}},
      {type: 'fetch-echo'; data: {n: number}; response: {echo: number}}
    >({connectTo: 'parent', name: 'child'})
    const received: number[] = []
    hub.bus.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data as {data?: {n: number}; type?: string}
      if (data?.type === 'to-parent' && data.data) {
        received.push(data.data.n)
      }
    })
    node.start()

    const toNode = hub.handle(parent, child)
    toNode.postMessage(
      {
        channelId: 'legacy-channel',
        data: undefined,
        domain: 'sanity/comlink',
        from: 'parent',
        id: 'legacy-syn',
        to: 'child',
        type: 'comlink/handshake/syn',
      },
      {targetOrigin: child.origin},
    )
    await drive(hub, advance, 1_000)
    toNode.postMessage(
      {
        channelId: 'legacy-channel',
        data: undefined,
        domain: 'sanity/comlink',
        from: 'parent',
        id: 'legacy-ack',
        to: 'child',
        type: 'comlink/handshake/ack',
      },
      {targetOrigin: child.origin},
    )
    await drive(hub, advance, 1_000)
    node.post('to-parent', {n: 3})
    await drive(hub, advance, 2_000)
    // The hardened node must not retransmit indefinitely to a peer that
    // never acknowledges: its queue drains after the first transmission.
    expect(node.actor.getSnapshot().context.buffer).toEqual([])
    expect(received).toEqual([3])
    node.stop()
  })
})
