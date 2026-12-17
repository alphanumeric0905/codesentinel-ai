-- Additive M3.0 authentication foundation. Existing users remain unverified and
-- can receive credentials without changing their existing identity or reviews.
CREATE TYPE "UserAuthTokenPurpose" AS ENUM ('EMAIL_VERIFICATION', 'PASSWORD_RESET');

ALTER TABLE "User"
  ADD COLUMN "passwordHash" VARCHAR(255),
  ADD COLUMN "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "UserAuthToken" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "tokenDigest" CHAR(64) NOT NULL,
  "purpose" "UserAuthTokenPurpose" NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserAuthToken_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "UserAuthToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "UserAuthToken_tokenDigest_key" ON "UserAuthToken"("tokenDigest");
CREATE INDEX "UserAuthToken_userId_purpose_expiresAt_idx" ON "UserAuthToken"("userId", "purpose", "expiresAt");
CREATE INDEX "UserAuthToken_purpose_expiresAt_idx" ON "UserAuthToken"("purpose", "expiresAt");
