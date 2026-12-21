import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest'

import {current, previous} from './implementations'
import {runScenario, type Scenario, type ViolationKind} from './sim/scenario'
import {PERFECT_NETWORK} from './sim/world'

const scenario = (overrides: Partial<Scenario>): Scenario => ({
  seed: 1,
  frames: 1,
  channels: 1,
  heartbeat: false,
  network: {...PERFECT_NETWORK, minDelay: 10, maxDelay: 10},
  duration: 10_000,
  events: [],
  ...overrides,
})

const kindsOf = (violations: string[]) =>
  [...new Set(violations.map((violation) => violation.slice(0, violation.indexOf(':'))))].toSorted()

// Each case lists the violations the previous release exhibits in it
const cases: Array<[string, Scenario, ViolationKind[]]> = [
  [
    'messages posted before the iframe loads',
    scenario({
      frames: 2,
      channels: 2,
      events: [
        {at: 0, kind: 'controller-post', channel: 0, count: 20},
        {at: 0, kind: 'controller-post', channel: 1, count: 20},
        {at: 6, kind: 'node-post', frame: 0, channel: 0, count: 20},
        {at: 6, kind: 'fetch', frame: 1, channel: 1},
      ],
    }),
    [],
  ],
  [
    'an iframe reload while the handshake completes',
    scenario({
      events: [
        {at: 0, kind: 'controller-post', channel: 0, count: 3},
        // The handshake attempt arrives at 510ms, the iframe reloads while its reply is in flight
        {at: 515, kind: 'reload', frame: 0, downtime: 0},
      ],
    }),
    ['diverged', 'lost'],
  ],
  [
    'an iframe reload with heartbeats disabled',
    scenario({
      events: [
        {at: 1_000, kind: 'reload', frame: 0, downtime: 200},
        {at: 1_100, kind: 'controller-post', channel: 0, count: 3},
        {at: 2_000, kind: 'controller-post', channel: 0, count: 3},
      ],
    }),
    ['diverged', 'lost'],
  ],
  [
    'an iframe reload with heartbeats enabled',
    scenario({
      heartbeat: true,
      events: [
        {at: 1_000, kind: 'reload', frame: 0, downtime: 200},
        {at: 1_100, kind: 'controller-post', channel: 0, count: 3},
      ],
    }),
    ['lost'],
  ],
  [
    'back-to-back iframe reloads',
    scenario({
      heartbeat: true,
      events: [
        {at: 1_000, kind: 'reload', frame: 0, downtime: 0},
        {at: 1_005, kind: 'controller-post', channel: 0, count: 2},
        {at: 1_020, kind: 'reload', frame: 0, downtime: 50},
        {at: 1_040, kind: 'controller-post', channel: 0, count: 2},
        {at: 1_100, kind: 'reload', frame: 0, downtime: 0},
        {at: 1_150, kind: 'controller-post', channel: 0, count: 2},
      ],
    }),
    ['lost'],
  ],
  [
    'an iframe reload with messages in flight',
    scenario({
      events: [
        {at: 1_000, kind: 'controller-post', channel: 0, count: 5},
        {at: 1_005, kind: 'reload', frame: 0, downtime: 0},
      ],
    }),
    ['diverged', 'lost'],
  ],
  [
    'a link that only carries messages in one direction for a while',
    scenario({
      heartbeat: true,
      events: [
        {at: 1_000, kind: 'outage', frame: 0, direction: 'up', duration: 4_000},
        {at: 1_500, kind: 'controller-post', channel: 0, count: 3},
        {at: 1_500, kind: 'node-post', frame: 0, channel: 0, count: 3},
        {at: 2_000, kind: 'fetch', frame: 0, channel: 0},
      ],
    }),
    ['lost'],
  ],
  [
    'a link that drops, duplicates and reorders messages',
    scenario({
      network: {drop: 0.2, duplicate: 0.2, minDelay: 1, maxDelay: 200, stale: false},
      events: [
        {at: 100, kind: 'controller-post', channel: 0, count: 6},
        {at: 100, kind: 'node-post', frame: 0, channel: 0, count: 6},
        {at: 200, kind: 'fetch', frame: 0, channel: 0},
        {at: 200, kind: 'fetch', frame: 0, channel: 0},
      ],
    }),
    ['disordered', 'lost'],
  ],
]

beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe.each(cases)('%s', (_, input, previousViolations) => {
  test('delivers every message exactly once and in order', async () => {
    const {violations} = await runScenario(input, {
      controller: current,
      node: current,
      inspect: true,
    })
    expect(violations).toEqual([])
  })

  test(`the previous release ${previousViolations.length ? `has ${previousViolations.join(' and ')} messages` : 'handles it too'}`, async () => {
    const {violations} = await runScenario(input, {controller: previous, node: previous})
    expect(kindsOf(violations)).toEqual(previousViolations)
  })
})
