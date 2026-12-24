// Pi's frozen tools proxy understands __ segments and pending servers. Add
// api()'s extension namespaces without changing the discovery list or RPCs.
export const aliasSource = String.raw`
function exposeTools(adapted, groups, directMcp) {
  const hint = ' Check "name" in tools before calling tools.<name>(args). Use api() discovery for the registered name.'
  const mcpHint = ' Use await api("mcp") to list MCP tools. Call tools.<name>(args) with the exact registered name. Use api() discovery for other tools.'
  // V2-L60: word order and suffixes can suggest a tool, but aren't safe
  // dispatch rules (delete_list_entries is not a way to list entries).
  const mcp = groups.find(([group]) => group === "mcp")?.[1] ?? []
  // V2-L63: functions can't cross Pi's JSON bridge. Restore string coercion on
  // the guest value, including on replay. Never replace a tool's own data field.
  function jsonText() { return JSON.stringify(this) }
  function mcpValue(value) {
    if (value !== null && typeof value === "object") {
      const key = Object.hasOwn(value, "toString") ? Symbol.toPrimitive : "toString"
      Object.defineProperty(value, key, { value: jsonText, writable: true, configurable: true })
    }
    return value
  }
  const views = new Map()
  for (const name of mcp) {
    const call = adapted[name]
    views.set(call, (...args) => call(...args).then(mcpValue))
  }
  if (mcp.length) for (const name of Object.keys(adapted)) {
    adapted[name] = views.get(adapted[name]) ?? adapted[name]
  }
  // Pi also resolves alternate spellings and dotted names. Its namespace
  // functions are frozen, so mirror their members with the same wrappers.
  function piMember(fn) {
    if (!mcp.length || typeof fn !== "function") return fn
    if (views.has(fn)) return views.get(fn)
    const keys = Object.keys(fn)
    if (!keys.length) return fn
    const target = (...args) => fn(...args)
    for (const key of keys) Object.defineProperty(target, key, { value: views.get(fn[key]) ?? fn[key], enumerable: true })
    const view = new Proxy(Object.freeze(target), {
      get(obj, key) { return key in obj ? obj[key] : piMember(fn[key]) }
    })
    views.set(fn, view)
    return view
  }
  const lookups = ["connections_list", "list_connections", "connections_find", "find_connections"]
  function mcpAlternatives(namespace, key) {
    if (typeof key !== "string" || (namespace && namespace !== "mcp")) return {}
    const name = namespace ? key : key.replace(/^mcp__/, "")
    if (directMcp.includes(name)) return { direct: name }
    const parts = name.split("__")
    const leaf = parts.pop()
    const [a, b, extra] = leaf.split("_")
    if (parts.length > 1 || !a || !b || extra !== undefined) return {}
    const reversed = b + "_" + a
    const exact = [], close = []
    for (const name of mcp) {
      const [server, tool, nested] = name.split("__")
      if (!server || !tool || nested !== undefined || (parts.length && parts[0] !== server)) continue
      // Exact registrations already won. Only a named server can prefer
      // connections_list over a longer match like analysis_list_connections.
      if (parts.length && tool === reversed && lookups.includes(leaf)) return { fn: adapted[name] }
      if (tool === leaf) exact.push(name)
      else if (tool === reversed || tool.endsWith("_" + leaf) || tool.endsWith("_" + reversed)) close.push(name)
    }
    const names = exact.length ? exact : close
    if (names.length === 1 && lookups.includes(leaf)) {
      const tool = names[0].split("__")[1]
      if (lookups.includes(tool) || tool === "analysis_list_connections") return { fn: adapted[names[0]] }
    }
    return { names }
  }
  // V2-L97: only fall back to an exact final segment. The adapted keys
  // include ungrouped tools and retain the registered functions for replay.
  function alternatives(namespace, key) {
    const prior = mcpAlternatives(namespace, key)
    if (prior.fn || prior.direct || namespace || typeof key !== "string" || !key ||
        key === "then" || key === "toJSON" || key.includes("__")) return prior
    const suffix = "__" + key
    const matches = Object.keys(adapted).filter(name => name.length > suffix.length && name.endsWith(suffix))
    if (matches.length === 1) return { fn: adapted[matches[0]] }
    if (matches.length > 1) return { ambiguous: matches }
    return prior
  }
  function guard(target, namespace, aliases) {
    return new Proxy(target, {
      has(obj, key) { return key in obj || aliases.has(key) || !!alternatives(namespace, key).fn },
      get(obj, key) {
        if (typeof key !== "string" || key in obj || key === "then" || key === "toJSON") return obj[key]
        // Prefer Pi's own namespaces, including a server still connecting.
        const missing = "tools." + (namespace ? namespace + "." : "") + key + " does not exist."
        let message = missing
        try {
          const parent = namespace ? tools[namespace] : tools
          // Pi's own namespace functions also have non-tool properties like name and call.
          if (namespace !== "mcp" || !(key in Function.prototype) || Object.getOwnPropertyDescriptor(parent, key)?.enumerable) {
            const value = parent[key]
            if (value !== undefined) return piMember(value)
          }
        } catch (error) {
          if (!(error instanceof TypeError && error.message.includes("does not exist"))) throw error
          if (!namespace) message = error.message
        }
        if (aliases.has(key)) return aliases.get(key)
        const { fn, names, direct, ambiguous } = alternatives(namespace, key)
        if (direct) throw new TypeError(direct + " is only available as a direct top-level tool call outside codemode. It may wait for user input or approval.")
        if (fn) return fn
        if (ambiguous) {
          const candidates = ambiguous.map(name => "tools." + name).join(", ")
          throw new TypeError("tools." + key + " is ambiguous. Use one of " + candidates + "." + hint)
        }
        if (names?.length) message = missing + " Did you mean " + names.slice(0, 5).map(name => "tools." + name).join(", ") + "?"
        if (namespace === "mcp" || (!namespace && (key === "mcp" || key.startsWith("mcp__")))) {
          throw new TypeError((names?.length ? message : missing) + mcpHint)
        }
        throw new TypeError(message + hint)
      }
    })
  }
  const aliases = new Map()
  aliases.set("help", query => {
    if (typeof query?.runtime === "string") return api(query.runtime.replace(/^env\./, "").toLowerCase())
    return api(query ?? Object.keys(adapted))
  })
  for (const key of ["api", "searchTools", "ALL_TOOLS"]) {
    if (key in globalThis) aliases.set(key, globalThis[key])
  }
  for (const [namespace, names] of groups) {
    // A tool like delegate is itself callable as well as a namespace.
    const call = adapted[namespace]
    let members = call ? (...args) => call(...args) : Object.create(null)
    if (namespace === "mcp" && !call) {
      const callMcp = (name, args) => name && typeof name === "object"
        ? members(name.name, name.arguments) : members(name, args)
      // V2-L59: resolve through the property view before discovery or execution.
      members = (name, args) => {
        if (typeof name !== "string" || !name) throw new TypeError("tools.mcp needs a tool name." + mcpHint)
        const key = Object.hasOwn(members, name) ? name : name.replace(/^mcp__/, "")
        const fn = view[key]
        if (typeof fn !== "function" || fn === callMcp) throw new TypeError("tools.mcp." + key + " does not exist." + mcpHint)
        if (args !== undefined) return fn(args)
        // Pi's own members (including pending servers) use the mcp__ prefix.
        return api(names.find(n => members[n] === fn) ?? "mcp__" + key)
      }
      // Keep short names like call, name and length available as before.
      Object.setPrototypeOf(members, null)
      delete members.name
      delete members.length
      // V2-L64: a registered call (even an ambiguous one) owns the short name.
      if (![...names, ...directMcp].some(name => name === "call" || name.endsWith("__call"))) {
        Object.defineProperty(members, "call", { value: callMcp })
      }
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
