import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** The same items in any order: a tool list against the one it started with. */
export function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every(item => b.includes(item)) && b.every(item => a.includes(item))
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
