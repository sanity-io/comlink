import * as fc from 'fast-check'
import {describe, expect, it} from 'vitest'

import {MSG_DELIVERY_ACK} from '../src/constants'
import {
  classifyIncoming,
  createInboxState,
  firstPendingSeq,
  resetInboxForSession,
} from '../src/reliable'
import type {ProtocolMessage} from '../src/types'

const sequenced = (seq: number, senderId = 'snd-1', channelId = 'chn-1'): ProtocolMessage => ({
  channelId,
  data: {seq},
  domain: 'sanity/comlink',
  from: 'child',
  id: `msg-${senderId}-${seq}`,
  senderId,
  seq,
  to: 'parent',
  type: 'to-parent',
})

const legacy = (id: string): ProtocolMessage => ({
  channelId: 'chn-1',
  data: {},
  domain: 'sanity/comlink',
  from: 'child',
  id,
  to: 'parent',
  type: 'to-parent',
})

describe('classifyIncoming', () => {
  it('delivers in order, exactly once, for arbitrary arrival permutations with duplicates', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({min: 1, max: 8}), {maxLength: 40}), (arrivals) => {
        let inbox = createInboxState()
        const delivered: number[] = []
        // The first arrival establishes the stream baseline, as a
        // handshake would for a peer whose earlier messages were already
        // delivered to a previous incarnation of the receiver.
        const baseline = arrivals[0]
        for (const seq of arrivals) {
          const result = classifyIncoming(inbox, sequenced(seq))
          inbox = result.inbox
          delivered.push(...result.deliver.map((message) => message.seq as number))
          // The delivered stream is always a duplicate-free contiguous
          // run starting at the baseline, and the cumulative
          // acknowledgement never passes it.
          expect(delivered).toEqual(delivered.map((_, index) => (baseline as number) + index))
          expect(new Set(delivered).size).toBe(delivered.length)
          if (result.ackSeq !== null && baseline !== undefined) {
            expect(result.ackSeq).toBe(baseline + delivered.length - 1)
          }
        }
        if (baseline === undefined) {
          return
        }
        // Once every later sequence number has arrived at least once, the
        // full ordered run has been delivered exactly once.
        for (let seq = baseline; seq <= 8; seq += 1) {
          const result = classifyIncoming(inbox, sequenced(seq))
          inbox = result.inbox
          delivered.push(...result.deliver.map((message) => message.seq as number))
        }
        expect(delivered).toEqual(
          Array.from({length: 8 - baseline + 1}, (_, index) => baseline + index),
        )
      }),
      {numRuns: 200},
    )
  })

  it('treats a handshake-negotiated new sender session as a fresh stream', () => {
    let inbox = createInboxState()
    let result = classifyIncoming(inbox, sequenced(5, 'snd-old'))
    expect(result.deliver.map((message) => message.seq)).toEqual([5])

    // Without a handshake, packets from another session are stale.
    result = classifyIncoming(result.inbox, sequenced(1, 'snd-new'))
    expect(result.deliver).toEqual([])

    inbox = resetInboxForSession(result.inbox, 'chn-1:snd-new', 1)
    result = classifyIncoming(inbox, sequenced(1, 'snd-new'))
    expect(result.deliver.map((message) => message.seq)).toEqual([1])
    result = classifyIncoming(result.inbox, sequenced(1, 'snd-new'))
    expect(result.deliver).toEqual([])
    expect(result.duplicate).toBe(true)
  })

  it('does not let two channels sharing names interleave into one stream', () => {
    let inbox = createInboxState()
    let result = classifyIncoming(inbox, sequenced(1, 'snd-1', 'chn-a'))
    inbox = result.inbox
    result = classifyIncoming(inbox, sequenced(1, 'snd-1', 'chn-b'))
    expect(result.deliver).toEqual([])
    expect(result.duplicate).toBe(true)
  })

  it('deduplicates unsequenced messages by id', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({min: 1, max: 5}), {minLength: 1, maxLength: 30}), (ids) => {
        let inbox = createInboxState()
        const delivered: string[] = []
        for (const id of ids) {
          const result = classifyIncoming(inbox, legacy(`msg-${id}`))
          inbox = result.inbox
          delivered.push(...result.deliver.map((message) => message.id))
        }
        expect(new Set(delivered).size).toBe(delivered.length)
        expect(delivered.toSorted()).toEqual([...new Set(ids)].map((id) => `msg-${id}`).toSorted())
      }),
      {numRuns: 100},
    )
  })
})

describe('firstPendingSeq', () => {
  it('announces the oldest undelivered sequence number', () => {
    const pending = [
      {attempts: 1, data: undefined, delivered: true, id: 'a', seq: 3, type: 'x'},
      {attempts: 1, data: undefined, delivered: false, id: 'b', seq: 4, type: 'x'},
    ]
    expect(firstPendingSeq(pending, 9)).toBe(4)
    expect(firstPendingSeq([], 9)).toBe(9)
  })

  it('uses the delivery acknowledgement type distinct from responses', () => {
    expect(MSG_DELIVERY_ACK).toBe('comlink/delivery-ack')
    expect(MSG_DELIVERY_ACK).not.toBe('comlink/response')
  })
})
