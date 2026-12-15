import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import prisma from "../config/db.js";
import { generateResetToken, hashResetToken } from "../utils/passwordReset.js";

import {
  hashRefreshToken,
  refreshCookieOptions,
  REFRESH_TOKEN_MS,
  clearRefreshCookie,
} from "../utils/tokenUtils.js";
import {
  isEmailConfigured,
  sendRegisteredEmail,
  sendPasswordResetEmail,
} from "../../services/mail/email.service.js";
// ----------------------------------------------------
// POST /api/auth/register
// ----------------------------------------------------
export const registerUser = async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        error: "Please provide all required fields.",
      });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const trimmedName = name.trim();

    const existingUser = await prisma.users.findUnique({
      where: {
        email: normalizedEmail,
      },
    });

    if (existingUser) {
      return res.status(400).json({
        error: "User already exists with this email.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const newUser = await prisma.users.create({
      data: {
        name: trimmedName,
        email: normalizedEmail,
        passwordHash,
        avatar: "",
      },
    });

    // 6. Non-blocking email dispatch (logs errors without blocking HTTP response)
    if (isEmailConfigured()) {
      sendRegisteredEmail(newUser.email, newUser.name).catch((emailErr) => {
        console.error(
          `Failed to dispatch welcome email to ${newUser.email}:`,
          emailErr.message,
        );
      });
    }

    return res.status(201).json({
      message: "User registered successfully",
      user: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
      },
    });
  } catch (error) {
    console.error("Register error:", error);

    return res.status(500).json({
      error: "Internal server error.",
    });
  }
};

// ----------------------------------------------------
// POST /api/auth/login
// ----------------------------------------------------

export const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    // 1. Guard against missing fields BEFORE modifying them (Fixes crash)
    if (!email || !password) {
      return res.status(400).json({
        error: "Email and password are required.",
      });
    }

    // 2. Safe normalization
    const normalizedEmail = email.trim().toLowerCase();

    // 3. Fix Prisma syntax to map to the 'email' column
    const user = await prisma.users.findUnique({
      where: {
        email: normalizedEmail,
      },
    });

    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({
        error: "Invalid credentials.",
      });
    }

    // ------------------------------------------------
    // ACCESS TOKEN
    // ------------------------------------------------

    const accessToken = jwt.sign(
      {
        userId: user.id,
        name: user.name, 
        tokenType: "access",
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "15m",
      },
    );

    // ------------------------------------------------
    // REFRESH TOKEN
    // ------------------------------------------------

    const refreshToken = jwt.sign(
      {
        userId: user.id,
        tokenType: "refresh",
        jti: randomUUID(),
      },
      process.env.JWT_REFRESH_SECRET,
      {
        expiresIn: "7d",
      },
    );

    // Hash refresh token BEFORE storing it
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_MS);

    // ------------------------------------------------
    // STORE HASHED REFRESH TOKEN
    // ------------------------------------------------

    await prisma.refresh_tokens.create({
      data: {
        token: refreshTokenHash,
        userId: user.id,
        expiresAt,
      },
    });

    // ------------------------------------------------
    // SET HTTP-ONLY COOKIE
    // ------------------------------------------------

    res.cookie("jwt", refreshToken, {
      ...refreshCookieOptions,
      maxAge: REFRESH_TOKEN_MS,
    });

    // ------------------------------------------------
    // RESPONSE
    // ------------------------------------------------

    return res.status(200).json({
      message: "Login successful",
      accessToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Login error:", error);

    return res.status(500).json({
      error: "Internal server error.",
    });
  }
};
// ----------------------------------------------------
// POST /api/auth/refresh
// ----------------------------------------------------

export const refreshAccessToken = async (req, res) => {
  const refreshToken = req.cookies?.jwt;

  // ------------------------------------------------
  // 1. Check cookie
  // ------------------------------------------------

  if (!refreshToken) {
    return res.status(401).json({
      error: "Refresh token missing. Please log in again.",
    });
  }

  try {
    // ------------------------------------------------
    // 2. Verify refresh JWT
    // ------------------------------------------------

    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);

    if (
      typeof decoded === "string" ||
      !decoded.userId ||
      decoded.tokenType !== "refresh"
    ) {
      return res.status(401).json({
        error: "Invalid refresh token.",
      });
    }

    // ------------------------------------------------
    // 3. Hash incoming refresh token
    // ------------------------------------------------

    const oldTokenHash = hashRefreshToken(refreshToken);

    // ------------------------------------------------
    // 4. Create new tokens
    // ------------------------------------------------

    const newRefreshToken = jwt.sign(
      {
        userId: decoded.userId,
        tokenType: "refresh",
        jti: randomUUID(),
      },
      process.env.JWT_REFRESH_SECRET,
      {
        expiresIn: "7d",
      },
    );

    const newRefreshTokenHash = hashRefreshToken(newRefreshToken);

    const newAccessToken = jwt.sign(
      {
        userId: decoded.userId,
        tokenType: "access",
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "15m",
      },
    );

    const now = new Date();

    // ------------------------------------------------
    // 5. Rotate refresh token inside transaction
    // ------------------------------------------------

    const rotated = await prisma.$transaction(
      async (tx) => {
        // Find existing hashed refresh token
        const storedToken = await tx.refresh_tokens.findUnique({
          where: {
            token: oldTokenHash,
          },
        });

        // Token doesn't exist
        if (!storedToken) {
          return false;
        }

        // Token belongs to another user
        if (storedToken.userId !== decoded.userId) {
          return false;
        }

        // Token expired
        if (storedToken.expiresAt <= now) {
          return false;
        }

        // Delete old token
        const deleted = await tx.refresh_tokens.deleteMany({
          where: {
            id: storedToken.id,
            token: oldTokenHash,
          },
        });

        // Token was already consumed
        if (deleted.count !== 1) {
          return false;
        }

        // Store new hashed refresh token
        await tx.refresh_tokens.create({
          data: {
            token: newRefreshTokenHash,
            userId: decoded.userId,
            expiresAt: new Date(Date.now() + REFRESH_TOKEN_MS),
          },
        });

        return true;
      },
      {
        maxWait: 5000,
        timeout: 10000,
      },
    );

    // ------------------------------------------------
    // 6. Rotation failed
    // ------------------------------------------------

    if (!rotated) {
      return res.status(401).json({
        error: "Refresh token expired, revoked, or already used.",
      });
    }

    // ------------------------------------------------
    // 7. Replace cookie
    // ------------------------------------------------

    res.cookie("jwt", newRefreshToken, {
      ...refreshCookieOptions,
      maxAge: REFRESH_TOKEN_MS,
    });

    // ------------------------------------------------
    // 8. Send new access token
    // ------------------------------------------------

    return res.status(200).json({
      message: "Token refreshed successfully.",
      accessToken: newAccessToken,
    });
  } catch (error) {
    // JWT errors
    if (
      error.name === "TokenExpiredError" ||
      error.name === "JsonWebTokenError"
    ) {
      return res.status(401).json({
        error: "Invalid or expired refresh token. Please log in again.",
      });
    }

    console.error("Refresh token error:", error);

    return res.status(500).json({
      error: "Internal server error.",
    });
  }
};

// ----------------------------------------------------
// POST /api/auth/logout
// ----------------------------------------------------

export const logout = async (req, res) => {
  const refreshToken = req.cookies?.jwt;
  clearRefreshCookie(res);

  try {
    if (refreshToken) {
      await prisma.refresh_tokens.deleteMany({
        where: {
          token: hashRefreshToken(refreshToken),
        },
      });
    }
    return res.status(200).json({
      message: "Logged out successfully.",
    });
  } catch (error) {
    console.error("Logout error:", error.message);

    return res.status(500).json({
      error: "Internal server error.",
    });
  }
};
//----------------------------------------------------
// POST /api/auth/logout all devices
// ----------------------------------------------------
export const logoutAllDevices = async (req, res) => {
  clearRefreshCookie(res);

  try {
    const userId = req.user.userId;

    // Delete all refresh tokens belonging to this user
    await prisma.refresh_tokens.deleteMany({
      where: {
        userId: userId,
      },
    });

    // Clear refresh token cookie on the current device
    return res.status(200).json({
      message: "Logged out from all devices successfully.",
    });
  } catch (error) {
    console.error("Logout all devices error:", error.message);

    return res.status(500).json({
      error: "Internal server error.",
    });
  }
};
//----------------------------------------------------
// POST /api/auth/reset-password
// ---------------------------------------------------
export const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== "string") {
      return res.status(400).json({
        error: "Email is required.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const user = await prisma.users.findUnique({
      where: {
        email: normalizedEmail,
      },
    });

    const message =
      "If an account exists with this email, a reset link will be sent.";

    if (!user) {
      return res.status(200).json({ message });
    }

    // Generate token
    const { token, tokenHash } = generateResetToken();

    // Remove previous reset tokens
    await prisma.password_reset_tokens.deleteMany({
      where: {
        userId: user.id,
      },
    });

    // Save hashed token
    await prisma.password_reset_tokens.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    });

    const resetLink = `${process.env.FRONTEND_URL}/reset-password/${token}`;

    // Use your existing email sending utility here.
    await sendPasswordResetEmail(user.email, resetLink);

    return res.status(200).json({ message });
  } catch (error) {
    console.error("Forgot password error:", error);

    return res.status(500).json({
      error: "Unable to process password reset.",
    });
  }
};


// POST /api/auth/reset-password/:token

export const resetPassword = async (req, res) => {
  try {
    const { token } = req.params;
    const { password, confirmPassword } = req.body;

    if (!token || !password || !confirmPassword) {
      return res.status(400).json({
        error: "Token, password and confirm password are required.",
      });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({
        error: "Passwords do not match.",
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: "Password must be at least 8 characters long.",
      });
    }

    if (Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({
        error: "Password must not exceed 72 UTF-8 bytes.",
      });
    }

    const tokenHash = hashResetToken(token);
    const now = new Date();

    const resetRecord = await prisma.password_reset_tokens.findFirst({
      where: {
        tokenHash,
        expiresAt: {
          gt: now,
        },
      },
    });

    if (!resetRecord) {
      return res.status(400).json({
        error: "Invalid or expired password reset link.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    await prisma.$transaction(async (tx) => {
      const deleted = await tx.password_reset_tokens.deleteMany({
        where: {
          id: resetRecord.id,
          expiresAt: {
            gt: now,
          },
        },
      });

      if (deleted.count !== 1) {
        throw new Error("RESET_TOKEN_ALREADY_USED");
      }

      await tx.users.update({
        where: {
          id: resetRecord.userId,
        },
        data: {
          passwordHash,
        },
      });

      // Revoke all refresh sessions
      await tx.refresh_tokens.deleteMany({
        where: {
          userId: resetRecord.userId,
        },
      });

      // Remove any other reset tokens
      await tx.password_reset_tokens.deleteMany({
        where: {
          userId: resetRecord.userId,
        },
      });
    });

    clearRefreshCookie(res);

    return res.status(200).json({
      message: "Password reset successfully. Please log in again.",
    });
  } catch (error) {
    if (error.message === "RESET_TOKEN_ALREADY_USED") {
      return res.status(400).json({
        error: "Invalid or expired password reset link.",
      });
    }

    console.error("Reset password error:", error);

    return res.status(500).json({
      error: "Unable to reset password.",
    });
  }
};