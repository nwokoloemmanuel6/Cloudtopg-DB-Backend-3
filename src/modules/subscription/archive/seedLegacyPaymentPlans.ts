import mongoose from 'mongoose';
import { PaymentPlan } from '../models/PaymentPlan';
import { PaymentPlanType } from '../../../types';
import { config } from '../../../config';

/**
 * Historical 12-month plan definitions. These remain available for local
 * reconciliation fixtures only and must never be reactivated in production.
 */
export const legacyPaymentPlans = [
  {
    name: 'Early Bird Plan',
    type: PaymentPlanType.EARLY_BIRD,
    description: 'Archived 12-month plan: ₦150,000 per semester for 4 semesters.',
    totalAmount: 600000,
    installmentAmount: 150000,
    numberOfInstallments: 4,
    semestersPerInstallment: 1,
    isActive: false,
  },
  {
    name: 'Mid Plan (Post-Early Bird)',
    type: PaymentPlanType.MID,
    description: 'Archived 12-month plan: ₦300,000 per payment, total 2 payments.',
    totalAmount: 600000,
    installmentAmount: 300000,
    numberOfInstallments: 2,
    semestersPerInstallment: 2,
    isActive: false,
  },
  {
    name: 'Normal Plan (Late Bird)',
    type: PaymentPlanType.NORMAL,
    description: 'Archived 12-month plan: ₦600,000 paid once.',
    totalAmount: 600000,
    installmentAmount: 600000,
    numberOfInstallments: 1,
    semestersPerInstallment: 4,
    isActive: false,
  },
] as const;

async function seedLegacyPaymentPlans(): Promise<void> {
  if (config.nodeEnv === 'production') {
    throw new Error('Legacy payment-plan fixtures are disabled in production');
  }

  try {
    await mongoose.connect(config.mongodb.uri);

    for (const plan of legacyPaymentPlans) {
      await PaymentPlan.findOneAndUpdate(
        { type: plan.type },
        { $set: plan },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    console.log(`Seeded ${legacyPaymentPlans.length} inactive legacy payment-plan fixtures`);
  } finally {
    await mongoose.connection.close();
  }
}

export default seedLegacyPaymentPlans;
