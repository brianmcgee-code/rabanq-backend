const express = require('express');
const router = express.Router();

const { submitKyc, getKycStatus, getKycDocuments } = require('../controllers/kyc.controller');
const { protect } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { submitKycValidator } = require('../validators/kyc.validator');
const { upload } = require('../config/s3');
const { kycLimiter } = require('../middleware/rateLimiter');

// All routes require authentication
router.use(protect);

// Upload fields matching KYC document types in the schema
const kycUpload = upload.fields([
  { name: 'national_id',      maxCount: 2 },
  { name: 'passport',         maxCount: 1 },
  { name: 'drivers_license',  maxCount: 2 },
  { name: 'selfie',           maxCount: 1 },
  { name: 'proof_of_address', maxCount: 1 }
]);

router.post('/submit',    kycLimiter, kycUpload, submitKycValidator, validate, submitKyc);
router.get('/status',    getKycStatus);
router.get('/documents', getKycDocuments);

module.exports = router;
