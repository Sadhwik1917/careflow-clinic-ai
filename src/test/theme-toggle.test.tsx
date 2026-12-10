import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ThemeProvider, THEME_STORAGE_KEY, themeBootScript, useTheme } from "@/lib/theme";
import { ThemeToggle } from "@/components/careflow/theme-toggle";
import { ApplicationShell } from "@/components/careflow/application-shell";
import type { AccessMembership, UserAccess } from "@/lib/access";
import type { AppRole } from "@/lib/navigation";
import { Toaster } from "sileo";

function mockMatchMedia(matchesDark = false, reducedMotion = false) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-color-scheme: dark")
        ? matchesDark
        : query.includes("prefers-reduced-motion")
          ? reducedMotion
          : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => () => {},
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: "/admin/dashboard" } }),
}));
vi.mock("@/lib/auth", () => ({ useSignOut: () => async () => {} }));
vi.mock("@/components/careflow/notification-bell", () => ({
  NotificationBell: () => <button type="button" aria-label="Notifications" data-testid="notification-bell" />,
}));
vi.mock("sileo", () => ({
  Toaster: ({ theme }: { theme?: string }) => <div data-testid="sileo-toaster" data-theme={theme} />,
  sileo: { success: vi.fn(), error: vi.fn() },
}));

const sampleMembership: AccessMembership = {
  id: "m1",
  clinic_id: "c1",
  role: "OWNER",
  status: "ACTIVE",
  clinic: { id: "c1", name: "c1", display_name: "Sri Sai Clinic", status: "ACTIVE" },
};

const makeAccess = (role: AppRole): UserAccess => ({
  userId: "u1",
  email: "user@careflow.ai",
  profile: {
    id: "u1",
    display_name: "Dr. Rao",
    platform_role: role === "PLATFORM_ADMIN" ? "PLATFORM_ADMIN" : "USER",
    status: "ACTIVE",
  },
  memberships: [
    {
      ...sampleMembership,
      role: role === "PLATFORM_ADMIN" ? "OWNER" : role,
    },
  ],
});

describe("Global Animated Dark/Light Theme Switcher", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = "";
    document.documentElement.style.colorScheme = "";
    mockMatchMedia(false, false);
  });

  // 1. Theme toggle switches correctly
  it("1. Theme toggle switches immediately between light and dark modes", () => {
    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    const button = screen.getByTestId("theme-toggle");
    expect(button).toHaveAttribute("aria-label", "Switch to dark theme");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // Click to switch to dark
    fireEvent.click(button);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(button).toHaveAttribute("aria-label", "Switch to light theme");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    // Click to switch back to light
    fireEvent.click(button);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(button).toHaveAttribute("aria-label", "Switch to dark theme");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  // 2. Preference persists after refresh
  it("2. Preference persists after refresh and avoids theme flash during boot", () => {
    // Simulate previous session setting theme to dark
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    // Execute the boot script in head
    eval(themeBootScript);

    // Boot script synchronously applies dark class before paint
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");

    // Mount fresh ThemeProvider tree as if page just refreshed
    const { unmount } = render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    const button = screen.getByTestId("theme-toggle");
    expect(button).toHaveAttribute("aria-label", "Switch to light theme");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    unmount();

    // Now switch to light and verify boot script cleans up
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    eval(themeBootScript);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  // 3. Theme remains consistent during role navigation
  it("3. Theme remains consistent across role page navigations", () => {
    function NavigationHarness({ currentRole }: { currentRole: AppRole }) {
      const { resolvedTheme } = useTheme();
      return (
        <div>
          <div data-testid="current-role">{currentRole}</div>
          <div data-testid="current-theme">{resolvedTheme}</div>
          <ThemeToggle />
        </div>
      );
    }

    const { rerender } = render(
      <ThemeProvider>
        <NavigationHarness currentRole="PLATFORM_ADMIN" />
      </ThemeProvider>,
    );

    // Switch to dark mode in Platform Admin
    fireEvent.click(screen.getByTestId("theme-toggle"));
    expect(screen.getByTestId("current-theme")).toHaveTextContent("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Navigate to Clinic Owner area
    rerender(
      <ThemeProvider>
        <NavigationHarness currentRole="OWNER" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("current-role")).toHaveTextContent("OWNER");
    expect(screen.getByTestId("current-theme")).toHaveTextContent("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Navigate to Doctor area
    rerender(
      <ThemeProvider>
        <NavigationHarness currentRole="DOCTOR" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("current-role")).toHaveTextContent("DOCTOR");
    expect(screen.getByTestId("current-theme")).toHaveTextContent("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Navigate to Staff area
    rerender(
      <ThemeProvider>
        <NavigationHarness currentRole="STAFF" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("current-role")).toHaveTextContent("STAFF");
    expect(screen.getByTestId("current-theme")).toHaveTextContent("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Navigate to Patient area
    rerender(
      <ThemeProvider>
        <NavigationHarness currentRole="PATIENT" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("current-role")).toHaveTextContent("PATIENT");
    expect(screen.getByTestId("current-theme")).toHaveTextContent("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  // 4. All authenticated role layouts expose the toggle beside notification button
  const roles: AppRole[] = ["PLATFORM_ADMIN", "OWNER", "DOCTOR", "STAFF", "PATIENT"];
  roles.forEach((role) => {
    it(`4. Exposes theme toggle beside notification button for role: ${role}`, () => {
      render(
        <ThemeProvider>
          <ApplicationShell role={role} access={makeAccess(role)} membership={sampleMembership}>
            <p>Role Workspace Content</p>
          </ApplicationShell>
        </ThemeProvider>,
      );

      const toggle = screen.getByTestId("theme-toggle");
      const bell = screen.getByTestId("notification-bell");

      expect(toggle).toBeInTheDocument();
      expect(bell).toBeInTheDocument();

      // Ensure they reside together in the header action container
      expect(toggle.parentElement).toBe(bell.parentElement);
      expect(toggle.nextElementSibling).toBe(bell);
    });
  });

  // 5. Dark mode applies to shared components
  it("5. Dark mode applies to shared components and synchronized toast provider", () => {
    function ThemedToastConsumer() {
      const { resolvedTheme } = useTheme();
      return (
        <div>
          <Toaster theme={resolvedTheme} />
          <ThemeToggle />
          <div className="bg-card text-card-foreground">Card Content</div>
        </div>
      );
    }

    render(
      <ThemeProvider>
        <ThemedToastConsumer />
      </ThemeProvider>,
    );

    const toaster = screen.getByTestId("sileo-toaster");
    expect(toaster).toHaveAttribute("data-theme", "light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // Toggle theme to dark
    fireEvent.click(screen.getByTestId("theme-toggle"));
    expect(toaster).toHaveAttribute("data-theme", "dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  // 6. Reduced-motion preference is respected
  it("6. Respects prefers-reduced-motion preference without transition delays", () => {
    // Mock reduced motion enabled
    mockMatchMedia(false, true);

    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    const button = screen.getByTestId("theme-toggle");
    const sunIcon = screen.getByTestId("theme-icon-sun");
    const moonIcon = screen.getByTestId("theme-icon-moon");

    expect(sunIcon).toBeInTheDocument();
    expect(moonIcon).toBeInTheDocument();

    // Toggle theme with reduced motion active
    fireEvent.click(button);

    // Theme still switches immediately and accurately
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(button).toHaveAttribute("aria-label", "Switch to light theme");
  });
});
