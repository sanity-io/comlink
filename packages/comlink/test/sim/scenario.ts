import type {AnyActorRef} from 'xstate'

import type * as Comlink from '../../src'
import {createConnectionMachine} from '../../src'
import {
  PERFECT_NETWORK,
  World,
  type BrowsingContext,
  type NetworkConditions,
  type Realm,
} from './world'

/** The parts of a comlink build a scenario exercises */
export type Implementation = Pick<typeof Comlink, 'createController' | 'createNode'>

/** What is known about the peers of a channel when a message is forged */
export interface ForgeContext {
  /** Identifies the connection, `undefined` when it is unknown */
  channelId: string | undefined
  /** Identifies the node instance, `undefined` when it is unknown */
  instanceId: string | undefined
}

/**
 * Fields of a message that a correct peer never sends, and that must neither
 * break a peer nor the messages of the session it is in
 */
export type Forgery = (context: ForgeContext) => Record<string, unknown> | string | number | null

export type ScenarioEvent =
  | {at: number; kind: 'controller-post'; channel: number; count: number}
  | {at: number; kind: 'node-post'; frame: number; channel: number; replica?: number; count: number}
  | {at: number; kind: 'fetch'; frame: number; channel: number; replica?: number}
  | {at: number; kind: 'reload'; frame: number; downtime: number}
  /** Stops a node and starts another in its place, like an effect that runs again */
  | {at: number; kind: 'replace'; frame: number; channel: number; replica?: number}
  | {at: number; kind: 'outage'; frame: number; direction: 'up' | 'down' | 'both'; duration: number}
  | {
      at: number
      kind: 'forge'
      frame: number
      channel: number
      replica?: number
      to: 'node' | 'connection'
      /** Index into the {@link ScenarioOptions.forgeries} for the recipient */
      forgery: number
    }

export interface Scenario {
  seed: number
  frames: number
  channels: number
  /** Nodes in every iframe that share the name of a channel, one by default */
  replicas?: number
  heartbeat: boolean
  network: NetworkConditions
  /** Length of the adversarial phase, after which the network becomes perfect */
  duration: number
  events: ScenarioEvent[]
}

export interface ScenarioOptions {
  controller: Implementation
  node: Implementation
  /** Inspect internal state of the current build's machines for leftovers */
  inspect?: boolean
  /** Time given to recover after the adversarial phase */
  calm?: number
  /** Messages peers may send, far more than it takes them to settle */
  budget?: number
  /** Messages that `forge` events post, as if sent by the peer of their recipient */
  forgeries?: {node: Forgery[]; connection: Forgery[]}
  trace?: (line: string) => void
}

/**
 * - `lost`: a message or fetch response was never delivered
 * - `skipped`: a node never received a message that was sent before it took the
 *   place of another, which the nodes that share its name did receive
 * - `disordered`: a receiver got a message twice or out of order, or a fetch was handled twice
 * - `diverged`: peers did not settle into a connected state with nothing left to send
 * - `leaked`: timers or listeners outlived the peers that created them
 * - `crashed`: an error was thrown
 */
export type ViolationKind = 'lost' | 'skipped' | 'disordered' | 'diverged' | 'leaked' | 'crashed'

export interface ScenarioReport {
  /** Each formatted as `kind: description` */
  violations: string[]
  stats: World['stats']
}

type ControllerMessage = {type: 'to-node'; data: {n: number}}
type NodeMessage =
  | {type: 'to-controller'; data: {src: string; n: number}}
  | {type: 'fetch'; data: {src: string; n: number}; response: {src: string; n: number}}

interface Incarnation {
  label: string
  frame: number
  channel: number
  replica: number
  realm: Realm
  node: Comlink.Node<NodeMessage, ControllerMessage>
  /** Whether the node was stopped while its document lives on */
  stopped: boolean
  /** Whether the node took the place of one that was stopped */
  replacement: boolean
  status: string
  sent: number
  received: number[]
  fetches: Array<'pending' | 'resolved' | 'rejected' | 'mismatched'>
}

// Nodes have a single inbox, connections have one for every node instance
interface DeliveryState {
  outbox: Comlink.Outbox<unknown>
  inbox?: Comlink.Inbox<unknown>
  peers?: Map<string, Comlink.Peer<unknown>>
  handshakeBuffer?: unknown[]
}

interface InspectableActor {
  getSnapshot: () => {
    status: string
    context: DeliveryState & {
      channelId?: string | null
      connectTo?: string
      instanceId?: string
      target?: unknown
    }
    children: Record<string, unknown>
  }
}

const nodeName = (channel: number) => `node-${channel}`
const channelName = (channel: number) => `channel-${channel}`

// Records the actors created from a machine, so their internal state can be inspected
const trackActors = <TLogic extends object>(
  logic: TLogic,
  actors: Set<InspectableActor>,
): TLogic => {
  const tracked = Object.create(logic) as TLogic & {
    getInitialSnapshot: (scope: {self: InspectableActor}, input: unknown) => unknown
  }
  const original = (logic as typeof tracked).getInitialSnapshot.bind(logic)
  tracked.getInitialSnapshot = (scope, input) => {
    actors.add(scope.self)
    return original(scope, input)
  }
  return tracked
}

const isContiguous = (values: number[], from?: number): boolean =>
  values.every((value, index) =>
    index === 0 ? from === undefined || value === from : value === values[index - 1]! + 1,
  )

const isIncreasing = (values: number[]): boolean =>
  values.every((value, index) => index === 0 || value > values[index - 1]!)

export const runScenario = async (
  scenario: Scenario,
  {
    controller: controllerImpl,
    node: nodeImpl,
    inspect = false,
    calm = 60_000,
    budget = 10_000,
    forgeries,
    trace,
  }: ScenarioOptions,
): Promise<ScenarioReport> => {
  const replicas = scenario.replicas ?? 1
  const world = new World({seed: scenario.seed, network: scenario.network}).install()
  world.trace = trace
  world.budget = budget
  const violations: string[] = []
  const violate = (kind: ViolationKind, message: string) => violations.push(`${kind}: ${message}`)
  try {
    const top = world.createContext('top', 'https://studio.test')
    const frames = Array.from({length: scenario.frames}, (_, index) =>
      world.createContext(`frame-${index}`, 'https://preview.test', {parent: top}),
    )

    // Controller page
    const connections = new Set<InspectableActor>()
    const channels: Array<Comlink.ChannelInstance<ControllerMessage, NodeMessage>> = []
    const sent: number[] = Array.from({length: scenario.channels}, () => 0)
    const received = new Map<string, number[]>()
    const handled = new Map<string, number>()
    const statuses = new Map<string, string>()
    let controller: Comlink.Controller | undefined
    world.load(top, () => {
      controller = controllerImpl.createController({targetOrigin: 'https://preview.test'})
      for (const frame of frames) {
        controller.addTarget(frame as unknown as MessageEventSource)
      }
      for (let index = 0; index < scenario.channels; index++) {
        const channel = controller.createChannel<ControllerMessage, NodeMessage>(
          {name: channelName(index), connectTo: nodeName(index), heartbeat: scenario.heartbeat},
          inspect
            ? trackActors(createConnectionMachine<ControllerMessage, NodeMessage>(), connections)
            : undefined,
        )
        channel.on('to-controller', ({src, n}) => {
          received.set(src, [...(received.get(src) ?? []), n])
        })
        channel.on('fetch', (data) => {
          const key = `${data.src}/${data.n}`
          handled.set(key, (handled.get(key) ?? 0) + 1)
          return data
        })
        channel.onStatus(({connection, status}) => statuses.set(connection, status))
        channel.start()
        channels.push(channel)
      }
    })

    // Iframe pages, with nodes for every channel
    const incarnations: Incarnation[] = []
    const current = new Map<string, Incarnation>()
    const replaced = new Set<string>()
    const startNode = (
      realm: Realm,
      frame: number,
      channel: number,
      replica: number,
      replacement = false,
    ) => {
      const node = nodeImpl.createNode<NodeMessage, ControllerMessage>({
        name: nodeName(channel),
        connectTo: channelName(channel),
      })
      const incarnation: Incarnation = {
        label: `frame-${frame}/${nodeName(channel)}.${replica}#${realm.generation}.${incarnations.length}`,
        frame,
        channel,
        replica,
        realm,
        node,
        stopped: false,
        replacement,
        status: 'idle',
        sent: 0,
        received: [],
        fetches: [],
      }
      node.on('to-node', ({n}) => {
        incarnation.received.push(n)
      })
      node.onStatus((status) => {
        incarnation.status = status
      })
      node.start()
      incarnations.push(incarnation)
      current.set(`${frame}/${channel}/${replica}`, incarnation)
    }
    const loadFrame = (frame: number, delay: number) => {
      for (const incarnation of incarnations) {
        if (incarnation.frame === frame) {
          current.delete(`${frame}/${incarnation.channel}/${incarnation.replica}`)
        }
      }
      world.load(
        frames[frame]!,
        (realm) => {
          for (let channel = 0; channel < scenario.channels; channel++) {
            for (let replica = 0; replica < replicas; replica++) {
              startNode(realm, frame, channel, replica)
            }
          }
        },
        delay,
      )
    }
    frames.forEach((_, index) => loadFrame(index, 5 + index))

    const events = scenario.events.toSorted((a, b) => a.at - b.at)
    for (const event of events) {
      // oxlint-disable-next-line no-await-in-loop -- events happen one after another in virtual time
      await world.runUntil(event.at)
      switch (event.kind) {
        case 'controller-post': {
          const channel = channels[event.channel]
          if (!channel || !top.realm) break
          world.exec(top.realm, () => {
            for (let index = 0; index < event.count; index++) {
              channel.post('to-node', {n: sent[event.channel]!++})
            }
          })
          break
        }
        case 'node-post': {
          const incarnation = current.get(
            `${event.frame}/${event.channel}/${(event.replica ?? 0) % replicas}`,
          )
          if (!incarnation || incarnation.realm.dead) break
          world.exec(incarnation.realm, () => {
            for (let index = 0; index < event.count; index++) {
              incarnation.node.post('to-controller', {
                src: incarnation.label,
                n: incarnation.sent++,
              })
            }
          })
          break
        }
        case 'fetch': {
          const incarnation = current.get(
            `${event.frame}/${event.channel}/${(event.replica ?? 0) % replicas}`,
          )
          if (!incarnation || incarnation.realm.dead) break
          const n = incarnation.fetches.length
          incarnation.fetches.push('pending')
          // Requests wait for their response as long as it takes
          const options = {responseTimeout: Number.MAX_SAFE_INTEGER, suppressWarnings: true}
          world.exec(incarnation.realm, () => {
            incarnation.node.fetch('fetch', {src: incarnation.label, n}, options).then(
              (response) => {
                incarnation.fetches[n] =
                  response.src === incarnation.label && response.n === n ? 'resolved' : 'mismatched'
              },
              () => {
                incarnation.fetches[n] = 'rejected'
              },
            )
          })
          break
        }
        case 'reload':
          loadFrame(event.frame, event.downtime)
          break
        case 'replace': {
          const replica = (event.replica ?? 0) % replicas
          const key = `${event.frame}/${event.channel}/${replica}`
          const incarnation = current.get(key)
          if (!incarnation || incarnation.realm.dead) break
          replaced.add(key)
          world.exec(incarnation.realm, () => {
            incarnation.node.stop()
            incarnation.stopped = true
            startNode(incarnation.realm, event.frame, event.channel, replica, true)
          })
          break
        }
        case 'outage': {
          const frame = frames[event.frame]!
          const duration = Math.min(event.duration, Math.max(0, scenario.duration - event.at))
          if (event.direction !== 'up') world.cut(top, frame, duration)
          if (event.direction !== 'down') world.cut(frame, top, duration)
          break
        }
        case 'forge': {
          const candidates = forgeries?.[event.to] ?? []
          const forgery = candidates[event.forgery % Math.max(1, candidates.length)]
          const frame = frames[event.frame]!
          const incarnation = current.get(
            `${event.frame}/${event.channel}/${(event.replica ?? 0) % replicas}`,
          )
          if (!forgery || !top.realm || !frame.realm) break
          const connection = Array.from(connections, (actor) => actor.getSnapshot()).find(
            ({status, context}) =>
              status === 'active' &&
              context.connectTo === nodeName(event.channel) &&
              context.target === frame,
          )
          const fields = forgery({
            channelId: connection?.context.channelId ?? undefined,
            instanceId: incarnation?.node.actor.getSnapshot().context.instanceId,
          })
          const [from, to, sender, recipient] =
            event.to === 'node'
              ? [channelName(event.channel), nodeName(event.channel), top, frame]
              : [nodeName(event.channel), channelName(event.channel), frame, top]
          const message =
            fields && typeof fields === 'object'
              ? {domain: 'sanity/comlink', id: `forged-${event.at}`, from, to, ...fields}
              : fields
          world.exec(sender.realm!, () => recipient.postMessage(message, {targetOrigin: '*'}))
          break
        }
        default:
          event satisfies never
      }
    }
    await world.runUntil(scenario.duration)
    world.network = PERFECT_NETWORK
    await world.advance(calm)

    // Messages from the controller reach every node exactly once per instance,
    // in order, and none are missing once the network is calm. A message that a
    // reloaded instance never acknowledged is delivered again to its successor.
    for (let frame = 0; frame < scenario.frames; frame++) {
      for (let channel = 0; channel < scenario.channels; channel++) {
        for (let replica = 0; replica < replicas; replica++) {
          const instances = incarnations.filter(
            (i) => i.frame === frame && i.channel === channel && i.replica === replica,
          )
          const seen = new Set<number>()
          for (const instance of instances) {
            const description = `${instance.label} received controller messages ${instance.received.join(',')}`
            if (!isIncreasing(instance.received)) {
              violate('disordered', description)
            } else if (!isContiguous(instance.received)) {
              // A node that took the place of another may have missed what was
              // sent before it took part, also after the first it received
              violate(instance.replacement ? 'skipped' : 'disordered', description)
            }
            instance.received.forEach((n) => seen.add(n))
          }
          const missing = Array.from({length: sent[channel]!}, (_, n) => n).filter(
            (n) => !seen.has(n),
          )
          if (missing.length) {
            violate(
              replaced.has(`${frame}/${channel}/${replica}`) ? 'skipped' : 'lost',
              `frame-${frame}/${nodeName(channel)}.${replica} never received controller messages ${missing.join(',')} of ${sent[channel]}`,
            )
          }
        }
      }
    }

    // Messages from every node instance reach the controller exactly once and in
    // order. Instances that are still alive have all their messages delivered.
    for (const incarnation of incarnations) {
      const values = received.get(incarnation.label) ?? []
      const alive = !incarnation.realm.dead && !incarnation.stopped
      if (!isContiguous(values, 0) || values.length > incarnation.sent) {
        violate(
          'disordered',
          `controller received messages ${values.join(',')} of ${incarnation.label}`,
        )
      } else if (alive && values.length !== incarnation.sent) {
        violate(
          'lost',
          `controller received ${values.length} of ${incarnation.sent} messages from ${incarnation.label}`,
        )
      }
      incarnation.fetches.forEach((outcome, n) => {
        const count = handled.get(`${incarnation.label}/${n}`) ?? 0
        if (count > 1)
          violate('disordered', `fetch ${incarnation.label}/${n} was handled ${count} times`)
        if (outcome === 'mismatched')
          violate('disordered', `fetch ${incarnation.label}/${n} got a wrong response`)
        if (alive && outcome !== 'resolved')
          violate('lost', `fetch ${incarnation.label}/${n} is ${outcome}`)
      })
      if (alive && incarnation.status !== 'connected') {
        violate('diverged', `${incarnation.label} is ${incarnation.status}`)
      }
    }
    for (const [connection, status] of statuses) {
      if (status !== 'connected') violate('diverged', `connection ${connection} is ${status}`)
    }

    if (inspect) {
      const leftovers = (
        label: string,
        {
          context: {outbox, inbox, peers = new Map(), handshakeBuffer = []},
          children,
        }: {
          context: DeliveryState
          children: Record<string, unknown>
        },
      ) => {
        const pending = [
          ...(inbox ? [inbox] : []),
          ...Array.from(peers.values(), (peer) => peer.inbox),
        ]
          .map((received) => received.pending.length)
          .reduce((total, count) => total + count, 0)
        if (outbox.entries.length || pending || handshakeBuffer.length) {
          violate(
            'diverged',
            `${label} retains ${outbox.entries.length} unacknowledged, ${pending} out of order and ${handshakeBuffer.length} handshake messages`,
          )
        }
        // Requests still awaiting a response are in flight, only completed ones are leaked
        const leakedRequests = Object.entries(children).filter(
          ([id, request]) =>
            id.startsWith('req-') && (request as AnyActorRef).getSnapshot().status === 'done',
        )
        if (leakedRequests.length) {
          violate('leaked', `${label} retains ${leakedRequests.length} completed request actors`)
        }
      }
      for (const incarnation of incarnations) {
        if (!incarnation.realm.dead && !incarnation.stopped) {
          leftovers(incarnation.label, incarnation.node.actor.getSnapshot())
        }
      }
      for (const connection of connections) {
        const snapshot = connection.getSnapshot()
        if (snapshot.status === 'active') leftovers('connection', snapshot)
      }
    }

    // Tearing everything down leaves no timers or listeners behind
    world.exec(top.realm!, () => controller!.destroy())
    for (const incarnation of incarnations) {
      if (!incarnation.realm.dead && !incarnation.stopped) {
        world.exec(incarnation.realm, () => incarnation.node.stop())
      }
    }
    await world.advance(10_000)
    const realms = [top, ...frames]
      .map((context: BrowsingContext) => context.realm)
      .filter((realm): realm is Realm => !!realm)
    const listeners = realms.reduce((count, realm) => count + realm.listeners.size, 0)
    const timers = world.pendingTimers()
    if (listeners || timers) {
      violate('leaked', `teardown left ${listeners} listeners and ${timers} timers behind`)
    }

    world.errors.forEach((error) => violate('crashed', String(error)))
    if (world.exhausted) {
      violate('diverged', `peers kept exchanging messages, ${world.stats.sent} were sent`)
    }
    return {violations, stats: {...world.stats}}
  } finally {
    world.dispose()
  }
}
