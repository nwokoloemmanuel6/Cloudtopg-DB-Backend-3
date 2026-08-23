import { ClientSession } from 'mongoose';
import mongoose from 'mongoose';
import { ApplicationFeeRepository } from '../repositories/ApplicationFeeRepository';
import { PaystackService } from '../../subscription/services/PaystackService';
import { TransactionRepository } from '../../subscription/repositories/TransactionRepository';
import { User } from '../../user/models/User';
import { sendApplicationFeeConfirmation } from '../../email/emails/sendApplicationFeeConfirmation';
import { config } from '../../../config';
import {
  IApplicationFee,
  ApplicationFeeStatus,
  CreateApplicationFeeData,
  ApplicationFeePaymentResponse,
  TransactionStatus,
  UserStatus
} from '../../../types';

type SessionRunner = <T>(fn: (session: ClientSession | null) => Promise<T>) => Promise<T>;

const defaultSessionRunner: SessionRunner = async <T>(fn: (session: ClientSession | null) => Promise<T>): Promise<T> => {
  return mongoose.connection.transaction(fn as any) as Promise<T>;
};

export interface ApplicationFeeServiceDeps {
  applicationFeeRepo?: ApplicationFeeRepository;
  paystackService?: PaystackService;
  transactionRepo?: TransactionRepository;
  sessionRunner?: SessionRunner;
}

export class ApplicationFeeService {
  private applicationFeeRepo: ApplicationFeeRepository;
  private paystackService: PaystackService;
  private transactionRepo: TransactionRepository;
  private readonly sessionRunner: SessionRunner;
  private readonly applicationFeeAmount = config.applicationFee.amount;
  private readonly applicationFeeCurrency = config.applicationFee.currency;

  constructor(deps?: ApplicationFeeServiceDeps) {
    this.applicationFeeRepo = deps?.applicationFeeRepo ?? new ApplicationFeeRepository();
    this.paystackService = deps?.paystackService ?? new PaystackService();
    this.transactionRepo = deps?.transactionRepo ?? new TransactionRepository();
    this.sessionRunner = deps?.sessionRunner ?? defaultSessionRunner;
  }

  /**
   * Initiate application fee payment
   */
  async initiatePayment(data: CreateApplicationFeeData): Promise<ApplicationFeePaymentResponse> {
    // Check if user has already paid
    const existingPayment = await this.applicationFeeRepo.findByUserId(data.userId);
    
    if (existingPayment && existingPayment.status === ApplicationFeeStatus.PAID) {
      throw new Error('Application fee has already been paid');
    }

    // If there's a pending payment, return it
    // if (existingPayment && existingPayment.status === ApplicationFeeStatus.PENDING) {
    //   return {
    //     applicationFee: existingPayment,
    //     paymentUrl: existingPayment.paystackAuthorizationUrl || ''
    //   };
    // }

    // Generate unique reference
    const reference = this.paystackService.generateReference().replace('SUB', 'APP');

    // Initialize Paystack transaction
    const paystackResponse = await this.paystackService.initializeTransaction(
      data.email,
      this.applicationFeeAmount,
      reference,
      {
        userId: data.userId,
        paymentType: 'application_fee',
        ...data.metadata
      }
    );

    if (!paystackResponse.status) {
      throw new Error('Failed to initialize payment');
    }

    // Create application fee record
    const applicationFee = await this.applicationFeeRepo.create({
      userId: data.userId,
      amount: this.applicationFeeAmount,
      currency: this.applicationFeeCurrency,
      status: ApplicationFeeStatus.PENDING,
      paystackReference: reference,
      paystackAccessCode: paystackResponse.data.access_code,
      paystackAuthorizationUrl: paystackResponse.data.authorization_url,
      metadata: {
        paystackData: paystackResponse.data,
        ...data.metadata
      }
    } as any);

    // Create transaction record
    await this.transactionRepo.create({
      userId: data.userId,
      amount: this.applicationFeeAmount,
      currency: this.applicationFeeCurrency,
      status: TransactionStatus.PENDING,
      paystackReference: reference,
      paystackAccessCode: paystackResponse.data.access_code,
      paystackAuthorizationUrl: paystackResponse.data.authorization_url,
      metadata: {
        paystackData: paystackResponse.data,
        paymentType: 'application_fee',
        applicationFeeId: (applicationFee as any)._id.toString(),
        ...data.metadata
      }
    } as any);

    return {
      applicationFee,
      paymentUrl: paystackResponse.data.authorization_url
    };
  }

  /**
   * Verify application fee payment.
   *
   * Idempotent: if the fee is already PAID, returns the existing record
   * without re-crediting the user or re-sending the confirmation email.
   * Validates the Paystack reference, amount and currency, then applies the
   * status changes inside a Mongoose ClientSession transaction using an atomic
   * PENDING -> PAID fence so duplicate webhook deliveries cannot double-process.
   */
  async verifyPayment(reference: string, expectedUserId?: string): Promise<IApplicationFee> {
    // 1. Locate the application fee record.
    const applicationFee = await this.applicationFeeRepo.findByReference(reference);
    if (!applicationFee) {
      throw new Error('Application fee record not found');
    }
    if (expectedUserId && String(applicationFee.userId) !== expectedUserId) {
      throw new Error('Payment reference does not belong to the current user');
    }

    // 2. Idempotency short-circuit — already processed.
    if (applicationFee.status === ApplicationFeeStatus.PAID) {
      return applicationFee;
    }

    // 3. Verify with Paystack (network call — outside the DB transaction).
    const paystackResponse = await this.paystackService.verifyTransaction(reference);
    if (!paystackResponse.status) {
      throw new Error('Payment verification failed');
    }

    const paymentData = paystackResponse.data;

    // 4. Validate provider reference, amount and currency against our record.
    if (paymentData.reference !== reference) {
      throw new Error('Payment reference mismatch');
    }
    const expectedAmountKobo = Math.round(applicationFee.amount * 100);
    if (paymentData.amount !== expectedAmountKobo) {
      throw new Error(
        `Payment amount mismatch: expected ${expectedAmountKobo} kobo, got ${paymentData.amount}`
      );
    }
    if (paymentData.currency !== applicationFee.currency) {
      throw new Error(
        `Payment currency mismatch: expected ${applicationFee.currency}, got ${paymentData.currency}`
      );
    }

    // 5. Do not permanently fail the local records from an early/non-final
    // redirect observation. A later verified success for the same reference
    // must remain recoverable.
    if (paymentData.status !== 'success') {
      throw new Error(`Payment is not successful (status: ${paymentData.status})`);
    }

    if (!paymentData.paid_at || Number.isNaN(Date.parse(paymentData.paid_at))) {
      throw new Error('Payment timestamp missing or invalid');
    }
    const paidAt = new Date(paymentData.paid_at);
    const feeMetadata = {
      paystackData: paymentData,
      paymentMethod: paymentData.channel,
    };

    // 6. Apply the status changes inside a Mongoose transaction with atomic fences.
    const result = await this.sessionRunner(async (session) => {
      // Atomic PENDING -> PAID fence. Returns null if a concurrent worker
      // already processed it.
      const fencedFee = await this.applicationFeeRepo.markPaid(
        reference,
        paidAt,
        feeMetadata,
        paymentData.channel,
        session
      );

      if (!fencedFee) {
        // Already processed concurrently — re-fetch and return without re-crediting.
        const currentFee = await this.applicationFeeRepo.findByReference(reference, session);
        if (!currentFee || currentFee.status !== ApplicationFeeStatus.PAID) {
          throw new Error('Application fee is not in an already-processed paid state');
        }
        return { fee: currentFee, credited: false };
      }

      // Atomic PENDING -> SUCCESS fence for the transaction record.
      const txMetadata = {
        paystackData: paymentData,
        paymentMethod: paymentData.channel,
        paymentType: 'application_fee',
        applicationFeeId: (fencedFee as any)._id.toString(),
      };
      const fencedTx = await this.transactionRepo.markSuccess(
        reference,
        paidAt,
        txMetadata,
        session
      );

      if (!fencedTx) {
        const currentTx = await this.transactionRepo.findByReference(reference, session);
        if (!currentTx || currentTx.status !== TransactionStatus.SUCCESS) {
          throw new Error('Application-fee transaction could not be reconciled');
        }
      }

      // Update user's application fee payment status and change status to ENROLLED.
      const updatedUser = await User.findByIdAndUpdate(
        applicationFee.userId,
        {
          applicationFeePaid: true,
          status: UserStatus.ENROLLED,
        },
        { new: true, session: session ?? undefined }
      );

      return { fee: fencedFee, credited: true, user: updatedUser };
    });

    // 7. Post-commit side effects (email). Failures must not flip the result.
    if (result.credited && result.user) {
      try {
        await sendApplicationFeeConfirmation({
          email: result.user.email,
          firstName: result.user.firstName,
        });
      } catch (emailError) {
        console.error('Failed to send application fee confirmation email:', emailError);
      }
    }

    return result.fee;
  }

  getFeeConfiguration(): { amount: number; currency: string } {
    return {
      amount: this.applicationFeeAmount,
      currency: this.applicationFeeCurrency,
    };
  }

  /**
   * Check if user has paid application fee
   */
  async hasUserPaid(userId: string): Promise<boolean> {
    return this.applicationFeeRepo.hasUserPaid(userId);
  }

  /**
   * Get user's application fee payment
   */
  async getUserApplicationFee(userId: string): Promise<IApplicationFee | null> {
    return this.applicationFeeRepo.findByUserId(userId);
  }

  /**
   * Get application fee by reference
   */
  async getByReference(reference: string): Promise<IApplicationFee | null> {
    return this.applicationFeeRepo.findByReference(reference);
  }

  /**
   * Get application fee statistics (Admin)
   */
  async getStatistics() {
    const totalRevenue = await this.applicationFeeRepo.getTotalRevenue();
    const totalPaid = await this.applicationFeeRepo.countPaidApplications();
    const allPayments = await this.applicationFeeRepo.findAll();
    const pending = allPayments.filter((p: IApplicationFee) => p.status === ApplicationFeeStatus.PENDING).length;
    const failed = allPayments.filter((p: IApplicationFee) => p.status === ApplicationFeeStatus.FAILED).length;

    return {
      totalRevenue,
      totalApplications: allPayments.length,
      paidApplications: totalPaid,
      pendingPayments: pending,
      failedPayments: failed,
      applicationFeeAmount: this.applicationFeeAmount
    };
  }
}

// Export singleton instance
export const applicationFeeService = new ApplicationFeeService();

