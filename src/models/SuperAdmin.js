const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const SUPERADMIN_ROLES = {
  SUPER_ADMIN: 'super_admin',
  SUPPORT_ADMIN: 'support_admin',
};

const LoginRecordSchema = new mongoose.Schema(
  {
    ipAddress: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now },
    status: { type: String, enum: ['SUCCESS', 'FAILED'], default: 'SUCCESS' },
    reason: { type: String, default: '' },
  },
  { _id: false }
);

const SuperAdminSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: [true, 'Full name is required'],
      trim: true,
      maxlength: 100,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    phone: {
      type: String,
      trim: true,
      default: '',
    },
    avatar: {
      type: String,
      default: '',
    },
    avatarPublicId: {
      type: String,
      default: '',
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      select: false,
    },
    role: {
      type: String,
      enum: Object.values(SUPERADMIN_ROLES),
      default: SUPERADMIN_ROLES.SUPER_ADMIN,
      required: true,
      index: true,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    accountStatus: {
      type: String,
      enum: ['active', 'suspended', 'deactivated', 'pending_verification'],
      default: 'pending_verification',
      index: true,
    },
    statusChangeReason: {
      type: String,
      default: '',
    },
    otpHash: {
      type: String,
      select: false,
      default: null,
    },
    otpExpiresAt: {
      type: Date,
      default: null,
    },
    otpAttempts: {
      type: Number,
      default: 0,
    },
    lastOtpResentAt: {
      type: Date,
      default: null,
    },
    tokenVersion: {
      type: Number,
      default: 1,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
    loginHistory: [LoginRecordSchema],
    failedLoginAttempts: {
      type: Number,
      default: 0,
    },
    lockoutUntil: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

SuperAdminSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) {
    return next();
  }
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

SuperAdminSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

SuperAdminSchema.methods.compareOtp = async function (candidateOtp) {
  if (!this.otpHash) return false;
  return bcrypt.compare(candidateOtp, this.otpHash);
};

module.exports = mongoose.model('SuperAdmin', SuperAdminSchema);
