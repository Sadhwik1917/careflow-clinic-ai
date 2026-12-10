import { describe, expect, it } from "vitest";
import { decideAreaAccess, safeRedirect, resolvePostLoginDestination, type UserAccess } from "@/lib/access";
import { roleForPath } from "@/lib/navigation";

const m = (id: string, role: "OWNER" | "DOCTOR" | "STAFF" | "PATIENT", status: "ACTIVE" | "INVITED" = "ACTIVE") => ({ id, clinic_id: `c-${id}`, role, status, clinic: { id: `c-${id}`, name: id, display_name: id, status: "ACTIVE" as const } });
const access = (memberships: ReturnType<typeof m>[], admin = false): UserAccess => ({ userId: "u", email: null, profile: { id: "u", display_name: null, platform_role: admin ? "PLATFORM_ADMIN" : "USER", status: "ACTIVE" }, memberships });

describe("area access", () => {
  it("denies admin area to non-admins", () => expect(decideAreaAccess(access([m("a", "OWNER")]), "PLATFORM_ADMIN", null).kind).toBe("denied"));
  it("allows admin area to platform admins", () => expect(decideAreaAccess(access([], true), "PLATFORM_ADMIN", null).kind).toBe("allow"));
  it("does not treat platform admin as clinic owner", () => expect(decideAreaAccess(access([], true), "OWNER", null).kind).toBe("denied"));
  it("ignores inactive memberships", () => expect(decideAreaAccess(access([m("a", "DOCTOR", "INVITED")]), "DOCTOR", null).kind).toBe("denied"));
  it("allows a single matching membership", () => expect(decideAreaAccess(access([m("a", "STAFF")]), "STAFF", null).kind).toBe("allow"));
  it("asks to choose with several clinics", () => expect(decideAreaAccess(access([m("a", "OWNER"), m("b", "OWNER")]), "OWNER", null).kind).toBe("select"));
  it("ignores a stored clinic the user isn't a member of", () => expect(decideAreaAccess(access([m("a", "OWNER"), m("b", "OWNER")]), "OWNER", "c-zzz").kind).toBe("select"));
  it("honours a verified stored clinic", () => expect(decideAreaAccess(access([m("a", "OWNER"), m("b", "OWNER")]), "OWNER", "c-b")).toMatchObject({ kind: "allow", membership: { id: "b" } }));
});

describe("safeRedirect", () => {
  it("accepts relative paths", () => expect(safeRedirect("/clinic/queue")).toBe("/clinic/queue"));
  it("rejects external and auth paths", () => { for (const v of ["https://x.com", "//x.com", "/login", "/signup?x=1", 5]) expect(safeRedirect(v)).toBeUndefined(); });
});

describe("roleForPath", () => {
  it("correctly maps workspace paths to roles", () => {
    expect(roleForPath("/admin/dashboard")).toBe("PLATFORM_ADMIN");
    expect(roleForPath("/clinic/dashboard")).toBe("OWNER");
    expect(roleForPath("/doctor/dashboard")).toBe("DOCTOR");
    expect(roleForPath("/staff/dashboard")).toBe("STAFF");
    expect(roleForPath("/patient/dashboard")).toBe("PATIENT");
  });

  it("returns null for non-role or neutral paths", () => {
    expect(roleForPath("/workspace")).toBeNull();
    expect(roleForPath("/select-clinic")).toBeNull();
    expect(roleForPath("/about")).toBeNull();
  });
});

describe("resolvePostLoginDestination (Bug 3)", () => {
  it("automatically redirects doctor to doctor dashboard without clinic owner error", () => {
    const doctorAccess = access([m("doc1", "DOCTOR")]);
    expect(resolvePostLoginDestination(doctorAccess)).toBe("/doctor/dashboard");
  });

  it("safely ignores stale clinic owner redirect when signing in as a doctor", () => {
    const doctorAccess = access([m("doc1", "DOCTOR")]);
    // Stale redirect from previous owner session should NOT route doctor to owner dashboard
    expect(resolvePostLoginDestination(doctorAccess, "/clinic/dashboard")).toBe("/doctor/dashboard");
    expect(resolvePostLoginDestination(doctorAccess, "/clinic/reports")).toBe("/doctor/dashboard");
  });

  it("preserves valid doctor deep links upon login", () => {
    const doctorAccess = access([m("doc1", "DOCTOR")]);
    expect(resolvePostLoginDestination(doctorAccess, "/doctor/consultations")).toBe("/doctor/consultations");
    expect(resolvePostLoginDestination(doctorAccess, "/doctor/patients")).toBe("/doctor/patients");
  });

  it("automatically redirects clinic owner to clinic dashboard", () => {
    const ownerAccess = access([m("owner1", "OWNER")]);
    expect(resolvePostLoginDestination(ownerAccess)).toBe("/clinic/dashboard");
    expect(resolvePostLoginDestination(ownerAccess, "/clinic/billing")).toBe("/clinic/billing");
  });

  it("automatically redirects staff to staff dashboard", () => {
    const staffAccess = access([m("staff1", "STAFF")]);
    expect(resolvePostLoginDestination(staffAccess)).toBe("/staff/dashboard");
    expect(resolvePostLoginDestination(staffAccess, "/clinic/dashboard")).toBe("/staff/dashboard");
  });

  it("automatically redirects platform admin to admin dashboard", () => {
    const adminAccess = access([], true);
    expect(resolvePostLoginDestination(adminAccess)).toBe("/admin/dashboard");
  });

  it("automatically redirects patient to patient dashboard", () => {
    const patientAccess = access([m("patient1", "PATIENT")]);
    expect(resolvePostLoginDestination(patientAccess)).toBe("/patient/dashboard");
    expect(resolvePostLoginDestination(patientAccess, "/clinic/dashboard")).toBe("/patient/dashboard");
  });

  it("routes users with multiple clinics to /workspace to select their clinic", () => {
    const multiAccess = access([m("docA", "DOCTOR"), m("docB", "DOCTOR")]);
    expect(resolvePostLoginDestination(multiAccess)).toBe("/workspace");
  });

  it("routes users with no active memberships to /workspace", () => {
    const emptyAccess = access([]);
    expect(resolvePostLoginDestination(emptyAccess)).toBe("/workspace");
  });
});
