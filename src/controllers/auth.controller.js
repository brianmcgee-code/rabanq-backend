const crypto = require('crypto');
const User = require('../models/User.model');
const Session = require('../models/Session.model');
const { generateAccessToken, generateRefreshToken, generateRandomToken, hashToken } = require('../utils/generateToken');
const { logActivity } = require('../utils/logActivity');
const AppError = require('../utils/AppError');
const catchAsync = require('../utils/catchAsync');
const { successResponse } = require('../utils/apiResponse');
const jwt = require('jsonwebtoken');

// POST /api/auth/register
exports.register = catchAsync(async (req, res, next) => {
  const { firstName, lastName, email, phone, password } = req.body;

  // Check for existing user
  const existingUser = await User.findOne({ $or: [{ email }, { phone }] });
  if (existingUser) {
    if (existingUser.email === email) return next(new AppError('Email already registered.', 409));
    return next(new AppError('Phone number already registered.', 409));
  }

  // Create user
  const user = await User.create({ firstName, lastName, email, phone, password });

  // Generate email verify token
  const rawToken = generateRandomToken();
  user.emailVerifyToken = hashToken(rawToken);
  user.emailVerifyExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h
  await user.save({ validateBeforeSave: false });

  await logActivity({
    userId: user._id,
    action: 'REGISTER',
    category: 'auth',
    description: `New user registered: ${email}`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    method: req.method,
    endpoint: req.originalUrl
  });

  successResponse(res, 201, 'Registration successful. Please verify your email.', {
    user: {
      id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isEmailVerified: user.isEmailVerified,
      kycStatus: user.kycStatus
    }
  });
});

// POST /api/auth/login
exports.login = catchAsync(async (req, res, next) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email }).select('+password +twoFactorSecret');
  if (!user) return next(new AppError('Invalid email or password.', 401));

  if (user.isLocked) return next(new AppError('Account temporarily locked due to multiple failed login attempts.', 423));

  const isMatch = await user.comparePassword(password);
  if (!isMatch) {
    await user.incrementLoginAttempts();
    await logActivity({
      userId: user._id,
      action: 'LOGIN_FAILED',
      category: 'auth',
      description: `Failed login attempt for ${email}`,
      status: 'failed',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });
    return next(new AppError('Invalid email or password.', 401));
  }

  if (!user.isActive) return next(new AppError('Account has been deactivated. Contact support.', 401));
  if (user.isSuspended) return next(new AppError(`Account suspended: ${user.suspendedReason}`, 403));

  await user.resetLoginAttempts();

  // Create session
  const accessToken = generateAccessToken(user._id, user.role);
  const refreshToken = generateRefreshToken(user._id);

  const sessionExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30d
  await Session.create({
    user: user._id,
    refreshToken: hashToken(refreshToken),
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    deviceInfo: req.headers['x-device-info'] || null,
    expiresAt: sessionExpiry
  });

  // Update user activity
  await User.findByIdAndUpdate(user._id, {
    lastLogin: new Date(),
    isOnline: true,
    lastActivity: new Date()
  });

  if (req.body.fcmToken) {
    await User.findByIdAndUpdate(user._id, { fcmToken: req.body.fcmToken });
  }

  await logActivity({
    userId: user._id,
    action: 'LOGIN',
    category: 'auth',
    description: `User logged in: ${email}`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    method: req.method,
    endpoint: req.originalUrl
  });

  successResponse(res, 200, 'Login successful.', {
    accessToken,
    refreshToken,
    user: {
      id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      avatar: user.avatar,
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      kycStatus: user.kycStatus,
      balance: user.balance,
      currency: user.currency,
      twoFactorEnabled: user.twoFactorEnabled
    }
  });
});

// POST /api/auth/refresh-token
exports.refreshToken = catchAsync(async (req, res, next) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return next(new AppError('Refresh token is required.', 400));

  let decoded;
  try {
    decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
  } catch (err) {
    return next(new AppError('Invalid or expired refresh token.', 401));
  }

  const hashedToken = hashToken(refreshToken);
  const session = await Session.findOne({
    user: decoded.id,
    refreshToken: hashedToken,
    isActive: true
  });

  if (!session) return next(new AppError('Session not found or expired. Please log in again.', 401));

  const user = await User.findById(decoded.id);
  if (!user || !user.isActive || user.isSuspended) {
    return next(new AppError('User account is not accessible.', 401));
  }

  // Rotate tokens
  const newAccessToken = generateAccessToken(user._id, user.role);
  const newRefreshToken = generateRefreshToken(user._id);

  session.refreshToken = hashToken(newRefreshToken);
  session.lastActivity = new Date();
  await session.save();

  await User.findByIdAndUpdate(user._id, { lastActivity: new Date() });

  successResponse(res, 200, 'Token refreshed.', {
    accessToken: newAccessToken,
    refreshToken: newRefreshToken
  });
});

// POST /api/auth/logout
exports.logout = catchAsync(async (req, res, next) => {
  const { refreshToken } = req.body;

  if (refreshToken) {
    const hashedToken = hashToken(refreshToken);
    await Session.findOneAndUpdate(
      { user: req.user._id, refreshToken: hashedToken },
      { isActive: false }
    );
  } else {
    // Logout all sessions
    await Session.updateMany({ user: req.user._id, isActive: true }, { isActive: false });
  }

  await User.findByIdAndUpdate(req.user._id, {
    isOnline: false,
    lastLogout: new Date()
  });

  await logActivity({
    userId: req.user._id,
    action: 'LOGOUT',
    category: 'auth',
    description: 'User logged out',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent']
  });

  successResponse(res, 200, 'Logged out successfully.');
});
