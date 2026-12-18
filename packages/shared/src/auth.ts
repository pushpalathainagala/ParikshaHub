import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction } from 'express';

export type UserRole = 'CANDIDATE' | 'ADMIN' | 'EXPERT' | 'HUB_OPERATOR' | 'DEPARTMENT';

export interface AuthClaims {
  sub: string;
  role: UserRole;
  name: string;
  candidateId?: string;
  departmentId?: string;
  hubId?: string;
}

const DEFAULT_SECRET = process.env.JWT_SECRET ?? 'parikshahub-local-dev-jwt-secret-change-in-prod';

export function signToken(claims: AuthClaims): string {
  return jwt.sign(claims, DEFAULT_SECRET, { expiresIn: '24h' });
}

export function verifyToken(token: string): AuthClaims {
  return jwt.verify(token, DEFAULT_SECRET) as AuthClaims;
}

export interface AuthedRequest extends Request {
  user?: AuthClaims;
  correlationId?: string;
}

export function requireAuth(allowedRoles?: UserRole[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    try {
      const claims = verifyToken(authHeader.slice(7));
      if (allowedRoles && allowedRoles.length > 0 && !allowedRoles.includes(claims.role)) {
        res.status(403).json({ error: 'Insufficient role permissions' });
        return;
      }
      req.user = claims;
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
    }
  };
}
