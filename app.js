const createError = require('http-errors');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cookieParser = require('cookie-parser');
const logger = require('morgan');
const favicon = require('serve-favicon');
const i18n = require('i18n');

global.__repo = "imageframe";
global.__owner = "zMoooooritz";

var i18nConfig = {
    locales: ['en', 'de'],
    fallbacks: { nl: 'de', 'de-*': 'de' },
    defaultLocale: 'en',
    directory: path.join(__dirname, 'locales'),
    register: global,
    autoReload: true,
    updateFiles: false,
}

global.__projectBase = path.resolve(__dirname);
if (process.env.NODE_ENV === 'development') {
    global.__dataBase = path.join(os.homedir(), global.__repo);
} else {
    global.__dataBase = os.homedir();
}

const config = require('./util/config');
const system = require('./util/system');
const data = require('./util/data');
const slideshow = require('./util/slideshow');
const scheduler = require('./util/scheduler');

const indexRouter = require('./routes/index');
const libraryRouter = require('./routes/library');
const slideRouter = require('./routes/slide');
const screenRouter = require('./routes/screen');
const powerRouter = require('./routes/power');
const automationRouter = require('./routes/automation');
const softwareRouter = require('./routes/software');
const logsRouter = require('./routes/logs');
const systemRouter = require('./routes/system');

global.__version = system.getInstalledVersion()

const app = express();

i18n.configure(i18nConfig);

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'pug');

// directory structure setup
fs.mkdirSync(config.getFoldersPath(), { recursive: true });
// Remove uploads left behind by an interrupted restart.
fs.rmSync(config.getTmpImagePath(), { recursive: true, force: true });
fs.mkdirSync(config.getTmpImagePath(), { recursive: true });
fs.mkdirSync(config.getSettingsPath(), { recursive: true });

if (process.env.NODE_ENV === 'development') {
    var accessLogStream = fs.createWriteStream(config.getLogsPath(), { flags: 'a' })
    app.use(logger('tiny', {
        skip: function(req, res) { return res.statusCode < 400 },
        stream: accessLogStream,
    }));
    app.use(logger('dev'));
} else {
    app.use(logger('tiny', {
        skip: function(req, res) { return res.statusCode < 400 }
    }));
}
app.use(cookieParser());
app.use(i18n.init);
// Deleting many images at once sends a long list of names; /folders parses JSON inside libraryRouter so parse errors return JSON
const parseJson = express.json({ limit: '1mb' });
app.use((req, res, next) => (req.path === '/folders' || req.path.startsWith('/folders/')
    ? next()
    : parseJson(req, res, next)));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets/vendor/bootstrap/js', express.static(
    path.join(__dirname, 'node_modules', 'bootstrap', 'dist', 'js')));
app.use('/assets/vendor/bootstrap/css', express.static(
    path.join(__dirname, 'node_modules', 'bootstrap', 'dist', 'css')));
app.use('/assets/vendor/jquery', express.static(
    path.join(__dirname, 'node_modules', 'jquery', 'dist')));
app.use('/assets/vendor/bootstrap/css', express.static(
    path.join(__dirname, 'node_modules', 'bootstrap-icons', 'font')));
app.use('/assets/vendor/viewerjs', express.static(
    path.join(__dirname, 'node_modules', 'viewerjs', 'dist')));
app.use(favicon(path.join(__dirname, 'public', 'images', 'favicon.svg')));

if (process.env.NODE_ENV === 'development') {
    // The picture reported by the fbi simulator is not part of the photo library
    app.get('/folders/Demo/images/placeholder.svg', (req, res) => {
        res.sendFile('placeholder.svg', { root: path.join(__dirname, 'public', 'images') });
    });

    // Lets the simulated slideshow play right away. A scheduled one replaces it, whichever starts first
    data.ModeSlide.Configuration().then((cfg) => {
        if (!slideshow.isActive) {
            slideshow.start(cfg);
        }
    }).catch((error) => console.error('Failed to start the simulated slideshow:', error));
}

app.use('/', indexRouter);
app.use('/', libraryRouter);
app.use('/slide', slideRouter);
app.use('/screen', screenRouter);
app.use('/power', powerRouter);
app.use('/automation', automationRouter);
app.use('/software', softwareRouter);
app.use('/logs', logsRouter);
app.use('/system', systemRouter);

app.use(function(req, res, next) {
    next(createError(404, res.__('NotFound')));
});

app.use(function(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }
    res.locals.message = err.message;
    res.locals.error = req.app.get('env') === 'development' ? err : { status: err.status };

    res.status(err.status || 500);
    res.render('error', { title: res.__('Error') });
});

// Not awaited: the web interface must stay reachable even if the holiday API is slow or scheduling fails
scheduler.init().catch((error) => console.error('Failed to initialize scheduler:', error));

module.exports = app;
