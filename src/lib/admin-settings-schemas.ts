import { z } from "zod";

export const profileSchema = z.object({
  display_name: z.string().trim().min(2, "Enter at least 2 characters.").max(80, "Use 80 characters or fewer."),
  phone: z.string().trim().max(20, "Use 20 characters or fewer.").refine(v => v === "" || /^\+?[0-9 ()-]{7,20}$/.test(v), "Enter a valid phone number."),
});

export const passwordSchema = z.object({ password: z.string().min(8, "Use at least 8 characters.").max(72), confirm: z.string() })
  .refine(v => v.password === v.confirm, { path: ["confirm"], message: "Passwords do not match." });
