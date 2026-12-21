import * as fc from 'fast-check'
import {describe, expect, test} from 'vitest'

import {RETRANSMIT_TIMEOUT, RETRANSMIT_TIMEOUT_MAX} from '../src/constants'
import {
  acknowledge,
  append,
  backoff,
  createInbox,
  createOutbox,
  inFlight,
  readSession,
  receive,
  resetInbox,
  switchInboxPeer,
  transmit,
  unacknowledged,
  withdraw,
  type Inbox,
  type Outbox,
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

  test('reads the session a handshake proposes', () => {
    expect(readSession({}, 'peer-a')).toEqual({reliable: false})
    expect(readSession({seq: 3}, undefined)).toEqual({reliable: false})
    expect(readSession({protocol: 1, seq: 3}, 'peer-a')).toEqual({
      reliable: true,
      protocol: 1,
      peer: 'peer-a',
      start: 3,
    })
    // Later versions of the protocol are spoken to in this one
    expect(readSession({protocol: 7, seq: 0}, 'peer-a')).toMatchObject({protocol: 1})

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
    for (const value of invalid) {
      expect(readSession({protocol: value, seq: 0}, 'peer-a')).toBeUndefined()
      expect(readSession({protocol: 1, seq: value}, 'peer-a')).toBeUndefined()
    }
    expect(readSession({protocol: 0, seq: 0}, 'peer-a')).toBeUndefined()
    expect(readSession({protocol: 1}, 'peer-a')).toBeUndefined()
    for (const peer of [undefined, null, '', 42, {}]) {
      expect(readSession({protocol: 1, seq: 0}, peer)).toBeUndefined()
    }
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
