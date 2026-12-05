ALTER TABLE scan.raw_images DROP CONSTRAINT raw_images_status_check;
--> statement-breakpoint
ALTER TABLE scan.raw_images ADD CONSTRAINT raw_images_status_check CHECK (status IN ('pending', 'decoded', 'duplicate', 'corrupt', 'resolved'));
--> statement-breakpoint
ALTER TABLE scan.raw_images ADD COLUMN duplicate_of text;
