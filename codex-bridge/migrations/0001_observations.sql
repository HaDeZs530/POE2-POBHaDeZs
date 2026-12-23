-- One row per companion session. Only the newest session of each device keeps its observation;
-- older rows stay as empty markers so an old session can never be replayed.
CREATE TABLE observations (
	id INTEGER PRIMARY KEY,
	device TEXT NOT NULL,
	session TEXT NOT NULL,
	sequence INTEGER NOT NULL,
	received_at INTEGER NOT NULL,
	body TEXT,
	UNIQUE (device, session)
);

CREATE TRIGGER retire_older_sessions AFTER INSERT ON observations
BEGIN
	UPDATE observations SET body = NULL WHERE device = NEW.device AND id < NEW.id AND body IS NOT NULL;
END;
