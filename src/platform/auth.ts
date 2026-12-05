import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from './config.js';

// Small signed-token auth (HMAC-SHA256 over a JSON claim set). Every service
// verifies tokens itself with the shared secret, so no service has to call an
// auth service on the hot path (result lookups).
export type Role = 'candidate' | 'controller' | 'finance' | 'expert' | 'reviewer' | 'department' | 'hub' | 'centre' | 'admin';
export interface Claims {
  sub: string; // applicantId, department id, hub id, or staff user
  role: Role;
  exp: number;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const sign = (data: string) => createHmac('sha256', config.authSecret).update(data).digest('base64url');

export function issueToken(sub: string, role: Role, ttlSec = 12 * 3600) {
  const body = b64(JSON.stringify({ sub, role, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${body}.${sign(body)}`;
}

export function verifyToken(token: string): Claims | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(body);
  if (expected.length !== sig.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  const c = JSON.parse(Buffer.from(body, 'base64url').toString()) as Claims;
  // Wall clock (not the platform clock) so moving test time never logs people out.
  if (c.exp * 1000 < Date.now()) return null;
  return c;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: Claims;
  }
}

export function authenticate(req: Request, _res: Response, next: NextFunction) {
  const h = req.header('authorization');
  if (h?.startsWith('Bearer ')) req.auth = verifyToken(h.slice(7)) ?? undefined;
  next();
}

/** Allow if the caller has one of the roles (admin always allowed). */
export const requireRole =
  (...roles: Role[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) return void res.status(401).json({ error: 'unauthenticated' });
    if (req.auth.role === 'admin' || roles.includes(req.auth.role)) return next();
    res.status(403).json({ error: 'forbidden' });
  };

/**
 * Invariant 10: a candidate may only read their own records. Staff roles in
 * `staff` may read anyone's.
 */
export const requireSelfOr =
  (param: string, ...staff: Role[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const a = req.auth;
    if (!a) return void res.status(401).json({ error: 'unauthenticated' });
    if (a.role === 'admin' || staff.includes(a.role)) return next();
    if (a.role === 'candidate' && a.sub === req.params[param]) return next();
    res.status(403).json({ error: 'forbidden' });
  };

/** Demo staff accounts (documented in README). Candidates log in with id + date of birth. */
export const DEMO_USERS: Record<string, { password: string; role: Role; sub: string }> = {
  controller: { password: 'controller123', role: 'controller', sub: 'controller' },
  finance: { password: 'finance123', role: 'finance', sub: 'finance' },
  expert: { password: 'expert123', role: 'expert', sub: 'expert' },
  reviewer: { password: 'reviewer123', role: 'reviewer', sub: 'reviewer' },
  admin: { password: 'admin123', role: 'admin', sub: 'admin' },
  D01: { password: 'dept123', role: 'department', sub: 'D01' },
  D02: { password: 'dept123', role: 'department', sub: 'D02' },
  HUB01: { password: 'hub123', role: 'hub', sub: 'HUB01' },
};

/** HMAC signature used on webhooks we send (departments) and receive (gateway). */
export function signPayload(secret: string, timestamp: string, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export const serviceToken = () => issueToken('platform', 'admin', 3600 * 24 * 365);

/** Per-department webhook signing secret (derived; the department receives it out of band). */
export const departmentSecret = (id: string) => createHmac('sha256', config.authSecret).update(`dept:${id}`).digest('hex');
