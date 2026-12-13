-- A first start with no ADMIN_PASSWORD makes an administrator with a generated password. The flag stays on until that password is changed, so the interface can ask for it.
ALTER TABLE users ADD COLUMN initial_password boolean NOT NULL DEFAULT false;
