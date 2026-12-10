/** Converts Supabase Auth errors into plain messages without exposing internals. */
export function authErrorMessage(
  error: { message?: string | undefined; code?: string | undefined; status?: number | undefined } | null | undefined,
): string {
  if (!error) return "Something went wrong. Please try again.";
  const code = error.code ?? "";
  const msg = (error.message ?? "").toLowerCase();
  if (code === "invalid_credentials" || msg.includes("invalid login credentials")) return "The email or password is incorrect.";
  if (code === "email_not_confirmed" || msg.includes("email not confirmed")) return "Please confirm your email address using the link we sent, then sign in.";
  if (code === "user_already_exists" || code === "email_exists" || msg.includes("already registered")) return "An account with this email already exists. Try signing in instead.";
  if (code === "weak_password" || msg.includes("password should")) return error.message ?? "This password does not meet the security requirements.";
  if (code === "over_request_rate_limit" || code === "over_email_send_rate_limit" || error.status === 429) return "Too many attempts. Please wait a moment and try again.";
  if (code === "signup_disabled" || msg.includes("signups not allowed")) return "New sign-ups are currently disabled.";
  if (code === "email_provider_disabled" || msg.includes("email logins are disabled")) return "Email sign-in is not enabled for this application.";
  if (msg.includes("failed to fetch") || msg.includes("network")) return "We couldn't reach the server. Check your connection and try again.";
  return error.message || "Something went wrong. Please try again.";
}
