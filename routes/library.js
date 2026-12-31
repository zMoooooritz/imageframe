// The photos page and the API for its folders and images
const express = require('express');
const fs = require('fs');
const multer = require('multer');
const createError = require('http-errors');
const config = require('../util/config');
const storage = require('../util/storage');
const scheduler = require('../util/scheduler');

const router = express.Router();

const upload = multer({
    dest: config.getTmpImagePath(),
    limits: { fileSize: 32 * 1024 * 1024, files: 1 },
    fileFilter(req, file, cb) {
        if (file.mimetype === 'image/png' || file.mimetype === 'image/jpeg') {
            return cb(null, true);
        }
        cb(createError(415, 'Unsupported image type'));
    },
});

const ERROR_MESSAGES = {
    400: 'RequestInvalid',
    404: 'DirectoryMissing',
    409: 'DirectoryExists',
    413: 'UploadTooLarge',
    415: 'UploadUnsupportedType',
    422: 'UploadInvalidImage',
};

router.get('/image', (req, res) => {
    res.render('image', {
        title: res.__('Photos'),
        page: 'library',
        images: storage.readLibrary(),
    });
});

// Deleting many images at once sends a long list of names
router.use('/folders', express.json({ limit: '1mb' }));

router.post('/folders', (req, res) => {
    storage.createFolder(req.body?.name);
    res.status(201).end();
});

router.route('/folders/:folder')
    .patch(async (req, res) => {
        const { folder } = req.params;
        const name = req.body?.name;
        storage.renameFolder(folder, name);
        await scheduler.replaceFolder(folder, name);
        res.status(204).end();
    })
    .delete(async (req, res) => {
        const { folder } = req.params;
        storage.deleteFolder(folder);
        await scheduler.replaceFolder(folder);
        res.status(204).end();
    });

router.route('/folders/:folder/images')
    .get((req, res) => {
        storage.requireFolder(req.params.folder);
        res.json(storage.listImages(req.params.folder));
    })
    .post(upload.single('image'), async (req, res) => {
        if (!req.file) {
            return res.status(400).json({ error: res.__('UploadNoFile') });
        }
        try {
            const name = await storage.addImage(req.params.folder, req.file.path, req.file.originalname);
            res.status(201).json({ name });
        } finally {
            fs.rmSync(req.file.path, { force: true });
        }
    })
    .delete((req, res) => {
        storage.deleteImages(req.params.folder, req.body?.names);
        res.status(204).end();
    });

router.route('/folders/:folder/images/:image')
    .get((req, res) => {
        const { folder, image } = req.params;
        storage.requireImage(folder, image);
        res.sendFile(image, { root: storage.getFolderPath(folder) });
    })
    .patch(async (req, res) => {
        const { folder, image } = req.params;
        await storage.transformImage(folder, image, req.body);
        res.status(204).end();
    });

router.get('/folders/:folder/thumbnails/:image', async (req, res) => {
    const thumbnailPath = await storage.getThumbnailPath(req.params.folder, req.params.image);
    res.sendFile(thumbnailPath, { dotfiles: 'allow' });
});

router.use('/folders', (error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    const status = error instanceof multer.MulterError
        ? error.code === 'LIMIT_FILE_SIZE' ? 413 : 400
        : error.status || 500;
    if (status >= 500) {
        console.error('Photo library request failed:', error);
    }
    res.status(status).json({ error: res.__(ERROR_MESSAGES[status] || 'ServerError') });
});

module.exports = router;
