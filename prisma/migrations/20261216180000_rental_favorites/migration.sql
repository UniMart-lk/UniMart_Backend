CREATE TABLE `rental_favorites` (
    `user_id` INTEGER NOT NULL,
    `rental_listing_id` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`user_id`, `rental_listing_id`),
    INDEX `rental_favorites_rental_listing_id_idx` (`rental_listing_id`),
    CONSTRAINT `rental_favorites_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `rental_favorites_rental_listing_id_fkey` FOREIGN KEY (`rental_listing_id`) REFERENCES `rental_listings`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
