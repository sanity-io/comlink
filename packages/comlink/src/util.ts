/** Returns a clone of `value`, or throws if it cannot be sent with `postMessage`. */
export function cloneMessage<T>(value: T): T {
  return structuredClone(value)
}

// Returns Promise.withResolvers or polyfill if unavailable
export function createPromiseWithResolvers<T = unknown>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: any) => void
} {
  if (typeof Promise.withResolvers === 'function') {
    return Promise.withResolvers<T>()
  }

  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: any) => void

  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })

  return {promise, resolve, reject}
}
