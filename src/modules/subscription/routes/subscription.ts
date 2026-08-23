import { Router } from 'express';
import { SubscriptionController } from '../controllers/SubscriptionController';
import { WebhookController } from '../controllers/WebhookController';
import { authMiddleware } from '../../auth/middleware/auth';
import { ErrorHandler } from '../../../middleware/errorHandler';
import { validateBody, validateQuery, validateParams } from '../../../middleware/validation';
import {
  verifyPaymentQuerySchema,
  subscriptionIdParamsSchema,
  subscriptionTransactionsParamsSchema,
  cancelSubscriptionSchema
} from '../validators/subscriptionValidators';
import { AdminRole } from '../../../types';
import { adminAuthMiddleware } from '../../admin/middleware/adminAuth';
import { legacySubscriptionArchiveMiddleware } from '../middleware/legacySubscriptionArchive';

const router = Router();
const subscriptionController = new SubscriptionController();
const webhookController = new WebhookController();

// Webhook routes (NO authentication required - these are server-to-server)

/**
 * @route   POST /api/subscriptions/webhook/paystack
 * @desc    Handle Paystack webhook events
 * @access  Public (verified by signature)
 * @note    Webhook signature verification happens inside the controller
 */
router.post(
  '/webhook/paystack',
  webhookController.handlePaystackWebhook
);

// Public routes (require authentication only)

/**
 * @route   GET /api/subscriptions/plans
 * @desc    Get all available payment plans
 * @access  Private (authenticated users)
 */
router.get(
  '/plans',
  authMiddleware.authenticate,
  legacySubscriptionArchiveMiddleware.blockNewBusiness
);

/**
 * @route   GET /api/subscriptions/plans/:type
 * @desc    Get payment plan by type
 * @access  Private (authenticated users)
 */
router.get(
  '/plans/:type',
  authMiddleware.authenticate,
  legacySubscriptionArchiveMiddleware.blockNewBusiness
);

/**
 * @route   POST /api/subscriptions
 * @desc    Create a new subscription and initiate payment
 * @access  Private (authenticated users)
 */
router.post(
  '/',
  authMiddleware.authenticate,
  legacySubscriptionArchiveMiddleware.blockNewBusiness
);

/**
 * @route   GET /api/subscriptions/verify
 * @desc    Verify payment after Paystack redirect
 * @access  Private (authenticated users)
 */
router.get(
  '/verify',
  authMiddleware.authenticate,
  validateQuery(verifyPaymentQuerySchema),
  ErrorHandler.asyncHandler(subscriptionController.verifyPayment)
);

/**
 * @route   GET /api/subscriptions/my-subscriptions
 * @desc    Get current user's subscriptions
 * @access  Private (authenticated users)
 */
router.get(
  '/my-subscriptions',
  authMiddleware.authenticate,
  ErrorHandler.asyncHandler(subscriptionController.getUserSubscriptions)
);

/**
 * @route   GET /api/subscriptions/active
 * @desc    Get current user's active subscription
 * @access  Private (authenticated users)
 */
router.get(
  '/active',
  authMiddleware.authenticate,
  ErrorHandler.asyncHandler(subscriptionController.getActiveSubscription)
);

/**
 * @route   GET /api/subscriptions/check-access
 * @desc    Check if user has active subscription access
 * @access  Private (authenticated users)
 */
router.get(
  '/check-access',
  authMiddleware.authenticate,
  ErrorHandler.asyncHandler(subscriptionController.checkAccess)
);

/**
 * @route   GET /api/subscriptions/:id
 * @desc    Get subscription by ID
 * @access  Private (owner only)
 */
router.get(
  '/:id',
  authMiddleware.authenticate,
  validateParams(subscriptionIdParamsSchema),
  ErrorHandler.asyncHandler(subscriptionController.getSubscriptionById)
);

/**
 * @route   POST /api/subscriptions/:subscriptionId/pay
 * @desc    Make payment for existing subscription
 * @access  Private (owner only)
 */
router.post(
  '/:subscriptionId/pay',
  authMiddleware.authenticate,
  legacySubscriptionArchiveMiddleware.blockNewBusiness
);

/**
 * @route   GET /api/subscriptions/transactions/my-transactions
 * @desc    Get current user's transactions
 * @access  Private (authenticated users)
 */
router.get(
  '/transactions/my-transactions',
  authMiddleware.authenticate,
  ErrorHandler.asyncHandler(subscriptionController.getUserTransactions)
);

/**
 * @route   GET /api/subscriptions/:subscriptionId/transactions
 * @desc    Get transactions for a specific subscription
 * @access  Private (owner only)
 */
router.get(
  '/:subscriptionId/transactions',
  authMiddleware.authenticate,
  validateParams(subscriptionTransactionsParamsSchema),
  ErrorHandler.asyncHandler(subscriptionController.getSubscriptionTransactions)
);

/**
 * @route   PATCH /api/subscriptions/:id/cancel
 * @desc    Cancel subscription
 * @access  Private (owner only)
 */
router.patch(
  '/:id/cancel',
  authMiddleware.authenticate,
  validateParams(subscriptionIdParamsSchema),
  validateBody(cancelSubscriptionSchema),
  ErrorHandler.asyncHandler(subscriptionController.cancelSubscription)
);

/**
 * @route   GET /api/subscriptions/stats/payments
 * @desc    Get payment statistics
 * @access  Private (admin only)
 */
router.get(
  '/stats/payments',
  adminAuthMiddleware.authenticate,
  adminAuthMiddleware.authorize(AdminRole.SUPER_ADMIN),
  ErrorHandler.asyncHandler(subscriptionController.getPaymentStats)
);

export default router;

