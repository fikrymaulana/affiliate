BEGIN;
ALTER TABLE publications
  ADD CONSTRAINT fk_publications_account
  FOREIGN KEY (account_id) REFERENCES accounts(id);
COMMIT;
