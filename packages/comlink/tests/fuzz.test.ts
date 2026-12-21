/* oxlint-disable eslint/no-await-in-loop -- fuzz steps interleave timers and delivery sequentially */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createPair, drive, Hub, mulberry32, type Pair} from './harness'

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/**
 * Within one receiver incarnation, deliveries are duplicate-free and in
 * sender order: they form a subsequence of everything ever sent. Across
 * incarnations a message may legitimately be delivered again, to the
 * fresh document that replaced the one that first received it.
 */
const expectIncarnationsValid = (sent: number[], incarnations: number[][]) => {
  for (const incarnation of incarnations) {
    expect(new Set(incarnation).size).toBe(incarnation.length)
    const positions = incarnation.map((n) => sent.indexOf(n))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].toSorted((a, b) => a - b))
  }
}

/**
 * A faithful miniature of the pre-hardening semantics: buffer while not
 * connected, send exactly once while connected, never acknowledge, never
 * retry, and drop whatever arrives at a document that has not completed a
 * handshake. The fuzzer must be able to catch this model losing messages;
 * otherwise it would not be evidence for the hardened implementation.
 */
class LegacyModel {
  alive = true
  connected = false
  handshaken = false
  buffer: number[] = []
  received: number[] = []
  sent: number[] = []

  constructor(private hub: Hub) {}

  post(n: number): void {
    this.sent.push(n)
    if (!this.connected) {
      this.buffer.push(n)
      return
    }
    this.send(n)
  }

  private send(n: number): void {
    this.hub.enqueue({
      data: {n, type: 'app'},
      origin: 'https://parent.test',
      source: this.hub.handle(
        this.hub.endpoint('https://child.test'),
        this.hub.endpoint('https://parent.test'),
      ),
    })
  }

  connect(): void {
    this.connected = true
    this.handshaken = true
    const buffered = this.buffer
    this.buffer = []
    buffered.forEach((n) => this.send(n))
  }

  reloadReceiver(): void {
    // A reloaded document drops in-flight application messages until a
    // new handshake, which a still-"connected" legacy sender never runs.
    this.handshaken = false
  }

  receive(data: {n?: number; type?: string}): void {
    if (this.alive && this.handshaken && data.type === 'app' && typeof data.n === 'number') {
      this.received.push(data.n)
    }
  }
}

describe('legacy reference model (fuzzer sensitivity)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('loses messages across an iframe reload, deterministically', () => {
    const hub = new Hub()
    hub.install()
    const model = new LegacyModel(hub)
    hub.bus.addEventListener('message', (event) => {
      model.receive((event as MessageEvent).data as {n?: number; type?: string})
    })
    model.connect()
    model.post(1)
    hub.deliverAll()
    model.reloadReceiver()
    model.post(2)
    model.post(3)
    hub.deliverAll()
    expect(model.received).toEqual([1])
    expect(model.sent).toEqual([1, 2, 3])
  })

  it('loses messages under the seeded adversarial operation mix', () => {
    let totalLost = 0
    for (let seed = 1; seed <= 10; seed += 1) {
      const hub = new Hub()
      hub.install()
      const model = new LegacyModel(hub)
      hub.bus.addEventListener('message', (event) => {
        model.receive((event as MessageEvent).data as {n?: number; type?: string})
      })
      model.connect()
      const random = mulberry32(seed)
      let next = 1
      for (let step = 0; step < 40; step += 1) {
        const op = Math.floor(random() * 5)
        if (op === 0) {
          model.post(next)
          next += 1
        } else if (op === 1) {
          model.reloadReceiver()
        } else if (op === 2) {
          hub.dropOne()
        } else if (op === 3) {
          hub.duplicateOne()
          hub.deliverAll()
        } else {
          hub.shuffle(random)
          hub.deliverAll()
        }
      }
      hub.deliverAll()
      totalLost += model.sent.filter((n) => !model.received.includes(n)).length
    }
    expect(totalLost).toBeGreaterThan(0)
  })
})

describe('seeded adversarial fuzzing', () => {
  let pair: Pair | undefined

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    pair?.stop()
    pair = undefined
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('never loses, duplicates or reorders messages across reloads and a hostile transport', async () => {
    for (let seed = 1; seed <= 16; seed += 1) {
      const hub = new Hub()
      hub.install()
      pair = createPair(hub)
      await drive(hub, advance, 3_000)

      const random = mulberry32(seed)
      let sentToNode: number[] = []
      let sentToChannel: number[] = []
      let nextToNode = 1
      let nextToChannel = 1

      for (let step = 0; step < 48; step += 1) {
        const op = Math.floor(random() * 8)
        if (op === 0) {
          const count = 1 + Math.floor(random() * 3)
          for (let i = 0; i < count; i += 1) {
            const n = nextToNode
            nextToNode += 1
            sentToNode.push(n)
            pair.channel.post('to-node', {n})
          }
        } else if (op === 1) {
          const n = nextToChannel
          nextToChannel += 1
          sentToChannel.push(n)
          pair.node.post('to-parent', {n})
        } else if (op === 2) {
          // Packets already dispatched survive a reload; only state
          // retained solely in the destroyed sender's memory does not.
          // Settle the wire, then scope expectations to the new sender
          // incarnation.
          hub.deliverAll()
          await advance(0)
          hub.deliverAll()
          pair.reloadNode()
          sentToChannel = [...pair.receivedByChannel]
        } else if (op === 3) {
          hub.deliverAll()
          await advance(0)
          hub.deliverAll()
          pair.reloadChannel()
          sentToNode = [...pair.receivedByNode]
        } else if (op === 4) {
          const count = Math.floor(random() * 3)
          for (let i = 0; i < count; i += 1) {
            hub.dropOne(Math.floor(random() * Math.max(1, hub.queue.length)))
          }
        } else if (op === 5) {
          hub.duplicateOne(Math.floor(random() * Math.max(1, hub.queue.length)))
          await advance(50)
          hub.deliverAll()
        } else if (op === 6) {
          hub.shuffle(random)
          await advance(50)
          hub.deliverAll()
        } else {
          await drive(hub, advance, 200 + Math.floor(random() * 1_800))
        }

        // At every step, deliveries within each receiver incarnation
        // are duplicate-free and in order.
        expectIncarnationsValid(sentToNode, pair.nodeIncarnations)
        expectIncarnationsValid(sentToChannel, pair.channelIncarnations)
      }

      // Heal the transport and give the protocol time to notice dead
      // peers, re-handshake and retransmit until everything converges.
      let converged = false
      for (let attempt = 0; attempt < 400 && !converged; attempt += 1) {
        await advance(250)
        hub.deliverAll()
        converged =
          sentToNode.every((n) => pair?.receivedByNode.includes(n)) &&
          sentToChannel.every((n) => pair?.receivedByChannel.includes(n)) &&
          hub.queue.length === 0 &&
          pair.channel.actor.getSnapshot().context.buffer.length === 0 &&
          pair.node.actor.getSnapshot().context.buffer.length === 0
      }

      // Nothing was lost: every surviving message reached a receiver.
      // Nothing was invented: every delivery was really sent.
      expect(
        [...new Set(pair.receivedByNode)].toSorted((a, b) => a - b),
        `seed ${seed}: node deliveries`,
      ).toEqual([...new Set(sentToNode)].toSorted((a, b) => a - b))
      expect(
        [...new Set(pair.receivedByChannel)].toSorted((a, b) => a - b),
        `seed ${seed}: channel deliveries`,
      ).toEqual([...new Set(sentToChannel)].toSorted((a, b) => a - b))
      expectIncarnationsValid(sentToNode, pair.nodeIncarnations)
      expectIncarnationsValid(sentToChannel, pair.channelIncarnations)
      // No retained state leaks once everything is acknowledged.
      expect(
        pair.channel.actor.getSnapshot().context.buffer,
        `seed ${seed}: channel buffer`,
      ).toEqual([])
      expect(pair.node.actor.getSnapshot().context.buffer, `seed ${seed}: node buffer`).toEqual([])

      pair.stop()
      pair = undefined
      vi.clearAllTimers()
    }
  }, 60_000)

  it('handles bursty traffic in both directions without loss', async () => {
    const hub = new Hub()
    hub.install()
    pair = createPair(hub)
    await drive(hub, advance, 3_000)

    const sentToNode = Array.from({length: 120}, (_, index) => index + 1)
    const sentToChannel = Array.from({length: 120}, (_, index) => index + 1)
    sentToNode.forEach((n) => pair?.channel.post('to-node', {n}))
    sentToChannel.forEach((n) => pair?.node.post('to-parent', {n}))
    // Let the requests actually reach the wire before the frame goes
    // away; anything still only in the destroyed context's memory is
    // unrecoverable by construction.
    await advance(0)
    pair.reloadNode()

    await drive(hub, advance, 60_000)
    expect(pair.receivedByNode).toEqual(sentToNode)
    expect(pair.receivedByChannel).toEqual(sentToChannel)
  }, 30_000)
})
