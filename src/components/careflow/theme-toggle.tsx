import { Moon, Sun } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

export interface ThemeToggleProps {
  className?: string;
}

export function ThemeToggle({ className }: ThemeToggleProps) {
  const { resolvedTheme, toggleTheme } = useTheme();
  const reduced = useReducedMotion();
  const isDark = resolvedTheme === "dark";

  return (
    <Button
      variant="outline"
      size="icon"
      type="button"
      onClick={toggleTheme}
      aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
      title={isDark ? "Switch to light theme" : "Switch to dark theme"}
      data-testid="theme-toggle"
      className={cn("relative size-9 shrink-0 transition-colors", className)}
    >
      <span className="relative flex size-4 items-center justify-center">
        {/* Sun Icon (Light Mode) */}
        <motion.span
          data-testid="theme-icon-sun"
          aria-hidden="true"
          className="absolute inset-0 flex items-center justify-center"
          initial={false}
          animate={
            reduced
              ? { opacity: isDark ? 0 : 1, rotate: 0, scale: 1 }
              : {
                  opacity: isDark ? 0 : 1,
                  rotate: isDark ? -90 : 0,
                  scale: isDark ? 0.6 : 1,
                }
          }
          transition={{
            duration: reduced ? 0 : 0.2,
            ease: [0.4, 0, 0.2, 1],
          }}
        >
          <Sun className="size-4 shrink-0 transition-colors" />
        </motion.span>

        {/* Moon Icon (Dark Mode) */}
        <motion.span
          data-testid="theme-icon-moon"
          aria-hidden="true"
          className="absolute inset-0 flex items-center justify-center"
          initial={false}
          animate={
            reduced
              ? { opacity: isDark ? 1 : 0, rotate: 0, scale: 1 }
              : {
                  opacity: isDark ? 1 : 0,
                  rotate: isDark ? 0 : 90,
                  scale: isDark ? 1 : 0.6,
                }
          }
          transition={{
            duration: reduced ? 0 : 0.2,
            ease: [0.4, 0, 0.2, 1],
          }}
        >
          <Moon className="size-4 shrink-0 transition-colors" />
        </motion.span>
      </span>
      <span className="sr-only">
        {isDark ? "Active theme: Dark. Click to switch to Light." : "Active theme: Light. Click to switch to Dark."}
      </span>
    </Button>
  );
}
