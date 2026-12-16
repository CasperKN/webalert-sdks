// For the Edge runtime of Next.js, which has none of what Node.js has. The same file of an app is built for both, so
// this one has the same names and sends nothing.

export function init(): void {}
export function capture(): undefined {}
export function setUser(): void {}
export function setTag(): void {}
export function addBreadcrumb(): void {}
export function scope<T>(_action: string, work: () => T): T {
  return work()
}
export async function flush(): Promise<boolean> {
  return true
}
export function express(): void {}
export function fastify(): void {}
export async function onRequestError(): Promise<void> {}

export default { init, capture, setUser, setTag, addBreadcrumb, scope, flush, express, fastify, onRequestError }
