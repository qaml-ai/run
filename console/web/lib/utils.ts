import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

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
