import {
  createConnectionMachine,
  createController,
  createNode,
  createNodeMachine,
  type ChannelInput,
  type Message,
  type NodeInput,
} from '@sanity/comlink'
import * as fc from 'fast-check'
import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest'

import {browserNetwork, scenarioArbitrary} from '../../comlink/test/arbitraries'
import {
  runScenario,
  type Implementation,
  type Scenario,
  type ViolationKind,
} from '../../comlink/test/sim/scenario'
import {createCompatibilityActors} from '../src'

/**
 * Runs the generated scenarios of `@sanity/comlink` with peers that use the
 * compatibility actors on both sides. Set `FUZZ_RUNS` to explore more
 * scenarios, and `FUZZ_SEED` to explore different ones or to replay a failure.
 */
const RUNS = Number(process.env['FUZZ_RUNS'] ?? 100)
const SEED = Number(process.env['FUZZ_SEED'] ?? 0x5eed)
const TIMEOUT = Math.max(60_000, RUNS * 2_000)

const compatible = {
  createController: (input: {targetOrigin: string}) => {
    const controller = createController(input)
    return {
      ...controller,
      createChannel: (channel: ChannelInput) =>
        controller.createChannel(
          channel,
          createConnectionMachine<Message, Message>().provide({
            actors: createCompatibilityActors<Message>(),
          }),
        ),
    }
  },
  createNode: (input: NodeInput) =>
    createNode(
      input,
      createNodeMachine<Message, Message>().provide({
        actors: createCompatibilityActors<Message>(),
      }),
    ),
} as unknown as Implementation

const satisfiesInvariants = (kinds?: ViolationKind[]) => async (scenario: Scenario) => {
  const {violations} = await runScenario(scenario, {controller: compatible, node: compatible})
  expect(
    violations.filter((violation) => !kinds || kinds.some((kind) => violation.startsWith(kind))),
  ).toEqual([])
}

beforeAll(() => {
  // Expected warnings about requests that time out while peers are unreachable
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('compatibility actors', () => {
  test(
    'deliver every message exactly once and in order despite reloads, outages and an adversarial network',
    async () => {
      await fc.assert(fc.asyncProperty(scenarioArbitrary(), satisfiesInvariants()), {
        numRuns: RUNS,
        seed: SEED,
      })
    },
    TIMEOUT,
  )

  test(
    'deliver to and from every node that shares a name, as they are replaced and iframes reload',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenarioArbitrary({
            network: browserNetwork,
            outages: false,
            replicas: 3,
            replacements: true,
          }),
          satisfiesInvariants(),
        ),
        {numRuns: RUNS, seed: SEED},
      )
    },
    TIMEOUT,
  )
})
