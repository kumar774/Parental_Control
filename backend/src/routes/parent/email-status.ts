import { db } from '../../db/index';
import { parentUsers } from '../../db/schema/parental-control';
import { eq } from 'drizzle-orm';
import { emailService } from '../../services/email/index';

export interface EmailTransport {
  sendVerificationEmail(
    to: string,
    subject: string,
    bodyText: string,
    otpCode: string
  ): Promise<{ delivered: boolean; error?: string }>;
}

let activeEmailTransport: EmailTransport | null = null;
let emailConfiguredOverride: boolean | null = null;
export let lastDispatchedOtpForTest: string | null = null;

export function setEmailTransport(transport: EmailTransport | null): void {
  activeEmailTransport = transport;
}

export function getActiveEmailTransport(): EmailTransport | null {
  return activeEmailTransport;
}

export function isEmailConfigured(): boolean {
  if (emailConfiguredOverride !== null) {
    return emailConfiguredOverride;
  }
  if (activeEmailTransport !== null) {
    return true;
  }
  return emailService.isConfigured();
}

export function resetDispatchedOtpForTest(): void {
  lastDispatchedOtpForTest = null;
}

export function setEmailConfiguredOverrideForTest(val: boolean | null): void {
  emailConfiguredOverride = val;
  if (val === true) {
    activeEmailTransport = {
      async sendVerificationEmail(_to, _subject, _bodyText, otpCode) {
        lastDispatchedOtpForTest = otpCode;
        return { delivered: true };
      },
    };
  } else {
    activeEmailTransport = null;
    lastDispatchedOtpForTest = null;
  }
}

/**
 * Checks if a parent account has verified their email address.
 * Canonical source of truth: parentUsers.emailVerified.
 * Never falls back to SMTP availability or verification token history.
 */
export async function isParentEmailVerified(userId: string): Promise<boolean> {
  const [user] = await db
    .select({ emailVerified: parentUsers.emailVerified })
    .from(parentUsers)
    .where(eq(parentUsers.id, userId))
    .limit(1);

  return user?.emailVerified === true;
}
