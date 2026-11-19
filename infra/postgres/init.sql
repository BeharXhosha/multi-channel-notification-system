-- Një instancë Postgres, katër baza, katër përdorues (ADR-005).
-- Çdo përdorues lidhet vetëm me bazën e vet: CONNECT hiqet nga PUBLIC.
-- Fjalëkalimet janë vetëm për zhvillim lokal.

CREATE USER intake  WITH PASSWORD 'intake_dev';
CREATE USER router  WITH PASSWORD 'router_dev';
CREATE USER workers WITH PASSWORD 'workers_dev';
CREATE USER dlq     WITH PASSWORD 'dlq_dev';

CREATE DATABASE intake  OWNER intake;
CREATE DATABASE router  OWNER router;
CREATE DATABASE workers OWNER workers;
CREATE DATABASE dlq     OWNER dlq;

REVOKE CONNECT ON DATABASE intake  FROM PUBLIC;
REVOKE CONNECT ON DATABASE router  FROM PUBLIC;
REVOKE CONNECT ON DATABASE workers FROM PUBLIC;
REVOKE CONNECT ON DATABASE dlq     FROM PUBLIC;

GRANT CONNECT ON DATABASE intake  TO intake;
GRANT CONNECT ON DATABASE router  TO router;
GRANT CONNECT ON DATABASE workers TO workers;
GRANT CONNECT ON DATABASE dlq     TO dlq;
