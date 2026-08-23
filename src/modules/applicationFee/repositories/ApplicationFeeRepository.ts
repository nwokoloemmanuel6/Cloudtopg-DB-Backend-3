import { ClientSession } from 'mongoose';
import { BaseRepository } from '../../user/repositories/BaseRepository';
import { ApplicationFee } from '../models/ApplicationFee';
import { IApplicationFee, ApplicationFeeStatus } from '../../../types';

export class ApplicationFeeRepository extends BaseRepository<IApplicationFee> {
  constructor() {
    super(ApplicationFee);
  }

  async findByUserId(userId: string): Promise<IApplicationFee | null> {
    return this.model.findOne({ userId }).sort({ createdAt: -1 });
  }

  async findByReference(reference: string, session?: ClientSession | null): Promise<IApplicationFee | null> {
    return this.model.findOne({ paystackReference: reference }).session(session ?? null);
  }

  async findByStatus(status: ApplicationFeeStatus): Promise<IApplicationFee[]> {
    return this.model.find({ status }).sort({ createdAt: -1 });
  }

  async hasUserPaid(userId: string): Promise<boolean> {
    const payment = await this.model.findOne({
      userId,
      status: ApplicationFeeStatus.PAID
    });
    return !!payment;
  }

  async updatePaymentStatus(
    reference: string,
    status: ApplicationFeeStatus,
    paymentDate?: Date,
    metadata?: any,
    failureReason?: string
  ): Promise<IApplicationFee | null> {
    return this.model.findOneAndUpdate(
      { paystackReference: reference },
      {
        status,
        paymentDate,
        metadata,
        failureReason
      },
      { new: true }
    );
  }

  /**
   * Atomic PENDING -> PAID fence.
   *
   * Flips PENDING or FAILED to PAID so an authoritative later Paystack success
   * can reconcile an earlier non-final observation. Returns null if already PAID
   * (or in another state), so the caller can return the
   * existing result without re-crediting the user or re-sending emails.
   */
  async markPaid(
    reference: string,
    paymentDate: Date,
    metadata?: any,
    paymentMethod?: string,
    session?: ClientSession | null
  ): Promise<IApplicationFee | null> {
    return this.model.findOneAndUpdate(
      {
        paystackReference: reference,
        status: { $in: [ApplicationFeeStatus.PENDING, ApplicationFeeStatus.FAILED] },
      },
      {
        status: ApplicationFeeStatus.PAID,
        paymentDate,
        metadata,
        paymentMethod,
        failureReason: undefined,
      },
      { new: true, session: session ?? null }
    );
  }

  async markFailed(
    reference: string,
    metadata?: any,
    failureReason?: string,
    session?: ClientSession | null
  ): Promise<IApplicationFee | null> {
    return this.model.findOneAndUpdate(
      { paystackReference: reference, status: ApplicationFeeStatus.PENDING },
      {
        status: ApplicationFeeStatus.FAILED,
        metadata,
        failureReason,
      },
      { new: true, session: session ?? null }
    );
  }

  async getTotalRevenue(): Promise<number> {
    const result = await this.model.aggregate([
      {
        $match: { status: ApplicationFeeStatus.PAID }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$amount' }
        }
      }
    ]);

    return result.length > 0 ? result[0].total : 0;
  }

  async countPaidApplications(): Promise<number> {
    return this.model.countDocuments({ status: ApplicationFeeStatus.PAID });
  }

  async findAll(): Promise<IApplicationFee[]> {
    return this.model.find({}).sort({ createdAt: -1 });
  }
}

