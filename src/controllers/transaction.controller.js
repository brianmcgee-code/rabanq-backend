const mongoose = require('mongoose');
const Transaction = require('../models/Transaction.model');
const User = require('../models/User.model');
const Notification = require('../models/Notification.model');
const { logActivity } = require('../utils/logActivity');
const { sendEmail, emailTemplates } = require('../config/email');
const AppError = require('../utils/AppError');
const catchAsync = require('../utils/catchAsync');
const { successResponse, paginatedResponse } = require('../utils/apiResponse');
const { getPaginationParams } = require('../utils/pagination');

const TRANSACTION_FEE_PERCENT = parseFloat(process.env.TRANSACTION_FEE_PERCENT || '1.5');
const MIN_SEND_AMOUNT = parseFloat(process.env.MIN_SEND_AMOUNT || '1');

// POST /api/transactions/send
exports.sendMoney = catchAsync(async (req, res, next) => {
  const { amount, receiverEmail, receiverPhone, receiverId, description, category, currency, note } = req.body;

  if (req.user.kycStatus !== 'verified') {
    return next(new AppError('KYC verification required before sending money.', 403));
  }

  if (amount < MIN_SEND_AMOUNT) {
    return next(new AppError(`Minimum send amount is ${MIN_SEND_AMOUNT}.`, 400));
  }

  // Find receiver
  let receiver;
  if (receiverId) {
    receiver = await User.findById(receiverId);
  } else if (receiverEmail) {
    receiver = await User.findOne({ email: receiverEmail.toLowerCase().trim() });
  } else if (receiverPhone) {
    receiver = await User.findOne({ phone: receiverPhone.trim() });
  }

  if (!receiver) return next(new AppError('Receiver not found.', 404));
  if (receiver._id.toString() === req.user._id.toString()) {
    return next(new AppError('Cannot send money to yourself.', 400));
  }
  if (!receiver.isActive || receiver.isSuspended) {
    return next(new AppError('Receiver account is not active.', 400));
  }

  // Calculate fee & total deduction
  const fee = parseFloat((amount * TRANSACTION_FEE_PERCENT / 100).toFixed(2));
  const totalDeduction = parseFloat((amount + fee).toFixed(2));

  // Re-fetch sender with fresh balance (req.user may be stale from auth middleware)
  const sender = await User.findById(req.user._id).select('balance currency firstName lastName email');
  if (sender.balance < totalDeduction) {
    return next(new AppError(`Insufficient balance. You need ${totalDeduction} (including ${fee} fee).`, 400));
  }

  const senderBalanceBefore   = sender.balance;
  const receiverBalanceBefore = receiver.balance;
  const txCurrency            = currency || sender.currency;

  // Create transaction record with 'pending' status first
  const transaction = await Transaction.create({
    type:        'send',
    status:      'pending',
    sender:      sender._id,
    receiver:    receiver._id,
    receiverEmail: receiver.email,
    receiverPhone: receiver.phone,
    amount,
    fee,
    currency:    txCurrency,
    description: description || '',
    category:    category || 'personal',
    note:        note || null,
    senderBalanceBefore,
    receiverBalanceBefore,
    ipAddress:   req.ip,
    userAgent:   req.headers['user-agent']
  });

  try {
    // Advance to processing
    transaction.status = 'processing';
    await transaction.save();

    // Atomic balance updates
    await User.findByIdAndUpdate(sender._id,   { $inc: { balance: -totalDeduction } });
    await User.findByIdAndUpdate(receiver._id, { $inc: { balance: amount } });

    const senderBalanceAfter   = parseFloat((senderBalanceBefore - totalDeduction).toFixed(2));
    const receiverBalanceAfter = parseFloat((receiverBalanceBefore + amount).toFixed(2));

    // Mark completed
    transaction.status               = 'completed';
    transaction.senderBalanceAfter   = senderBalanceAfter;
    transaction.receiverBalanceAfter = receiverBalanceAfter;
    transaction.processedAt          = new Date();
    await transaction.save();

    const senderName   = `${sender.firstName} ${sender.lastName}`;
    const receiverName = `${receiver.firstName} ${receiver.lastName}`;

    // Notifications — fire-and-forget, never block the response
    Notification.create([
      {
        user:    sender._id,
        title:   'Money Sent',
        message: `You sent ${amount} ${txCurrency} to ${receiverName}.`,
        type:    'transaction',
        data:    { transactionId: transaction._id, amount, type: 'send' }
      },
      {
        user:    receiver._id,
        title:   'Money Received',
        message: `You received ${amount} ${txCurrency} from ${senderName}.`,
        type:    'transaction',
        data:    { transactionId: transaction._id, amount, type: 'receive' }
      }
    ]).catch(() => {});

    // Email alerts — fire-and-forget
    sendEmail({
      to: sender.email,
      ...emailTemplates.transactionAlert(senderName, amount, 'sent', transaction.reference)
    }).catch(() => {});

    sendEmail({
      to: receiver.email,
      ...emailTemplates.transactionAlert(receiverName, amount, 'received', transaction.reference)
    }).catch(() => {});

    await logActivity({
      userId:      sender._id,
      action:      'MONEY_SENT',
      category:    'transaction',
      description: `Sent ${amount} ${txCurrency} to ${receiver.email}`,
      ipAddress:   req.ip,
      userAgent:   req.headers['user-agent'],
      metadata:    { transactionId: transaction._id, amount, fee, receiverId: receiver._id }
    });

    successResponse(res, 201, 'Money sent successfully.', {
      transaction: {
        id:               transaction._id,
        reference:        transaction.reference,
        type:             transaction.type,
        status:           transaction.status,
        amount:           transaction.amount,
        fee:              transaction.fee,
        netAmount:        transaction.netAmount,
        currency:         transaction.currency,
        receiver: {
          id:    receiver._id,
          name:  receiverName,
          email: receiver.email
        },
        description:        transaction.description,
        category:           transaction.category,
        senderBalanceAfter: senderBalanceAfter,
        createdAt:          transaction.createdAt
      }
    });

  } catch (err) {
    // Mark failed and attempt to roll back balance changes
    transaction.status        = 'failed';
    transaction.failureReason = err.message;
    await transaction.save().catch(() => {});
    return next(new AppError('Transaction processing failed. Any deducted amount will be restored. Please try again.', 500));
  }
});

// GET /api/transactions/history
exports.getTransactionHistory = catchAsync(async (req, res, next) => {
  const { page, limit, skip } = getPaginationParams(req.query);
  const { type, status, startDate, endDate } = req.query;

  const filter = {
    $or: [{ sender: req.user._id }, { receiver: req.user._id }]
  };
  if (type)   filter.type   = type;
  if (status) filter.status = status;
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate)   filter.createdAt.$lte = new Date(endDate);
  }

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .populate('sender',   'firstName lastName email avatar')
      .populate('receiver', 'firstName lastName email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Transaction.countDocuments(filter)
  ]);

  paginatedResponse(res, 'Transaction history retrieved.', transactions, page, limit, total);
});

// GET /api/transactions/:transactionId
exports.getTransactionDetails = catchAsync(async (req, res, next) => {
  const transaction = await Transaction.findById(req.params.transactionId)
    .populate('sender',   'firstName lastName email avatar')
    .populate('receiver', 'firstName lastName email avatar');

  if (!transaction) return next(new AppError('Transaction not found.', 404));

  // Only the sender or receiver may view this transaction
  const senderId    = transaction.sender?._id?.toString();
  const receiverId  = transaction.receiver?._id?.toString();
  const requesterId = req.user._id.toString();

  if (senderId !== requesterId && receiverId !== requesterId) {
    return next(new AppError('Access denied.', 403));
  }

  successResponse(res, 200, 'Transaction details retrieved.', { transaction });
});

// POST /api/transactions/:transactionId/cancel
exports.cancelTransaction = catchAsync(async (req, res, next) => {
  const transaction = await Transaction.findById(req.params.transactionId);

  if (!transaction) return next(new AppError('Transaction not found.', 404));

  if (transaction.sender.toString() !== req.user._id.toString()) {
    return next(new AppError('Only the sender can cancel this transaction.', 403));
  }

  // Allow cancelling pending or processing (processing means money may have been moved)
  if (!['pending', 'processing'].includes(transaction.status)) {
    return next(new AppError(`Cannot cancel a transaction with status: ${transaction.status}.`, 400));
  }

  const previousStatus = transaction.status;
  transaction.status = 'cancelled';
  await transaction.save();

  // If processing, balance was already deducted — refund both parties
  if (previousStatus === 'processing') {
    const refundAmount = transaction.amount + transaction.fee;
    await User.findByIdAndUpdate(transaction.sender, { $inc: { balance: refundAmount } });
    if (transaction.receiver) {
      await User.findByIdAndUpdate(transaction.receiver, { $inc: { balance: -transaction.amount } });
    }
  }

  await logActivity({
    userId:      req.user._id,
    action:      'TRANSACTION_CANCELLED',
    category:    'transaction',
    description: `Transaction ${transaction.reference} cancelled`,
    ipAddress:   req.ip,
    userAgent:   req.headers['user-agent'],
    metadata:    { transactionId: transaction._id, previousStatus }
  });

  successResponse(res, 200, 'Transaction cancelled successfully.', {
    transaction: {
      id:        transaction._id,
      reference: transaction.reference,
      status:    transaction.status
    }
  });
});

// GET /api/dashboard/stats
exports.getDashboardStats = catchAsync(async (req, res, next) => {
  const userId = req.user._id;

  const [user, sentStats, receivedStats, recentTransactions] = await Promise.all([
    User.findById(userId).select('balance currency kycStatus'),

    // Completed send transactions initiated by this user
    Transaction.aggregate([
      { $match: { sender: userId, status: 'completed', type: 'send' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]),

    // Completed transactions where this user is the receiver
    Transaction.aggregate([
      { $match: { receiver: userId, status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]),

    // Recent activity (both sent and received, excluding failed)
    Transaction.find({
      $or:    [{ sender: userId }, { receiver: userId }],
      status: { $ne: 'failed' }
    })
      .populate('sender',   'firstName lastName email avatar')
      .populate('receiver', 'firstName lastName email avatar')
      .sort({ createdAt: -1 })
      .limit(5)
  ]);

  successResponse(res, 200, 'Dashboard stats retrieved.', {
    balance:            user.balance,
    currency:           user.currency,
    kycStatus:          user.kycStatus,
    totalSent:          sentStats[0]?.total     || 0,
    totalSentCount:     sentStats[0]?.count     || 0,
    totalReceived:      receivedStats[0]?.total || 0,
    totalReceivedCount: receivedStats[0]?.count || 0,
    recentTransactions
  });
});
