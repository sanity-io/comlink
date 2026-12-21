import * as legacy from 'comlink-legacy'
import * as protocol1 from 'comlink-protocol-1'

import * as current from '../src'
import {withReleasedConversions} from './conversions'
import type {Implementation} from './sim/scenario'

export {current}

/** The last release without reliable delivery, its types only differ in the internal state of its machines */
export const previous = legacy as unknown as Implementation

/**
 * A release that speaks version 1 of the reliable delivery protocol, which is
 * no longer spoken. Its types only differ in the internal state of its machines.
 */
export const outdated = protocol1 as unknown as typeof current

/** Peers that exchange the messages of `@sanity/channels`, as Presentation and the previews it loads do */
export const converting = {
  current: withReleasedConversions(current),
  outdated: withReleasedConversions(outdated),
}

/**
 * Nodes that each of the `implementations` creates in turn, which share a name
 * in the scenarios that have a frame connect several
 */
export const inTurn = (implementations: Implementation[]): Implementation => {
  let created = 0
  const createNode: Implementation['createNode'] = (input, machine) =>
    implementations[created++ % implementations.length]!.createNode(input, machine)
  return {createController: implementations[0]!.createController, createNode}
}
