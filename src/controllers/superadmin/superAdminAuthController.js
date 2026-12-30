const SuperAdmin = require('../../models/SuperAdmin');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');
const {
  signSuperAdminToken,
  getSuperAdminTokenExpiresAt,
  SUPERADMIN_JWT_EXPIRES_IN,
} = require('../../middleware/superAdminAuth');
const { generateOtp, hashOtp } = require('../../utils/otp');
const { sendOtpEmail } = require('../../services/emailService');
const {
  replaceDocumentProfileImage,
  removeDocumentProfileImage,
} = require('../../services/cloudinaryService');

const logAudit = async (adminId, adminName, action, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      entityType: 'SuperAdmin',
      entityId: String(adminId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Log error:', err.message);
  }
};

/**
 * 1. Check Bootstrap Status
 */
const getBootstrapStatus = async (req, res, next) => {
  try {
    const adminCount = await SuperAdmin.countDocuments();
    return res.json({
      success: true,
      bootstrapRequired: true,
      adminCount,
      message: 'Super Admin registration available with Master Authorization Secret.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 2. Initial Bootstrap & Registration (Creates Super Admin with secret key)
 */
const bootstrap = async (req, res, next) => {
  try {
    const { fullName, email, phone, password, confirmPassword, bootstrapSecret } = req.body;

    const serverBootstrapSecret = process.env.SUPERADMIN_BOOTSTRAP_SECRET || 'LevoraLead@SuperAdmin#Bootstrap2026!';
    if (!bootstrapSecret || bootstrapSecret !== serverBootstrapSecret) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or missing Super Admin Bootstrap Authorization Secret. Please enter the valid master secret.',
      });
    }

    if (!fullName || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Full Name, Email, and Password are required.',
      });
    }

    if (confirmPassword && password !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters long.',
      });
    }

    const emailClean = email.toLowerCase().trim();

    const existingAdmin = await SuperAdmin.findOne({ email: emailClean });
    if (existingAdmin) {
      return res.status(400).json({
        success: false,
        message: 'An administrator account with this email address already exists. Please sign in or use forgot password.',
      });
    }

    const otp = generateOtp();
    const otpHash = await hashOtp(otp);
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    const superAdmin = await SuperAdmin.create({
      fullName: fullName.trim(),
      email: emailClean,
      phone: phone ? phone.trim() : '',
      password,
      role: 'super_admin',
      isEmailVerified: false,
      accountStatus: 'pending_verification',
      otpHash,
      otpExpiresAt,
      otpAttempts: 0,
      lastOtpResentAt: new Date(),
    });

    console.log(`\n======================================================`);
    console.log(`[SuperAdmin Auth] REGISTRATION OTP for ${emailClean}: ${otp}`);
    console.log(`======================================================\n`);

    try {
      await sendOtpEmail({
        to: emailClean,
        otp,
        userName: fullName,
      });
    } catch (e) {
      console.log(`[SuperAdmin Bootstrap OTP fallback]: ${otp}`);
    }

    await logAudit(superAdmin._id, fullName, 'SUPERADMIN_BOOTSTRAP', { email: emailClean }, req);

    return res.status(201).json({
      success: true,
      message: 'Bootstrap Super Admin registered! Please verify the 6-digit OTP dispatched to your email.',
      email: emailClean,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 3. Additional Super Admin Registration (Requires Authenticated Super Admin)
 */
const register = async (req, res, next) => {
  try {
    const { fullName, email, phone, password, confirmPassword, role } = req.body;

    if (!fullName || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Full Name, Email, and Password are required.',
      });
    }

    if (confirmPassword && password !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    const emailClean = email.toLowerCase().trim();

    const existingAdmin = await SuperAdmin.findOne({ email: emailClean });
    if (existingAdmin) {
      return res.status(400).json({
        success: false,
        message: 'An administrator account with this email address already exists.',
      });
    }

    const otp = generateOtp();
    const otpHash = await hashOtp(otp);
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);

    const newAdmin = await SuperAdmin.create({
      fullName: fullName.trim(),
      email: emailClean,
      phone: phone ? phone.trim() : '',
      password,
      role: role === 'support_admin' ? 'support_admin' : 'super_admin',
      isEmailVerified: false,
      accountStatus: 'pending_verification',
      otpHash,
      otpExpiresAt,
      otpAttempts: 0,
      lastOtpResentAt: new Date(),
      createdBy: req.superAdmin?._id || null,
    });

    try {
      await sendOtpEmail({
        to: emailClean,
        otp,
        userName: fullName,
      });
    } catch (e) {
      console.log(`[SuperAdmin Register OTP fallback]: ${otp}`);
    }

    await logAudit(req.superAdmin?._id, req.superAdmin?.fullName, 'SUPERADMIN_CREATED', { email: emailClean, role: newAdmin.role }, req);

    return res.status(201).json({
      success: true,
      message: 'Super Admin account created. A verification code has been dispatched to the email.',
      email: emailClean,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 4. Verify Registration OTP
 */
const verifyRegistrationOtp = async (req, res, next) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({
        success: false,
        message: 'Email and OTP code are required.',
      });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+otpHash');

    if (!admin) {
      return res.status(404).json({
        success: false,
        message: 'No administrator registration found for this email.',
      });
    }

    if (admin.isEmailVerified && admin.accountStatus === 'active') {
      return res.status(400).json({
        success: false,
        message: 'Account is already verified and active. Please sign in.',
      });
    }

    if (!admin.otpExpiresAt || new Date(admin.otpExpiresAt).getTime() < Date.now()) {
      return res.status(400).json({
        success: false,
        message: 'Verification code has expired. Please request a new code.',
      });
    }

    if (admin.otpAttempts >= 5) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed verification attempts. Please request a new code.',
      });
    }

    const isMatch = await admin.compareOtp(otp.trim());
    if (!isMatch) {
      admin.otpAttempts += 1;
      await admin.save();
      return res.status(400).json({
        success: false,
        message: `Invalid verification code. ${Math.max(0, 5 - admin.otpAttempts)} attempts remaining.`,
      });
    }

    admin.isEmailVerified = true;
    admin.accountStatus = 'active';
    admin.otpHash = null;
    admin.otpExpiresAt = null;
    admin.otpAttempts = 0;
    admin.lastLoginAt = new Date();
    await admin.save();

    const token = signSuperAdminToken({
      superAdminId: admin._id,
      email: admin.email,
      role: admin.role,
      tokenVersion: admin.tokenVersion,
    });

    return res.status(200).json({
      success: true,
      message: 'Super Admin account verified and activated successfully!',
      token,
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        phone: admin.phone,
        avatar: admin.avatar || '',
        role: admin.role,
        accountStatus: admin.accountStatus,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 5. Resend OTP
 */
const resendOtp = async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, message: 'Email is required.' });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+otpHash');

    if (!admin) {
      return res.status(404).json({ success: false, message: 'Administrator account not found.' });
    }

    if (admin.lastOtpResentAt && Date.now() - new Date(admin.lastOtpResentAt).getTime() < 60 * 1000) {
      const waitSeconds = Math.ceil((60 * 1000 - (Date.now() - new Date(admin.lastOtpResentAt).getTime())) / 1000);
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSeconds} seconds before requesting another code.`,
      });
    }

    const otp = generateOtp();
    const otpHash = await hashOtp(otp);

    admin.otpHash = otpHash;
    admin.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    admin.otpAttempts = 0;
    admin.lastOtpResentAt = new Date();
    await admin.save();

    console.log(`\n======================================================`);
    console.log(`[SuperAdmin Auth] RESEND OTP for ${emailClean}: ${otp}`);
    console.log(`======================================================\n`);

    try {
      await sendOtpEmail({
        to: emailClean,
        otp,
        userName: admin.fullName,
      });
    } catch (e) {
      console.log(`[SuperAdmin Resend OTP fallback]: ${otp}`);
    }

    return res.json({
      success: true,
      message: 'A fresh verification code has been dispatched to your email.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 6. Super Admin Login
 */
const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required.',
      });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+password');

    const ipAddress = req.ip || '';
    const userAgent = req.headers ? req.headers['user-agent'] || '' : '';

    if (!admin) {
      return res.status(401).json({
        success: false,
        message: 'Invalid Super Admin email or password.',
      });
    }

    if (admin.lockoutUntil && new Date(admin.lockoutUntil).getTime() > Date.now()) {
      const remainingMinutes = Math.ceil((new Date(admin.lockoutUntil).getTime() - Date.now()) / (60 * 1000));
      return res.status(403).json({
        success: false,
        message: `Account is temporarily locked due to consecutive failed attempts. Please try again in ${remainingMinutes} minutes.`,
      });
    }

    const isMatch = await admin.comparePassword(password);
    if (!isMatch) {
      admin.failedLoginAttempts += 1;
      admin.loginHistory.unshift({
        ipAddress,
        userAgent,
        timestamp: new Date(),
        status: 'FAILED',
        reason: 'Incorrect password',
      });

      if (admin.failedLoginAttempts >= 5) {
        admin.lockoutUntil = new Date(Date.now() + 15 * 60 * 1000);
      }

      await admin.save();
      await logAudit(admin._id, admin.fullName, 'SUPERADMIN_LOGIN_FAILED', { email: emailClean }, req);

      return res.status(401).json({
        success: false,
        message: 'Invalid Super Admin email or password.',
      });
    }

    // Automatically activate and mark email verified on successful password authentication
    if (!admin.isEmailVerified || admin.accountStatus === 'pending_verification') {
      admin.isEmailVerified = true;
      admin.accountStatus = 'active';
      await admin.save();
    }

    if (admin.accountStatus !== 'active') {
      return res.status(403).json({
        success: false,
        message: `Your Super Admin account is ${admin.accountStatus}. Access denied.`,
        accountStatus: admin.accountStatus,
        reason: admin.statusChangeReason || 'Account suspended',
      });
    }

    admin.failedLoginAttempts = 0;
    admin.lockoutUntil = null;
    admin.lastLoginAt = new Date();
    admin.loginHistory.unshift({
      ipAddress,
      userAgent,
      timestamp: new Date(),
      status: 'SUCCESS',
      reason: 'Normal authentication',
    });

    if (admin.loginHistory.length > 50) {
      admin.loginHistory = admin.loginHistory.slice(0, 50);
    }

    await admin.save();

    const token = signSuperAdminToken({
      superAdminId: admin._id,
      email: admin.email,
      role: admin.role,
      tokenVersion: admin.tokenVersion,
    });

    await logAudit(admin._id, admin.fullName, 'SUPERADMIN_LOGIN', { email: admin.email }, req);

    return res.json({
      success: true,
      message: 'Super Admin login successful',
      token,
      expiresIn: SUPERADMIN_JWT_EXPIRES_IN,
      expiresAt: getSuperAdminTokenExpiresAt(token),
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        phone: admin.phone,
        avatar: admin.avatar || '',
        role: admin.role,
        accountStatus: admin.accountStatus,
        lastLoginAt: admin.lastLoginAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 7. Forgot Password
 */
const forgotPassword = async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email address is required.' });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+otpHash');

    if (!admin) {
      return res.json({
        success: true,
        message: 'If an administrator account with that email exists, a password reset code has been dispatched.',
      });
    }

    const otp = generateOtp();
    const otpHash = await hashOtp(otp);

    admin.otpHash = otpHash;
    admin.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    admin.otpAttempts = 0;
    admin.lastOtpResentAt = new Date();
    await admin.save();

    console.log(`\n======================================================`);
    console.log(`[SuperAdmin Auth] FORGOT PASSWORD RESET OTP for ${emailClean}: ${otp}`);
    console.log(`======================================================\n`);

    try {
      await sendOtpEmail({
        to: emailClean,
        otp,
        userName: admin.fullName,
      });
    } catch (e) {
      console.log(`[SuperAdmin Reset OTP fallback]: ${otp}`);
    }

    return res.json({
      success: true,
      message: 'If an administrator account with that email exists, a password reset code has been dispatched.',
      email: emailClean,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 8. Verify Reset OTP
 */
const verifyResetOtp = async (req, res, next) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ success: false, message: 'Email and OTP code are required.' });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+otpHash');

    if (!admin || !admin.otpExpiresAt || new Date(admin.otpExpiresAt).getTime() < Date.now()) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset code.' });
    }

    const isMatch = await admin.compareOtp(otp.trim());
    if (!isMatch) {
      admin.otpAttempts += 1;
      await admin.save();
      return res.status(400).json({ success: false, message: 'Invalid reset verification code.' });
    }

    return res.json({
      success: true,
      message: 'Code verified successfully. You may now enter your new password.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 9. Reset Password
 */
const resetPassword = async (req, res, next) => {
  try {
    const { email, otp, newPassword, confirmPassword } = req.body;

    if (!email || !otp || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Email, verification code, and new password are required.',
      });
    }

    if (confirmPassword && newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters long.',
      });
    }

    const emailClean = email.toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: emailClean }).select('+otpHash +password');

    if (!admin || !admin.otpExpiresAt || new Date(admin.otpExpiresAt).getTime() < Date.now()) {
      return res.status(400).json({ success: false, message: 'Invalid or expired password reset session.' });
    }

    const isMatch = await admin.compareOtp(otp.trim());
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Invalid reset verification code.' });
    }

    admin.password = newPassword;
    admin.isEmailVerified = true;
    admin.accountStatus = 'active';
    admin.otpHash = null;
    admin.otpExpiresAt = null;
    admin.tokenVersion += 1; // Invalidate all prior sessions
    await admin.save();

    await logAudit(admin._id, admin.fullName, 'SUPERADMIN_PASSWORD_RESET', { email: emailClean }, req);

    return res.json({
      success: true,
      message: 'Password successfully updated. You can now log in with your new credentials.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 10. Get Profile (Me)
 */
const getMe = async (req, res, next) => {
  try {
    const admin = req.superAdmin;
    return res.json({
      success: true,
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        phone: admin.phone,
        avatar: admin.avatar || '',
        role: admin.role,
        accountStatus: admin.accountStatus,
        lastLoginAt: admin.lastLoginAt,
        loginHistory: (admin.loginHistory || []).slice(0, 10),
        createdAt: admin.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 10b. Update Super Admin Profile
 */
const updateProfile = async (req, res, next) => {
  try {
    const admin = req.superAdmin;
    const { fullName, phone } = req.body || {};

    if (fullName !== undefined) {
      const cleaned = String(fullName).trim();
      if (!cleaned || cleaned.length < 2) {
        return res.status(400).json({ success: false, message: 'Full name must be at least 2 characters.' });
      }
      admin.fullName = cleaned;
    }

    if (phone !== undefined) {
      admin.phone = String(phone).trim();
    }

    await admin.save();
    await logAudit(admin._id, admin.fullName, 'SUPERADMIN_PROFILE_UPDATED', { phone: admin.phone }, req);

    return res.json({
      success: true,
      message: 'Super Admin profile updated successfully.',
      admin: {
        id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
        phone: admin.phone,
        avatar: admin.avatar || '',
        role: admin.role,
        accountStatus: admin.accountStatus,
        lastLoginAt: admin.lastLoginAt,
        createdAt: admin.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 10c. Upload / Replace Super Admin Profile Image (Cloudinary)
 */
const uploadProfileImage = async (req, res, next) => {
  try {
    const { imageBase64, avatarBase64, mimeType = '' } = req.body || {};
    const payload = imageBase64 || avatarBase64;
    if (!payload) {
      return res.status(400).json({
        success: false,
        message: 'Profile image payload is required (JPG, JPEG, PNG, or WEBP).',
      });
    }

    const result = await replaceDocumentProfileImage({
      doc: req.superAdmin,
      imageBase64: payload,
      mimeType,
      ownerScope: 'superadmin',
    });

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'SUPERADMIN_AVATAR_UPDATED',
      { avatarPublicId: result.avatarPublicId },
      req
    );

    return res.json({
      success: true,
      message: 'Super Admin profile image updated successfully.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 10d. Remove Super Admin Profile Image
 */
const deleteProfileImage = async (req, res, next) => {
  try {
    const result = await removeDocumentProfileImage(req.superAdmin);
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'SUPERADMIN_AVATAR_REMOVED', {}, req);

    return res.json({
      success: true,
      message: 'Super Admin profile image removed.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 10e. Refresh Super Admin session token (30-day rolling session)
 */
const refreshToken = async (req, res, next) => {
  try {
    const admin = req.superAdmin;
    const token = signSuperAdminToken({
      superAdminId: admin._id,
      email: admin.email,
      role: admin.role,
      tokenVersion: admin.tokenVersion,
    });

    return res.json({
      success: true,
      message: 'Super Admin session refreshed successfully.',
      token,
      expiresIn: SUPERADMIN_JWT_EXPIRES_IN,
      expiresAt: getSuperAdminTokenExpiresAt(token),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 11. Logout
 */
const logout = async (req, res, next) => {
  try {
    if (req.superAdmin) {
      req.superAdmin.tokenVersion += 1;
      await req.superAdmin.save();
      await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'SUPERADMIN_LOGOUT', {}, req);
    }

    return res.json({
      success: true,
      message: 'Super Admin logged out successfully.',
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getBootstrapStatus,
  bootstrap,
  register,
  verifyRegistrationOtp,
  resendOtp,
  login,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  getMe,
  refreshToken,
  updateProfile,
  uploadProfileImage,
  deleteProfileImage,
  logout,
};
