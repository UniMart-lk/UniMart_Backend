import multer from 'multer';
import { MAX_EVIDENCE_SIZE } from '../services/verificationStorage.service.js';

const parse = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_EVIDENCE_SIZE, files: 1, fields: 1, fieldSize: 65536 },
}).single('evidence');

export function parseProfileUpdate(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  parse(req, res, error => {
    if (error?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ status: 'error', message: 'Choose a document up to 8 MB.' });
    }
    if (error || !req.file) {
      return res.status(400).json({ status: 'error', message: 'Select one verification document.' });
    }
    try {
      const profile = JSON.parse(req.body.profile);
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error();
      req.body = profile;
    } catch {
      return res.status(400).json({ status: 'error', message: 'Invalid profile data.' });
    }
    next();
  });
}
