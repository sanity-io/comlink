import {AsyncLocalStorage} from 'node:async_hooks'
import {setImmediate as nextMacrotask} from 'node:timers/promises'

/**
 * A deterministic simulation of browser windows exchanging messages with
 * `postMessage`, driven by virtual time.
 *
 * Every window has a stable `BrowsingContext` (the WindowProxy) and a current
 * `Realm` (its document). Reloading a window destroys its realm along with its
 * listeners and timers, like navigating an iframe does. The global `window`
 * resolves to the browsing context of the realm the calling code runs in,
 * which is tracked across timers and promise continuations, so several
 * "windows" can run the library side by side in one JavaScript realm.
 *
 * Messages travel through an adversarial network that can drop, duplicate,
 * delay, reorder and deliver them to a reloaded document.
 */

export interface NetworkConditions {
  /** Probability that a message is lost */
  drop: number
  /** Probability that a message is delivered twice */
  duplicate: number
  minDelay: number
  maxDelay: number
  /** Deliver messages sent to a document that was since replaced, instead of dropping them */
  stale: boolean
}

export const PERFECT_NETWORK: NetworkConditions = {
  drop: 0,
  duplicate: 0,
  minDelay: 1,
  maxDelay: 1,
  stale: false,
}

interface Task {
  id: number
  time: number
  order: number
  realm: Realm | undefined
  interval?: number
  run: () => void
}

type Listener = (event: SimMessageEvent) => void

export interface SimMessageEvent {
  type: 'message'
  data: unknown
  origin: string
  source: BrowsingContext
}

export class Realm {
  dead = false
  readonly listeners = new Set<Listener>()
  readonly context: BrowsingContext
  readonly generation: number

  constructor(context: BrowsingContext, generation: number) {
    this.context = context
    this.generation = generation
  }
}

export class BrowsingContext {
  realm: Realm | null = null
  loading: Realm | null = null
  generations = 0
  readonly parent: BrowsingContext
  readonly opener: BrowsingContext | null
  readonly name: string
  readonly origin: string
  private readonly world: World

  constructor(
    world: World,
    name: string,
    origin: string,
    relations: {parent?: BrowsingContext; opener?: BrowsingContext} = {},
  ) {
    this.world = world
    this.name = name
    this.origin = origin
    this.parent = relations.parent ?? this
    this.opener = relations.opener ?? null
  }

  addEventListener(type: string, listener: Listener): void {
    const realm = this.world.currentRealm
    // Code of a replaced document can't observe messages of its successor
    if (type !== 'message' || !realm || realm !== this.realm || realm.dead) return
    realm.listeners.add(listener)
  }

  removeEventListener(type: string, listener: Listener): void {
    if (type !== 'message') return
    this.world.currentRealm?.listeners.delete(listener)
    this.realm?.listeners.delete(listener)
  }

  postMessage(data: unknown, options?: string | {targetOrigin?: string}): void {
    const targetOrigin = typeof options === 'string' ? options : (options?.targetOrigin ?? '/')
    this.world.send(this.world.currentRealm, this, data, targetOrigin)
  }
}

/** Seeded PRNG (mulberry32) */
export const createRandom = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface Outage {
  from: BrowsingContext
  to: BrowsingContext
  until: number
}

export class World {
  now = 0
  network: NetworkConditions
  readonly errors: unknown[] = []
  readonly random: () => number
  readonly stats = {sent: 0, delivered: 0, dropped: 0, duplicated: 0, stale: 0}
  /** Receives a line for every message sent, useful when replaying a failing scenario */
  trace: ((line: string) => void) | undefined
  /** Messages that may be sent before time stops, so peers that never settle don't run forever */
  budget = Number.POSITIVE_INFINITY

  private readonly storage = new AsyncLocalStorage<Realm | undefined>()
  private readonly queue: Task[] = []
  private readonly cancelled = new Set<number>()
  private readonly outages: Outage[] = []
  private nextId = 1
  private nextOrder = 0
  private uninstall: (() => void) | undefined

  constructor({seed, network = PERFECT_NETWORK}: {seed: number; network?: NetworkConditions}) {
    this.random = createRandom(seed)
    this.network = network
  }

  get currentRealm(): Realm | undefined {
    return this.storage.getStore()
  }

  get exhausted(): boolean {
    return this.stats.sent > this.budget
  }

  /** Replaces the timer, `window` and `crypto.randomUUID` globals with simulated ones */
  install(): this {
    const globals = globalThis as Record<string, unknown>
    const saved = {
      setTimeout: globals['setTimeout'],
      clearTimeout: globals['clearTimeout'],
      setInterval: globals['setInterval'],
      clearInterval: globals['clearInterval'],
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      randomUUID: Object.getOwnPropertyDescriptor(crypto, 'randomUUID'),
    }
    globals['setTimeout'] = (fn: () => void, ms?: number) =>
      this.schedule(fn, ms ?? 0, this.currentRealm)
    globals['setInterval'] = (fn: () => void, ms?: number) =>
      this.schedule(fn, ms ?? 0, this.currentRealm, true)
    globals['clearTimeout'] = globals['clearInterval'] = (id: number | undefined) => {
      if (id !== undefined) this.cancelled.add(id)
    }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      get: () => this.currentRealm?.context,
    })
    const uuidRandom = createRandom(this.random() * 2 ** 32)
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: () =>
        'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
          const value = Math.floor(uuidRandom() * 16)
          return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16)
        }),
    })
    this.uninstall = () => {
      globals['setTimeout'] = saved.setTimeout
      globals['clearTimeout'] = saved.clearTimeout
      globals['setInterval'] = saved.setInterval
      globals['clearInterval'] = saved.clearInterval
      if (saved.window) Object.defineProperty(globalThis, 'window', saved.window)
      else delete globals['window']
      if (saved.randomUUID) Object.defineProperty(crypto, 'randomUUID', saved.randomUUID)
      else delete (crypto as unknown as Record<string, unknown>)['randomUUID']
    }
    return this
  }

  dispose(): void {
    this.uninstall?.()
    this.uninstall = undefined
  }

  createContext(
    name: string,
    origin: string,
    relations?: {parent?: BrowsingContext; opener?: BrowsingContext},
  ): BrowsingContext {
    return new BrowsingContext(this, name, origin, relations)
  }

  /** Loads a new document into a browsing context, replacing the current one */
  load(context: BrowsingContext, script: (realm: Realm) => void, delay = 0): Realm {
    this.unload(context)
    const realm = new Realm(context, context.generations++)
    context.loading = realm
    this.schedule(
      () => {
        if (realm.dead) return
        context.loading = null
        context.realm = realm
        script(realm)
      },
      delay,
      realm,
    )
    return realm
  }

  /** Destroys the current document of a browsing context, along with its listeners and timers */
  unload(context: BrowsingContext): void {
    // Navigating again cancels a navigation still in progress
    for (const realm of [context.realm, context.loading]) {
      if (!realm) continue
      realm.dead = true
      realm.listeners.clear()
    }
    context.realm = null
    context.loading = null
  }

  /** Runs code in the given realm, as if called by a script of that document */
  exec<T>(realm: Realm, fn: () => T): T {
    return this.storage.run(realm, fn)
  }

  cut(from: BrowsingContext, to: BrowsingContext, duration: number): void {
    this.outages.push({from, to, until: this.now + duration})
  }

  send(from: Realm | undefined, to: BrowsingContext, data: unknown, targetOrigin: string): void {
    // Scripts of replaced documents no longer run
    if (!from || from.dead) return
    this.stats.sent++
    const payload = structuredClone(data)
    const addressed = to.realm
    const blocked = this.outages.some(
      (outage) => outage.from === from.context && outage.to === to && outage.until > this.now,
    )
    const lost = blocked || this.random() < this.network.drop
    this.trace?.(
      `${this.now} ${from.context.name}#${from.generation} -> ${to.name}${lost ? ' (lost)' : ''} ${JSON.stringify(data)}`,
    )
    if (lost) {
      this.stats.dropped++
      return
    }
    const copies = this.random() < this.network.duplicate ? 2 : 1
    if (copies > 1) this.stats.duplicated++
    for (let copy = 0; copy < copies; copy++) {
      const {minDelay, maxDelay} = this.network
      const delay = minDelay + Math.floor(this.random() * (maxDelay - minDelay + 1))
      // Messages already sent arrive even if the sending document is replaced meanwhile
      this.schedule(
        () => this.deliver(from, to, addressed, payload, targetOrigin),
        delay,
        undefined,
      )
    }
  }

  private deliver(
    from: Realm,
    to: BrowsingContext,
    addressed: Realm | null,
    payload: unknown,
    targetOrigin: string,
  ): void {
    const realm = to.realm
    if (!realm || realm.dead || (targetOrigin !== '*' && targetOrigin !== to.origin)) {
      this.stats.dropped++
      return
    }
    if (realm !== addressed) {
      if (!this.network.stale) {
        this.stats.dropped++
        return
      }
      this.stats.stale++
    }
    this.stats.delivered++
    const event: SimMessageEvent = {
      type: 'message',
      data: structuredClone(payload),
      origin: from.context.origin,
      source: from.context,
    }
    this.storage.run(realm, () => {
      for (const listener of Array.from(realm.listeners)) {
        if (realm.listeners.has(listener)) listener(event)
      }
    })
  }

  private schedule(run: () => void, ms: number, realm: Realm | undefined, repeat = false): number {
    const id = this.nextId++
    // Replaced documents can't schedule timers
    if (realm?.dead) return id
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0)
    this.push({
      id,
      time: this.now + delay,
      order: this.nextOrder++,
      realm,
      run,
      ...(repeat ? {interval: Math.max(1, delay)} : {}),
    })
    return id
  }

  /** Timers scheduled by live documents that have not fired or been cleared */
  pendingTimers(realm?: Realm): number {
    return this.queue.filter(
      (task) =>
        task.realm !== undefined &&
        !task.realm.dead &&
        !this.cancelled.has(task.id) &&
        (!realm || task.realm === realm),
    ).length
  }

  /**
   * Runs tasks in virtual time order until `time`, draining microtasks after
   * every task like a browser event loop does.
   */
  async runUntil(time: number): Promise<void> {
    while (this.queue.length && this.queue[0]!.time <= time && !this.exhausted) {
      const task = this.pop()!
      if (this.cancelled.has(task.id)) {
        this.cancelled.delete(task.id)
        continue
      }
      if (task.realm?.dead) continue
      this.now = task.time
      if (task.interval !== undefined) {
        this.push({...task, time: task.time + task.interval, order: this.nextOrder++})
      }
      try {
        this.storage.run(task.realm, task.run)
      } catch (error) {
        this.errors.push(error)
      }
      // oxlint-disable-next-line no-await-in-loop -- like an event loop, tasks run one at a time
      await nextMacrotask()
    }
    this.now = Math.max(this.now, time)
  }

  async advance(ms: number): Promise<void> {
    await this.runUntil(this.now + ms)
  }

  /** Lets microtasks queued by code run outside of tasks settle */
  async settle(): Promise<void> {
    await nextMacrotask()
  }

  private push(task: Task): void {
    const {queue} = this
    queue.push(task)
    let index = queue.length - 1
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (compare(queue[parent]!, task) <= 0) break
      queue[index] = queue[parent]!
      index = parent
    }
    queue[index] = task
  }

  private pop(): Task | undefined {
    const {queue} = this
    const top = queue[0]
    const last = queue.pop()!
    if (!queue.length) return top
    let index = 0
    for (;;) {
      let smallest = index
      let value = last
      for (const child of [index * 2 + 1, index * 2 + 2]) {
        if (child < queue.length && compare(queue[child]!, value) < 0) {
          smallest = child
          value = queue[child]!
        }
      }
      if (smallest === index) break
      queue[index] = value
      index = smallest
    }
    queue[index] = last
    return top
  }
}

const compare = (a: Task, b: Task) => a.time - b.time || a.order - b.order
