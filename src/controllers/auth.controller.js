import authService from '../services/auth.service.js';
import { evidenceLink } from '../services/verificationStorage.service.js';

class AuthController {
  async verificationDocument(req, res) {
    try {
      const reference =
        req.user.providerProfile?.verificationDocUrl ||
        req.user.userProfile?.studentEvidenceUrl;
      const url = await evidenceLink(req.user.id, reference, false);
      res.set('Cache-Control', 'private, no-store');
      return res.json({ status: 'success', data: { url } });
    } catch (error) {
      return res.status(error.statusCode || 500).json({ status: 'error', message: 'Could not open your verification document.' });
    }
  }

  /**
   * Handle user login request
   * POST /api/auth/login
   */
  async login(req, res) {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide both email and password.',
        });
      }

      const result = await authService.login({ email, password });

      return res.status(200).json({
        status: 'success',
        message: 'Login successful',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during login',
      });
    }
  }

  /**
   * Handle Google OAuth Sign-In / Sign-Up
   * POST /api/auth/google
   */
  async googleLogin(req, res) {
    try {
      const { idToken, role, providerType } = req.body || {};

      if (!idToken || typeof idToken !== 'string') {
        return res.status(400).json({
          status: 'error',
          message: 'Google idToken is required.',
        });
      }

      const result = await authService.googleLogin({ idToken, role, providerType });

      return res.status(200).json({
        status: 'success',
        message: result.isNewUser ? 'Account created with Google' : 'Google login successful',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during Google Sign-In',
      });
    }
  }

  /**
   * Handle admin-only login request for the UniMart Admin Panel
   * POST /api/auth/admin/login
   */
  async adminLogin(req, res) {
    try {
      const { email, password } = req.body || {};

      if (!email || !password) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide both email and password.',
        });
      }

      const result = await authService.login({
        email,
        password,
        requiredRole: 'ADMIN',
      });

      return res.status(200).json({
        status: 'success',
        message: 'Admin login successful',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during admin login',
      });
    }
  }

  /**
   * Send a 6-digit email verification OTP before registration
   * POST /api/auth/send-verification-otp
   */
  async sendVerificationOtp(req, res) {
    try {
      const { email } = req.body || {};

      if (!email) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide an email address.',
        });
      }

      const result = await authService.sendVerificationOtp(email);

      return res.status(200).json({
        status: 'success',
        message: result.message,
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to send verification code.',
      });
    }
  }

  /**
   * Handle user registration request
   * POST /api/auth/register
   */
  async register(req, res) {
    try {
      const { email, password, contactNumber, role, providerType, verificationData, otpCode } = req.body || {};

      if (!email || !password) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide both email and password.',
        });
      }

      const result = await authService.register({
        email,
        password,
        contactNumber,
        role,
        providerType,
        verificationData,
        otpCode,
      });

      return res.status(201).json({
        status: 'success',
        message: 'Account registered successfully',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during registration',
      });
    }
  }

  /**
   * Handle get current authenticated user profile
   * GET /api/auth/me
   */
  async getMe(req, res) {
    try {
      return res.status(200).json({
        status: 'success',
        data: {
          user: req.user,
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: 'Internal server error',
      });
    }
  }

  /**
   * Update authenticated user profile details
   * PUT /api/auth/profile
   */
  async updateProfile(req, res) {
    try {
      const userId = req.user.id;
      const result = await authService.updateProfile(userId, req.body, req.file);
      return res.status(200).json({
        status: 'success',
        message: 'Profile updated successfully',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during profile update',
      });
    }
  }

  /**
   * Upload and replace the authenticated user's profile photo
   * POST /api/auth/profile/photo
   */
  async updateProfilePhoto(req, res) {
    if (!req.file) {
      return res.status(400).json({
        status: 'error',
        message: 'Select a profile photo to upload.',
      });
    }

    try {
      const result = await authService.updateProfilePhoto(req.user.id, req.file);
      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      if (statusCode >= 500) {
        console.error('Failed to replace profile photo:', error.message);
      }
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to replace profile photo.',
      });
    }
  }

  /**
   * Request a 6-digit password reset verification code
   * POST /api/auth/forgot-password
   */
  async forgotPassword(req, res) {
    try {
      const { email } = req.body || {};

      if (!email) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide your registered email address.',
        });
      }

      const result = await authService.requestPasswordReset(email);

      return res.status(200).json({
        status: 'success',
        message: result.message,
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to process password reset request.',
      });
    }
  }

  /**
   * Verify the 6-digit OTP code
   * POST /api/auth/verify-reset-code
   */
  async verifyResetCode(req, res) {
    try {
      const { email, code } = req.body || {};

      if (!email || !code) {
        return res.status(400).json({
          status: 'error',
          message: 'Both email address and 6-digit verification code are required.',
        });
      }

      const result = await authService.verifyResetCode(email, code);

      return res.status(200).json({
        status: 'success',
        message: result.message,
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 400;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Verification code is invalid or has expired.',
      });
    }
  }

  /**
   * Set new password using verified session
   * POST /api/auth/reset-password
   */
  async resetPassword(req, res) {
    try {
      const { email, newPassword, resetToken, code } = req.body || {};

      if (!email || !newPassword) {
        return res.status(400).json({
          status: 'error',
          message: 'Email and new password are required.',
        });
      }

      const result = await authService.resetPassword({
        email,
        newPassword,
        resetToken,
        code,
      });

      return res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      const statusCode = error.statusCode || 400;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to reset password.',
      });
    }
  }
}

export default new AuthController();
