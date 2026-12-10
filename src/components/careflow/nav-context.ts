import { createContext } from "react";

/** Presentation-only label overrides keyed by path (e.g. "Upgrade Plan" once a clinic has a plan). */
export const NavTitleOverrides = createContext<Record<string, string>>({});
/** Presentation-only: paths hidden from navigation (e.g. AI assistant on a plan without AI). The database still enforces access. */
export const NavHiddenPaths = createContext<string[]>([]);
