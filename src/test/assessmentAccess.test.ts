import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { config } from '../config';
import { AssessmentAccessController } from '../modules/applicationFee/controllers/AssessmentAccessController';
import { AssessmentAccessService } from '../modules/applicationFee/services/AssessmentAccessService';

const TEST_SECRET = 'assessment_access_test_secret_at_least_32_chars';

function decodePart<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as T;
}

describe('assessment access grants', () => {
  beforeEach(() => {
    (config as any).assessment.accessSecret = TEST_SECRET;
    (config as any).assessment.grantTtlSeconds = 600;
    (config as any).assessment.url = 'https://assessment.example.com/assessment/verify';
  });

  it('issues a short-lived signed grant without embedding the email', () => {
    const now = Date.UTC(2026, 6, 23, 10, 0, 0);
    const service = new AssessmentAccessService();
    const issued = service.issueGrant('user-123', ' Student@Example.com ', now);
    const [headerPart, payloadPart, signaturePart] = issued.grant.split('.');

    expect(headerPart).toBeDefined();
    expect(payloadPart).toBeDefined();
    expect(signaturePart).toBeDefined();

    const header = decodePart<Record<string, unknown>>(headerPart!);
    const payload = decodePart<Record<string, unknown>>(payloadPart!);
    const expectedSignature = crypto
      .createHmac('sha256', TEST_SECRET)
      .update(`${headerPart}.${payloadPart}`)
      .digest('base64url');

    expect(header).toEqual({ alg: 'HS256', typ: 'ASSESSMENT' });
    expect(payload).toMatchObject({
      scope: 'assessment',
      sub: 'user-123',
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 600,
    });
    expect(payload).not.toHaveProperty('email');
    expect(payload.email_hash).toBe(
      crypto.createHmac('sha256', TEST_SECRET).update('student@example.com').digest('hex')
    );
    expect(signaturePart).toBe(expectedSignature);
    expect(issued.grant).not.toContain('student@example.com');
    expect(issued.expiresAt).toBe('2026-07-23T10:10:00.000Z');
  });

  it('denies grant issuance when the application fee is unpaid', async () => {
    const applicationFeeService = { hasUserPaid: jest.fn().mockResolvedValue(false) };
    const assessmentAccessService = { issueGrant: jest.fn() };
    const controller = new AssessmentAccessController({
      applicationFeeService: applicationFeeService as any,
      assessmentAccessService: assessmentAccessService as any,
    });
    const app = express();
    app.post('/grant', (req, _res, next) => {
      (req as any).user = {
        _id: { toString: () => 'user-123' },
        email: 'student@example.com',
      };
      next();
    }, controller.issueGrant);

    const response = await request(app).post('/grant');

    expect(response.status).toBe(403);
    expect(response.body.data).toEqual({ hasAccess: false });
    expect(assessmentAccessService.issueGrant).not.toHaveBeenCalled();
  });

  it('returns a portal-bound grant only after payment is verified', async () => {
    const applicationFeeService = { hasUserPaid: jest.fn().mockResolvedValue(true) };
    const assessmentAccessService = {
      issueGrant: jest.fn().mockReturnValue({
        grant: 'header.payload.signature',
        expiresAt: '2026-07-23T10:10:00.000Z',
      }),
    };
    const controller = new AssessmentAccessController({
      applicationFeeService: applicationFeeService as any,
      assessmentAccessService: assessmentAccessService as any,
    });
    const app = express();
    app.post('/grant', (req, _res, next) => {
      (req as any).user = {
        _id: { toString: () => 'user-123' },
        email: 'student@example.com',
      };
      next();
    }, controller.issueGrant);

    const response = await request(app).post('/grant');

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      hasAccess: true,
      grant: 'header.payload.signature',
      expiresAt: '2026-07-23T10:10:00.000Z',
      assessmentUrl: 'https://assessment.example.com/assessment/verify',
    });
    expect(assessmentAccessService.issueGrant).toHaveBeenCalledWith(
      'user-123',
      'student@example.com'
    );
  });
});
