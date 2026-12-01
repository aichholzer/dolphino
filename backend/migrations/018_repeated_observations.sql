-- Every poll used to store each transaction in its window again. This keeps the first
-- row of each run of identical observations, in fetch order, and drops the repeats.
-- TRUNCATE bypasses the row-level immutability trigger and returns the space at commit.
-- The kept rows go back with their ids, fetch times and fingerprints unchanged.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM data_migrations WHERE name='018_repeated_observations') THEN RETURN; END IF;
 LOCK TABLE provider_observations IN ACCESS EXCLUSIVE MODE;
 IF EXISTS(SELECT 1 FROM data_migrations WHERE name='018_repeated_observations') THEN RETURN; END IF;
 -- OFFSET 0 makes the planner compute each payload digest before the sort, which then
 -- handles ids and digests only. The kept rows are read back by primary key.
 CREATE TEMP TABLE kept_observations ON COMMIT DROP AS
  SELECT id,mode,provider,account_id,source_id,transaction_id,fetched_at,payload,fingerprint
  FROM provider_observations WHERE id=ANY(ARRAY(
   SELECT id FROM (
    SELECT id,transaction_id,digest,lag(transaction_id) OVER run previous_transaction,lag(digest) OVER run previous_digest
    FROM (
     SELECT id,mode,provider,account_id,source_id,transaction_id,fetched_at,
      sha256(convert_to((payload-'fetchedAt')::text,'UTF8')) digest
     FROM provider_observations OFFSET 0
    ) observed
    WINDOW run AS (PARTITION BY mode,provider,account_id,source_id ORDER BY fetched_at,id)
   ) ordered
   WHERE previous_digest IS NULL OR previous_digest<>digest OR previous_transaction<>transaction_id
  ));
 TRUNCATE provider_observations;
 INSERT INTO provider_observations(id,mode,provider,account_id,source_id,transaction_id,fetched_at,payload,fingerprint)
  SELECT id,mode,provider,account_id,source_id,transaction_id,fetched_at,payload,fingerprint FROM kept_observations ORDER BY id;
 INSERT INTO data_migrations(name) VALUES('018_repeated_observations');
END $$;
