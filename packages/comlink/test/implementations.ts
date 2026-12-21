import * as legacy from 'comlink-legacy'

import * as current from '../src'
import type {Implementation} from './sim/scenario'

export {current}

/** The last release without reliable delivery, its types only differ in the internal state of its machines */
export const previous = legacy as unknown as Implementation
