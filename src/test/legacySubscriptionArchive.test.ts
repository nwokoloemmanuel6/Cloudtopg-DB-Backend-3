jest.mock('../modules/email/emails/sendVerificationEmail', () => ({
  sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
}));

import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { AuthService } from '../modules/auth/services/AuthService';
import { JwtService } from '../modules/auth/services/JwtService';
import { SubscriptionService } from '../modules/subscription/services/SubscriptionService';
import { UserRole, UserStatus } from '../types';
import {
  LEGACY_SUBSCRIPTION_ARCHIVE_CODE,
  legacySubscriptionArchiveMiddleware,
} from '../modules/subscription/middleware/legacySubscriptionArchive';

describe('legacy subscription archive boundary', () => {
  const archivedRoutes = [
    { method: 'get' as const, path: '/plans' },
    { method: 'get' as const, path: '/plans/early_bird' },
    { method: 'post' as const, path: '/' },
    { method: 'post' as const, path: '/subscription-123/pay' },
  ];

  it.each(archivedRoutes)(
    'returns 410 before a $method request to $path reaches payment logic',
    async ({ method, path }) => {
      const paymentLogic = jest.fn((_req: Request, res: Response) => {
        res.status(500).json({ reached: true });
      });
      const app = express();
      app[method](
        path,
        legacySubscriptionArchiveMiddleware.blockNewBusiness,
        paymentLogic
      );

      const response = await request(app)[method](path);

      expect(response.status).toBe(410);
      expect(response.body).toEqual({
        success: false,
        message: 'Legacy 12-month payment plans are archived and no longer accept new payments',
        data: {
          code: LEGACY_SUBSCRIPTION_ARCHIVE_CODE,
          archived: true,
        },
      });
      expect(paymentLogic).not.toHaveBeenCalled();
    }
  );

  it('does not mutate the request or depend on an authenticated user', () => {
    const requestObject = {} as Request;
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const responseObject = { status } as unknown as Response;
    const next = jest.fn() as NextFunction;

    legacySubscriptionArchiveMiddleware.blockNewBusiness(
      requestObject,
      responseObject,
      next
    );

    expect(status).toHaveBeenCalledWith(410);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('registration after the legacy-plan archive', () => {
  it('creates the user without creating a default tuition subscription', async () => {
    const createSubscription = jest.spyOn(
      SubscriptionService.prototype,
      'createSubscription'
    );
    jest.spyOn(JwtService, 'generateTokenPair').mockReturnValue({
      accessToken: 'test-access-token',
      refreshToken: 'test-refresh-token',
      expiresIn: 3600,
    });

    const userRepository = {
      findByEmail: jest.fn().mockResolvedValue(null),
      createUser: jest.fn().mockResolvedValue({
        _id: { toString: () => 'user-123' },
        firstName: 'Test',
        lastName: 'Student',
        email: 'student@example.com',
        role: UserRole.STUDENT,
        status: UserStatus.APPLIED,
        isEmailVerified: false,
      }),
      addRefreshToken: jest.fn().mockResolvedValue(undefined),
      updateLastLogin: jest.fn().mockResolvedValue(undefined),
      setEmailVerificationToken: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AuthService();
    (service as unknown as { userRepository: typeof userRepository }).userRepository = userRepository;

    const result = await service.register({
      firstName: 'Test',
      lastName: 'Student',
      email: 'student@example.com',
      password: 'StrongPassword123!',
      confirmPassword: 'StrongPassword123!',
      role: UserRole.STUDENT,
    } as any);

    expect(result.user._id).toBe('user-123');
    expect(userRepository.createUser).toHaveBeenCalledTimes(1);
    expect(createSubscription).not.toHaveBeenCalled();

    createSubscription.mockRestore();
  });
});
