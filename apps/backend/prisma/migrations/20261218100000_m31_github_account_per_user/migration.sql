-- A user may link one GitHub identity. Keep the provider-wide identity
-- uniqueness constraint above and enforce this provider-specific ownership rule.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Account"
    WHERE "provider" = 'github'
    GROUP BY "userId"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce one GitHub account per user while duplicate GitHub links exist';
  END IF;
END $$;

CREATE UNIQUE INDEX "Account_one_github_per_user_key"
  ON "Account" ("userId")
  WHERE "provider" = 'github';
