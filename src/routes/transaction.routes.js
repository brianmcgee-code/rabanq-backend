const express = require('express');
const router = express.Router();

const {
  sendMoney,
  getTransactionHistory,
  getTransactionDetails,
  cancelTransaction,
  getDashboardStats
} = require('../controllers/transaction.controller');
const { protect } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { sendMoneyValidator } = require('../validators/transaction.validator');

// All routes require authentication
router.use(protect);

router.post('/send', sendMoneyValidator, validate, sendMoney);
router.get('/history', getTransactionHistory);
router.get('/:transactionId', getTransactionDetails);
router.post('/:transactionId/cancel', cancelTransaction);

module.exports = router;
