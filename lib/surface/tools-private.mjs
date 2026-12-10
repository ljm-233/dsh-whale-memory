/** Enforce scope in the executor, before touching storage, even on a direct tool call. */
import { allowsProfileContext } from '../domain/instance-identity.mjs'

export const PRIVATE_TOOL_DENIED = 'Private memory is not enabled for this DSH session.'

export function protectProfileTools(defineTool, { approvedIds, space }) {
  if (typeof defineTool !== 'function') return null
  return (spec) => {
    // Web fetch does not use the private memory store. Every other tool in these
    // two registries is private by default, including tools added in the future.
    if (spec.name === 'web_read') return defineTool(spec)
    return defineTool({
      ...spec,
      execute(args, exec) {
        const session = exec?.agent?.session
        if (!allowsProfileContext({ session }, approvedIds(), space())) throw new Error(PRIVATE_TOOL_DENIED)
        return spec.execute.call(this, args, exec)
      },
    })
  }
}
