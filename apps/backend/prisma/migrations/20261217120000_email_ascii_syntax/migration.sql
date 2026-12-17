-- Supported addresses are ASCII dot-separated local atoms and DNS-style domain labels.
-- Preflight first so existing records are never rewritten or silently discarded.
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "User"
    WHERE NOT (
      btrim("email") COLLATE "C" ~ $email$^[A-Za-z0-9_'+-]+(\.[A-Za-z0-9_'+-]+)*@([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$$email$
      AND char_length(btrim("email")) <= 254
      AND char_length(split_part(btrim("email"), '@', 1)) <= 64
    )
  ) THEN
    RAISE EXCEPTION 'Cannot enforce the supported ASCII email syntax; correct existing email values before retrying';
  END IF;
END $migration$;

ALTER TABLE "User"
  ADD CONSTRAINT "User_email_ascii_syntax"
  CHECK (
    btrim("email") COLLATE "C" ~ $email$^[A-Za-z0-9_'+-]+(\.[A-Za-z0-9_'+-]+)*@([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$$email$
    AND char_length(btrim("email")) <= 254
    AND char_length(split_part(btrim("email"), '@', 1)) <= 64
  );
