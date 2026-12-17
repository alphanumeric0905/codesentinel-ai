-- Keep the migration's duplicate guard before changing stored values or replacing the index.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    GROUP BY lower(btrim("email"))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce normalized user email uniqueness; resolve case- and whitespace-insensitive duplicates first';
  END IF;
END $$;

UPDATE "User" SET "email" = lower(btrim("email"));

DROP INDEX "User_email_case_insensitive_key";
CREATE UNIQUE INDEX "User_email_trimmed_case_insensitive_key"
  ON "User" (lower(btrim("email")));
