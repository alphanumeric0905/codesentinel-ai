-- Installation and repository access records are kept separate from M2's
-- repository review records. IDs from GitHub are stored as signed BIGINTs.
CREATE TABLE "GitHubInstallation" (
    "id" UUID NOT NULL,
    "githubInstallationId" BIGINT NOT NULL,
    "githubAccountId" BIGINT NOT NULL,
    "accountLogin" VARCHAR(255) NOT NULL,
    "accountType" VARCHAR(32) NOT NULL,
    "repositorySelection" VARCHAR(16) NOT NULL,
    "suspendedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GitHubInstallation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GitHubInstallation_githubInstallationId_positive" CHECK ("githubInstallationId" > 0),
    CONSTRAINT "GitHubInstallation_githubAccountId_positive" CHECK ("githubAccountId" > 0)
);

CREATE UNIQUE INDEX "GitHubInstallation_githubInstallationId_key"
  ON "GitHubInstallation"("githubInstallationId");
CREATE INDEX "GitHubInstallation_githubAccountId_idx"
  ON "GitHubInstallation"("githubAccountId");

CREATE TABLE "UserGitHubInstallation" (
    "userId" UUID NOT NULL,
    "installationId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserGitHubInstallation_pkey" PRIMARY KEY ("userId", "installationId")
);

CREATE UNIQUE INDEX "UserGitHubInstallation_installationId_key"
  ON "UserGitHubInstallation"("installationId");
CREATE INDEX "UserGitHubInstallation_userId_idx"
  ON "UserGitHubInstallation"("userId");

CREATE TABLE "GitHubInstallationRepository" (
    "installationId" UUID NOT NULL,
    "githubRepositoryId" BIGINT NOT NULL,
    "ownerLogin" VARCHAR(255) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "fullName" VARCHAR(511) NOT NULL,
    "isPrivate" BOOLEAN NOT NULL,
    "htmlUrl" VARCHAR(2048) NOT NULL,
    "defaultBranch" VARCHAR(255),
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "accessible" BOOLEAN NOT NULL DEFAULT true,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GitHubInstallationRepository_pkey" PRIMARY KEY ("installationId", "githubRepositoryId"),
    CONSTRAINT "GitHubInstallationRepository_githubRepositoryId_positive" CHECK ("githubRepositoryId" > 0)
);

CREATE INDEX "GitHubInstallationRepository_githubRepositoryId_accessible_idx"
  ON "GitHubInstallationRepository"("githubRepositoryId", "accessible");

CREATE TABLE "UserRepository" (
    "userId" UUID NOT NULL,
    "installationId" UUID NOT NULL,
    "githubRepositoryId" BIGINT NOT NULL,
    "selectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserRepository_pkey" PRIMARY KEY ("userId", "installationId", "githubRepositoryId")
);

CREATE INDEX "UserRepository_userId_selectedAt_idx"
  ON "UserRepository"("userId", "selectedAt");

ALTER TABLE "UserGitHubInstallation"
  ADD CONSTRAINT "UserGitHubInstallation_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserGitHubInstallation"
  ADD CONSTRAINT "UserGitHubInstallation_installationId_fkey"
  FOREIGN KEY ("installationId") REFERENCES "GitHubInstallation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "GitHubInstallationRepository"
  ADD CONSTRAINT "GitHubInstallationRepository_installationId_fkey"
  FOREIGN KEY ("installationId") REFERENCES "GitHubInstallation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "UserRepository"
  ADD CONSTRAINT "UserRepository_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserRepository"
  ADD CONSTRAINT "UserRepository_userId_installationId_fkey"
  FOREIGN KEY ("userId", "installationId") REFERENCES "UserGitHubInstallation"("userId", "installationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserRepository"
  ADD CONSTRAINT "UserRepository_installationId_githubRepositoryId_fkey"
  FOREIGN KEY ("installationId", "githubRepositoryId") REFERENCES "GitHubInstallationRepository"("installationId", "githubRepositoryId") ON DELETE CASCADE ON UPDATE CASCADE;
