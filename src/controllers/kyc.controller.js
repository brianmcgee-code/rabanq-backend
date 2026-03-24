const KYC = require('../models/KYC.model');
const User = require('../models/User.model');
const Notification = require('../models/Notification.model');
const { logActivity } = require('../utils/logActivity');
const AppError = require('../utils/AppError');
const catchAsync = require('../utils/catchAsync');
const { successResponse } = require('../utils/apiResponse');
const { getPresignedUrl } = require('../config/s3');

// POST /api/kyc/submit
exports.submitKyc = catchAsync(async (req, res, next) => {
  const userId = req.user._id;

  // Check if user already has a KYC that is pending or verified
  const existingKyc = await KYC.findOne({ user: userId });
  if (existingKyc) {
    if (['pending', 'under_review', 'verified'].includes(existingKyc.status)) {
      return next(new AppError(`KYC already ${existingKyc.status}. Cannot resubmit.`, 400));
    }
  }

  const { firstName, lastName, dateOfBirth, nationality, idNumber, address } = req.body;

  // Build documents array from uploaded files
  const documents = [];
  if (req.files && req.files.length > 0) {
    req.files.forEach(file => {
      documents.push({
        type: file.fieldname,
        s3Key: file.key,
        s3Url: file.location,
        originalName: file.originalname,
        mimeType: file.mimetype,
        fileSize: file.size
      });
    });
  }

  if (documents.length === 0) {
    return next(new AppError('At least one document is required for KYC submission.', 400));
  }

  const kycData = {
    user: userId,
    status: 'pending',
    personalInfo: { firstName, lastName, dateOfBirth, nationality, idNumber, address },
    documents,
    submittedAt: new Date(),
    resubmissionCount: existingKyc ? existingKyc.resubmissionCount + 1 : 0
  };

  let kyc;
  if (existingKyc) {
    kyc = await KYC.findByIdAndUpdate(existingKyc._id, kycData, { new: true, runValidators: true });
  } else {
    kyc = await KYC.create(kycData);
  }

  // Update user KYC status and reference
  await User.findByIdAndUpdate(userId, {
    kycStatus: 'pending',
    kycRef: kyc._id
  });

  // Create notification
  await Notification.create({
    user: userId,
    title: 'KYC Submitted',
    message: 'Your KYC documents have been submitted and are under review.',
    type: 'kyc',
    data: { kycId: kyc._id }
  });

  await logActivity({
    userId,
    action: 'KYC_SUBMITTED',
    category: 'kyc',
    description: `KYC documents submitted by user`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    metadata: { kycId: kyc._id, documentCount: documents.length }
  });

  successResponse(res, 201, 'KYC submitted successfully. We will review your documents shortly.', {
    kyc: {
      id: kyc._id,
      status: kyc.status,
      submittedAt: kyc.submittedAt,
      documentCount: kyc.documents.length
    }
  });
});

// GET /api/kyc/status
exports.getKycStatus = catchAsync(async (req, res, next) => {
  const kyc = await KYC.findOne({ user: req.user._id })
    .select('status submittedAt reviewedAt rejectionReason resubmissionNotes riskLevel resubmissionCount');

  if (!kyc) {
    return successResponse(res, 200, 'KYC not submitted.', {
      kycStatus: 'not_submitted',
      kyc: null
    });
  }

  successResponse(res, 200, 'KYC status retrieved successfully.', {
    kycStatus: kyc.status,
    kyc: {
      id: kyc._id,
      status: kyc.status,
      submittedAt: kyc.submittedAt,
      reviewedAt: kyc.reviewedAt,
      rejectionReason: kyc.rejectionReason,
      resubmissionNotes: kyc.resubmissionNotes,
      resubmissionCount: kyc.resubmissionCount
    }
  });
});

// GET /api/kyc/documents
exports.getKycDocuments = catchAsync(async (req, res, next) => {
  const kyc = await KYC.findOne({ user: req.user._id });

  if (!kyc) return next(new AppError('No KYC submission found.', 404));

  // Generate presigned URLs for document access
  const documentsWithUrls = await Promise.all(
    kyc.documents.map(async (doc) => {
      try {
        const signedUrl = await getPresignedUrl(doc.s3Key, 3600);
        return {
          id: doc._id,
          type: doc.type,
          originalName: doc.originalName,
          mimeType: doc.mimeType,
          fileSize: doc.fileSize,
          uploadedAt: doc.uploadedAt,
          signedUrl
        };
      } catch (err) {
        return {
          id: doc._id,
          type: doc.type,
          originalName: doc.originalName,
          mimeType: doc.mimeType,
          fileSize: doc.fileSize,
          uploadedAt: doc.uploadedAt,
          signedUrl: null
        };
      }
    })
  );

  successResponse(res, 200, 'KYC documents retrieved successfully.', {
    kycId: kyc._id,
    status: kyc.status,
    personalInfo: kyc.personalInfo,
    documents: documentsWithUrls
  });
});
