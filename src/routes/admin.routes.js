const express = require('express');
const router = express.Router();

const {
  // User Management
  getAllUsers,
  getUserDetails,
  updateUserStatus,
  blockUser,
  resetUserPassword,
  // KYC Management
  getPendingKyc,
  getKycDetails,
  approveKyc,
  rejectKyc,
  requestResubmission,
  // Transaction Monitoring
  getAllTransactions,
  getTransactionDetailsAdmin,
  refundTransaction,
  getTransactionReports,
  // Logs
  getActivityLogs,
  getSystemLogs,
  getAuditLogs,
  // Dashboard
  getDashboardOverview,
  getDashboardStatistics,
  getKycAnalytics
} = require('../controllers/admin.controller');

const { protect, restrictTo } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { reviewKycValidator } = require('../validators/kyc.validator');
const { reverseTransactionValidator } = require('../validators/admin.validator');

// All admin routes require authentication and admin role
router.use(protect, restrictTo('admin'));

// ─── User Management ─────────────────────────────────────────────
router.get('/users', getAllUsers);
router.get('/users/:userId', getUserDetails);
router.put('/users/:userId/status', updateUserStatus);
router.post('/users/:userId/block', blockUser);
router.post('/users/:userId/reset-password', resetUserPassword);

// ─── KYC Approvals ───────────────────────────────────────────────
router.get('/kyc/pending', getPendingKyc);
router.get('/kyc/:kycId', getKycDetails);
router.post('/kyc/:kycId/approve', approveKyc);
router.post('/kyc/:kycId/reject', rejectKyc);
router.post('/kyc/:kycId/request-resubmission', requestResubmission);

// ─── Transaction Monitoring ──────────────────────────────────────
router.get('/transactions', getAllTransactions);
router.get('/transactions/:transactionId', getTransactionDetailsAdmin);
router.post('/transactions/:transactionId/refund', reverseTransactionValidator, validate, refundTransaction);
router.get('/reports/transactions', getTransactionReports);

// ─── Activity & Audit Logs ───────────────────────────────────────
router.get('/logs/activity', getActivityLogs);
router.get('/logs/system', getSystemLogs);
router.get('/logs/audit', getAuditLogs);

// ─── Dashboard ───────────────────────────────────────────────────
router.get('/dashboard/overview', getDashboardOverview);
router.get('/dashboard/statistics', getDashboardStatistics);
router.get('/dashboard/kyc-analytics', getKycAnalytics);

module.exports = router;
