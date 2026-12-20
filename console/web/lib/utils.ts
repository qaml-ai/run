import { lazy, type ComponentType } from "react"
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** Silkscreen, the pixel face of eyebrows, badges, ops table heads and brand buttons. */
export const PIXEL_STYLE = { fontFamily: '"Silkscreen", monospace' } as const

/** Wrap a dynamically imported module's named export for `React.lazy`. */
export const lazyNamed = <K extends string, T extends Record<K, ComponentType<any>>>(
  load: () => Promise<T>,
  name: K,
) => lazy(() => load().then(module => ({ default: module[name] })))

/** The same items in any order: a tool list against the one it started with. */
export function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every(item => b.includes(item)) && b.every(item => a.includes(item))
}

/** "refs/heads/main" -> "main". */
export const branchName = (ref: string) => ref.replace(/^refs\/heads\//, "")

export const isHttpUrl = (value: string) => /^https?:\/\/\S+$/i.test(value.trim())

/** Read a browser File as unprefixed base64. */
export function fileToBase64(file: globalThis.File, errorMessage = `Failed to read ${file.name}`): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? "")
      const comma = result.indexOf(",")
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(new Error(errorMessage))
    reader.readAsDataURL(file)
  })
}

/** Keep `<html class="dark">` synchronized with the OS color-scheme preference. */
export function syncSystemTheme() {
  const dark = matchMedia("(prefers-color-scheme: dark)")
  const apply = () => document.documentElement.classList.toggle("dark", dark.matches)
  apply()
  dark.addEventListener("change", apply)
}

/** Reload once when a deploy replaces a hashed lazy chunk (`vite:preloadError`), throttled to prevent loops. */
export function reloadOnChunkError({
  target = typeof window === "undefined" ? undefined : window,
  reload = () => location.reload(),
}: {
  target?: Pick<EventTarget, "addEventListener" | "removeEventListener">
  reload?: () => void
} = {}) {
  if (!target) return () => {}
  const onPreloadError = (event: Event) => {
    try {
      const key = "camelrun:chunk-reload"
      const last = Number(sessionStorage.getItem(key) ?? 0)
      if (Date.now() - last < 10_000) return
      sessionStorage.setItem(key, String(Date.now()))
    } catch {
      return
    }
    event.preventDefault()
    reload()
  }
  target.addEventListener("vite:preloadError", onPreloadError)
  return () => target.removeEventListener("vite:preloadError", onPreloadError)
}
