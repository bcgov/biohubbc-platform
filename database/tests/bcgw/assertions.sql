DO $checks$
BEGIN
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_all WHERE feature_id=2 AND secured IS TRUE), 'secured root retained in all';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id IN (2,3,5)), 'root, ancestor and missing self-link excluded';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_all WHERE feature_id=3 AND secured IS TRUE), 'ancestor security';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_all WHERE feature_id=5 AND secured IS TRUE), 'missing self-link fails closed';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=4), 'property security does not propagate';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_incidental_all WHERE feature_id=6), 'missing closure candidate excluded';
  ASSERT (SELECT count(*) FROM bcgw.wld_incidental_public WHERE feature_id IN (7,8))=2, 'future and deleted sites do not link';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=9 AND latitude='52' AND longitude='-122'), 'ancestor site preferred';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=12 AND latitude='51' AND longitude='-121'), 'lower site id breaks ties';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=10 AND latitude IS NULL), 'unusable site remains linked';
  ASSERT EXISTS (SELECT FROM bcgw.wld_incidental_public WHERE feature_id=11 AND date='2018-02-03' AND time='04:05:06'), 'ancestor period timestamp fallback';
  ASSERT EXISTS (SELECT FROM bcgw.wld_incidental_public WHERE feature_id=13 AND date='2019-01-01'), 'lower period id breaks ties';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND count='2' AND sex='Female' AND life_stage='Adult' AND sign='Seen' AND group_id='fixture::group'), 'column enrichments';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=14 AND longitude='-123'), 'line start point';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=15 AND longitude='-124'), 'first multiline start';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=16 AND latitude='1' AND longitude='1'), 'polygon centroid';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=17 AND longitude='-125'), 'stored observation point';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=18 AND longitude='-126'), 'stored observation point from collection';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=19 AND longitude='-127'), 'explicit coordinates first';
  ASSERT EXISTS (SELECT FROM bcgw.wld_observations_public WHERE feature_id=20 AND longitude='-121'), 'missing observation geometry falls back to site';
  ASSERT EXISTS (SELECT FROM bcgw.wld_incidental_public WHERE feature_id=399 AND scientific_name IS NULL), 'missing taxonomy retained';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_incidental_all WHERE feature_id IN (303,305,306,307,308,310,311,315)), 'fish branches and fish cycle excluded';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_incidental_all WHERE feature_id=302 AND scientific_name <> 'Inactive root'), 'active Actinopterygii roots excluded';
  ASSERT (SELECT count(*) FROM bcgw.wld_incidental_public WHERE feature_id IN (304,309,312,313,317,318))=6, 'Tetrapoda, incomplete/cyclic taxonomy and missing active taxon retained';
  ASSERT (SELECT count(*) FROM bcgw.wld_incidental_public WHERE feature_id=320)=1, 'normalized FK identifies one active taxon';
  ASSERT (SELECT count(*) FROM bcgw.wld_telemetry_public WHERE feature_id=600)=1, 'exact cutoff included, multiple animals serialized into one feature row';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_telemetry_all WHERE feature_id IN (601,610,611)), 'too recent, missing candidate and null timestamp excluded';
  ASSERT (SELECT count(*) FROM bcgw.wld_telemetry_all WHERE feature_id=602 AND secured IS TRUE)=1, 'just older cutoff and root security';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=603 AND animal_id IS NULL AND taxon_id IS NULL), 'missing deployment retained';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=604), 'telemetry property security does not propagate';
  ASSERT NOT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id IN (602,605,606)), 'telemetry security exclusions';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_all WHERE feature_id=606 AND secured IS TRUE), 'telemetry missing self-link';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=600 AND eco_unit='A::1;B::2' AND device_key='vendor::device' AND sex='Female;Female' AND dop=1.5), 'distinct ordered ecological units across relation directions and parents';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=607 AND latitude IS NULL), 'missing telemetry geometry remains null';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=608 AND longitude='-119'), 'stored telemetry point';
  ASSERT EXISTS (SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=609 AND longitude='-118'), 'stored telemetry point from collection';
END
$checks$;

-- Configured properties are metadata rows, not physical export columns.
SAVEPOINT missing_property;
UPDATE biohub.feature_property SET record_end_date=now() WHERE name='life_stage';
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public
   WHERE feature_id=1 AND life_stage IS NULL AND sex='Female'), 'deleted life stage leaves a NULL export column';
END $$;
ROLLBACK TO SAVEPOINT missing_property;

SAVEPOINT renamed_property;
UPDATE biohub.feature_property SET name='development_stage' WHERE name='life_stage';
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public
   WHERE feature_id=1 AND life_stage IS NULL AND sex='Female'), 'renamed property leaves the existing export intact';
END $$;
ROLLBACK TO SAVEPOINT renamed_property;

-- No raw value may fill a missing typed property, even if JSON disagrees.
UPDATE biohub.submission_feature SET data='{"properties":{"taxon_id":161061,"count":9999,"timestamp":"1900-01-01","latitude":0,"longitude":0}}' WHERE submission_feature_id=1;
DELETE FROM biohub.submission_feature_property_taxon WHERE submission_feature_id=1;
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND taxon_id IS NULL AND count='2' AND latitude='51'), 'typed values authoritative';
 ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=399 AND taxon_id IS NULL), 'missing taxon has no raw fallback';
END $$;
-- Duplicate scalar counts are invalid rather than serialized or silently selected.
DO $$ BEGIN
 INSERT INTO biohub.submission_feature_property_number(submission_feature_id,feature_type_property_id,value) VALUES (1,108,3);
 BEGIN
   PERFORM count FROM bcgw.wld_observations_public WHERE feature_id=1;
   RAISE EXCEPTION 'expected duplicate count to fail';
 EXCEPTION WHEN cardinality_violation THEN NULL;
 END;
 DELETE FROM biohub.submission_feature_property_number WHERE submission_feature_id=1 AND feature_type_property_id=108 AND value=3;
END $$;
-- A partial observation timestamp does not borrow the missing component from a period.
INSERT INTO biohub.submission_feature_property_timestamp(submission_feature_id,feature_type_property_id,date_value,time_value)
VALUES (11,102,'2021-01-01',NULL),(13,102,NULL,'06:07:08');
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=11 AND date='2021-01-01' AND time IS NULL);
 ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=13 AND date IS NULL AND time='06:07:08' AND year IS NULL);
END $$;
-- Disabled metadata, wrong-feature-type assignments, inactive codes and code sets are ignored.
UPDATE biohub.feature_type_property SET record_end_date=now() WHERE feature_type_property_id=116;
INSERT INTO biohub.submission_feature_property_number(submission_feature_id,feature_type_property_id,value) VALUES (1,208,99);
UPDATE biohub.contributor_codeset_code SET record_end_date=now() WHERE contributor_codeset_code_id=3;
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM bcgw.wld_observations_public WHERE feature_id=1)=1;
 ASSERT NOT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND (sex IS NOT NULL OR sign IS NOT NULL));
END $$;
UPDATE biohub.contributor_codeset SET record_end_date=now();
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE life_stage IS NOT NULL); END $$;
-- Free text is already typed text, never decoded as a contributor identifier.
UPDATE biohub.feature_property SET feature_property_type_id=1 WHERE name='sign';
INSERT INTO biohub.submission_feature_property_string(submission_feature_id,feature_type_property_id,value) VALUES (1,115,'tracks');
DO $$ BEGIN ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND sign='tracks'); END $$;
-- Removing a related site's current membership changes classification, even with an active feature row.
DELETE FROM biohub.submission_feature_closure WHERE source_submission_feature_id=104;
DO $$ BEGIN ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=10); END $$;
-- A telemetry timestamp with only time has no age; date-only values use midnight for the cutoff.
UPDATE biohub.submission_feature_property_timestamp SET date_value=NULL WHERE submission_feature_id=603;
UPDATE biohub.submission_feature_property_timestamp SET date_value=current_date-interval '1 year',time_value=NULL WHERE submission_feature_id=608;
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=603);
 ASSERT EXISTS(SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=608 AND time IS NULL);
END $$;
-- Search's active window includes a current feature whose end date is still in the future.
UPDATE biohub.submission_feature SET record_end_date=now()+interval '1 day' WHERE submission_feature_id=1;
DO $$ BEGIN ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1); END $$;
-- Stored date/time components are not reinterpreted from payload offsets on reads.
SET LOCAL TIME ZONE 'America/Vancouver';
DO $$ BEGIN ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=11 AND date='2021-01-01' AND time IS NULL); END $$;
SET LOCAL TIME ZONE 'UTC';
-- Retiring a property definition invalidates its indexed rows without consulting JSON.
UPDATE biohub.feature_property SET record_end_date=now() WHERE name='geometry';
DO $$ BEGIN ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND latitude IS NULL AND longitude IS NULL); END $$;
-- Exclude each taxon value independently, not the entire multivalued feature.
INSERT INTO biohub.submission_feature_property_taxon(submission_feature_id,feature_type_property_id,taxon_id)
VALUES (1,101,1),(1,101,2);
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM bcgw.wld_observations_public WHERE feature_id=1)=1;
 ASSERT (SELECT count(*) FROM bcgw.wld_observations_all WHERE feature_id=1)=1;
 ASSERT NOT EXISTS(SELECT FROM bcgw.wld_observations_all WHERE feature_id=1 AND taxon_id IS DISTINCT FROM '900000');
END $$;
-- Independent multivalued fields and repeated equal values retain their own order.
INSERT INTO biohub.submission_feature_property_string(submission_feature_id,feature_type_property_id,value)
VALUES (1,115,'prints'),(1,115,'tracks');
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM bcgw.wld_observations_public WHERE feature_id=1)=1;
 ASSERT EXISTS(SELECT FROM bcgw.wld_observations_public WHERE feature_id=1 AND count=2 AND sign='tracks;prints;tracks');
 ASSERT EXISTS(SELECT FROM bcgw.wld_telemetry_all WHERE feature_id=600 AND taxon_id='900000;900000' AND sex IS NULL);
END $$;
-- The fixed metadata lookup must reject an ambiguous assignment, never choose MAX(id).
DO $$ BEGIN
 INSERT INTO biohub.feature_type_property SELECT 99999,feature_type_id,feature_property_id,record_end_date
 FROM biohub.feature_type_property WHERE feature_type_property_id=108;
 BEGIN
   PERFORM * FROM bcgw.wld_observations_public;
   RAISE EXCEPTION 'expected ambiguous property assignment to fail';
 EXCEPTION WHEN cardinality_violation THEN NULL;
 END;
 DELETE FROM biohub.feature_type_property WHERE feature_type_property_id=99999;
END $$;
-- Partial datetime components are serialized independently; no fallback fills a missing component.
UPDATE biohub.submission_feature_property_timestamp SET date_value='2022-02-03', time_value='12:34:56' WHERE submission_feature_id=11 AND feature_type_property_id=102;
SET LOCAL DateStyle TO 'SQL, DMY';
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_incidental_public WHERE feature_id=11
   AND date=DATE '2022-02-03' AND time='12:34:56' AND year=2022);
END $$;
SET LOCAL DateStyle TO 'ISO, MDY';
-- DOP preserves decimals from the first stored value, even when multiple values exist.
INSERT INTO biohub.submission_feature_property_number(submission_feature_id,feature_type_property_id,value)
VALUES (600,409,2.5);
UPDATE biohub.submission_feature_property_timestamp SET date_value='2020-01-02', time_value='03:04:05' WHERE submission_feature_id=600 AND feature_type_property_id=402;
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM bcgw.wld_telemetry_public WHERE feature_id=600)=1;
 ASSERT EXISTS(SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=600 AND dop=1.5
   AND date=DATE '2020-01-02' AND taxon_id='900000;900000');
END $$;

-- Related telemetry metadata must also come from closure-backed features.
DELETE FROM biohub.submission_feature_closure WHERE source_submission_feature_id IN (501,510,511);
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=600
   AND taxon_id='900000' AND eco_unit='A::1'), 'only closure-backed animals and units contribute';
END $$;
DELETE FROM biohub.submission_feature_closure WHERE source_submission_feature_id=500;
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM bcgw.wld_telemetry_public WHERE feature_id=600
   AND animal_id IS NULL AND device_key IS NULL AND taxon_id IS NULL AND sex IS NULL AND eco_unit IS NULL),
   'missing closure deployment leaves telemetry without related metadata';
END $$;

-- Scalar dates and coordinates reject duplicates rather than multiplying export rows.
SAVEPOINT duplicate_scalars;
INSERT INTO biohub.submission_feature_property_timestamp(submission_feature_id,feature_type_property_id,date_value,time_value)
VALUES (11,102,'2023-01-01',NULL);
DO $$ BEGIN
 BEGIN
   PERFORM date FROM bcgw.wld_incidental_public WHERE feature_id=11;
   RAISE EXCEPTION 'expected duplicate timestamp to fail';
 EXCEPTION WHEN cardinality_violation THEN NULL;
 END;
END $$;
ROLLBACK TO SAVEPOINT duplicate_scalars;
INSERT INTO biohub.submission_feature_property_number(submission_feature_id,feature_type_property_id,value)
VALUES (1,105,51.1234567890123456789),(1,105,52),(1,106,-121);
DO $$ BEGIN
 BEGIN
   PERFORM latitude FROM bcgw.wld_observations_public WHERE feature_id=1;
   RAISE EXCEPTION 'expected duplicate latitude to fail';
 EXCEPTION WHEN cardinality_violation THEN NULL;
 END;
END $$;
ROLLBACK TO SAVEPOINT duplicate_scalars;
