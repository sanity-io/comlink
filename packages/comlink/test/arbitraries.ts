import * as fc from 'fast-check'

import type {Scenario, ScenarioEvent} from './sim/scenario'
import type {NetworkConditions} from './sim/world'

const DURATION = 20_000

/** Networks that lose, duplicate, delay and reorder messages */
export const adversarialNetwork: fc.Arbitrary<NetworkConditions> = fc
  .record({
    drop: fc.constantFrom(0, 0.02, 0.1, 0.3),
    duplicate: fc.constantFrom(0, 0.05, 0.3),
    minDelay: fc.integer({min: 0, max: 20}),
    jitter: fc.integer({min: 0, max: 300}),
    stale: fc.boolean(),
  })
  .map(({drop, duplicate, minDelay, jitter, stale}) => ({
    drop,
    duplicate,
    minDelay,
    maxDelay: minDelay + jitter,
    stale,
  }))

/** Networks that behave like `postMessage` between windows: lossless and in order */
export const browserNetwork: fc.Arbitrary<NetworkConditions> = fc
  .integer({min: 0, max: 20})
  .map((delay) => ({drop: 0, duplicate: 0, minDelay: delay, maxDelay: delay, stale: false}))

interface ScenarioOptions {
  network?: fc.Arbitrary<NetworkConditions>
  /** Reload iframes, possibly while they are handshaking or have messages in flight */
  reloads?: boolean
  /** Cut the link between the main window and an iframe for a while, in one or both directions */
  outages?: boolean
}

export const scenarioArbitrary = ({
  network = adversarialNetwork,
  reloads = true,
  outages = true,
}: ScenarioOptions = {}): fc.Arbitrary<Scenario> =>
  fc
    .record({
      seed: fc.integer({min: 0, max: 2 ** 31 - 1}),
      frames: fc.integer({min: 1, max: 3}),
      channels: fc.integer({min: 1, max: 2}),
      heartbeat: fc.boolean(),
      network,
    })
    .chain(({seed, frames, channels, heartbeat, network: conditions}) => {
      const at = fc.integer({min: 0, max: DURATION})
      const frame = fc.integer({min: 0, max: frames - 1})
      const channel = fc.integer({min: 0, max: channels - 1})
      const count = fc.integer({min: 1, max: 6})
      const events: Array<fc.Arbitrary<ScenarioEvent>> = [
        fc.record({at, kind: fc.constant('controller-post'), channel, count}),
        fc.record({at, kind: fc.constant('node-post'), frame, channel, count}),
        fc.record({at, kind: fc.constant('fetch'), frame, channel}),
      ]
      if (reloads) {
        events.push(
          fc.record({
            at,
            kind: fc.constant('reload'),
            frame,
            downtime: fc.oneof(fc.constant(0), fc.integer({min: 1, max: 3_000})),
          }),
        )
      }
      if (outages) {
        events.push(
          fc.record({
            at,
            kind: fc.constant('outage'),
            frame,
            direction: fc.constantFrom('up', 'down', 'both'),
            duration: fc.integer({min: 1, max: 6_000}),
          }),
        )
      }
      return fc.array(fc.oneof(...events), {minLength: 1, maxLength: 40}).map((list): Scenario => ({
        seed,
        frames,
        channels,
        heartbeat,
        network: conditions,
        duration: DURATION,
        events: list,
      }))
    })
