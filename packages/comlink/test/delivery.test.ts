import * as fc from 'fast-check'
import {describe, expect, test} from 'vitest'

import {
  DELIVERY_PROTOCOL_VERSION,
  RETRANSMIT_TIMEOUT,
  RETRANSMIT_TIMEOUT_MAX,
} from '../src/constants'
import {
  acknowledge,
  acknowledgeBy,
  append,
  backoff,
  conclude,
  createInbox,
  createOutbox,
  drain,
  inFlight,
  joinPeers,
  readSession,
  receive,
  resetInbox,
  retirePeers,
  switchInboxPeer,
  transmit,
  unacknowledged,
  withdraw,
  type Inbox,
  type Outbox,
  type Peer,
  type Sequenced,
} from '../src/delivery'

type Step =
  | {op: 'post'; count: number}
  | {op: 'transmit'}
  | {op: 'retransmit'}
  | {op: 'deliver'; pick: number; keep: boolean}
  | {op: 'drop'; pick: number}
  | {op: 'ack'; pick: number; keep: boolean}

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.record({op: fc.constant('post'), count: fc.integer({min: 1, max: 5})}),
  fc.record({op: fc.constant('transmit')}),
  fc.record({op: fc.constant('retransmit')}),
  // `keep` leaves a copy behind, which is delivered again later
  fc.record({op: fc.constant('deliver'), pick: fc.nat(), keep: fc.boolean()}),
  fc.record({op: fc.constant('drop'), pick: fc.nat()}),
  fc.record({op: fc.constant('ack'), pick: fc.nat(), keep: fc.boolean()}),
)

const take = <T>(items: T[], pick: number, keep: boolean): T | undefined => {
  if (!items.length) return undefined
  const index = pick % items.length
  const item = items[index]
  if (!keep) items.splice(index, 1)
  return item
}

/**
 * A sender and receiver connected by links that lose, duplicate and reorder
 * packets in both directions.
 */
const simulate = (steps: Step[], window: number) => {
  let outbox: Outbox<number> = createOutbox()
  let inbox: Inbox<number> = createInbox()
  const delivered: number[] = []
  const packets: Sequenced<number>[] = []
  const acks: number[] = []
  let posted = 0

  const send = () => {
    const result = transmit(outbox, window)
    outbox = result.outbox
    packets.push(...result.transmitted)
  }
  const accept = (packet: Sequenced<number>) => {
    const result = receive(inbox, packet.seq, packet.message, window)
    inbox = result.inbox
    delivered.push(...result.delivered)
    acks.push(inbox.next)
  }
  const confirm = (ack: number) => {
    outbox = acknowledge(outbox, ack).outbox
  }

  for (const step of steps) {
    switch (step.op) {
      case 'post':
        for (let index = 0; index < step.count; index++) outbox = append(outbox, posted++)
        break
      case 'transmit':
        send()
        break
      case 'retransmit':
        packets.push(...inFlight(outbox))
        break
      case 'deliver': {
        const packet = take(packets, step.pick, step.keep)
        if (packet) accept(packet)
        break
      }
      case 'drop':
        take(packets, step.pick, false)
        break
      case 'ack': {
        const ack = take(acks, step.pick, step.keep)
        if (ack !== undefined) confirm(ack)
        break
      }
      default:
        step satisfies never
    }
  }

  // Once the links stop misbehaving, retransmissions deliver everything
  for (let round = 0; outbox.entries.length && round < posted + 1; round++) {
    packets.splice(0, packets.length, ...inFlight(outbox))
    send()
    for (const packet of packets.splice(0)) accept(packet)
    for (const ack of acks.splice(0)) confirm(ack)
  }

  return {delivered, posted, outbox, inbox}
}

describe('delivery', () => {
  test('delivers every message exactly once and in order over lossy, duplicating and reordering links', async () => {
    await fc.assert(
      fc.property(
        fc.array(stepArbitrary, {maxLength: 300}),
        fc.integer({min: 1, max: 16}),
        (steps, window) => {
          const {delivered, posted, outbox, inbox} = simulate(steps, window)
          expect(delivered).toEqual(Array.from({length: posted}, (_, index) => index))
          expect(outbox.entries).toEqual([])
          expect(inbox.pending).toEqual([])
        },
      ),
    )
  })

  test('keeps at most a window of unacknowledged messages in flight', async () => {
    await fc.assert(
      fc.property(fc.integer({min: 0, max: 50}), fc.integer({min: 1, max: 16}), (count, window) => {
        let outbox = createOutbox<number>()
        for (let index = 0; index < count; index++) outbox = append(outbox, index)
        const {outbox: next, transmitted} = transmit(outbox, window)
        expect(transmitted.map(({seq}) => seq)).toEqual(
          Array.from({length: Math.min(count, window)}, (_, index) => index),
        )
        expect(transmit(next, window).transmitted).toEqual([])
      }),
    )
  })

  test('ignores acknowledgements that are stale, premature or malformed', async () => {
    await fc.assert(
      fc.property(
        fc.integer({min: 1, max: 20}),
        fc.oneof(fc.integer({min: -5, max: 40}), fc.double(), fc.constant(Number.NaN)),
        (count, ack) => {
          let outbox = createOutbox<number>()
          for (let index = 0; index < count; index++) outbox = append(outbox, index)
          outbox = transmit(outbox, Math.ceil(count / 2)).outbox
          const result = acknowledge(outbox, ack)
          const valid = Number.isSafeInteger(ack) && ack > 0 && ack <= outbox.sent
          expect(result.progressed).toBe(valid)
          expect(unacknowledged(result.outbox)).toBe(valid ? ack : 0)
        },
      ),
    )
  })

  test('withdraws only messages that were never transmitted, keeping the sequence contiguous', async () => {
    await fc.assert(
      fc.property(fc.integer({min: 1, max: 20}), fc.nat(), fc.nat(), (count, transmitted, pick) => {
        let outbox = createOutbox<number>()
        for (let index = 0; index < count; index++) outbox = append(outbox, index)
        outbox = transmit(outbox, transmitted % (count + 1) || 1).outbox
        const target = pick % count
        const result = withdraw(outbox, (message) => message === target)

        if (target < outbox.sent) {
          expect(result).toEqual({outbox, withdrawn: undefined})
          return
        }
        expect(result.withdrawn).toBe(target)
        expect(result.outbox.entries.map(({message}) => message)).toEqual(
          Array.from({length: count}, (_, index) => index).filter((index) => index !== target),
        )
        expect(result.outbox.entries.map(({seq}) => seq)).toEqual(
          Array.from({length: count - 1}, (_, index) => index),
        )
        expect(result.outbox.next).toBe(count - 1)
        expect(result.outbox.sent).toBe(outbox.sent)
      }),
    )
  })

  test('concludes what was transmitted, for peers that stop acknowledging messages', () => {
    let outbox = createOutbox<string>()
    for (const message of ['a', 'b', 'c', 'd']) outbox = append(outbox, message)
    outbox = transmit(outbox, 2).outbox

    const concluded = conclude(outbox)

    expect(concluded.entries).toEqual([
      {seq: 2, message: 'c'},
      {seq: 3, message: 'd'},
    ])
    expect(inFlight(concluded)).toEqual([])
    expect(unacknowledged(concluded)).toBe(2)
    expect(drain(concluded).drained.map(({message}) => message)).toEqual(['c', 'd'])
    expect(conclude(concluded)).toEqual(concluded)
  })

  test('keeps receive state across sessions with the same peer instance', () => {
    let inbox = createInbox<string>()
    inbox = resetInbox(inbox, 'peer-a', 0)
    inbox = receive(inbox, 0, 'a0').inbox
    inbox = receive(inbox, 2, 'a2').inbox

    // A new session with the same instance doesn't deliver message 0 again
    inbox = resetInbox(inbox, 'peer-a', 0)
    expect(receive(inbox, 0, 'a0').delivered).toEqual([])
    expect(receive(inbox, 1, 'a1').delivered).toEqual(['a1', 'a2'])

    // A new instance starts from scratch
    const fresh = resetInbox(inbox, 'peer-b', 0)
    expect(fresh).toEqual({peer: 'peer-b', next: 0, pending: []})
    expect(receive(fresh, 0, 'b0').delivered).toEqual(['b0'])
  })

  test('preserves a previous peer watermark across transient switches and bounds history', () => {
    let inbox = createInbox<string>()
    let history = new Map<string, number>()

    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-a', 0, 2))
    inbox = receive(inbox, 0, 'a0').inbox
    inbox = receive(inbox, 1, 'a1').inbox

    // Switching to another peer and back does not reset peer-a's delivered watermark
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-b', 0, 2))
    expect(inbox).toEqual({peer: 'peer-b', next: 0, pending: []})

    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-a', 0, 2))
    expect(inbox).toEqual({peer: 'peer-a', next: 2, pending: []})
    expect(receive(inbox, 0, 'a0').delivered).toEqual([])
    expect(receive(inbox, 1, 'a1').delivered).toEqual([])
    expect(receive(inbox, 2, 'a2').delivered).toEqual(['a2'])

    // History stays bounded to maxRemembered peers
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-c', 0, 2))
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-d', 0, 2))
    expect(history.size).toBe(2)
  })

  test('skips messages that a previous instance of the receiver acknowledged', () => {
    // An outdated handshake is the first to reach a new instance of the receiver
    let inbox = resetInbox(createInbox<string>(), 'peer-a', 0)
    inbox = receive(inbox, 4, 'a4').inbox
    expect(inbox).toEqual({peer: 'peer-a', next: 0, pending: [{seq: 4, message: 'a4'}]})

    // The peer then tells that it won't send the first three messages again
    inbox = resetInbox(inbox, 'peer-a', 3)
    expect(inbox).toEqual({peer: 'peer-a', next: 3, pending: []})
    expect(receive(inbox, 3, 'a3').delivered).toEqual(['a3'])
    expect(receive(receive(inbox, 3, 'a3').inbox, 4, 'a4').delivered).toEqual(['a4'])

    let history = new Map<string, number>()
    ;({inbox, history} = switchInboxPeer(createInbox<string>(), history, 'peer-a', 0))
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-a', 3))
    expect(inbox).toEqual({peer: 'peer-a', next: 3, pending: []})
  })

  test('remembers the watermark of a peer that is switched to when history is full', () => {
    let inbox = createInbox<string>()
    let history = new Map<string, number>()

    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-a', 0, 2))
    inbox = receive(inbox, 0, 'a0').inbox
    inbox = receive(inbox, 1, 'a1').inbox
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-b', 0, 2))
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-c', 0, 2))
    expect([...history.keys()]).toEqual(['peer-a', 'peer-b'])

    // Remembering peer-c must not evict peer-a, the oldest, while switching to it
    ;({inbox, history} = switchInboxPeer(inbox, history, 'peer-a', 0, 2))
    expect(inbox).toEqual({peer: 'peer-a', next: 2, pending: []})
    expect([...history.keys()]).toEqual(['peer-b', 'peer-c'])
  })

  test('retains messages until every peer of a session acknowledged them', () => {
    let outbox: Outbox<string> = createOutbox()
    for (const message of ['m0', 'm1', 'm2', 'm3']) outbox = append(outbox, message)
    outbox = transmit(outbox, 3).outbox
    let peers = new Map<string, Peer<string>>()
    let history = new Map<string, number>()
    ;({peers, history} = joinPeers(peers, history, 'node-a', 0, unacknowledged(outbox)))
    ;({peers, history} = joinPeers(peers, history, 'node-b', 0, unacknowledged(outbox)))
    const messages = () => outbox.entries.map(({message}) => message)
    const acknowledgeAs = (peer: string, ack: number) => {
      const result = acknowledgeBy(outbox, peers, peer, ack)
      ;({outbox, peers} = result)
      return result.progressed
    }

    expect(acknowledgeAs('node-a', 3)).toBe(false)
    expect(messages()).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(acknowledgeAs('node-b', 2)).toBe(true)
    expect(messages()).toEqual(['m2', 'm3'])

    // Stale, repeated and premature acknowledgements, and those of peers that take no part
    for (const [peer, ack] of [
      ['node-a', 2],
      ['node-a', 3],
      ['node-b', 2],
      ['node-b', 4],
      ['node-c', 3],
    ] as const) {
      expect(acknowledgeAs(peer, ack)).toBe(false)
    }
    for (const ack of [Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5, '3', null, undefined]) {
      expect(acknowledgeAs('node-b', ack as number)).toBe(false)
    }
    expect(messages()).toEqual(['m2', 'm3'])
    expect(peers.get('node-b')!.acked).toBe(2)

    // A peer that joins later has yet to acknowledge what is retained
    ;({peers, history} = joinPeers(peers, history, 'node-c', 0, unacknowledged(outbox)))
    expect(acknowledgeAs('node-b', 3)).toBe(false)
    expect(messages()).toEqual(['m2', 'm3'])
    expect(acknowledgeAs('node-c', 3)).toBe(true)
    expect(messages()).toEqual(['m3'])
  })

  test('releases exactly the messages that every peer acknowledged', async () => {
    await fc.assert(
      fc.property(
        fc.integer({min: 1, max: 4}),
        fc.array(
          fc.record({
            post: fc.nat({max: 3}),
            peer: fc.nat({max: 3}),
            ack: fc.integer({min: -2, max: 40}),
          }),
          {maxLength: 60},
        ),
        (count, steps) => {
          let outbox: Outbox<number> = createOutbox()
          let peers = new Map<string, Peer<number>>()
          let history = new Map<string, number>()
          for (let index = 0; index < count; index++) {
            ;({peers, history} = joinPeers(peers, history, `node-${index}`, 0, 0))
          }
          const acked = Array.from({length: count}, () => 0)
          for (const {post, peer, ack} of steps) {
            for (let index = 0; index < post; index++) outbox = append(outbox, outbox.next)
            outbox = transmit(outbox, 8).outbox
            const index = peer % count
            if (ack > acked[index]! && ack <= outbox.sent) acked[index] = ack
            ;({outbox, peers} = acknowledgeBy(outbox, peers, `node-${index}`, ack))
            const lowest = Math.min(...acked)
            expect(outbox.entries.map(({seq}) => seq)).toEqual(
              Array.from({length: outbox.next - lowest}, (_, offset) => lowest + offset),
            )
            expect(outbox.sent - lowest).toBeLessThanOrEqual(8)
          }
        },
      ),
    )
  })

  test('remembers what the peers of a session delivered, for the sessions that follow', () => {
    let peers = new Map<string, Peer<string>>()
    let history = new Map<string, number>()
    const deliver = (peer: string, seq: number) => {
      const current = peers.get(peer)!
      const {inbox, delivered} = receive(current.inbox, seq, `${peer}/${seq}`)
      peers = new Map(peers).set(peer, {...current, inbox})
      return delivered
    }
    ;({peers, history} = joinPeers(peers, history, 'node-a', 0, 0))
    ;({peers, history} = joinPeers(peers, history, 'node-b', 4, 0))
    expect(deliver('node-a', 0)).toEqual(['node-a/0'])
    expect(deliver('node-a', 1)).toEqual(['node-a/1'])
    expect(deliver('node-b', 4)).toEqual(['node-b/4'])

    // A repeated handshake keeps what was delivered, and what is left to acknowledge
    peers = new Map(peers).set('node-a', {...peers.get('node-a')!, acked: 3})
    ;({peers, history} = joinPeers(peers, history, 'node-a', 0, 0))
    expect(peers.get('node-a')).toEqual({
      inbox: {peer: 'node-a', next: 2, pending: []},
      acked: 3,
    })
    expect(deliver('node-a', 1)).toEqual([])

    history = retirePeers(peers, history)
    expect(history).toEqual(
      new Map([
        ['node-a', 2],
        ['node-b', 5],
      ]),
    )
    expect(retirePeers(new Map(), history)).toBe(history)

    // The next session starts without peers, a node that takes part again
    // retransmits what was not acknowledged
    peers = new Map()
    ;({peers, history} = joinPeers(peers, history, 'node-a', 0, 7))
    expect(peers.get('node-a')).toEqual({
      inbox: {peer: 'node-a', next: 2, pending: []},
      acked: 7,
    })
    expect([...history.keys()]).toEqual(['node-b'])
    expect(deliver('node-a', 1)).toEqual([])
    expect(deliver('node-a', 2)).toEqual(['node-a/2'])

    // Messages that a previous instance of the receiver acknowledged are skipped
    ;({peers, history} = joinPeers(peers, history, 'node-b', 9, 7))
    expect(peers.get('node-b')!.inbox).toEqual({peer: 'node-b', next: 9, pending: []})
  })

  test('bounds what is remembered of the peers of earlier sessions', () => {
    let history = new Map<string, number>()
    for (const name of ['node-a', 'node-b', 'node-c']) {
      const {peers} = joinPeers(new Map<string, Peer<string>>(), history, name, 1, 0)
      history = retirePeers(peers, history, 2)
    }
    expect([...history.keys()]).toEqual(['node-b', 'node-c'])

    // Peers that are retired again are the last to be forgotten
    const {peers} = joinPeers(new Map<string, Peer<string>>(), history, 'node-b', 1, 0)
    history = retirePeers(peers, history, 2)
    expect([...history.keys()]).toEqual(['node-c', 'node-b'])
  })

  test('reads the session a handshake proposes', () => {
    const unreliable = {reliable: false, outdated: false}
    expect(readSession({}, 'peer-a')).toEqual(unreliable)
    expect(readSession({seq: 3}, undefined)).toEqual(unreliable)
    expect(readSession({protocol: DELIVERY_PROTOCOL_VERSION, seq: 3}, 'peer-a')).toEqual({
      reliable: true,
      protocol: DELIVERY_PROTOCOL_VERSION,
      peer: 'peer-a',
      start: 3,
    })
    // Later versions of the protocol are spoken to in this one
    expect(readSession({protocol: 7, seq: 0}, 'peer-a')).toMatchObject({
      protocol: DELIVERY_PROTOCOL_VERSION,
    })
    // Versions that are no longer spoken are not, and have to be told
    expect(readSession({protocol: 1, seq: 3}, 'peer-a')).toEqual({reliable: false, outdated: true})

    // Reliable delivery can't start from anything else, nor is it safe to go without
    const invalid = [
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      0.5,
      2 ** 53,
      '1',
      1n,
      true,
      {},
    ]
    for (const protocol of [1, DELIVERY_PROTOCOL_VERSION]) {
      for (const value of invalid) {
        expect(readSession({protocol: value, seq: 0}, 'peer-a')).toBeUndefined()
        expect(readSession({protocol, seq: value}, 'peer-a')).toBeUndefined()
      }
      expect(readSession({protocol}, 'peer-a')).toBeUndefined()
      for (const peer of [undefined, null, '', 42, {}]) {
        expect(readSession({protocol, seq: 0}, peer)).toBeUndefined()
      }
    }
    expect(readSession({protocol: 0, seq: 0}, 'peer-a')).toBeUndefined()
  })

  test('backs off exponentially up to a maximum', () => {
    expect([0, 1, 2, 3, 4, 10].map(backoff)).toEqual([
      RETRANSMIT_TIMEOUT,
      RETRANSMIT_TIMEOUT * 2,
      RETRANSMIT_TIMEOUT * 4,
      RETRANSMIT_TIMEOUT_MAX,
      RETRANSMIT_TIMEOUT_MAX,
      RETRANSMIT_TIMEOUT_MAX,
    ])
  })
})
