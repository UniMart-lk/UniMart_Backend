CREATE TABLE `marketplace_favorites` (
    `user_id` INTEGER NOT NULL,
    `product_id` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`user_id`, `product_id`),
    INDEX `marketplace_favorites_product_id_idx`(`product_id`),
    CONSTRAINT `marketplace_favorites_user_id_fkey`
      FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `marketplace_favorites_product_id_fkey`
      FOREIGN KEY (`product_id`) REFERENCES `marketplace_products`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
