import { Prisma } from '@prisma/client';
import marketplaceService from '../services/marketplace.service.js';
import { uploadMarketplaceImage } from '../services/supabaseStorage.service.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const ALLOWED_SORT_OPTIONS = [
  'Newest',
  'Price: Low to High',
  'Price: High to Low',
  'Highest Rated',
];

class MarketplaceController {
  /**
   * Handle marketplace feed request
   * GET /api/marketplace?limit=20&cursor=123&category=Books&search=calculus&sort=Newest&maxPrice=50000
   */
  async getMarketplaceFeed(req, res) {
    try {
      const limit = req.query.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
      const cursor = req.query.cursor === undefined ? undefined : Number(req.query.cursor);
      const category = req.query.category ? String(req.query.category).trim() : undefined;
      const search = req.query.search ? String(req.query.search).trim() : undefined;
      const sort = req.query.sort ? String(req.query.sort).trim() : 'Newest';
      const maxPrice = req.query.maxPrice !== undefined ? Number(req.query.maxPrice) : undefined;
      const conditions = req.query.conditions;
      const minRating = req.query.minRating !== undefined ? Number(req.query.minRating) : undefined;
      const providerType = req.query.providerType ? String(req.query.providerType).trim() : undefined;

      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        return res.status(400).json({
          status: 'error',
          message: `limit must be a whole number between 1 and ${MAX_LIMIT}.`,
        });
      }

      if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 1)) {
        return res.status(400).json({
          status: 'error',
          message: 'cursor must be a positive whole number.',
        });
      }

      if (sort && !ALLOWED_SORT_OPTIONS.includes(sort)) {
        return res.status(400).json({
          status: 'error',
          message: `sort must be one of: ${ALLOWED_SORT_OPTIONS.join(', ')}`,
        });
      }

      const result = await marketplaceService.getMarketplaceFeed({
        limit,
        cursor,
        category,
        search,
        sort,
        maxPrice,
        conditions,
        minRating,
        providerType,
      });

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      console.error('Failed to load marketplace feed:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Marketplace service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading marketplace feed',
      });
    }
  }

  /**
   * Handle single product retrieval
   * GET /api/marketplace/:id
   */
  async getProductById(req, res) {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID must be a valid positive integer.',
        });
      }

      const product = await marketplaceService.getProductById(id);

      if (!product) {
        return res.status(404).json({
          status: 'error',
          message: `Product with ID ${id} was not found.`,
        });
      }

      return res.status(200).json({
        status: 'success',
        data: product,
      });
    } catch (error) {
      console.error('Failed to retrieve product:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Marketplace service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while retrieving product',
      });
    }
  }

  /**
   * Record a view from a marketplace product-card click
   * POST /api/marketplace/:id/view
   */
  async recordProductView(req, res) {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID must be a valid positive integer.',
        });
      }

      const result = await marketplaceService.recordProductView(id, req.user?.id || null);

      if (!result) {
        return res.status(404).json({
          status: 'error',
          message: `Product with ID ${id} was not found.`,
        });
      }

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      console.error('Failed to record marketplace product view:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to record product view.',
      });
    }
  }

  /**
   * Handle product listing creation
   * POST /api/marketplace
   */
  async createProduct(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({
          status: 'error',
          message: 'You must be logged in to post a product.',
        });
      }

      const createdProduct = await marketplaceService.createProduct(userId, req.body);

      return res.status(201).json({
        status: 'success',
        message: 'Product posted successfully!',
        data: createdProduct,
      });
    } catch (error) {
      console.error('Failed to create product:', error);
      return res.status(400).json({
        status: 'error',
        message: error.message || 'Failed to create product listing.',
      });
    }
  }

  /**
   * Edit an active listing or submit suspended changes for review.
   * PATCH /api/marketplace/:id
   */
  async updateProductDetails(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid marketplace listing ID.',
      });
    }

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({
        status: 'error',
        message: 'You must be logged in to edit a product.',
      });
    }

    try {
      const updatedProduct = await marketplaceService.updateProductDetails(
        id,
        userId,
        req.body || {}
      );

      return res.status(200).json({
        status: 'success',
        message: updatedProduct.status === 'active'
          ? 'Listing updated.'
          : 'Suspended listing submitted for admin review.',
        data: updatedProduct,
      });
    } catch (error) {
      console.error('Failed to update marketplace listing:', error);
      const statusCode = [400, 403, 404, 409].includes(error.statusCode)
        ? error.statusCode
        : 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Failed to update marketplace listing.',
      });
    }
  }

  /**
   * Upload a product image to Supabase Storage
   * POST /api/marketplace/images
   */
  async uploadProductImage(req, res) {
    if (!req.file) {
      return res.status(400).json({
        status: 'error',
        message: 'Select an image to upload.',
      });
    }

    try {
      const imageUrl = await uploadMarketplaceImage(req.user.id, req.file);
      return res.status(201).json({
        status: 'success',
        data: { imageUrl },
      });
    } catch (error) {
      console.error('Failed to upload marketplace image:', error.message);
      return res.status(error.statusCode || 502).json({
        status: 'error',
        message: error.message || 'Failed to upload image.',
      });
    }
  }

  /**
   * Handle fetching user's own listings
   * GET /api/marketplace/my-listings
   */
  async getPurchases(req, res) {
    try {
      const data = await marketplaceService.getPurchases(req.user.id);
      return res.status(200).json({ status: 'success', data });
    } catch (error) {
      console.error('Failed to load purchases:', error);
      return res.status(500).json({ status: 'error', message: 'Could not load purchased items.' });
    }
  }

  async getMyListings(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({
          status: 'error',
          message: 'You must be logged in to view your listings.',
        });
      }

      const listings = await marketplaceService.getMyListings(userId);

      return res.status(200).json({
        status: 'success',
        data: listings,
      });
    } catch (error) {
      console.error('Failed to retrieve user listings:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to retrieve your product listings.',
      });
    }
  }

  /**
   * Handle fetching authenticated user's favorite products
   * GET /api/marketplace/favorites
   */
  async getMyFavorites(req, res) {
    try {
      const favorites = await marketplaceService.getMyFavorites(req.user.id);
      return res.status(200).json({ status: 'success', data: favorites });
    } catch (error) {
      console.error('Failed to retrieve user favorites:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to retrieve your favorite products.',
      });
    }
  }

  /**
   * Handle checking whether the authenticated user favorited a product
   * GET /api/marketplace/favorites/:id
   */
  async getFavoriteStatus(req, res) {
    try {
      const productId = Number(req.params.id);
      if (!Number.isInteger(productId) || productId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID must be a valid positive integer.',
        });
      }

      const isFavorite = await marketplaceService.isFavorite(req.user.id, productId);
      return res.status(200).json({ status: 'success', data: { isFavorite } });
    } catch (error) {
      console.error('Failed to check favorite status:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to check favorite status.',
      });
    }
  }

  /**
   * Handle adding a product to the authenticated user's favorites
   * POST /api/marketplace/favorites/:id
   */
  async addFavorite(req, res) {
    try {
      const productId = Number(req.params.id);
      if (!Number.isInteger(productId) || productId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID must be a valid positive integer.',
        });
      }

      const added = await marketplaceService.addFavorite(req.user.id, productId);
      if (!added) {
        return res.status(404).json({
          status: 'error',
          message: 'Product not found.',
        });
      }

      return res.status(200).json({
        status: 'success',
        data: { isFavorite: true },
      });
    } catch (error) {
      console.error('Failed to add favorite:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to add product to favorites.',
      });
    }
  }

  /**
   * Handle removing a product from the authenticated user's favorites
   * DELETE /api/marketplace/favorites/:id
   */
  async removeFavorite(req, res) {
    try {
      const productId = Number(req.params.id);
      if (!Number.isInteger(productId) || productId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID must be a valid positive integer.',
        });
      }

      await marketplaceService.removeFavorite(req.user.id, productId);
      return res.status(200).json({
        status: 'success',
        data: { isFavorite: false },
      });
    } catch (error) {
      console.error('Failed to remove favorite:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to remove product from favorites.',
      });
    }
  }

  /**
   * Handle fetching buyer candidates for a listing
   * GET /api/marketplace/:id/buyers
   */
  async getBuyerCandidates(req, res) {
    try {
      const id = Number(req.params.id);
      const userId = req.user?.id;

      if (!id) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID is required.',
        });
      }

      const candidates = await marketplaceService.getProductBuyersCandidates(id, userId);

      return res.status(200).json({
        status: 'success',
        data: candidates,
      });
    } catch (error) {
      console.error('Failed to retrieve buyer candidates:', error);
      return res.status(400).json({
        status: 'error',
        message: error.message || 'Failed to retrieve buyer candidates.',
      });
    }
  }

  /**
   * Handle updating product status
   * PATCH /api/marketplace/:id/status
   */
  async updateProductStatus(req, res) {
    try {
      const id = Number(req.params.id);
      const userId = req.user?.id;
      const { status, buyerId } = req.body;

      if (!id || !status) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID and status are required.',
        });
      }

      const updated = await marketplaceService.updateProductStatus(id, userId, status, buyerId);
      const { reviewNotification, ...product } = updated;
      const io = req.app.get('io');
      io?.to(`user:${userId}`).emit('marketplace:status', { id, status: product.status });
      if (reviewNotification && io) {
        io.to(`user:${reviewNotification.recipientId}`).emit('notification:new', reviewNotification);
      }

      return res.status(200).json({
        status: 'success',
        message: 'Product status updated successfully.',
        data: product,
      });
    } catch (error) {
      console.error('Failed to update product status:', error);
      return res.status(400).json({
        status: 'error',
        message: error.message || 'Failed to update product status.',
      });
    }
  }

  /**
   * Handle deleting a product
   * DELETE /api/marketplace/:id
   */
  async deleteProduct(req, res) {
    try {
      const id = Number(req.params.id);
      const userId = req.user?.id;

      if (!id) {
        return res.status(400).json({
          status: 'error',
          message: 'Product ID is required.',
        });
      }

      const result = await marketplaceService.deleteProduct(id, userId);

      return res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      console.error('Failed to delete product:', error);
      return res.status(400).json({
        status: 'error',
        message: error.message || 'Failed to delete product.',
      });
    }
  }

  /**
   * Handle marketplace categories retrieval
   * GET /api/marketplace/categories
   */
  async getCategories(req, res) {
    try {
      const categories = await marketplaceService.getCategories();

      return res.status(200).json({
        status: 'success',
        data: categories,
      });
    } catch (error) {
      console.error('Failed to retrieve categories:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Database service is temporarily unavailable.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while retrieving categories',
      });
    }
  }
}

export default new MarketplaceController();
