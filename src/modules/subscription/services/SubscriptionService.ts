import { ClientSession } from 'mongoose';
import mongoose from 'mongoose';
import { SubscriptionRepository } from '../repositories/SubscriptionRepository';
import { TransactionRepository } from '../repositories/TransactionRepository';
import { PaymentPlanRepository } from '../repositories/PaymentPlanRepository';
import { PaystackService } from './PaystackService';
import { User } from '../../user/models/User';
import { sendSubscriptionConfirmation } from '../../email/emails/sendSubscriptionConfirmation';
import {
  ISubscription,
  ITransaction,
  IPaymentPlan,
  PaymentPlanType,
  SubscriptionStatus,
  TransactionStatus,
  CreateSubscriptionData,
  InitiatePaymentData,
  PaymentStats,
  UserStatus
} from '../../../types';

type SessionRunner = <T>(fn: (session: ClientSession | null) => Promise<T>) => Promise<T>;

const defaultSessionRunner: SessionRunner = async <T>(fn: (session: ClientSession | null) => Promise<T>): Promise<T> => {
  return mongoose.connection.transaction(fn as any) as Promise<T>;
};

export interface SubscriptionServiceDeps {
  subscriptionRepo?: SubscriptionRepository;
  transactionRepo?: TransactionRepository;
  planRepo?: PaymentPlanRepository;
  paystackService?: PaystackService;
  sessionRunner?: SessionRunner;
}

export class SubscriptionService {
  private subscriptionRepo: SubscriptionRepository;
  private transactionRepo: TransactionRepository;
  private planRepo: PaymentPlanRepository;
  private paystackService: PaystackService;
  private readonly sessionRunner: SessionRunner;

  constructor(deps?: SubscriptionServiceDeps) {
    this.subscriptionRepo = deps?.subscriptionRepo ?? new SubscriptionRepository();
    this.transactionRepo = deps?.transactionRepo ?? new TransactionRepository();
    this.planRepo = deps?.planRepo ?? new PaymentPlanRepository();
    this.paystackService = deps?.paystackService ?? new PaystackService();
    this.sessionRunner = deps?.sessionRunner ?? defaultSessionRunner;
  }

  /**
   * Create a new subscription
   */
  async createSubscription(data: CreateSubscriptionData): Promise<ISubscription> {
    try {
      // Check if user already has an active subscription
      const existingActiveSubscription = await this.subscriptionRepo.findActiveByUserId(data.userId);
      if (existingActiveSubscription) {
        throw new Error('User already has an active subscription');
      }

      // // Check if user has any pending subscriptions
      // const allUserSubscriptions = await this.subscriptionRepo.findByUserId(data.userId);
      // const pendingSubscription = allUserSubscriptions.find(
      //   sub => sub.status === SubscriptionStatus.PENDING && sub.amountRemaining > 0
      // );
      
      // // If a pending subscription exists, return it instead of creating a new one
      // if (pendingSubscription) {
      //   return pendingSubscription;
      // }

      // Get the payment plan
      const plan = await this.planRepo.findByType(data.planType);
      if (!plan) {
        throw new Error('Payment plan not found');
      }

      // Calculate subscription dates (4 semesters = 12 months)
      const startDate = new Date();
      const endDate = new Date();
      endDate.setMonth(endDate.getMonth() + 12);

      // Determine next payment details
      let nextPaymentDue: Date | undefined;
      let nextPaymentAmount: number | undefined;

      if (plan.numberOfInstallments > 1) {
        // For installment plans, set next payment due date
        nextPaymentDue = new Date(startDate);
        nextPaymentDue.setDate(nextPaymentDue.getDate() + 7); // 7 days grace period
        nextPaymentAmount = plan.installmentAmount;
      }

      // Create subscription
      const subscription = await this.subscriptionRepo.create({
        userId: data.userId,
        planId: (plan._id as any).toString(),
        status: SubscriptionStatus.PENDING,
        startDate,
        endDate,
        currentSemester: 0,
        totalAmountPaid: 0,
        amountRemaining: plan.totalAmount,
        nextPaymentDue,
        nextPaymentAmount,
        autoRenew: false,
        metadata: data.metadata
      } as any);

      return subscription;
    } catch (error) {
      throw new Error(`Failed to create subscription: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Initiate payment for a subscription
   */
  async initiatePayment(data: InitiatePaymentData): Promise<{
    subscription: ISubscription;
    transaction: ITransaction;
    paymentUrl: string;
  }> {
    try {
      let subscription: ISubscription;

      // Get or create subscription
      if (data.subscriptionId) {
        const existingSub = await this.subscriptionRepo.findById(data.subscriptionId);
        if (!existingSub) {
          throw new Error('Subscription not found');
        }
        subscription = existingSub;
      } else {
        subscription = await this.createSubscription({
          userId: data.userId,
          planType: data.planType,
          metadata: data.metadata || {}
        });
      }

      // Get payment plan
      const plan = await this.planRepo.findById(subscription.planId);
      if (!plan) {
        throw new Error('Payment plan not found');
      }

      // // Validate payment amount
      // if (data.amount !== plan.installmentAmount) {
      //   throw new Error('Invalid payment amount');
      // }

      // Generate unique reference
      const reference = this.paystackService.generateReference();

      // Initialize Paystack transaction
      const paystackResponse = await this.paystackService.initializeTransaction(
        data.email,
        plan.installmentAmount,
        reference,
        {
          subscriptionId: (subscription._id as any).toString(),
          planType: plan.type,
          userId: data.userId,
          ...data.metadata
        }
      );

      if (!paystackResponse.status) {
        throw new Error('Failed to initialize payment');
      }

      // Create transaction record
      const transaction = await this.transactionRepo.create({
        userId: data.userId,
        subscriptionId: (subscription._id as any).toString(),
        planId: (plan._id as any).toString(),
        amount: plan.installmentAmount,
        currency: 'NGN',
        status: TransactionStatus.PENDING,
        paystackReference: reference,
        paystackAccessCode: paystackResponse.data.access_code,
        paystackAuthorizationUrl: paystackResponse.data.authorization_url,
        metadata: {
          paystackData: paystackResponse.data,
          ...data.metadata
        }
      } as any);

      return {
        subscription,
        transaction,
        paymentUrl: paystackResponse.data.authorization_url
      };
    } catch (error) {
      throw new Error(`Failed to initiate payment: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Verify and process payment.
   *
   * Idempotent: if the transaction is already SUCCESS, returns the existing
   * transaction + subscription without re-crediting. Verifies the Paystack
   * reference, amount and currency, then applies the credit inside a Mongoose
   * ClientSession transaction using atomic conditional updates so concurrent
   * webhook deliveries or duplicate redirects cannot double-credit a user.
   */
  async verifyPayment(reference: string, expectedUserId?: string): Promise<{
    transaction: ITransaction;
    subscription: ISubscription;
  }> {
    // 1. Locate the transaction.
    const transaction = await this.transactionRepo.findByReference(reference);
    if (!transaction) {
      throw new Error('Transaction not found');
    }
    if (expectedUserId && String(transaction.userId) !== expectedUserId) {
      throw new Error('Payment reference does not belong to the current user');
    }

    // 2. Idempotency short-circuit — already processed.
    if (transaction.status === TransactionStatus.SUCCESS) {
      if (!transaction.subscriptionId) {
        throw new Error('Transaction does not have a subscription ID');
      }
      const subscription = await this.subscriptionRepo.findById(transaction.subscriptionId);
      if (!subscription) {
        throw new Error('Subscription not found');
      }
      return { transaction, subscription };
    }

    // 3. Verify with Paystack (network call — done outside the DB transaction).
    const paystackResponse = await this.paystackService.verifyTransaction(reference);
    if (!paystackResponse.status) {
      throw new Error('Payment verification failed');
    }

    const paymentData = paystackResponse.data;

    // 4. Validate provider reference, amount and currency against our record.
    if (paymentData.reference !== reference) {
      throw new Error('Payment reference mismatch');
    }
    const expectedAmountKobo = Math.round(transaction.amount * 100);
    if (paymentData.amount !== expectedAmountKobo) {
      throw new Error(
        `Payment amount mismatch: expected ${expectedAmountKobo} kobo, got ${paymentData.amount}`
      );
    }
    if (paymentData.currency !== transaction.currency) {
      throw new Error(
        `Payment currency mismatch: expected ${transaction.currency}, got ${paymentData.currency}`
      );
    }

    // 5. Do not permanently fail a local record from a non-final redirect
    // observation. A later webhook/reconciliation call may return success for
    // the same reference, and the atomic success fence can then recover it.
    if (paymentData.status !== 'success') {
      throw new Error(`Payment is not successful (status: ${paymentData.status})`);
    }

    if (!transaction.subscriptionId) {
      throw new Error('Transaction does not have a subscription ID');
    }
    const subscriptionId = transaction.subscriptionId;

    const subscription = await this.subscriptionRepo.findById(subscriptionId);
    if (!subscription) {
      throw new Error('Subscription not found');
    }
    const plan = await this.planRepo.findById(subscription.planId);
    if (!plan) {
      throw new Error('Payment plan not found');
    }

    if (!paymentData.paid_at || Number.isNaN(Date.parse(paymentData.paid_at))) {
      throw new Error('Payment timestamp missing or invalid');
    }
    const paidAt = new Date(paymentData.paid_at);
    const txMetadata = {
      paystackData: paymentData,
      semestersPaid: plan.semestersPerInstallment,
      installmentNumber: Math.floor(subscription.totalAmountPaid / plan.installmentAmount) + 1,
    };

    // 6. Apply the credit inside a Mongoose transaction with atomic fences.
    const result = await this.sessionRunner(async (session) => {
      // Atomic PENDING -> SUCCESS fence. Returns null if a concurrent worker
      // already marked it SUCCESS — in which case we skip crediting.
      const fencedTx = await this.transactionRepo.markSuccess(
        reference,
        paidAt,
        txMetadata,
        session
      );

      if (!fencedTx) {
        // Already processed concurrently — re-fetch and return without crediting.
        const currentTx = await this.transactionRepo.findByReference(reference, session);
        const currentSub = currentTx?.subscriptionId
          ? await this.subscriptionRepo.findById(currentTx.subscriptionId, session)
          : null;
        if (!currentTx || currentTx.status !== TransactionStatus.SUCCESS || !currentSub) {
          throw new Error('Payment is not in an already-processed success state');
        }
        return { transaction: currentTx, subscription: currentSub, credited: false };
      }

      // Compute next payment details (outside the atomic pipeline, from the
      // pre-credit subscription snapshot — equivalent to prior behaviour).
      const projectedRemaining = plan.totalAmount - (subscription.totalAmountPaid + transaction.amount);
      let nextPaymentDue: Date | undefined;
      let nextPaymentAmount: number | undefined;

      if (projectedRemaining > 0) {
        nextPaymentDue = new Date();
        if (plan.type === PaymentPlanType.EARLY_BIRD) {
          nextPaymentDue.setMonth(nextPaymentDue.getMonth() + 3);
        } else if (plan.type === PaymentPlanType.MID) {
          nextPaymentDue.setMonth(nextPaymentDue.getMonth() + 6);
        }
        nextPaymentAmount = plan.installmentAmount;
      }

      // Atomic, guard-protected installment credit. Returns null if the
      // subscription is already fully paid or was concurrently credited.
      const updatedSubscription = await this.subscriptionRepo.creditInstallment(
        subscriptionId,
        transaction.amount,
        plan.semestersPerInstallment,
        plan.totalAmount,
        nextPaymentDue,
        nextPaymentAmount,
        session
      );

      if (!updatedSubscription) {
        // Concurrent credit / already fully paid — abort the transaction so the
        // SUCCESS mark is rolled back and the caller can re-fetch the truth.
        throw new Error('Subscription already credited or fully paid');
      }

      // Update user state (subscription reference + ADMITTED on first payment).
      const isFirstPayment = subscription.totalAmountPaid === 0;
      const updateData: any = {};
      if (updatedSubscription.status === SubscriptionStatus.ACTIVE) {
        updateData.subscription = updatedSubscription._id;
      }
      if (isFirstPayment) {
        updateData.status = UserStatus.ADMITTED;
      }

      if (Object.keys(updateData).length > 0) {
        await User.findByIdAndUpdate(updatedSubscription.userId, updateData, {
          new: true,
          session: session ?? undefined,
        });
      }

      return { transaction: fencedTx, subscription: updatedSubscription, credited: true };
    });

    // 7. Post-commit side effects (email). Failures must not flip the result.
    if (result.credited && subscription.totalAmountPaid === 0) {
      try {
        const user = await User.findById(result.subscription.userId).lean();
        if (user) {
          await sendSubscriptionConfirmation({
            email: user.email,
            firstName: user.firstName,
          });
        }
      } catch (emailError) {
        console.error('Failed to send subscription confirmation email:', emailError);
      }
    }

    return { transaction: result.transaction, subscription: result.subscription };
  }

  /**
   * Get user's subscriptions
   */
  async getUserSubscriptions(userId: string): Promise<ISubscription[]> {
    try {
      return await this.subscriptionRepo.findByUserId(userId);
    } catch (error) {
      throw new Error(`Failed to get user subscriptions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get user's active subscription
   */
  async getUserActiveSubscription(userId: string): Promise<ISubscription | null> {
    try {
      return await this.subscriptionRepo.findActiveByUserId(userId);
    } catch (error) {
      throw new Error(`Failed to get user active subscription: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get subscription by ID
   */
  async getSubscriptionById(id: string): Promise<ISubscription | null> {
    try {
      return await this.subscriptionRepo.findById(id);
    } catch (error) {
      throw new Error(`Failed to get subscription by ID: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get user's transactions
   */
  async getUserTransactions(userId: string): Promise<ITransaction[]> {
    try {
      return await this.transactionRepo.findByUserId(userId);
    } catch (error) {
      throw new Error(`Failed to get user transactions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get subscription transactions
   */
  async getSubscriptionTransactions(subscriptionId: string): Promise<ITransaction[]> {
    try {
      return await this.transactionRepo.findBySubscriptionId(subscriptionId);
    } catch (error) {
      throw new Error(`Failed to get subscription transactions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Cancel subscription
   */
  async cancelSubscription(id: string, reason?: string): Promise<ISubscription | null> {
    try {
      const subscription = await this.subscriptionRepo.cancelSubscription(id, reason);
      
      // Remove subscription reference from user
      if (subscription) {
        await User.findByIdAndUpdate(
          subscription.userId,
          { subscription: null }
        );
      }
      
      return subscription;
    } catch (error) {
      throw new Error(`Failed to cancel subscription: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get all payment plans
   */
  async getPaymentPlans(): Promise<IPaymentPlan[]> {
    try {
      return await this.planRepo.findActivePlans();
    } catch (error) {
      throw new Error(`Failed to get payment plans: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get payment plan by type
   */
  async getPaymentPlanByType(type: PaymentPlanType): Promise<IPaymentPlan | null> {
    try {
      return await this.planRepo.findByType(type);
    } catch (error) {
      throw new Error(`Failed to get payment plan by type: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Check if user has active access
   */
  async checkUserAccess(userId: string): Promise<{
    hasAccess: boolean;
    subscription?: ISubscription;
    message: string;
  }> {
    try {
      const subscription = await this.subscriptionRepo.findActiveByUserId(userId);

      if (!subscription) {
        return {
          hasAccess: false,
          message: 'No active subscription found'
        };
      }

      if (subscription.status !== SubscriptionStatus.ACTIVE) {
        return {
          hasAccess: false,
          subscription,
          message: 'Subscription is not active'
        };
      }

      if (subscription.endDate < new Date()) {
        return {
          hasAccess: false,
          subscription,
          message: 'Subscription has expired'
        };
      }

      return {
        hasAccess: true,
        subscription,
        message: 'Access granted'
      };
    } catch (error) {
      throw new Error(`Failed to check user access: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get payment statistics (Admin)
   */
  async getPaymentStats(): Promise<PaymentStats> {
    try {
      const totalRevenue = await this.transactionRepo.getTotalRevenue();
      const subscriptionRevenue = await this.transactionRepo.getTotalSubscriptionRevenue();
      const applicationFeeRevenue = await this.transactionRepo.getTotalApplicationFee();
      const totalUsers = await this.transactionRepo.getTotalUsers();
      const applicationFeePaidUsers = await User.countDocuments({ applicationFeePaid: true });
      
      const allSubscriptions = await this.subscriptionRepo.findAll();
      const activeSubscriptions = await this.subscriptionRepo.findByStatus(SubscriptionStatus.ACTIVE);
      
      const earlyBirdPlan = await this.planRepo.findByType(PaymentPlanType.EARLY_BIRD);
      const midPlan = await this.planRepo.findByType(PaymentPlanType.MID);
      const normalPlan = await this.planRepo.findByType(PaymentPlanType.NORMAL);

      const earlyBirdSubs = earlyBirdPlan 
        ? allSubscriptions.filter((s: ISubscription) => s.planId === (earlyBirdPlan._id as any).toString()).length 
        : 0;
      const midSubs = midPlan 
        ? allSubscriptions.filter((s: ISubscription) => s.planId === (midPlan._id as any).toString()).length 
        : 0;
      const normalSubs = normalPlan 
        ? allSubscriptions.filter((s: ISubscription) => s.planId === (normalPlan._id as any).toString()).length 
        : 0;

      const pendingPayments = allSubscriptions.filter(
        (s: ISubscription) => s.status === SubscriptionStatus.ACTIVE && s.amountRemaining > 0
      ).length;

      return {
        totalRevenue,
        subscriptionRevenue,
        applicationFeeRevenue,
        totalSubscriptions: allSubscriptions.length,
        activeSubscriptions: activeSubscriptions.length,
        pendingPayments,
        earlyBirdSubscriptions: earlyBirdSubs,
        midSubscriptions: midSubs,
        normalSubscriptions: normalSubs,
        totalUsers,
        applicationFeePaidUsers
      };
    } catch (error) {
      throw new Error(`Failed to get payment stats: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}

// Export singleton instance
export const subscriptionService = new SubscriptionService();

