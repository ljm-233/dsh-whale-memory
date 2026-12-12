/** Enforce scope in the executor, before touching storage, even on a direct tool call. */
import { allowsProfileContext } from '../domain/instance-identity.mjs'

export const PRIVATE_TOOL_DENIED = 'Private memory is not enabled for this DSH session.'

const isPrivateTool = (name) => name !== 'web_read'
const allowsAgent = (agent, approvedIds, space) =>
  allowsProfileContext({ session: agent?.session }, approvedIds(), space())

export function protectProfileTools(defineTool, { approvedIds, space }) {
  if (typeof defineTool !== 'function') return null
  return (spec) => {
    // Web fetch does not use the private memory store. Every other tool in these
    // two registries is private by default, including tools added in the future.
    if (!isPrivateTool(spec.name)) return defineTool(spec)
    return defineTool({
      ...spec,
      execute(args, exec) {
        if (!allowsAgent(exec?.agent, approvedIds, space)) throw new Error(PRIVATE_TOOL_DENIED)
        return spec.execute.call(this, args, exec)
      },
    })
  }
}

/** Use DSH's per-step admission, not a global registration changed by each session. */
export function scopedProfileToolRegistrar(defineTool, policy) {
  const protect = protectProfileTools(defineTool, policy)
  if (!protect) return null
  const { approvedIds, space } = policy
  const when = ({ agent } = {}) => allowsAgent(agent, approvedIds, space)
  return (tools, spec) => {
    if (!isPrivateTool(spec.name)) return tools.register(defineTool(spec))
    if (typeof tools.include === 'function' && typeof tools.registered === 'function' && typeof tools.setRoot === 'function') {
      // 0.3 uses scoped tool registries rather than per-registration predicates.
      const definition = protect(spec)
      return tools.include({
        get: (name, scope) => name === spec.name && when({ agent: scope }) ? definition : undefined,
        getAll: (scope) => when({ agent: scope }) ? [definition] : [],
      })
    }
    // Older hosts must not silently advertise tools if they ignore registration options.
    if (typeof tools.resolve !== 'function' || typeof tools.executable !== 'function') return () => {}
    const dispose = tools.register(protect(spec), { when })
    if (typeof dispose !== 'function') throw new TypeError('DSH tool registration requires a disposer')
    try {
      // A conditional registration is not executable without a resolved step.
      if (tools.executable(spec.name) === undefined) return dispose
    } catch (error) {
      dispose()
      throw error
    }
    dispose()
    return () => {}
  }
}
