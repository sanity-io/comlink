import {afterEach, expect, test} from 'vitest'

import {createController, createNode, type Node} from '../src'
import {World} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage = {type: 'fetch'; data: {n: number}; response: {n: number}}

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

const setup = (handler: (n: number) => {n: number}) => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  let node: Node<NodeMessage, ControllerMessage> | undefined
  const frameRealm = world.load(frame, () => {
    node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.start()
  })
  world.load(top, () => {
    const controller = createController({targetOrigin: 'https://preview.test'})
    controller.addTarget(frame as unknown as MessageEventSource)
    const channel = controller.createChannel<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
    })
    channel.on('fetch', ({n}) => handler(n))
    channel.start()
  })
  return {world, frameRealm, node: () => node!}
}

// Records how a fetch settles, so the outcome can be checked after the simulation advances
const track = (outcomes: string[], label: string, promise: Promise<unknown>) => {
  promise.then(
    (value) => outcomes.push(`${label}: resolved ${JSON.stringify(value)}`),
    (error: Error) => outcomes.push(`${label}: rejected ${error.message}`),
  )
}

test('rejects fetches that were never transmitted when the node is stopped', async () => {
  const {world, frameRealm, node} = setup(() => ({n: 1}))
  const outcomes: string[] = []
  await world.advance(1_000)

  // More fetches than fit in the delivery window, so some are still waiting to be sent
  world.exec(frameRealm, () => {
    for (let n = 0; n < 300; n++) {
      track(outcomes, `fetch ${n}`, node().fetch('fetch', {n}))
    }
  })
  await world.advance(0)
  world.exec(frameRealm, () => node().stop())
  await world.advance(10_000)

  expect(outcomes).toHaveLength(300)
  expect(outcomes.filter((outcome) => outcome.endsWith('rejected Request stopped'))).toHaveLength(
    300,
  )
})
