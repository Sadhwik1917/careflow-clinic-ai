import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { parseTheme, resolveTheme, type ThemePreference } from "./theme-utils";

export type { ThemePreference } from "./theme-utils";
export const THEME_STORAGE_KEY = "careflow-theme";

/** Runs before first paint (inlined in <head>) so a saved dark preference never flashes light. */
export const themeBootScript = `(function(){try{var p=localStorage.getItem("${THEME_STORAGE_KEY}");var d=p==="dark"||((p!=="light")&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.classList.toggle("dark",!!d);r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;

function getSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function applyTheme(pref: ThemePreference): boolean {
  if (typeof document === "undefined") return false;
  const dark = resolveTheme(pref, getSystemDark()) === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
  return dark;
}

export interface ThemeContextValue {
  theme: ThemePreference;
  resolvedTheme: "light" | "dark";
  setTheme: (t: ThemePreference) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "system",
  resolvedTheme: "light",
  setTheme: () => {},
  toggleTheme: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemePreference>(() => {
    if (typeof window === "undefined") return "system";
    try {
      return parseTheme(localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
      return "system";
    }
  });

  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() => {
    if (typeof window === "undefined") return "light";
    try {
      const stored = parseTheme(localStorage.getItem(THEME_STORAGE_KEY));
      return resolveTheme(stored, getSystemDark());
    } catch {
      return resolveTheme("system", getSystemDark());
    }
  });

  useEffect(() => {
    const isDark = resolveTheme(theme, getSystemDark()) === "dark";
    setResolvedTheme(isDark ? "dark" : "light");
    applyTheme(theme);

    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    try {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        if (theme === "system") {
          const sysDark = mq.matches;
          setResolvedTheme(sysDark ? "dark" : "light");
          applyTheme("system");
        }
      };

      mq.addEventListener("change", onChange);
      return () => {
        mq.removeEventListener("change", onChange);
      };
    } catch {
      return;
    }
  }, [theme]);

  // Synchronize theme across multiple tabs/windows
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY) {
        const next = parseTheme(e.newValue);
        setThemeState(next);
        const dark = resolveTheme(next, getSystemDark()) === "dark";
        setResolvedTheme(dark ? "dark" : "light");
        applyTheme(next);
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const setTheme = useCallback((t: ThemePreference) => {
    setThemeState(t);
    const dark = resolveTheme(t, getSystemDark()) === "dark";
    setResolvedTheme(dark ? "dark" : "light");
    applyTheme(t);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, t);
    } catch {
      /* storage blocked */
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const currentIsDark =
      typeof document !== "undefined"
        ? document.documentElement.classList.contains("dark")
        : resolveTheme(theme, getSystemDark()) === "dark";
    const nextTheme: ThemePreference = currentIsDark ? "light" : "dark";
    setTheme(nextTheme);
  }, [theme, setTheme]);

  return (
    <ThemeContext.Provider value={{ theme, resolvedTheme, setTheme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
