// Stub the email senders so no real SMTP/HTTP transport is constructed (keeps
// tests fast, DB-free, and free of open handles). jest.mock is hoisted above
// imports by ts-jest, so the stubs are in place before the services load.
jest.mock('../modules/email/emails/sendSubscriptionConfirmation', () => ({
  sendSubscriptionConfirmation: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../modules/email/emails/sendApplicationFeeConfirmation', () => ({
  sendApplicationFeeConfirmation: jest.fn().mockResolvedValue(undefined),
}));

import { TransactionRepository } from '../modules/subscription/repositories/TransactionRepository';
import { ApplicationFeeRepository } from '../modules/applicationFee/repositories/ApplicationFeeRepository';
import { SubscriptionRepository } from '../modules/subscription/repositories/SubscriptionRepository';
import { SubscriptionService } from '../modules/subscription/services/SubscriptionService';
import { ApplicationFeeService } from '../modules/applicationFee/services/ApplicationFeeService';
import {
  TransactionStatus,
  SubscriptionStatus,
  ApplicationFeeStatus,
  PaymentPlanType,
} from '../types';

// ---------------------------------------------------------------------------
// Helpers — build mock mongoose model objects that record calls and return
// canned results. We inject them onto the repository instances so no Mongoose
// connection is required.
// ---------------------------------------------------------------------------
function mockModel(overrides: Record<string, jest.Mock> = {}) {
  const fn = () => jest.fn();
  return {
    find: fn(),
    findOne: fn(),
    findById: fn(),
    findOneAndUpdate: fn(),
    findByIdAndUpdate: fn(),
    aggregate: fn(),
    countDocuments: fn(),
    ...overrides,
  };
}

function asRepo<T>(repo: any, model: any): T {
  repo.model = model;
  return repo as T;
}

describe('TransactionRepository.markSuccess (atomic PENDING -> SUCCESS fence)', () => {
  it('flips PENDING to SUCCESS and returns the updated document', async () => {
    const model = mockModel();
    model.findOneAndUpdate.mockResolvedValue({ _id: 'tx1', status: TransactionStatus.SUCCESS });
    const repo = asRepo<TransactionRepository>(new TransactionRepository(), model);

    const result = await repo.markSuccess('REF-1', new Date('2026-01-01'), { foo: 1 });

    expect(result).not.toBeNull();
    expect(result!.status).toBe(TransactionStatus.SUCCESS);
    const [filter, update, opts] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({
      paystackReference: 'REF-1',
      status: { $in: [TransactionStatus.PENDING, TransactionStatus.FAILED] },
    });
    expect(update.status).toBe(TransactionStatus.SUCCESS);
    expect((opts as any).new).toBe(true);
  });

  it('returns null when the transaction is already SUCCESS (idempotency)', async () => {
    const model = mockModel();
    // Mongoose returns null when the filter does not match (already SUCCESS).
    model.findOneAndUpdate.mockResolvedValue(null);
    const repo = asRepo<TransactionRepository>(new TransactionRepository(), model);

    const result = await repo.markSuccess('REF-1', new Date('2026-01-01'));

    expect(result).toBeNull();
    const [filter] = model.findOneAndUpdate.mock.calls[0];
    // The fence must filter on status === PENDING so an already-SUCCESS row
    // cannot be re-credited.
    expect(filter.status).toEqual({
      $in: [TransactionStatus.PENDING, TransactionStatus.FAILED],
    });
  });
});

describe('ApplicationFeeRepository.markPaid (atomic PENDING -> PAID fence)', () => {
  it('returns the updated fee when PENDING', async () => {
    const model = mockModel();
    model.findOneAndUpdate.mockResolvedValue({ _id: 'af1', status: ApplicationFeeStatus.PAID });
    const repo = asRepo<ApplicationFeeRepository>(new ApplicationFeeRepository(), model);

    const result = await repo.markPaid('APP-1', new Date('2026-01-01'), { x: 1 }, 'card');

    expect(result).not.toBeNull();
    const [filter, update] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({
      paystackReference: 'APP-1',
      status: { $in: [ApplicationFeeStatus.PENDING, ApplicationFeeStatus.FAILED] },
    });
    expect(update.status).toBe(ApplicationFeeStatus.PAID);
  });

  it('returns null when already PAID (idempotency)', async () => {
    const model = mockModel();
    model.findOneAndUpdate.mockResolvedValue(null);
    const repo = asRepo<ApplicationFeeRepository>(new ApplicationFeeRepository(), model);

    const result = await repo.markPaid('APP-1', new Date('2026-01-01'));

    expect(result).toBeNull();
    const [filter] = model.findOneAndUpdate.mock.calls[0];
    expect(filter.status).toEqual({
      $in: [ApplicationFeeStatus.PENDING, ApplicationFeeStatus.FAILED],
    });
  });
});

describe('SubscriptionRepository.creditInstallment (atomic guarded credit)', () => {
  it('applies the credit when the guard allows it (totalAmountPaid + amount <= planTotal)', async () => {
    const model = mockModel();
    model.findOneAndUpdate.mockResolvedValue({
      _id: 'sub1',
      totalAmountPaid: 500000,
      amountRemaining: 0,
      currentSemester: 4,
      status: SubscriptionStatus.ACTIVE,
    });
    const repo = asRepo<SubscriptionRepository>(new SubscriptionRepository(), model);

    const result = await repo.creditInstallment('sub1', 500000, 2, 1000000, undefined, undefined);

    expect(result).not.toBeNull();
    const [filter, , opts] = model.findOneAndUpdate.mock.calls[0];
    expect(filter._id).toBe('sub1');
    // Guard expression must cap totalAmountPaid + amount at planTotal.
    expect(JSON.stringify(filter.$expr)).toContain('totalAmountPaid');
    expect((opts as any).new).toBe(true);
  });

  it('returns null when the guard rejects (already fully paid / concurrent credit)', async () => {
    const model = mockModel();
    model.findOneAndUpdate.mockResolvedValue(null);
    const repo = asRepo<SubscriptionRepository>(new SubscriptionRepository(), model);

    const result = await repo.creditInstallment('sub1', 500000, 2, 1000000, undefined, undefined);

    expect(result).toBeNull();
  });
});

describe('SubscriptionService.verifyPayment (idempotent, validating, transactional)', () => {
  function buildMocks() {
    const transactionRepo = {
      findByReference: jest.fn(),
      markSuccess: jest.fn(),
      markFailed: jest.fn(),
      updateTransactionStatus: jest.fn(),
    };
    const subscriptionRepo = {
      findById: jest.fn(),
      creditInstallment: jest.fn(),
    };
    const planRepo = { findById: jest.fn() };
    const paystackService = { verifyTransaction: jest.fn() };
    const sessionRunner = jest.fn(async (fn: any) => fn(null));

    const service = new SubscriptionService({
      transactionRepo: transactionRepo as any,
      subscriptionRepo: subscriptionRepo as any,
      planRepo: planRepo as any,
      paystackService: paystackService as any,
      sessionRunner: sessionRunner as any,
    });
    return { transactionRepo, subscriptionRepo, planRepo, paystackService, sessionRunner, service };
  }

  it('short-circuits and returns the existing result when the transaction is already SUCCESS', async () => {
    const { transactionRepo, subscriptionRepo, paystackService, service } = buildMocks();
    const tx = { _id: 't1', status: TransactionStatus.SUCCESS, subscriptionId: 's1', amount: 500000, currency: 'NGN' };
    const sub = { _id: 's1', status: SubscriptionStatus.ACTIVE };
    transactionRepo.findByReference.mockResolvedValue(tx);
    subscriptionRepo.findById.mockResolvedValue(sub);

    const result = await service.verifyPayment('REF-1');

    expect(result.transaction).toBe(tx);
    expect(result.subscription).toBe(sub);
    // Must NOT call Paystack or attempt to credit again.
    expect(paystackService.verifyTransaction).not.toHaveBeenCalled();
    expect(subscriptionRepo.creditInstallment).not.toHaveBeenCalled();
  });

  it('rejects a reference owned by another user before calling Paystack', async () => {
    const { transactionRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', userId: 'u-1', status: TransactionStatus.PENDING,
      subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });

    await expect(service.verifyPayment('REF-1', 'u-other')).rejects.toThrow(/current user/i);
    expect(paystackService.verifyTransaction).not.toHaveBeenCalled();
  });

  it('does not permanently fail a non-final provider status', async () => {
    const { transactionRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING,
      subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 50000000, currency: 'NGN', status: 'pending' },
    });

    await expect(service.verifyPayment('REF-1')).rejects.toThrow(/not successful/i);
    expect(transactionRepo.markFailed).not.toHaveBeenCalled();
    expect(transactionRepo.markSuccess).not.toHaveBeenCalled();
  });

  it('throws on amount mismatch (validation)', async () => {
    const { transactionRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 100, currency: 'NGN', status: 'success', paid_at: new Date().toISOString() },
    });

    await expect(service.verifyPayment('REF-1')).rejects.toThrow(/amount mismatch/i);
  });

  it('throws on currency mismatch (validation)', async () => {
    const { transactionRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 50000000, currency: 'USD', status: 'success', paid_at: new Date().toISOString() },
    });

    await expect(service.verifyPayment('REF-1')).rejects.toThrow(/currency mismatch/i);
  });

  it('throws on reference mismatch (validation)', async () => {
    const { transactionRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'DIFFERENT', amount: 50000000, currency: 'NGN', status: 'success', paid_at: new Date().toISOString() },
    });

    await expect(service.verifyPayment('REF-1')).rejects.toThrow(/reference mismatch/i);
  });

  it('rejects an invalid provider payment timestamp', async () => {
    const { transactionRepo, subscriptionRepo, planRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 50000000, currency: 'NGN', status: 'success', paid_at: 'not-a-date' },
    });
    subscriptionRepo.findById.mockResolvedValue({
      _id: 's1', planId: 'p1', totalAmountPaid: 0, amountRemaining: 1000000, currentSemester: 0,
    });
    planRepo.findById.mockResolvedValue({
      _id: 'p1', type: PaymentPlanType.NORMAL, totalAmount: 1000000, installmentAmount: 500000,
      semestersPerInstallment: 2, numberOfInstallments: 2,
    });

    await expect(service.verifyPayment('REF-1')).rejects.toThrow(/timestamp/i);
  });

  it('credits the subscription inside the session runner when the fence succeeds', async () => {
    const { transactionRepo, subscriptionRepo, planRepo, paystackService, sessionRunner, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 50000000, currency: 'NGN', status: 'success', paid_at: new Date().toISOString() },
    });
    subscriptionRepo.findById.mockResolvedValue({
      _id: 's1', planId: 'p1', totalAmountPaid: 0, amountRemaining: 1000000, currentSemester: 0,
    });
    planRepo.findById.mockResolvedValue({
      _id: 'p1', type: PaymentPlanType.NORMAL, totalAmount: 1000000, installmentAmount: 500000,
      semestersPerInstallment: 2, numberOfInstallments: 2,
    });
    transactionRepo.markSuccess.mockResolvedValue({ _id: 't1', status: TransactionStatus.SUCCESS });
    subscriptionRepo.creditInstallment.mockResolvedValue({
      _id: 's1', totalAmountPaid: 500000, amountRemaining: 500000, currentSemester: 2, status: SubscriptionStatus.PENDING, userId: 'u1',
    });

    // Mock User.findByIdAndUpdate (used inside the session).
    const User = require('../modules/user/models/User').User;
    jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({ _id: 'u1', email: 'u@x.com', firstName: 'U' } as any);
    jest.spyOn(User, 'findById').mockReturnValue({
      lean: jest.fn().mockResolvedValue({ email: 'u@x.com', firstName: 'U' }),
    } as any);

    const result = await service.verifyPayment('REF-1');

    expect(result.transaction.status).toBe(TransactionStatus.SUCCESS);
    expect(sessionRunner).toHaveBeenCalled();
    expect(transactionRepo.markSuccess).toHaveBeenCalledWith('REF-1', expect.any(Date), expect.any(Object), null);
    expect(subscriptionRepo.creditInstallment).toHaveBeenCalledWith(
      's1', 500000, 2, 1000000, expect.anything(), expect.anything(), null
    );

    (User.findByIdAndUpdate as jest.Mock).mockRestore?.();
    (User.findById as jest.Mock).mockRestore?.();
  });

  it('does not re-credit when the fence returns null (concurrent worker already processed)', async () => {
    const { transactionRepo, subscriptionRepo, planRepo, paystackService, service } = buildMocks();
    transactionRepo.findByReference.mockResolvedValue({
      _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'REF-1', amount: 50000000, currency: 'NGN', status: 'success', paid_at: new Date().toISOString() },
    });
    subscriptionRepo.findById.mockResolvedValue({
      _id: 's1', planId: 'p1', totalAmountPaid: 0, amountRemaining: 1000000, currentSemester: 0,
    });
    planRepo.findById.mockResolvedValue({
      _id: 'p1', type: PaymentPlanType.NORMAL, totalAmount: 1000000, installmentAmount: 500000,
      semestersPerInstallment: 2, numberOfInstallments: 2,
    });
    // Fence says: someone else already marked it SUCCESS.
    transactionRepo.markSuccess.mockResolvedValue(null);
    // Re-fetch path returns the already-processed records.
    transactionRepo.findByReference
      .mockResolvedValueOnce({ _id: 't1', status: TransactionStatus.PENDING, subscriptionId: 's1', amount: 500000, currency: 'NGN' })
      .mockResolvedValueOnce({ _id: 't1', status: TransactionStatus.SUCCESS, subscriptionId: 's1' });
    subscriptionRepo.findById.mockResolvedValue({ _id: 's1', status: SubscriptionStatus.ACTIVE });

    const result = await service.verifyPayment('REF-1');

    expect(result.transaction.status).toBe(TransactionStatus.SUCCESS);
    expect(subscriptionRepo.creditInstallment).not.toHaveBeenCalled();
  });
});

describe('ApplicationFeeService.verifyPayment (idempotent, validating, transactional)', () => {
  function buildMocks() {
    const applicationFeeRepo = {
      findByReference: jest.fn(),
      markPaid: jest.fn(),
      markFailed: jest.fn(),
      updatePaymentStatus: jest.fn(),
    };
    const transactionRepo = {
      findByReference: jest.fn(),
      markSuccess: jest.fn(),
      markFailed: jest.fn(),
    };
    const paystackService = { verifyTransaction: jest.fn() };
    const sessionRunner = jest.fn(async (fn: any) => fn(null));

    const service = new ApplicationFeeService({
      applicationFeeRepo: applicationFeeRepo as any,
      transactionRepo: transactionRepo as any,
      paystackService: paystackService as any,
      sessionRunner: sessionRunner as any,
    });
    return { applicationFeeRepo, transactionRepo, paystackService, sessionRunner, service };
  }

  it('short-circuits and returns the existing fee when already PAID', async () => {
    const { applicationFeeRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({ _id: 'af1', status: ApplicationFeeStatus.PAID, amount: 20000, currency: 'NGN' });

    const result = await service.verifyPayment('APP-1');

    expect(result.status).toBe(ApplicationFeeStatus.PAID);
    expect(paystackService.verifyTransaction).not.toHaveBeenCalled();
    expect(applicationFeeRepo.markPaid).not.toHaveBeenCalled();
  });

  it('rejects a reference owned by another user before calling Paystack', async () => {
    const { applicationFeeRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({
      _id: 'af1', userId: 'u-1', status: ApplicationFeeStatus.PENDING,
      amount: 20000, currency: 'NGN',
    });

    await expect(service.verifyPayment('APP-1', 'u-other')).rejects.toThrow(/current user/i);
    expect(paystackService.verifyTransaction).not.toHaveBeenCalled();
  });

  it('does not permanently fail a non-final provider status', async () => {
    const { applicationFeeRepo, transactionRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({
      _id: 'af1', status: ApplicationFeeStatus.PENDING, amount: 20000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'APP-1', amount: 2000000, currency: 'NGN', status: 'pending' },
    });

    await expect(service.verifyPayment('APP-1')).rejects.toThrow(/not successful/i);
    expect(applicationFeeRepo.markFailed).not.toHaveBeenCalled();
    expect(transactionRepo.markFailed).not.toHaveBeenCalled();
    expect(applicationFeeRepo.markPaid).not.toHaveBeenCalled();
  });

  it('throws on amount mismatch (validation)', async () => {
    const { applicationFeeRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({
      _id: 'af1', status: ApplicationFeeStatus.PENDING, amount: 20000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'APP-1', amount: 100, currency: 'NGN', status: 'success', paid_at: new Date().toISOString() },
    });

    await expect(service.verifyPayment('APP-1')).rejects.toThrow(/amount mismatch/i);
  });

  it('rejects an invalid provider payment timestamp', async () => {
    const { applicationFeeRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({
      _id: 'af1', status: ApplicationFeeStatus.PENDING, amount: 20000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'APP-1', amount: 2000000, currency: 'NGN', status: 'success', paid_at: 'not-a-date' },
    });

    await expect(service.verifyPayment('APP-1')).rejects.toThrow(/timestamp/i);
  });

  it('marks PAID via the atomic fence and runs inside the session runner', async () => {
    const { applicationFeeRepo, transactionRepo, paystackService, sessionRunner, service } = buildMocks();
    applicationFeeRepo.findByReference.mockResolvedValue({
      _id: 'af1', userId: 'u1', status: ApplicationFeeStatus.PENDING, amount: 20000, currency: 'NGN',
    });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'APP-1', amount: 2000000, currency: 'NGN', status: 'success', paid_at: new Date().toISOString(), channel: 'card' },
    });
    applicationFeeRepo.markPaid.mockResolvedValue({ _id: 'af1', status: ApplicationFeeStatus.PAID });
    transactionRepo.markSuccess.mockResolvedValue({ _id: 't1', status: TransactionStatus.SUCCESS });

    const User = require('../modules/user/models/User').User;
    const userStub = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({ _id: 'u1', email: 'u@x.com', firstName: 'U' } as any);

    const result = await service.verifyPayment('APP-1');

    expect(result.status).toBe(ApplicationFeeStatus.PAID);
    expect(sessionRunner).toHaveBeenCalled();
    expect(applicationFeeRepo.markPaid).toHaveBeenCalledWith('APP-1', expect.any(Date), expect.any(Object), 'card', null);
    expect(transactionRepo.markSuccess).toHaveBeenCalled();

    userStub.mockRestore();
  });

  it('does not re-credit when the markPaid fence returns null (concurrent worker)', async () => {
    const { applicationFeeRepo, transactionRepo, paystackService, service } = buildMocks();
    applicationFeeRepo.findByReference
      .mockResolvedValueOnce({ _id: 'af1', userId: 'u1', status: ApplicationFeeStatus.PENDING, amount: 20000, currency: 'NGN' });
    paystackService.verifyTransaction.mockResolvedValue({
      status: true,
      data: { reference: 'APP-1', amount: 2000000, currency: 'NGN', status: 'success', paid_at: new Date().toISOString(), channel: 'card' },
    });
    applicationFeeRepo.markPaid.mockResolvedValue(null);
    // Re-fetch returns the already-PAID record.
    applicationFeeRepo.findByReference.mockResolvedValueOnce({ _id: 'af1', status: ApplicationFeeStatus.PAID });

    const result = await service.verifyPayment('APP-1');

    expect(result.status).toBe(ApplicationFeeStatus.PAID);
    expect(transactionRepo.markSuccess).not.toHaveBeenCalled();
  });
});