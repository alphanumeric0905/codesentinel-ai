-- Email normalization trims only surrounding ASCII spaces. Reject all other
-- whitespace before adding the matching database constraint; do not rewrite data.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    WHERE btrim("email") ~ U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
      OR position(chr(133) IN btrim("email")) > 0
  ) THEN
    RAISE EXCEPTION 'Cannot enforce the email whitespace policy; remove tabs, line breaks, and Unicode whitespace from existing email values first';
  END IF;
END $$;

ALTER TABLE "User"
  ADD CONSTRAINT "User_email_whitespace_policy"
  CHECK (
    btrim("email") !~ U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
    AND position(chr(133) IN btrim("email")) = 0
  );
