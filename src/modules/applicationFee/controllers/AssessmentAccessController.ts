import { Response } from 'express';
import { config } from '../../../config';
import { ApiResponse, AuthenticatedRequest } from '../../../types';
import { ApplicationFeeService } from '../services/ApplicationFeeService';
import { AssessmentAccessService } from '../services/AssessmentAccessService';

export interface AssessmentAccessControllerDeps {
  applicationFeeService?: ApplicationFeeService;
  assessmentAccessService?: AssessmentAccessService;
}

export class AssessmentAccessController {
  private readonly applicationFeeService: ApplicationFeeService;
  private readonly assessmentAccessService: AssessmentAccessService;

  constructor(deps: AssessmentAccessControllerDeps = {}) {
    this.applicationFeeService = deps.applicationFeeService ?? new ApplicationFeeService();
    this.assessmentAccessService = deps.assessmentAccessService ?? new AssessmentAccessService();
  }

  public issueGrant = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required' });
      return;
    }

    const userId = req.user._id.toString();
    const hasPaid = await this.applicationFeeService.hasUserPaid(userId);
    if (!hasPaid) {
      const response: ApiResponse = {
        success: false,
        message: 'A verified application-fee payment is required for assessment access',
        data: { hasAccess: false },
      };
      res.status(403).json(response);
      return;
    }

    const issued = this.assessmentAccessService.issueGrant(userId, req.user.email);
    const response: ApiResponse = {
      success: true,
      message: 'Assessment access granted',
      data: {
        hasAccess: true,
        grant: issued.grant,
        expiresAt: issued.expiresAt,
        assessmentUrl: config.assessment.url,
      },
    };
    res.status(200).json(response);
  };
}
