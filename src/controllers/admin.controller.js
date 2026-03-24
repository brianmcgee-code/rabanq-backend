const User = require('../models/User.model');
const KYC = require('../models/KYC.model');
const Transaction = require('../models/Transaction.model');
const ActivityLog = require('../models/ActivityLog.model');
const Notification = require('../models/Notification.model');
const Session = require('../models/Session.model');
const mongoose = require('mongoose');
const { logActivity } = require('../utils/logActivity');
const { sendEmail, emailTemplates } = require('../config/email');
const AppError = require('../utils/AppError');
const catchAsync = require('../utils/catchAsync');
const { successResponse, paginatedResponse } = require('../utils/apiResponse');
const { getPaginationParams } = require('../utils/pagination');
const { getPresignedUrl } = require('../config/s3');
const { generateRandomToken } = require('../utils/generateToken');

// ─── USER MANAGEMENT ────────────────────────────────────────────────

// GET /api/admin/users
exports.getAllUsers = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { status, userType, kycStatus, search } = req.query;

  const filter = { role: { $ne: 'admin' } };
  if (status === 'active') filter.isActive = true;
  if (status === 'suspended') filter.isSuspended = true;
  if (status === 'inactive') filter.isActive = false;
  if (userType) filter.role = userType;
  if (kycStatus) filter.kycStatus = kycStatus;
  if (search) {
    const regex = new RegExp(search, 'i');
    filter.$or = [{ firstName: regex }, { lastName: regex }, { email: regex }, { phone: regex }];
  }

  const [users, total] = await Promise.all([
    User.find(filter)
      .select('-password -passwordResetToken -emailVerifyToken -twoFactorSecret')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    User.countDocuments(filter)
  ]);

  paginatedResponse(res, 'Users retrieved successfully.', users, page, limit, total);
});

// GET /api/admin/users/:userId
exports.getUserDetails = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.params.userId)
    .select('-password -passwordResetToken -emailVerifyToken -twoFactorSecret')
    .populate('kycRef');

  if (!user) return next(new AppError('User not found.', 404));

  const [recentTransactions, activityCount] = await Promise.all([
    Transaction.find({ $or: [{ sender: user._id }, { receiver: user._id }] })
      .sort({ createdAt: -1 })
      .limit(10),
    ActivityLog.countDocuments({ user: user._id })
  ]);

  successResponse(res, 200, 'User details retrieved.', { user, recentTransactions, activityCount });
});

// PUT /api/admin/users/:userId/status
exports.updateUserStatus = catchAsync(async (req, res, next) => {
  const { isActive, isEmailVerified, isPhoneVerified } = req.body;
  const updates = {};

  if (isActive !== undefined) updates.isActive = isActive;
  if (isEmailVerified !== undefined) updates.isEmailVerified = isEmailVerified;
  if (isPhoneVerified !== undefined) updates.isPhoneVerified = isPhoneVerified;

  const user = await User.findByIdAndUpdate(req.params.userId, updates, { new: true });
  if (!user) return next(new AppError('User not found.', 404));

  await logActivity({
    userId: req.user._id,
    action: 'ADMIN_USER_STATUS_UPDATED',
    category: 'admin',
    description: `Admin updated status for user ${user.email}`,
    metadata: { targetUserId: user._id, updates }
  });

  successResponse(res, 200, 'User status updated.', { user: { id: user._id, isActive: user.isActive, isEmailVerified: user.isEmailVerified } });
});

// POST /api/admin/users/:userId/block
exports.blockUser = catchAsync(async (req, res, next) => {
  const { reason, action } = req.body; // action: 'block' | 'unblock'
  const user = await User.findById(req.params.userId);
  if (!user) return next(new AppError('User not found.', 404));
  if (user.role === 'admin') return next(new AppError('Cannot block an admin account.', 403));

  const isBlocking = action !== 'unblock';
  user.isSuspended = isBlocking;
  user.suspendedReason = isBlocking ? (reason || 'Suspended by admin') : null;

  if (isBlocking) {
    // Invalidate all active sessions
    await Session.updateMany({ user: user._id, isActive: true }, { isActive: false });
    await User.findByIdAndUpdate(user._id, { isOnline: false });
  }

  await user.save();

  // Notify user
  await Notification.create({
    user: user._id,
    title: isBlocking ? 'Account Suspended' : 'Account Restored',
    message: isBlocking
      ? `Your account has been suspended. Reason: ${user.suspendedReason}`
      : 'Your account has been restored.',
    type: 'security'
  });

  await logActivity({
    userId: req.user._id,
    action: isBlocking ? 'ADMIN_USER_BLOCKED' : 'ADMIN_USER_UNBLOCKED',
    category: 'admin',
    description: `Admin ${isBlocking ? 'blocked' : 'unblocked'} user ${user.email}`,
    metadata: { targetUserId: user._id, reason }
  });

  successResponse(res, 200, `User ${isBlocking ? 'blocked' : 'unblocked'} successfully.`, {
    user: { id: user._id, isSuspended: user.isSuspended, suspendedReason: user.suspendedReason }
  });
});

// POST /api/admin/users/:userId/reset-password
exports.resetUserPassword = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.params.userId);
  if (!user) return next(new AppError('User not found.', 404));

  const tempPassword = generateRandomToken().slice(0, 12) + 'A1!';
  user.password = tempPassword;
  await user.save();

  await logActivity({
    userId: req.user._id,
    action: 'ADMIN_PASSWORD_RESET',
    category: 'admin',
    description: `Admin reset password for user ${user.email}`
  });

  successResponse(res, 200, 'User password reset successfully.', { tempPassword });
});

// ─── KYC MANAGEMENT ─────────────────────────────────────────────────

// GET /api/admin/kyc/pending
exports.getPendingKyc = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { status, riskLevel } = req.query;

  const filter = {};
  if (status) filter.status = status;
  else filter.status = { $in: ['pending', 'under_review'] };
  if (riskLevel) filter.riskLevel = riskLevel;

  const [applications, total] = await Promise.all([
    KYC.find(filter)
      .populate('user', 'firstName lastName email phone avatar createdAt')
      .sort({ submittedAt: 1 }) // FIFO
      .skip(skip)
      .limit(limit),
    KYC.countDocuments(filter)
  ]);

  paginatedResponse(res, 'KYC applications retrieved.', applications, page, limit, total);
});

// GET /api/admin/kyc/:kycId
exports.getKycDetails = catchAsync(async (req, res, next) => {
  const kyc = await KYC.findById(req.params.kycId)
    .populate('user', 'firstName lastName email phone avatar kycStatus')
    .populate('reviewedBy', 'firstName lastName email');

  if (!kyc) return next(new AppError('KYC application not found.', 404));

  // Generate presigned URLs for documents
  const documentsWithUrls = await Promise.all(
    kyc.documents.map(async (doc) => {
      try {
        const signedUrl = await getPresignedUrl(doc.s3Key, 3600);
        return { ...doc.toObject(), signedUrl };
      } catch {
        return { ...doc.toObject(), signedUrl: null };
      }
    })
  );

  const kycObj = kyc.toObject();
  kycObj.documents = documentsWithUrls;

  successResponse(res, 200, 'KYC details retrieved.', { kyc: kycObj });
});

// POST /api/admin/kyc/:kycId/approve
exports.approveKyc = catchAsync(async (req, res, next) => {
  const { riskLevel, adminNotes } = req.body;

  const kyc = await KYC.findById(req.params.kycId).populate('user');
  if (!kyc) return next(new AppError('KYC application not found.', 404));
  if (kyc.status === 'verified') return next(new AppError('KYC is already verified.', 400));

  kyc.status = 'verified';
  kyc.reviewedBy = req.user._id;
  kyc.reviewedAt = new Date();
  kyc.riskLevel = riskLevel || 'low';
  kyc.adminNotes = adminNotes || null;
  kyc.rejectionReason = null;
  await kyc.save();

  await User.findByIdAndUpdate(kyc.user._id, { kycStatus: 'verified' });

  await Notification.create({
    user: kyc.user._id,
    title: 'KYC Approved',
    message: 'Your identity has been verified. You can now send money.',
    type: 'kyc',
    data: { kycId: kyc._id }
  });

  // Email notification
  sendEmail({
    to: kyc.user.email,
    ...emailTemplates.kycApproved(`${kyc.user.firstName} ${kyc.user.lastName}`)
  }).catch(() => {});

  await logActivity({
    userId: req.user._id,
    action: 'KYC_APPROVED',
    category: 'kyc',
    description: `Admin approved KYC for user ${kyc.user.email}`,
    metadata: { kycId: kyc._id, targetUserId: kyc.user._id }
  });

  successResponse(res, 200, 'KYC approved successfully.', {
    kyc: { id: kyc._id, status: kyc.status, reviewedAt: kyc.reviewedAt }
  });
});

// POST /api/admin/kyc/:kycId/reject
exports.rejectKyc = catchAsync(async (req, res, next) => {
  const { rejectionReason, adminNotes } = req.body;
  if (!rejectionReason) return next(new AppError('Rejection reason is required.', 400));

  const kyc = await KYC.findById(req.params.kycId).populate('user');
  if (!kyc) return next(new AppError('KYC application not found.', 404));

  kyc.status = 'rejected';
  kyc.reviewedBy = req.user._id;
  kyc.reviewedAt = new Date();
  kyc.rejectionReason = rejectionReason;
  kyc.adminNotes = adminNotes || null;
  await kyc.save();

  await User.findByIdAndUpdate(kyc.user._id, { kycStatus: 'rejected' });

  await Notification.create({
    user: kyc.user._id,
    title: 'KYC Rejected',
    message: `Your KYC was rejected. Reason: ${rejectionReason}`,
    type: 'kyc',
    data: { kycId: kyc._id, rejectionReason }
  });

  // Email notification
  sendEmail({
    to: kyc.user.email,
    ...emailTemplates.kycRejected(`${kyc.user.firstName} ${kyc.user.lastName}`, rejectionReason)
  }).catch(() => {});

  await logActivity({
    userId: req.user._id,
    action: 'KYC_REJECTED',
    category: 'kyc',
    description: `Admin rejected KYC for user ${kyc.user.email}`,
    metadata: { kycId: kyc._id, rejectionReason }
  });

  successResponse(res, 200, 'KYC rejected.', {
    kyc: { id: kyc._id, status: kyc.status, rejectionReason: kyc.rejectionReason }
  });
});

// POST /api/admin/kyc/:kycId/request-resubmission
exports.requestResubmission = catchAsync(async (req, res, next) => {
  const { resubmissionNotes } = req.body;
  if (!resubmissionNotes) return next(new AppError('Resubmission notes are required.', 400));

  const kyc = await KYC.findById(req.params.kycId).populate('user');
  if (!kyc) return next(new AppError('KYC application not found.', 404));

  kyc.status = 'resubmission_required';
  kyc.reviewedBy = req.user._id;
  kyc.reviewedAt = new Date();
  kyc.resubmissionNotes = resubmissionNotes;
  await kyc.save();

  await User.findByIdAndUpdate(kyc.user._id, { kycStatus: 'rejected' });

  await Notification.create({
    user: kyc.user._id,
    title: 'KYC Resubmission Required',
    message: `Please resubmit your KYC documents. Notes: ${resubmissionNotes}`,
    type: 'kyc',
    data: { kycId: kyc._id, resubmissionNotes }
  });

  successResponse(res, 200, 'Resubmission requested.', {
    kyc: { id: kyc._id, status: kyc.status, resubmissionNotes: kyc.resubmissionNotes }
  });
});

// ─── TRANSACTION MONITORING ─────────────────────────────────────────

// GET /api/admin/transactions
exports.getAllTransactions = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { status, type, startDate, endDate, userId } = req.query;

  const filter = {};
  if (status) filter.status = status;
  if (type) filter.type = type;
  if (userId && mongoose.Types.ObjectId.isValid(userId)) {
    const userObjId = new mongoose.Types.ObjectId(userId);
    filter.$or = [{ sender: userObjId }, { receiver: userObjId }];
  }
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .populate('sender', 'firstName lastName email')
      .populate('receiver', 'firstName lastName email')
      .populate('processedBy', 'firstName lastName email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Transaction.countDocuments(filter)
  ]);

  paginatedResponse(res, 'Transactions retrieved.', transactions, page, limit, total);
});

// GET /api/admin/transactions/:transactionId
exports.getTransactionDetailsAdmin = catchAsync(async (req, res, next) => {
  const transaction = await Transaction.findById(req.params.transactionId)
    .populate('sender', 'firstName lastName email phone')
    .populate('receiver', 'firstName lastName email phone')
    .populate('processedBy', 'firstName lastName email');

  if (!transaction) return next(new AppError('Transaction not found.', 404));
  successResponse(res, 200, 'Transaction details retrieved.', { transaction });
});

// POST /api/admin/transactions/:transactionId/refund
exports.refundTransaction = catchAsync(async (req, res, next) => {
  const { reason } = req.body;
  const transaction = await Transaction.findById(req.params.transactionId);
  if (!transaction) return next(new AppError('Transaction not found.', 404));
  if (transaction.status !== 'completed') {
    return next(new AppError('Only completed transactions can be refunded.', 400));
  }

  // Reverse amounts
  await User.findByIdAndUpdate(transaction.sender, { $inc: { balance: transaction.amount + transaction.fee } });
  if (transaction.receiver) {
    await User.findByIdAndUpdate(transaction.receiver, { $inc: { balance: -transaction.amount } });
  }

  transaction.status = 'reversed';
  transaction.processedBy = req.user._id;
  transaction.processedAt = new Date();
  transaction.reversedAt = new Date();
  transaction.reversalReason = reason || 'Admin initiated refund';
  await transaction.save();

  await logActivity({
    userId: req.user._id,
    action: 'TRANSACTION_REFUNDED',
    category: 'admin',
    description: `Admin refunded transaction ${transaction.reference}`,
    metadata: { transactionId: transaction._id, amount: transaction.amount, reason }
  });

  successResponse(res, 200, 'Transaction refunded successfully.', {
    transaction: { id: transaction._id, reference: transaction.reference, status: transaction.status }
  });
});

// GET /api/admin/reports/transactions
exports.getTransactionReports = catchAsync(async (req, res, next) => {
  const { startDate, endDate, type } = req.query;

  const matchFilter = {};
  if (startDate || endDate) {
    matchFilter.createdAt = {};
    if (startDate) matchFilter.createdAt.$gte = new Date(startDate);
    if (endDate) matchFilter.createdAt.$lte = new Date(endDate);
  }
  if (type) matchFilter.type = type;

  let groupId;
  const reportType = req.query.reportType || 'daily';
  if (reportType === 'monthly') groupId = { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } };
  else if (reportType === 'weekly') groupId = { year: { $year: '$createdAt' }, week: { $week: '$createdAt' } };
  else groupId = { year: { $year: '$createdAt' }, month: { $month: '$createdAt' }, day: { $dayOfMonth: '$createdAt' } };

  const report = await Transaction.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: groupId,
        totalTransactions: { $sum: 1 },
        totalAmount: { $sum: '$amount' },
        totalFees: { $sum: '$fee' },
        completedCount: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        failedCount: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } }
      }
    },
    { $sort: { '_id.year': -1, '_id.month': -1, '_id.day': -1 } }
  ]);

  successResponse(res, 200, 'Transaction reports retrieved.', { report, reportType });
});

// ─── ACTIVITY LOGS ────────────────────────────────────────────────

// GET /api/admin/logs/activity
exports.getActivityLogs = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { action, userId, category, status, startDate, endDate } = req.query;

  const filter = {};
  if (action) filter.action = new RegExp(action, 'i');
  if (userId) filter.user = userId;
  if (category) filter.category = category;
  if (status) filter.status = status;
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const [logs, total] = await Promise.all([
    ActivityLog.find(filter)
      .populate('user', 'firstName lastName email role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    ActivityLog.countDocuments(filter)
  ]);

  paginatedResponse(res, 'Activity logs retrieved.', logs, page, limit, total);
});

// GET /api/admin/logs/system
exports.getSystemLogs = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { level } = req.query;

  const filter = { category: 'system' };
  if (level === 'error') filter.status = 'failed';
  else if (level === 'warning') filter.status = 'warning';

  const [logs, total] = await Promise.all([
    ActivityLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    ActivityLog.countDocuments(filter)
  ]);

  paginatedResponse(res, 'System logs retrieved.', logs, page, limit, total);
});

// GET /api/admin/logs/audit
exports.getAuditLogs = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { action } = req.query;

  const filter = { category: { $in: ['admin', 'kyc', 'security'] } };
  if (action) filter.action = new RegExp(action, 'i');

  const [logs, total] = await Promise.all([
    ActivityLog.find(filter)
      .populate('user', 'firstName lastName email role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    ActivityLog.countDocuments(filter)
  ]);

  paginatedResponse(res, 'Audit logs retrieved.', logs, page, limit, total);
});

// ─── ADMIN DASHBOARD ─────────────────────────────────────────────

// GET /api/admin/dashboard/overview
exports.getDashboardOverview = catchAsync(async (req, res, next) => {
  const [
    totalUsers, activeUsers, suspendedUsers,
    pendingKyc, verifiedKyc, rejectedKyc,
    totalTransactions, completedTransactions,
    totalVolume, totalFees
  ] = await Promise.all([
    User.countDocuments({ role: 'sender' }),
    User.countDocuments({ role: 'sender', isActive: true, isSuspended: false }),
    User.countDocuments({ isSuspended: true }),
    KYC.countDocuments({ status: { $in: ['pending', 'under_review'] } }),
    KYC.countDocuments({ status: 'verified' }),
    KYC.countDocuments({ status: 'rejected' }),
    Transaction.countDocuments(),
    Transaction.countDocuments({ status: 'completed' }),
    Transaction.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]),
    Transaction.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$fee' } } }
    ])
  ]);

  successResponse(res, 200, 'Dashboard overview retrieved.', {
    users: { total: totalUsers, active: activeUsers, suspended: suspendedUsers },
    kyc: { pending: pendingKyc, verified: verifiedKyc, rejected: rejectedKyc },
    transactions: {
      total: totalTransactions,
      completed: completedTransactions,
      totalVolume: totalVolume[0]?.total || 0,
      totalFees: totalFees[0]?.total || 0
    }
  });
});

// GET /api/admin/dashboard/statistics
exports.getDashboardStatistics = catchAsync(async (req, res, next) => {
  const { period } = req.query; // 'daily' | 'weekly' | 'monthly'
  const now = new Date();
  let startDate;

  if (period === 'weekly') startDate = new Date(now - 7 * 24 * 60 * 60 * 1000);
  else if (period === 'monthly') startDate = new Date(now.getFullYear(), now.getMonth(), 1);
  else startDate = new Date(now - 24 * 60 * 60 * 1000); // daily

  let groupId;
  if (period === 'monthly') groupId = { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } };
  else if (period === 'weekly') groupId = { year: { $year: '$createdAt' }, week: { $week: '$createdAt' } };
  else groupId = { year: { $year: '$createdAt' }, month: { $month: '$createdAt' }, day: { $dayOfMonth: '$createdAt' } };

  const [transactionStats, newUsers] = await Promise.all([
    Transaction.aggregate([
      { $match: { createdAt: { $gte: startDate } } },
      {
        $group: {
          _id: groupId,
          count: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          totalFees: { $sum: '$fee' }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 } }
    ]),
    User.aggregate([
      { $match: { createdAt: { $gte: startDate }, role: 'sender' } },
      { $group: { _id: groupId, count: { $sum: 1 } } },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ])
  ]);

  successResponse(res, 200, 'Dashboard statistics retrieved.', { period, transactionStats, newUsers });
});

// GET /api/admin/dashboard/kyc-analytics
exports.getKycAnalytics = catchAsync(async (req, res, next) => {
  const [statusBreakdown, avgReviewTime, resubmissionRate] = await Promise.all([
    KYC.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]),
    KYC.aggregate([
      { $match: { reviewedAt: { $ne: null }, submittedAt: { $ne: null } } },
      {
        $group: {
          _id: null,
          avgMs: { $avg: { $subtract: ['$reviewedAt', '$submittedAt'] } }
        }
      }
    ]),
    KYC.aggregate([
      { $group: { _id: null, totalResubmissions: { $sum: '$resubmissionCount' }, total: { $sum: 1 } } }
    ])
  ]);

  const avgMs = avgReviewTime[0]?.avgMs || 0;
  const avgHours = parseFloat((avgMs / (1000 * 60 * 60)).toFixed(2));

  successResponse(res, 200, 'KYC analytics retrieved.', {
    statusBreakdown,
    avgReviewTimeHours: avgHours,
    resubmissionStats: resubmissionRate[0] || {}
  });
});
