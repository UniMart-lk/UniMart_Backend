-- CreateTable
CREATE TABLE `rental_listing_terms` (
    `rental_listing_id` INTEGER NOT NULL,
    `security_deposit` DECIMAL(10, 2) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`rental_listing_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `rental_listing_terms` ADD CONSTRAINT `rental_listing_terms_rental_listing_id_fkey` FOREIGN KEY (`rental_listing_id`) REFERENCES `rental_listings`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

