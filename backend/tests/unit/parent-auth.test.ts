import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateParentPassword,
  hashRefreshToken,
  isEmailConfigured,
  setEmailConfiguredOverrideForTest,
} from '../../src/routes/parent/auth.routes';
import {
  createParentRateLimiter,
  resetParentRateLimitsForTest,
  getPreviousRateLimitHmacKey,
} from '../../src/middleware/parent-rate-limiter';
import { hashPassword, verifyPassword, verifyDummyPassword } from '../../src/utils/crypto-vault';

describe('Parent Auth Unit Tests', () => {
  beforeEach(async () => {
    await resetParentRateLimitsForTest();
    setEmailConfiguredOverrideForTest(null);
  });

  describe('Password Policy Validation', () => {
    it('accepts strong compliant passwords (>= 10 chars, uppercase, lowercase, digit, special)', () => {
      const validPasswords = [
        'SecurePass123!',
        'GuaRdi@n9988#',
        'C0mpl3x!P@ssw0rd',
        'P@rent@lC0ntr0l!',
      ];
      for (const pwd of validPasswords) {
        const result = validateParentPassword(pwd);
        assert.equal(result.valid, true, `Expected valid for: ${pwd}`);
        assert.equal(result.message, undefined);
      }
    });

    it('rejects passwords shorter than 10 characters', () => {
      const result = validateParentPassword('Short1!');
      assert.equal(result.valid, false);
      assert.ok(result.message?.includes('10 characters'));
    });

    it('rejects passwords without uppercase letters', () => {
      const result = validateParentPassword('lowercase123!');
      assert.equal(result.valid, false);
      assert.ok(result.message?.includes('uppercase'));
    });

    it('rejects passwords without lowercase letters', () => {
      const result = validateParentPassword('UPPERCASE123!');
      assert.equal(result.valid, false);
      assert.ok(result.message?.includes('lowercase'));
    });

    it('rejects passwords without digits', () => {
      const result = validateParentPassword('NoDigitsHere!');
      assert.equal(result.valid, false);
      assert.ok(result.message?.includes('digit'));
    });

    it('rejects passwords without special characters', () => {
      const result = validateParentPassword('NoSpecial1234');
      assert.equal(result.valid, false);
      assert.ok(result.message?.includes('special character'));
    });

    it('rejects known common weak passwords', () => {
      const weak = ['password123!', 'admin12345!', 'qwerty1234!', 'welcome123!'];
      for (const pwd of weak) {
        const result = validateParentPassword(pwd);
        assert.equal(result.valid, false, `Expected weak password rejection for: ${pwd}`);
        assert.ok(result.message?.includes('common or easily guessable'));
      }
    });
  });

  describe('Cryptographic Operations & Refresh Token Hashing', () => {
    it('computes deterministic SHA-256 hex digest for refresh tokens', () => {
      const token = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const hash1 = hashRefreshToken(token);
      const hash2 = hashRefreshToken(token);
      assert.equal(hash1, hash2);
      assert.equal(hash1.length, 64);
      assert.match(hash1, /^[0-9a-f]{64}$/);
    });

    it('verifies Argon2id password hash generation and verification', async () => {
      const rawPassword = 'StrongPassword123!';
      const hash = await hashPassword(rawPassword);
      assert.ok(hash.startsWith('$argon2id$'));

      const matches = await verifyPassword(hash, rawPassword);
      assert.equal(matches, true);

      const mismatch = await verifyPassword(hash, 'WrongPassword123!');
      assert.equal(mismatch, false);
    });

    it('dummy password check runs and returns false without leaking errors', async () => {
      const dummyRes = await verifyDummyPassword('DummyCheckPassword123!');
      assert.equal(dummyRes, false);
    });
  });

  describe('Email Provider Detection & Configuration Safe Guard', () => {
    it('environment variable presence alone does not constitute an operational email provider', () => {
      process.env.SMTP_HOST = 'smtp.fake-relay.test';
      process.env.SENDGRID_API_KEY = 'SG.fake_key_12345';
      try {
        // Without an operational registered transport, email is honestly considered unconfigured
        assert.equal(isEmailConfigured(), false);
      } finally {
        delete process.env.SMTP_HOST;
        delete process.env.SENDGRID_API_KEY;
      }
    });

    it('respects email configured test override and operational transport registration', () => {
      setEmailConfiguredOverrideForTest(true);
      assert.equal(isEmailConfigured(), true);

      setEmailConfiguredOverrideForTest(false);
      assert.equal(isEmailConfigured(), false);

      setEmailConfiguredOverrideForTest(null);
      assert.equal(isEmailConfigured(), false);
    });
  });

  describe('Rate Limiter Behavior', () => {
    it('enforces request limit per IP window', async () => {
      const limiter = createParentRateLimiter({
        windowSeconds: 60,
        maxRequests: 3,
        prefix: 'test:parent:limit',
      });

      const mockRequest = {
        ip: '192.168.1.100',
        log: {
          error: () => {},
          warn: () => {},
          info: () => {},
          debug: () => {},
        },
      } as any;
      let sendCalled = false;
      let statusCode = 200;
      const mockReply = {
        header: () => mockReply,
        status: (code: number) => {
          statusCode = code;
          return mockReply;
        },
        send: (payload: any) => {
          sendCalled = true;
          return payload;
        },
      } as any;

      // First 3 requests succeed
      for (let i = 0; i < 3; i++) {
        await limiter(mockRequest, mockReply);
      }
      assert.equal(sendCalled, false);

      // 4th request gets blocked with 429
      await limiter(mockRequest, mockReply);
      assert.equal(sendCalled, true);
      assert.equal(statusCode, 429);
    });

    it('deduplicates identical keys when IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY equals primary key without double counting', async () => {
      const originalPrevKey = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
      try {
        // Set previous key to the current key
        const currentKeyHex = process.env.IDENTIFIER_RATE_LIMIT_KEY || 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
        process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = currentKeyHex;

        const limiter = createParentRateLimiter({
          windowSeconds: 60,
          maxRequests: 3,
          prefix: 'test:parent:dedup',
        });

        const mockRequest = {
          ip: '10.0.0.5',
          body: { email: 'dedup@example.com' },
          log: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
        } as any;
        let blocked = false;
        const mockReply = {
          header: () => mockReply,
          status: () => mockReply,
          send: () => { blocked = true; },
        } as any;

        // Make 3 requests: none should be blocked if not double-counted
        for (let i = 0; i < 3; i++) {
          await limiter(mockRequest, mockReply);
        }
        assert.equal(blocked, false, 'Should allow exactly 3 requests without double-counting');

        // 4th request should block
        await limiter(mockRequest, mockReply);
        assert.equal(blocked, true, '4th request should be blocked');
      } finally {
        if (originalPrevKey !== undefined) {
          process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = originalPrevKey;
        } else {
          delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
        }
      }
    });

    it('enforces continuity across IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY rotation', async () => {
      const originalPrevKey = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
      const altKeyHex = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
      try {
        process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = altKeyHex;

        const limiter = createParentRateLimiter({
          windowSeconds: 60,
          maxRequests: 2,
          prefix: 'test:parent:rotation',
        });

        const mockRequest = {
          ip: '10.0.0.99',
          log: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
        } as any;
        let blocked = false;
        const mockReply = {
          header: () => mockReply,
          status: () => mockReply,
          send: () => { blocked = true; },
        } as any;

        await limiter(mockRequest, mockReply);
        assert.equal(blocked, false);

        await limiter(mockRequest, mockReply);
        assert.equal(blocked, false);

        await limiter(mockRequest, mockReply);
        assert.equal(blocked, true);
      } finally {
        if (originalPrevKey !== undefined) {
          process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = originalPrevKey;
        } else {
          delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
        }
      }
    });

    it('rejects KNOWN_DEV_RATE_LIMIT_KEY for IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY in production', () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalPrevKey = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
      try {
        process.env.NODE_ENV = 'production';
        process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

        assert.throws(
          () => getPreviousRateLimitHmacKey(),
          /\[Security FATAL\] IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY cannot use known development default key in production/
        );
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
        if (originalPrevKey !== undefined) {
          process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = originalPrevKey;
        } else {
          delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
        }
      }
    });
  });
});
