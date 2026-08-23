import { NextFunction, Response } from 'express';
import { ApiResponse, AuthenticatedRequest } from '../../../types';

export const LEGACY_SUBSCRIPTION_ARCHIVE_CODE = 'LEGACY_SUBSCRIPTION_ARCHIVED';

export class LegacySubscriptionArchiveMiddleware {
  /**
   * The 12-month tuition plans are preserved for historical reconciliation,
   * but the Sponsored Accelerator does not accept new tuition payments.
   */
  public blockNewBusiness = (
    _req: AuthenticatedRequest,
    res: Response,
    _next: NextFunction
  ): void => {
    const response: ApiResponse = {
      success: false,
      message: 'Legacy 12-month payment plans are archived and no longer accept new payments',
      data: {
        code: LEGACY_SUBSCRIPTION_ARCHIVE_CODE,
        archived: true,
      },
    };

    res.status(410).json(response);
  };
}

export const legacySubscriptionArchiveMiddleware = new LegacySubscriptionArchiveMiddleware();
