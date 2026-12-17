-- PostgreSQL does not wrap migration scripts in a transaction automatically.
-- Keep the previous unique index until the deterministic replacement is ready;
-- a failure rolls back this whole index replacement and preserves the old index.
BEGIN;

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    GROUP BY translate(
      btrim("email"),
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      'abcdefghijklmnopqrstuvwxyz'
    ) COLLATE "C"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce deterministic ASCII email uniqueness; resolve case- and space-insensitive duplicates first';
  END IF;
END;
$migration$;

CREATE UNIQUE INDEX "User_email_ascii_case_insensitive_key"
  ON "User" ((translate(
    btrim("email"),
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    'abcdefghijklmnopqrstuvwxyz'
  ) COLLATE "C"));

DROP INDEX "User_email_trimmed_case_insensitive_key";

COMMIT;
