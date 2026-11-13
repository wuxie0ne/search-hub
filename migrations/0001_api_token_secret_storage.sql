ALTER TABLE api_tokens ADD COLUMN encrypted_secret TEXT;
ALTER TABLE api_tokens ADD COLUMN encryption_version INTEGER;
