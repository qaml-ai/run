/** Future transactional email integration. No sender is configured or called today.
 * Password identities retain verified=false until an implementation delivers and
 * consumes a single-use verification link. Do not infer verification from login.
 */
export interface EmailSender {
  sendVerification(input: {
    to: string;
    verificationUrl: string;
    expiresAt: number;
    idempotencyKey: string;
  }): Promise<void>;
}
