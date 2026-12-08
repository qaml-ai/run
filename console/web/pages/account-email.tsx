import type { AccountEmailPage } from "@/lib/account-email";
import { ForgotPasswordPage } from "@/pages/forgot-password";
import { ResetPasswordPage } from "@/pages/reset-password";
import { VerifyEmailPage } from "@/pages/verify-email";

/**
 * The pages a password account reaches from an email or from "Forgot password?", signed in or out (the shell renders
 * them before it asks who's signed in): `verify-email/<token>`, `reset-password/<token>`, `forgot-password`.
 */
export function AccountEmailRoute({ page }: { page: AccountEmailPage }) {
  if (page.page === "verify") return <VerifyEmailPage key={page.token} token={page.token} />;
  if (page.page === "reset") return <ResetPasswordPage key={page.token} token={page.token} />;
  return <ForgotPasswordPage />;
}
