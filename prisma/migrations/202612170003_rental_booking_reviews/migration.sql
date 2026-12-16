ALTER TABLE reviews ADD COLUMN rental_listing_id INT NULL;
ALTER TABLE rental_bookings ADD COLUMN reviewed_at DATETIME(3) NULL;

-- Previously transaction_id identified the rental listing. Preserve the listing for reporting.
UPDATE reviews SET rental_listing_id = transaction_id WHERE transaction_type = 'RENTAL';

-- Associate each existing review with the last matching completion before its submission.
UPDATE reviews r
JOIN rental_bookings b ON b.user_id = r.user_id AND b.rental_listing_id = r.rental_listing_id
  AND b.status = 'COMPLETED' AND b.updated_at <= r.created_at
LEFT JOIN rental_bookings newer ON newer.user_id = b.user_id AND newer.rental_listing_id = b.rental_listing_id
  AND newer.status = 'COMPLETED' AND newer.updated_at <= r.created_at
  AND (newer.updated_at > b.updated_at OR (newer.updated_at = b.updated_at AND newer.id > b.id))
SET r.transaction_id = b.id
WHERE r.transaction_type = 'RENTAL' AND newer.id IS NULL;

UPDATE rental_bookings b JOIN reviews r ON r.transaction_type = 'RENTAL'
  AND r.transaction_id = b.id AND r.user_id = b.user_id AND r.rental_listing_id = b.rental_listing_id
SET b.reviewed_at = r.created_at WHERE b.status = 'COMPLETED';
