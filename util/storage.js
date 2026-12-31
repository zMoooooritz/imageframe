const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const createError = require('http-errors')
const config = require('./config')
const sharp = require('sharp')

const WIDTH = 1920;
const HEIGHT = 1080;
// Leaves room for the duplicate suffix and extension within the 255 byte file system limit
const MAX_BASE_NAME_LENGTH = 200;
const PATH_CHARACTERS = /[/\\\0]/;
// The folder name field in views/image.pug has the same rule
const NEW_FOLDER_NAME = /^[a-zA-Z0-9_-]{1,200}$/;

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const isUnchanged = (before, after) => before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs;

class Storage {

    constructor() {
        this.imageQueue = Promise.resolve();
    }

    // Names come from requests: they must neither leave their parent folder nor address hidden files
    isSafeName(name) {
        return typeof name === 'string'
            && name.length > 0
            && !name.startsWith('.')
            && !PATH_CHARACTERS.test(name);
    }

    getFolderPath(folder) {
        if (!this.isSafeName(folder)) {
            throw createError(400, 'Invalid folder name');
        }
        return path.join(config.getFoldersPath(), folder);
    }

    getImagePath(folder, image) {
        if (!this.isSafeName(image)) {
            throw createError(400, 'Invalid image name');
        }
        return path.join(this.getFolderPath(folder), image);
    }

    getRegularFileStat(filePath) {
        const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
        return stats?.isFile() ? stats : null;
    }

    folderExists(folder) {
        return this.isSafeName(folder)
            && !!fs.lstatSync(this.getFolderPath(folder), { throwIfNoEntry: false })?.isDirectory();
    }

    requireFolder(folder) {
        if (!this.folderExists(folder)) {
            throw createError(404, 'Folder not found');
        }
        return this.getFolderPath(folder);
    }

    requireImage(folder, image) {
        this.requireFolder(folder);
        const stats = this.getRegularFileStat(this.getImagePath(folder, image));
        if (!stats) {
            throw createError(404, 'Image not found');
        }
        return stats;
    }

    assertNewFolderName(name) {
        if (typeof name !== 'string' || !NEW_FOLDER_NAME.test(name)) {
            throw createError(400, 'Invalid folder name');
        }
        if (fs.existsSync(this.getFolderPath(name))) {
            throw createError(409, 'Folder already exists');
        }
    }

    createFolder(name) {
        this.assertNewFolderName(name);
        fs.mkdirSync(this.getFolderPath(name));
    }

    renameFolder(folder, newName) {
        const folderPath = this.requireFolder(folder);
        // Renaming onto an empty folder would silently replace it
        this.assertNewFolderName(newName);
        fs.renameSync(folderPath, this.getFolderPath(newName));
    }

    deleteFolder(folder) {
        fs.rmSync(this.requireFolder(folder), { recursive: true });
    }

    // Hidden entries are thumbnails, unfinished uploads, or leftovers of other systems
    listEntries(directory, isWanted) {
        return fs.readdirSync(directory, { withFileTypes: true })
            .filter((entry) => isWanted(entry) && !entry.name.startsWith('.'))
            .map((entry) => entry.name);
    }

    listFolders() {
        return this.listEntries(config.getFoldersPath(), (entry) => entry.isDirectory());
    }

    listImages(folder) {
        if (!this.folderExists(folder)) {
            return [];
        }
        return this.listEntries(this.getFolderPath(folder), (entry) => entry.isFile());
    }

    summarizeFolders() {
        return this.listFolders().map((name) => {
            const images = this.listImages(name);
            return { name, count: images.length, cover: images[0] };
        });
    }

    readLibrary() {
        return Object.fromEntries(this.listFolders().map((folder) => [folder, this.listImages(folder)]));
    }

    queueImageProcessing(processImage) {
        const operation = this.imageQueue.then(processImage);
        this.imageQueue = operation.catch(() => {});
        return operation;
    }

    addImage(folder, sourcePath, originalName) {
        return this.queueImageProcessing(() => this.convertAndStore(folder, sourcePath, originalName));
    }

    getThumbnailDirectory(folder, image) {
        return path.join(this.getFolderPath(folder), '.thumbnails', hash(image));
    }

    async getThumbnailPath(folder, image) {
        const sourceStats = this.requireImage(folder, image);
        const sourcePath = this.getImagePath(folder, image);
        const version = hash(`${sourceStats.size}:${sourceStats.mtimeMs}:${sourceStats.ctimeMs}`).slice(0, 16);
        const thumbnailDirectory = this.getThumbnailDirectory(folder, image);
        const thumbnailPath = path.join(thumbnailDirectory, version + '.jpg');
        if (this.getRegularFileStat(thumbnailPath)) {
            return thumbnailPath;
        }

        await this.queueImageProcessing(async () => {
            if (this.getRegularFileStat(thumbnailPath)
                || !isUnchanged(sourceStats, this.requireImage(folder, image))) {
                return;
            }

            fs.mkdirSync(thumbnailDirectory, { recursive: true });
            sharp.cache(false);
            let thumbnail;
            try {
                thumbnail = await sharp(sourcePath)
                    .rotate()
                    .resize({
                        width: 480,
                        height: 270,
                        fit: sharp.fit.inside,
                        withoutEnlargement: true,
                    })
                    .jpeg({ quality: 75 })
                    .toBuffer();
            } catch {
                throw createError(422, 'Unable to create image thumbnail');
            }

            const temporaryPath = path.join(thumbnailDirectory, '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
            try {
                fs.writeFileSync(temporaryPath, thumbnail, { flag: 'wx' });
                fs.renameSync(temporaryPath, thumbnailPath);
            } finally {
                fs.rmSync(temporaryPath, { force: true });
            }
        });

        if (!isUnchanged(sourceStats, this.requireImage(folder, image))) {
            return this.getThumbnailPath(folder, image);
        }
        return thumbnailPath;
    }

    async convertAndStore(folder, sourcePath, originalName) {
        this.requireFolder(folder);

        sharp.cache(false);

        const baseName = path.basename(originalName, path.extname(originalName))
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, MAX_BASE_NAME_LENGTH)
            .replace(/^_+|_+$/g, '') || 'image';
        let output;
        try {
            output = await sharp(sourcePath)
                .rotate()
                .resize({
                    width: WIDTH,
                    height: HEIGHT,
                    fit: sharp.fit.contain,
                    background: { r: 0, g: 0, b: 0 },
                })
                .jpeg({ quality: 90 })
                .toBuffer();
        } catch {
            throw createError(422, 'Invalid image file');
        }

        // The folder may have been renamed or deleted during the conversion
        const folderPath = this.requireFolder(folder);
        const digest = hash(output);
        const temporaryPath = path.join(folderPath, '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
        try {
            fs.writeFileSync(temporaryPath, output, { flag: 'wx' });
            for (let suffix = 0; ; suffix += 1) {
                const name = baseName + (suffix ? '-' + suffix : '') + '.jpg';
                const destination = path.join(folderPath, name);
                const destinationStat = fs.lstatSync(destination, { throwIfNoEntry: false });
                if (destinationStat) {
                    if (destinationStat.isFile() && hash(fs.readFileSync(destination)) === digest) {
                        return name;
                    }
                    continue;
                }

                fs.renameSync(temporaryPath, destination);
                return name;
            }
        } finally {
            fs.rmSync(temporaryPath, { force: true });
        }
    }

    async transformImage(folder, image, options) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw createError(400, 'Invalid image transform');
        }
        const { rotate = 0, flipHorizontal = false, flipVertical = false } = options;
        if (typeof rotate !== 'number'
            || !Number.isInteger(rotate)
            || rotate % 90 !== 0
            || typeof flipHorizontal !== 'boolean'
            || typeof flipVertical !== 'boolean') {
            throw createError(400, 'Invalid image transform');
        }

        const normalizedRotate = ((rotate % 360) + 360) % 360;
        this.requireImage(folder, image);
        if (normalizedRotate === 0 && !flipHorizontal && !flipVertical) {
            return;
        }

        await this.queueImageProcessing(async () => {
            this.requireImage(folder, image);
            const imagePath = this.getImagePath(folder, image);
            sharp.cache(false);
            const input = fs.readFileSync(imagePath);

            let output;
            try {
                let pipeline = sharp(input).autoOrient();
                if (flipHorizontal) {
                    pipeline = pipeline.flop();
                }
                if (flipVertical) {
                    pipeline = pipeline.flip();
                }
                if (normalizedRotate !== 0) {
                    pipeline = pipeline.rotate(normalizedRotate);
                }
                pipeline = path.extname(image).toLowerCase() === '.png'
                    ? pipeline.png()
                    : pipeline.jpeg({ quality: 90 });
                output = await pipeline.toBuffer();
            } catch {
                throw createError(422, 'Invalid image file');
            }

            // The image or folder may have been deleted or renamed during processing
            this.requireImage(folder, image);
            const temporaryPath = path.join(path.dirname(imagePath), '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
            try {
                fs.writeFileSync(temporaryPath, output, { flag: 'wx' });
                fs.renameSync(temporaryPath, imagePath);
            } finally {
                fs.rmSync(temporaryPath, { force: true });
            }
            fs.rmSync(this.getThumbnailDirectory(folder, image), { recursive: true, force: true });
        });
    }

    deleteImages(folder, images) {
        if (!Array.isArray(images)) {
            throw createError(400, 'Invalid image list');
        }
        this.requireFolder(folder);
        // Rejects the whole request before the first file is gone
        const imagePaths = images.map((image) => this.getImagePath(folder, image));
        images.forEach((image, index) => {
            // An image deleted elsewhere must not keep the remaining ones from being deleted
            fs.rmSync(imagePaths[index], { force: true });
            fs.rmSync(this.getThumbnailDirectory(folder, image), { recursive: true, force: true });
        });
    }

}

const storage = new Storage();
module.exports = storage
