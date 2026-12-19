-- Add M4 PR review support without rewriting existing M2 review rows.
ALTER TABLE "Review" ALTER COLUMN "repositoryId" DROP NOT NULL;
ALTER TABLE "Review" DROP CONSTRAINT "Review_repositoryId_fkey";
ALTER TABLE "Review" ADD CONSTRAINT "Review_repositoryId_fkey"
  FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE SET NULL ON UPDATE CASCADE;
DROP INDEX "Review_repositoryId_pullRequestNumber_headSha_key";

ALTER TABLE "Review"
  ADD COLUMN "installationId" UUID,
  ADD COLUMN "githubRepositoryId" BIGINT,
  ADD COLUMN "pullRequestTitle" VARCHAR(512),
  ADD COLUMN "pullRequestUrl" VARCHAR(2048),
  ADD COLUMN "baseBranch" VARCHAR(255),
  ADD COLUMN "headBranch" VARCHAR(255),
  ADD COLUMN "overallRisk" "FindingSeverity",
  ADD COLUMN "geminiModel" VARCHAR(120),
  ADD COLUMN "filesReviewed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "filesSkipped" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "redactionsCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "invalidFindingsCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "partialCoverage" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "failureCode" VARCHAR(64),
  ADD COLUMN "startedAt" TIMESTAMP(3),
  ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3),
  -- A disconnected review keeps its external GitHub repository ID for history.
  ADD CONSTRAINT "Review_m4_repository_pair_check" CHECK ("installationId" IS NULL OR "githubRepositoryId" IS NOT NULL),
  ADD CONSTRAINT "Review_m4_positive_counts_check" CHECK ("filesReviewed" >= 0 AND "filesSkipped" >= 0 AND "redactionsCount" >= 0 AND "invalidFindingsCount" >= 0);

ALTER TABLE "Review" ADD CONSTRAINT "Review_installationId_githubRepositoryId_fkey"
  FOREIGN KEY ("installationId", "githubRepositoryId")
  REFERENCES "GitHubInstallationRepository"("installationId", "githubRepositoryId") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Keep durable CodeSentinel ownership while clearing only the optional installation
-- association when that user disconnects. This composite owner check is SQL-only.
ALTER TABLE "Review" ADD CONSTRAINT "Review_requestedByUserId_installationId_fkey"
  FOREIGN KEY ("requestedByUserId", "installationId")
  REFERENCES "UserGitHubInstallation"("userId", "installationId") ON DELETE SET NULL ("installationId") ON UPDATE CASCADE;

ALTER TABLE "ReviewFinding"
  ADD COLUMN "evidence" TEXT,
  ADD COLUMN "confidence" VARCHAR(16),
  ADD CONSTRAINT "ReviewFinding_confidence_check" CHECK ("confidence" IS NULL OR "confidence" IN ('high', 'medium'));

CREATE INDEX "Review_installationId_githubRepositoryId_createdAt_idx" ON "Review"("installationId", "githubRepositoryId", "createdAt");
CREATE UNIQUE INDEX "Review_active_installation_pr_head_key"
  ON "Review"("installationId", "githubRepositoryId", "pullRequestNumber", "headSha")
  WHERE "installationId" IS NOT NULL AND "githubRepositoryId" IS NOT NULL AND "status" IN ('PENDING', 'IN_PROGRESS');
CREATE UNIQUE INDEX "Review_active_legacy_pr_head_key"
  ON "Review"("repositoryId", "pullRequestNumber", "headSha")
  WHERE "repositoryId" IS NOT NULL AND "status" IN ('PENDING', 'IN_PROGRESS');
