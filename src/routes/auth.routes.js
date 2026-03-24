const express = require('express');
const router = express.Router();

const { register, login, refreshToken, logout } = require('../controllers/auth.controller');
const { protect } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { registerValidator, loginValidator } = require('../validators/auth.validator');
const { authLimiter } = require('../middleware/rateLimiter');

// Public routes — auth endpoints get stricter rate limiting
router.post('/register', authLimiter, registerValidator, validate, register);
router.post('/login',    authLimiter, loginValidator,    validate, login);
router.post('/refresh-token', refreshToken);

// Protected routes
router.post('/logout', protect, logout);

module.exports = router;
