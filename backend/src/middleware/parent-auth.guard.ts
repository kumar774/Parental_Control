import { FastifyRequest, FastifyReply } from 'fastify';
import jwt from 'jsonwebtoken';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db/index';
import { parentUsers, parentRefreshTokens, ParentUser } from '../db/schema/parental-control';
import { env } from '../config/env';

export interface ParentJwtPayload {
  userId: string;
  email: string;
  role: 'parent';
  emailVerified?: boolean;
  typ?: string;
  sid?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    parentUser?: ParentUser;
  }
}

/**
 * Validates JWT access token for parent mobile application, enforces active account status,
 * and checks session-family revocation (sid). Unverified email accounts may continue using
 * approved features until they verify their email via the canonical users.email_verified state.
 * Rejects suspended parents with HTTP 403.
 */
export async function requireParentAuth(request: FastifyRequest, reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Missing or malformed Authorization header. Expected Bearer <token>',
    });
  }

  const token = authHeader.substring(7);

  let decoded: ParentJwtPayload;
  try {
    decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: 'parental-control-api',
      audience: 'parental-control-parent',
    }) as ParentJwtPayload;
    if (decoded.typ !== 'parent_access' || decoded.role !== 'parent' || !decoded.userId) {
      throw new Error('Invalid token type or role');
    }
  } catch {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid or expired access token',
    });
  }

  const [user] = await db
    .select()
    .from(parentUsers)
    .where(eq(parentUsers.id, decoded.userId))
    .limit(1);

  if (!user) {
    return reply.status(401).send({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'User account not found',
    });
  }

  // Canonical account suspension lifecycle enforcement
  if (user.status === 'suspended') {
    return reply.status(403).send({
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
      error: 'Forbidden',
      message: 'Account suspended. Please contact support.',
    });
  }

  // Enforce individual session revocation when token carries a session family id (sid)
  if (decoded.sid) {
    const [activeSession] = await db
      .select({ id: parentRefreshTokens.id })
      .from(parentRefreshTokens)
      .where(
        and(
          eq(parentRefreshTokens.parentId, user.id),
          eq(parentRefreshTokens.sessionFamilyId, decoded.sid),
          eq(parentRefreshTokens.isRevoked, false),
          gt(parentRefreshTokens.expiresAt, new Date()),
        ),
      )
      .limit(1);

    if (!activeSession) {
      return reply.status(401).send({
        statusCode: 401,
        code: 'SESSION_REVOKED',
        error: 'Unauthorized',
        message: 'Session has been revoked or expired. Please sign in again.',
      });
    }
  }

  request.parentUser = user;
}
