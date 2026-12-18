CREATE TABLE tv_lists (device TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(device,id));
--> statement-breakpoint
CREATE TABLE tv_settings (id INTEGER PRIMARY KEY, config TEXT NOT NULL);
