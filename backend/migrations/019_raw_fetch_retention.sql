-- Raw SimpleFIN and PocketSmith responses are kept for three days, as raw Redbark
-- responses are. This empties both logs once. TRUNCATE returns their space at commit.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM data_migrations WHERE name='019_raw_fetch_retention') THEN
  TRUNCATE simplefin_fetches, pocketsmith_fetches;
  INSERT INTO data_migrations(name) VALUES('019_raw_fetch_retention');
 END IF;
END $$;
