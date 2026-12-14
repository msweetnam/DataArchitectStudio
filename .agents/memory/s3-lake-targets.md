---
name: S3 lake targets (Athena, EMR)
description: Platform constraints behind the Athena/EMR generators and lint
---
- Athena Iceberg CREATE TABLE rejects custom TBLPROPERTIES and table COMMENT, so keys/notes go in SQL comments there; EMR Spark can carry them as TBLPROPERTIES.
- Parquet/ORC (Hive-style) tables must list partition columns only in PARTITIONED BY, never in the column list; Iceberg transforms are Iceberg-only.
- Athena uses singular transforms (day(col)), Spark uses plural (days(col)).
**Why:** these are engine rules that break DDL if ignored.
**How to apply:** any change to S3 lake output or table options.
