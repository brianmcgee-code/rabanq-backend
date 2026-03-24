const express = require('express');
const router = express.Router();

const { getProfile, updateProfile, getBalance, changePassword } = require('../controllers/user.controller');
const { protect } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { changePasswordValidator } = require('../validators/auth.validator');

// All routes require authentication
router.use(protect);

router.get('/profile', getProfile);
router.put('/profile', updateProfile);
router.get('/balance', getBalance);
router.post('/change-password', changePasswordValidator, validate, changePassword);

module.exports = router;
