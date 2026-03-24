const express = require('express');
const router = express.Router();

const authRoutes        = require('./auth.routes');
const userRoutes        = require('./user.routes');
const kycRoutes         = require('./kyc.routes');
const transactionRoutes = require('./transaction.routes');
const dashboardRoutes   = require('./dashboard.routes');
const adminRoutes       = require('./admin.routes');

router.use('/auth',         authRoutes);
router.use('/users',        userRoutes);
router.use('/kyc',          kycRoutes);
router.use('/transactions', transactionRoutes);
router.use('/dashboard',    dashboardRoutes);
router.use('/admin',        adminRoutes);

module.exports = router;
