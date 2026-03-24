const User = require('../models/User.model');
const { logActivity } = require('../utils/logActivity');
const AppError = require('../utils/AppError');
const catchAsync = require('../utils/catchAsync');
const { successResponse } = require('../utils/apiResponse');

// GET /api/users/profile
exports.getProfile = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user._id).populate('kycRef', 'status submittedAt reviewedAt');

  successResponse(res, 200, 'Profile retrieved successfully.', {
    user: {
      id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      avatar: user.avatar,
      dateOfBirth: user.dateOfBirth,
      address: user.address,
      role: user.role,
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      kycStatus: user.kycStatus,
      kycRef: user.kycRef,
      balance: user.balance,
      currency: user.currency,
      twoFactorEnabled: user.twoFactorEnabled,
      lastLogin: user.lastLogin,
      createdAt: user.createdAt
    }
  });
});

// PUT /api/users/profile
exports.updateProfile = catchAsync(async (req, res, next) => {
  const allowedFields = ['firstName', 'lastName', 'dateOfBirth', 'address', 'avatar'];
  const updates = {};

  allowedFields.forEach(field => {
    if (req.body[field] !== undefined) updates[field] = req.body[field];
  });

  if (Object.keys(updates).length === 0) {
    return next(new AppError('No valid fields provided for update.', 400));
  }

  const user = await User.findByIdAndUpdate(
    req.user._id,
    { $set: updates },
    { new: true, runValidators: true }
  );

  await logActivity({
    userId: req.user._id,
    action: 'PROFILE_UPDATED',
    category: 'profile',
    description: 'User updated their profile',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    metadata: { updatedFields: Object.keys(updates) }
  });

  successResponse(res, 200, 'Profile updated successfully.', {
    user: {
      id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      avatar: user.avatar,
      dateOfBirth: user.dateOfBirth,
      address: user.address
    }
  });
});

// GET /api/users/balance
exports.getBalance = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user._id).select('balance currency');

  successResponse(res, 200, 'Balance retrieved successfully.', {
    balance: user.balance,
    currency: user.currency
  });
});

// POST /api/users/change-password
exports.changePassword = catchAsync(async (req, res, next) => {
  const { currentPassword, newPassword } = req.body;

  const user = await User.findById(req.user._id).select('+password');
  const isMatch = await user.comparePassword(currentPassword);
  if (!isMatch) return next(new AppError('Current password is incorrect.', 400));

  user.password = newPassword;
  await user.save();

  await logActivity({
    userId: user._id,
    action: 'PASSWORD_CHANGED',
    category: 'security',
    description: 'User changed their password',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent']
  });

  successResponse(res, 200, 'Password changed successfully.');
});
