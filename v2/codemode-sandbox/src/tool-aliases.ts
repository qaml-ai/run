// Pi's frozen tools proxy understands __ segments and pending servers. Add
// api()'s extension namespaces without changing the discovery list or RPCs.
export const aliasSource = String.raw`
function exposeTools(adapted, groups) {
  const hint = " Call tools.<name>(args) using the name shown by api(). Namespaces are for api() discovery."
  function guard(target, namespace, aliases) {
    return new Proxy(target, {
      has(obj, key) { return key in obj || aliases.has(key) },
      get(obj, key) {
        if (typeof key !== "string" || key in obj || key === "then" || key === "toJSON") return obj[key]
        // Prefer Pi's own namespaces, including a server still connecting.
        let message = "tools." + namespace + "." + key + " does not exist."
        try {
          const parent = namespace ? tools[namespace] : tools
          // Pi's own namespace functions also have non-tool properties like name and call.
          if (namespace !== "mcp" || !(key in Function.prototype) || Object.getOwnPropertyDescriptor(parent, key)?.enumerable) {
            const value = parent[key]
            if (value !== undefined) return value
          }
        } catch (error) {
          if (!(error instanceof TypeError && error.message.includes("does not exist"))) throw error
          if (!namespace) message = error.message
        }
        if (aliases.has(key)) return aliases.get(key)
        throw new TypeError(message + hint)
      }
    })
  }
  const aliases = new Map()
  for (const key of ["api", "searchTools", "ALL_TOOLS"]) {
    if (key in globalThis) aliases.set(key, globalThis[key])
  }
  for (const [namespace, names] of groups) {
    // A tool like delegate is itself callable as well as a namespace.
    const call = adapted[namespace]
    let members = call ? (...args) => call(...args) : Object.create(null)
    if (namespace === "mcp" && !call) {
      // V2-L59: resolve through the property view before discovery or execution.
      members = (name, args) => {
        if (typeof name !== "string" || !name) throw new TypeError("tools.mcp needs a tool name." + hint)
        const key = Object.hasOwn(members, name) ? name : name.replace(/^mcp__/, "")
        const fn = view[key]
        if (typeof fn !== "function") throw new TypeError("tools.mcp." + key + " does not exist." + hint)
        if (args !== undefined) return fn(args)
        // Pi's own members (including pending servers) use the mcp__ prefix.
        return api(names.find(n => members[n] === fn) ?? "mcp__" + key)
      }
      // Keep short names like call, name and length available as before.
      Object.setPrototypeOf(members, null)
      delete members.name
      delete members.length
    }
    const short = new Map()
    const view = guard(members, namespace, short)
    Object.defineProperty(adapted, namespace, { value: view, enumerable: !!call })
    for (const name of names) {
      const fn = adapted[name]
      Object.defineProperty(members, name, { value: fn, enumerable: true })
      if (namespace !== "mcp") continue
      aliases.set("mcp__" + name, fn)
      const [server, leaf, extra] = name.split("__")
      if (server && leaf && extra === undefined) short.set(leaf, short.has(leaf) ? null : fn)
    }
    for (const [leaf, fn] of short) {
      if (!fn) short.delete(leaf)
      else if (!aliases.has("mcp__" + leaf)) aliases.set("mcp__" + leaf, fn)
    }
    Object.freeze(members)
  }
  return guard(Object.freeze(adapted), "", aliases)
}
`;
