import { ClientSession } from 'mongoose';
import { BaseRepository } from '../../user/repositories/BaseRepository';
import { Subscription } from '../models/Subscription';
import { ISubscription, SubscriptionStatus } from '../../../types';

export class SubscriptionRepository extends BaseRepository<ISubscription> {
  constructor() {
    super(Subscription);
  }

  async findByUserId(userId: string): Promise<ISubscription[]> {
    return this.model.find({ userId }).sort({ createdAt: -1 });
  }

  async findActiveByUserId(userId: string): Promise<ISubscription | null> {
    return this.model.findOne({
      userId,
      status: SubscriptionStatus.ACTIVE,
      endDate: { $gt: new Date() }
    });
  }

  async findByStatus(status: SubscriptionStatus): Promise<ISubscription[]> {
    return this.model.find({ status }).sort({ createdAt: -1 });
  }

  async findDuePayments(): Promise<ISubscription[]> {
    return this.model.find({
      status: SubscriptionStatus.ACTIVE,
      nextPaymentDue: { $lte: new Date() }
    });
  }

  async findById(id: string, session?: ClientSession | null): Promise<ISubscription | null> {
    return this.model.findById(id).session(session ?? null);
  }

  async updatePaymentInfo(
    id: string,
    totalAmountPaid: number,
    amountRemaining: number,
    currentSemester: number,
    nextPaymentDue?: Date,
    nextPaymentAmount?: number
  ): Promise<ISubscription | null> {
    return this.model.findByIdAndUpdate(
      id,
      {
        totalAmountPaid,
        amountRemaining,
        currentSemester,
        nextPaymentDue,
        nextPaymentAmount,
        lastPaymentDate: new Date(),
        status: amountRemaining === 0 ? SubscriptionStatus.ACTIVE : SubscriptionStatus.PENDING
      },
      { new: true }
    );
  }

  /**
   * Atomically credit an installment to a subscription, guarded against
   * duplicate/concurrent credits and over-payment.
   *
   * The update only applies if the subscription's current `totalAmountPaid`
   * plus `amount` does not exceed `planTotal` — preventing double-credit when
   * two webhook deliveries race. Uses an aggregation pipeline update so the
   * new totals are computed server-side (no read-then-write window), with
   * `currentSemester` capped at 4 and `amountRemaining` floored at 0.
   *
   * Returns the updated subscription, or null if the guard rejected the update
   * (already credited / fully paid / not found).
   */
  async creditInstallment(
    subscriptionId: string,
    amount: number,
    semestersPerInstallment: number,
    planTotal: number,
    nextPaymentDue: Date | undefined,
    nextPaymentAmount: number | undefined,
    session?: ClientSession | null
  ): Promise<ISubscription | null> {
    const filter = {
      _id: subscriptionId,
      $expr: { $lte: [{ $add: ['$totalAmountPaid', amount] }, planTotal] },
    };

    // Aggregation pipeline update — all fields computed atomically server-side.
    const update = [
      {
        $set: {
          totalAmountPaid: { $add: ['$totalAmountPaid', amount] },
          amountRemaining: { $max: [0, { $subtract: ['$amountRemaining', amount] }] },
          currentSemester: { $min: [4, { $add: ['$currentSemester', semestersPerInstallment] }] },
          lastPaymentDate: new Date(),
          nextPaymentDue: nextPaymentDue ?? '$$REMOVE',
          nextPaymentAmount: nextPaymentAmount ?? '$$REMOVE',
          status: {
            $cond: [
              { $lte: [{ $max: [0, { $subtract: ['$amountRemaining', amount] }] }, 0] },
              SubscriptionStatus.ACTIVE,
              SubscriptionStatus.PENDING,
            ],
          },
        },
      },
    ];

    return this.model.findOneAndUpdate(filter, update as any, {
      new: true,
      session: session ?? null,
    });
  }

  async cancelSubscription(id: string, reason?: string): Promise<ISubscription | null> {
    return this.model.findByIdAndUpdate(
      id,
      {
        status: SubscriptionStatus.CANCELLED,
        cancelledAt: new Date(),
        cancellationReason: reason
      },
      { new: true }
    );
  }

  async findAll(): Promise<ISubscription[]> {
    return this.model.find({}).sort({ createdAt: -1 });
  }
}

