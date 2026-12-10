import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function initials(name: string) {
  const base = (name.includes("@") ? name.split("@")[0] : name) ?? "";
  const parts = base.trim().split(/[\s._-]+/).filter(Boolean);
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (!first) return "?";
  const chars = parts.length === 1 ? first.slice(0, 2) : (first[0] ?? "") + (last[0] ?? "");
  return chars.toUpperCase();
}
