import crypto from "node:crypto";

// Generate secure reset token
export const generateResetToken = () => {
  const token = crypto.randomBytes(32).toString("hex");

  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

  return {
    token,
    tokenHash,
  };
};

// Hash received token for database lookup
export const hashResetToken = (token) => {
  return crypto.createHash("sha256").update(token).digest("hex");
};
