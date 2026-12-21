import * as fc from 'fast-check'
import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest'

import {browserNetwork, scenarioArbitrary} from './arbitraries'
import {connectionForgeries, nodeForgeries} from './forgeries'
import {converting, current, inTurn, outdated, previous} from './implementations'
import {runScenario, type Implementation, type Scenario, type ViolationKind} from './sim/scenario'

/**
 * Runs generated scenarios in a simulated browser. Every run is reproducible
 * from its seed, and failures shrink to a minimal scenario. Set `FUZZ_RUNS`
 * to explore more scenarios, and `FUZZ_SEED` to explore different ones or to
 * replay a reported failure.
 */
const RUNS = Number(process.env['FUZZ_RUNS'] ?? 100)
const SEED = Number(process.env['FUZZ_SEED'] ?? 0x5eed)
const TIMEOUT = Math.max(60_000, RUNS * 2_000)

const forgeries = {node: nodeForgeries, connection: connectionForgeries}

const satisfiesInvariants = (
  controller: Implementation,
  node: Implementation,
  kinds?: ViolationKind[],
) => {
  const inspect = controller === current && node === current
  return async (scenario: Scenario) => {
    const {violations} = await runScenario(scenario, {controller, node, inspect, forgeries})
    expect(
      violations.filter((violation) => !kinds || kinds.some((kind) => violation.startsWith(kind))),
    ).toEqual([])
  }
}

beforeAll(() => {
  // Expected warnings about requests that time out while peers are unreachable
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('reliable delivery', () => {
  test(
    'delivers every message exactly once and in order despite reloads, outages and an adversarial network',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArbitrary(), satisfiesInvariants(current, current)),
        {numRuns: RUNS, seed: SEED},
      )
    },
    TIMEOUT,
  )

  test(
    'is not disturbed by messages that a correct peer does not send',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenarioArbitrary({forgeries: true}),
          satisfiesInvariants(current, current),
        ),
        {numRuns: RUNS, seed: SEED},
      )
    },
    TIMEOUT,
  )

  test(
    'delivers to and from every node that shares a name, as they are replaced and iframes reload',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenarioArbitrary({
            network: browserNetwork,
            outages: false,
            replicas: 3,
            replacements: true,
          }),
          satisfiesInvariants(current, current),
        ),
        {numRuns: RUNS, seed: SEED},
      )
    },
    TIMEOUT,
  )

  // A node that takes the place of another is not sent what the nodes sharing
  // its name acknowledged before it took part, which it misses if it was lost
  test(
    'recovers nodes that share a name from an adversarial network',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenarioArbitrary({replicas: 3, replacements: true, forgeries: true}),
          satisfiesInvariants(current, current, [
            'lost',
            'disordered',
            'diverged',
            'leaked',
            'crashed',
          ]),
        ),
        {numRuns: RUNS, seed: SEED},
      )
    },
    TIMEOUT,
  )

  // Neither release retains what it sends, so what iframes miss as they
  // reload is lost, as it was before reliable delivery
  test.each<[string, Implementation, Implementation[]]>([
    ['nodes that predate it', current, [previous]],
    ['a controller that predates it', previous, [current]],
    ['nodes that speak a version of it that is no longer spoken', current, [outdated]],
    ['a controller that speaks a version of it that is no longer spoken', outdated, [current]],
    ['nodes of every release that share a name', current, [outdated, current, previous]],
    [
      'nodes that share a name, whose channel ids are erased',
      converting.current,
      [converting.current, converting.outdated],
    ],
    [
      'a controller whose channel ids are erased',
      converting.outdated,
      [converting.current, converting.current],
    ],
  ])(
    'does without it for %s',
    async (_, controller, nodes) => {
      await fc.assert(
        fc.asyncProperty(
          scenarioArbitrary({
            network: browserNetwork,
            reloads: false,
            outages: false,
            replicas: 3,
          }),
          // Which node an implementation creates must not depend on earlier scenarios
          (scenario) => satisfiesInvariants(controller, inTurn(nodes))(scenario),
        ),
        {numRuns: Math.ceil(RUNS / 2), seed: SEED},
      )
    },
    TIMEOUT,
  )
})

// The same properties find counterexamples in the previous release, which
// shows the fuzzer is able to detect the failures fixed by reliable delivery
describe('the previous release', () => {
  test.each<[string, Parameters<typeof scenarioArbitrary>[0], ViolationKind]>([
    ['loses messages on an unreliable network', {reloads: false}, 'lost'],
    ['duplicates or reorders messages on an unreliable network', {reloads: false}, 'disordered'],
    [
      'loses messages when iframes reload, even when no message is lost in transit',
      {network: browserNetwork, outages: false},
      'lost',
    ],
    [
      'stays disconnected after iframes reload, even when no message is lost in transit',
      {network: browserNetwork, outages: false},
      'diverged',
    ],
  ])(
    '%s',
    async (_, options, kind) => {
      await expect(
        fc.assert(
          fc.asyncProperty(
            scenarioArbitrary(options),
            satisfiesInvariants(previous, previous, [kind]),
          ),
          {numRuns: RUNS, seed: SEED},
        ),
      ).rejects.toThrow(/Property failed/)
    },
    TIMEOUT,
  )
})
