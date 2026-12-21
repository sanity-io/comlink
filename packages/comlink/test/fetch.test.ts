import {afterEach, expect, test} from 'vitest'

import {createController, createNode, MSG_RESPONSE, type Node} from '../src'
import {World} from './sim/world'

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage = {type: 'fetch'; data: {n: number}; response: {n: number}}

let active: World | undefined

afterEach(() => {
  active?.dispose()
  active = undefined
})

const setup = (handler: (n: number) => {n: number} | Promise<{n: number}>) => {
  const world = new World({seed: 1}).install()
  active = world
  const top = world.createContext('top', 'https://studio.test')
  const frame = world.createContext('frame', 'https://preview.test', {parent: top})
  let node: Node<NodeMessage, ControllerMessage> | undefined
  const frameRealm = world.load(frame, () => {
    node = createNode<NodeMessage, ControllerMessage>({name: 'node', connectTo: 'channel'})
    node.start()
  })
  const topRealm = world.load(top, () => {
    const controller = createController({targetOrigin: 'https://preview.test'})
    controller.addTarget(frame as unknown as MessageEventSource)
    const channel = controller.createChannel<ControllerMessage, NodeMessage>({
      name: 'channel',
      connectTo: 'node',
    })
    channel.on('fetch', ({n}) => handler(n))
    channel.start()
  })
  return {world, top, frame, topRealm, frameRealm, node: () => node!}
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

test('rejects fetches made after the node is stopped', async () => {
  const {world, frameRealm, node} = setup(() => ({n: 1}))
  const outcomes: string[] = []
  await world.advance(1_000)

  world.exec(frameRealm, () => {
    node().stop()
    track(outcomes, 'fetch', node().fetch('fetch', {n: 0}))
  })
  await world.advance(60_000)

  expect(outcomes).toEqual(['fetch: rejected Request stopped'])
})

test('settles a fetch when the response to it carries no data', async () => {
  const {world, top, frame, topRealm, frameRealm, node} = setup(() => new Promise(() => {}))
  const sent: Array<Record<string, unknown>> = []
  const post = top.postMessage.bind(top)
  top.postMessage = (data, options) => {
    sent.push(data as Record<string, unknown>)
    post(data, options)
  }
  const outcomes: string[] = []
  await world.advance(1_000)

  world.exec(frameRealm, () => {
    track(outcomes, 'fetch', node().fetch('fetch', {n: 0}, {suppressWarnings: true}))
  })
  await world.advance(100)
  const request = sent.find(({type}) => type === 'fetch')!
  world.exec(topRealm, () => {
    frame.postMessage(
      {
        type: MSG_RESPONSE,
        domain: 'sanity/comlink',
        from: 'channel',
        to: 'node',
        id: 'msg-response',
        channelId: request['channelId'],
        responseTo: request['id'],
      },
      {targetOrigin: '*'},
    )
  })
  await world.advance(60_000)

  expect(outcomes).toEqual(['fetch: resolved undefined'])
})

test('stops waiting for a response after the timeout passed to fetch', async () => {
  const {world, frameRealm, node} = setup(() => new Promise(() => {}))
  const outcomes: string[] = []
  await world.advance(1_000)

  world.exec(frameRealm, () => {
    track(
      outcomes,
      'fetch',
      node().fetch('fetch', {n: 0}, {responseTimeout: 50, suppressWarnings: true}),
    )
  })
  await world.advance(40)
  expect(outcomes).toEqual([])
  await world.advance(20)
  expect(outcomes).toEqual(['fetch: rejected No response received'])
})
