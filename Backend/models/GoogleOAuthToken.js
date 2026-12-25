import mongoose from "mongoose";

const googleOAuthTokenSchema = new mongoose.Schema(
  {
    accountKey: {
      type: String,
      required: true,
      unique: true,
      default: "default",
    },
    accessToken: { type: String, default: "" },
    refreshToken: { type: String, default: "" },
    scope: { type: String, default: "" },
    tokenType: { type: String, default: "Bearer" },
    expiryDate: { type: Number, default: null },
    status: {
      type: String,
      enum: ["connected", "reauth_required", "error"],
      default: "connected",
    },
    lastError: { type: String, default: "" },
    lastRefreshedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const GoogleOAuthToken = mongoose.model("GoogleOAuthToken", googleOAuthTokenSchema);
export default GoogleOAuthToken;
