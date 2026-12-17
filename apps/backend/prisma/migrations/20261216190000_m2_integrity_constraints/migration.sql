-- Refuse to silently merge identities if case variants already exist.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    GROUP BY lower(btrim("email"))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot normalize duplicate user email identities; resolve case-insensitive duplicates first';
  END IF;
END $$;

UPDATE "User" SET "email" = lower(btrim("email"));
CREATE UNIQUE INDEX "User_email_case_insensitive_key" ON "User" (lower("email"));

ALTER TABLE "Review"
  ADD CONSTRAINT "Review_pullRequestNumber_positive" CHECK ("pullRequestNumber" > 0);

ALTER TABLE "ReviewFinding"
  ADD CONSTRAINT "ReviewFinding_startLine_positive" CHECK ("startLine" > 0),
  ADD CONSTRAINT "ReviewFinding_endLine_at_or_after_startLine"
    CHECK ("endLine" IS NULL OR "endLine" >= "startLine");
