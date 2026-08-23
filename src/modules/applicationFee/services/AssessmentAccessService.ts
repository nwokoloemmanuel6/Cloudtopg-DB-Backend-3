import crypto from 'crypto';
import { config } from '../../../config';

export interface AssessmentAccessClaims {
  scope: 'assessment';
  sub: string;
  email_hash: string;
  jti: string;
  iat: number;
  exp: number;
}

const HEADER = { alg: 'HS256', typ: 'ASSESSMENT' } as const;

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export class AssessmentAccessService {
  issueGrant(userId: string, email: string, now = Date.now()): {
    grant: string;
    expiresAt: string;
  } {
    const secret = config.assessment.accessSecret;
    if (secret.length < 32) throw new Error('Assessment access is not configured');

    const issuedAt = Math.floor(now / 1000);
    const expiresAt = issuedAt + config.assessment.grantTtlSeconds;
    const normalizedEmail = email.trim().toLowerCase();
    const claims: AssessmentAccessClaims = {
      scope: 'assessment',
      sub: userId,
      email_hash: crypto
        .createHmac('sha256', secret)
        .update(normalizedEmail)
        .digest('hex'),
      jti: crypto.randomUUID(),
      iat: issuedAt,
      exp: expiresAt,
    };

    const header = encodeJson(HEADER);
    const payload = encodeJson(claims);
    const signature = crypto
      .createHmac('sha256', secret)
      .update(`${header}.${payload}`)
      .digest('base64url');

    return {
      grant: `${header}.${payload}.${signature}`,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
    };
  }
}
