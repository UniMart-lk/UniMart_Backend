import multer from 'multer';

const allowedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

const parseImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    if (!allowedImageTypes.has(file.mimetype)) {
      callback(new Error('Choose a JPEG, PNG, or WebP image.'));
      return;
    }
    callback(null, true);
  },
}).single('image');

function parseImage(req, res, next, label) {
  parseImageUpload(req, res, (error) => {
    if (!error) {
      next();
      return;
    }

    const statusCode = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    res.status(statusCode).json({
      status: 'error',
      message:
        statusCode === 413
          ? `${label} must be 8 MB or smaller.`
          : error.message || 'Invalid image upload.',
    });
  });
}

export function parseMarketplaceImage(req, res, next) {
  parseImage(req, res, next, 'Images');
}

export function parseProfilePhoto(req, res, next) {
  parseImage(req, res, next, 'Profile photos');
}

export function parseChatImage(req, res, next) {
  parseImage(req, res, next, 'Chat images');
}
