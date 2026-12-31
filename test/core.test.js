const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const i18n = require('i18n');

const testDirectory = path.join(os.tmpdir(), `imageframe-tests-${process.pid}`);
global.__dataBase = testDirectory;
global.__projectBase = testDirectory;

const kvStore = require('../util/kvstore');
const data = require('../util/data');
const dateHelper = require('../util/datehelper');
const FbiSimulator = require('../util/fbisimulator');
const logsRouter = require('../routes/logs');
const logsApp = express().use('/logs', logsRouter);

// Returns the base URL of a server that is closed when the test ends
async function serve(t, app) {
    const server = await new Promise((resolve, reject) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
        instance.once('error', reject);
    });
    t.after(() => new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

test('slide settings preserve a zero transition and reject out-of-range values', () => {
    const settings = data.ModeSlide.FromData({
        SLIDE_IMAGE_TIME: '30',
        SLIDE_TRANSITION_TIME: '0',
    });

    assert.equal(settings.timePerSlide, 30);
    assert.equal(settings.transitionTime, 0);

    const invalidSettings = data.ModeSlide.FromData({
        SLIDE_IMAGE_TIME: '0',
        SLIDE_TRANSITION_TIME: '1001',
    });
    assert.equal(invalidSettings.timePerSlide, 30);
    assert.equal(invalidSettings.transitionTime, 200);
});

test('saved slide settings retain a zero transition', async (t) => {
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    t.after(() => fs.rm(testDirectory, { recursive: true, force: true }));

    kvStore.set('defaults', { slide: { timePerSlide: 30, transitionTime: 0 } });
    await kvStore.save();

    const settings = await data.ModeSlide.Configuration();
    assert.equal(settings.transitionTime, 0);
});

test('key-value store saves atomically and restores saved values', async (t) => {
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    t.after(() => fs.rm(testDirectory, { recursive: true, force: true }));

    kvStore.set('automation', [{ name: 'evening' }]);
    await kvStore.save();
    kvStore.set('automation', []);
    await kvStore.load();

    assert.deepEqual(kvStore.get('automation'), [{ name: 'evening' }]);
    assert.deepEqual(await fs.readdir(path.join(testDirectory, 'settings')), ['kvstore.json']);
});

test('key-value store reports corrupt data without replacing in-memory state', async (t) => {
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    await fs.writeFile(path.join(testDirectory, 'settings', 'kvstore.json'), '{invalid', 'utf-8');
    t.after(() => fs.rm(testDirectory, { recursive: true, force: true }));

    kvStore.set('preserved', true);
    await assert.rejects(kvStore.load(), /Unable to parse key-value store/);
    assert.equal(kvStore.get('preserved'), true);
});

test('concurrent key-value updates preserve both changes', async (t) => {
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    t.after(() => fs.rm(testDirectory, { recursive: true, force: true }));

    await kvStore.update((settings) => {
        settings.defaults = {};
    });

    await Promise.all([
        kvStore.update(async (settings) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            settings.defaults.slide = { transitionTime: 0 };
        }),
        kvStore.update((settings) => {
            settings.automation = [{ name: 'evening' }];
        }),
    ]);
    await kvStore.load();

    assert.deepEqual(kvStore.get('defaults'), { slide: { transitionTime: 0 } });
    assert.deepEqual(kvStore.get('automation'), [{ name: 'evening' }]);
});

test('fbi simulator advances on its own and follows the player commands', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const reports = [];
    const simulator = new FbiSimulator((status) => reports.push(status));
    t.after(() => simulator.stop());
    const latest = () => reports.at(-1);

    simulator.start({ secondsPerImage: 5, totalImages: 3, statusline: false });
    assert.equal(latest().statusline, false);
    t.mock.timers.tick(5000);
    assert.equal(latest().image_number, 2);

    simulator.send('prev');
    simulator.send('prev');
    assert.equal(latest().image_number, 3);
    assert.equal(latest().paused, true);
    t.mock.timers.tick(60000);
    assert.equal(latest().image_number, 3);

    simulator.send('pause');
    t.mock.timers.tick(5000);
    assert.equal(latest().image_number, 1);

    simulator.stop();
    const reportCount = reports.length;
    simulator.send('next');
    t.mock.timers.tick(5000);
    assert.equal(reports.length, reportCount);
});

test('playback outlook tells when the slideshow ends and what follows', () => {
    const makeSchedule = (name, startHour, hours) => ({
        name,
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: { monday: true },
            holidays: 'ignore',
            startTime: { hours: startHour, minutes: 0 },
            hours,
            minutes: 0,
        },
    });
    const at = (hour) => new Date(2026, 0, 5, hour);
    const summarize = (slot) => slot && [
        slot.event.scheduleName || 'manual',
        ...(slot.start ? [slot.start.getHours()] : []),
        slot.end?.getHours() ?? null,
    ];
    const outlook = (schedules, options) => {
        const { current, next } = dateHelper.getPlaybackOutlook(schedules, {
            holidayDates: [],
            now: at(12),
            ...options,
        });
        return [summarize(current), summarize(next)];
    };
    const evening = [makeSchedule('evening', 18, 2)];
    const allDay = [makeSchedule('all day', 10, 10)];

    assert.deepEqual(outlook(evening, { playing: null }), [null, ['evening', 18, 20]]);
    // A scheduled start takes over an endless manual slideshow
    assert.deepEqual(outlook(evening, { playing: {} }), [['manual', 18], ['evening', 18, 20]]);
    assert.deepEqual(
        outlook(evening, { playing: {}, manualStop: at(15) }),
        [['manual', 15], ['evening', 18, 20]]
    );
    // A timed manual slideshow hands back to the schedule it interrupted
    assert.deepEqual(
        outlook(allDay, { playing: {}, manualStop: at(15) }),
        [['manual', 15], ['all day', 15, 20]]
    );
    assert.deepEqual(outlook([], { playing: {} }), [['manual', null], null]);
});

test('upcoming windows keep their start and end when they cross the edges of the preview', async (t) => {
    t.mock.method(dateHelper, 'getHolidayCalendar', async () => ({ dates: [], available: true }));
    const schedule = {
        name: 'late',
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: { monday: true },
            holidays: 'ignore',
            startTime: { hours: 23, minutes: 0 },
            hours: 2,
            minutes: 0,
        },
    };

    // Monday 23:30, so one window is running and the last one ends after the seven days
    const { windows } = await dateHelper.getUpcomingWindows([schedule], new Date(2026, 0, 5, 23, 30));

    assert.deepEqual(windows, [
        { start: new Date(2026, 0, 5, 23), end: new Date(2026, 0, 6, 1), name: 'late' },
        { start: new Date(2026, 0, 12, 23), end: new Date(2026, 0, 13, 1), name: 'late' },
    ]);
});

test('schedule preview groups windows by day in 24-hour time', async (t) => {
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const automationRouter = require('../routes/automation');
    if (previousEnvironment === undefined) {
        delete process.env.NODE_ENV;
    } else {
        process.env.NODE_ENV = previousEnvironment;
    }

    i18n.configure({
        locales: ['en', 'de'],
        defaultLocale: 'en',
        directory: path.join(__dirname, '../locales'),
        updateFiles: false,
    });
    const tomorrow = (hours, days = 1) => {
        const date = new Date();
        date.setDate(date.getDate() + days);
        date.setHours(hours, 30, 0, 0);
        return date;
    };
    t.mock.method(dateHelper, 'getUpcomingWindows', async () => ({
        holidaysAvailable: true,
        windows: [
            { start: tomorrow(18), end: tomorrow(20), name: 'Evening' },
            { start: tomorrow(23), end: tomorrow(0, 2), name: '' },
        ],
    }));

    const app = express().use(i18n.init).use('/automation', automationRouter);
    const baseUrl = await serve(t, app);
    const response = await fetch(`${baseUrl}/automation/preview`, {
        headers: { 'Accept-Language': 'en-US' },
    });
    const { days } = await response.json();

    assert.equal(response.status, 200);
    assert.equal(days.length, 1);
    assert.equal(days[0].relative, 'Tomorrow');
    assert.deepEqual(days[0].windows, [
        { start: '18:30', end: '20:30', endsLater: false, active: false, duration: '2 h', name: 'Evening' },
        { start: '23:30', end: '00:30', endsLater: true, active: false, duration: '1 h', name: 'Schedule' },
    ]);
});

test('upcoming slideshow outlook includes the date for later runs', async (t) => {
    const scheduler = require('../util/scheduler');
    const slideRouter = require('../routes/slide');
    i18n.configure({
        locales: ['en', 'de'],
        defaultLocale: 'en',
        directory: path.join(__dirname, '../locales'),
        updateFiles: false,
    });

    const start = new Date();
    start.setDate(start.getDate() + 7);
    start.setHours(10, 0, 0, 0);
    t.mock.method(scheduler, 'getOutlook', async () => ({
        current: null,
        next: {
            event: { scheduleId: 0, scheduleName: 'Weekly' },
            start,
            end: null,
        },
    }));

    const app = express().use(i18n.init).use('/slide', slideRouter);
    const baseUrl = await serve(t, app);
    const response = await fetch(`${baseUrl}/slide/outlook`, {
        headers: { 'Accept-Language': 'en-US' },
    });
    const { next } = await response.json();
    const expectedDate = new Intl.DateTimeFormat('en', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
    }).format(start);

    assert.equal(response.status, 200);
    assert.equal(next.start, `${expectedDate} 10:00`);
});

test('folder renames and deletions carry over to settings, schedules, and the running slideshow', async (t) => {
    const previousEnvironment = process.env.NODE_ENV;
    // Keeps the slideshow away from the fbi pipes and system commands
    process.env.NODE_ENV = 'development';
    const scheduler = require('../util/scheduler');
    const slideshow = require('../util/slideshow');
    const storage = require('../util/storage');
    const config = require('../util/config');
    // No command may reach the shell, and fbi is launched with a delay that outlives the test
    const commands = [];
    t.mock.method(require('../util/system'), 'execute', (command) => commands.push(command));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const launches = () => commands.filter((command) => command.startsWith('sudo fbi '));
    const makeMode = () => ({ directories: ['holiday', 'family'], timePerSlide: 30, transitionTime: 0 });

    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    await fs.mkdir(path.join(config.getFoldersPath(), 'holiday'), { recursive: true });
    await fs.mkdir(path.join(config.getFoldersPath(), 'family'));
    await fs.writeFile(path.join(config.getFoldersPath(), 'holiday', 'beach.jpg'), '');
    t.after(async () => {
        slideshow.stop();
        scheduler.playing = undefined;
        scheduler.schedules = [];
        if (previousEnvironment === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousEnvironment;
        }
        await fs.rm(testDirectory, { recursive: true, force: true });
    });

    // Renaming onto an empty folder would silently replace it
    assert.throws(() => storage.renameFolder('holiday', 'family'), { status: 409 });
    assert.throws(() => storage.renameFolder('missing', 'other'), { status: 404 });

    await kvStore.update((settings) => {
        settings.defaults = { slide: makeMode() };
        settings.automation = [{ modeData: makeMode() }];
    });
    scheduler.schedules = [{ modeData: makeMode() }];
    scheduler.executeEvent(new data.Event(new Date(), data.EventActions.START, {
        mode: 'slide',
        data: scheduler.schedules[0].modeData,
    }));

    storage.renameFolder('holiday', 'summer');
    await scheduler.replaceFolder('holiday', 'summer');

    assert.deepEqual(kvStore.get('defaults').slide.directories, ['summer', 'family']);
    assert.deepEqual(kvStore.get('automation')[0].modeData.directories, ['summer', 'family']);
    assert.deepEqual(scheduler.schedules[0].modeData.directories, ['summer', 'family']);
    assert.equal(
        await fs.readFile(config.getImageListFilePath(), 'utf-8'),
        path.join(config.getFoldersPath(), 'summer', 'beach.jpg') + '\n'
    );

    await scheduler.replaceFolder('summer');
    assert.deepEqual(kvStore.get('automation')[0].modeData.directories, ['family']);
    assert.equal(slideshow.isActive, true);

    // Restarts in quick succession launch fbi only once
    t.mock.timers.tick(1000);
    assert.equal(launches().length, 1);

    slideshow.restart(scheduler.schedules[0].modeData);
    await scheduler.replaceFolder('family');
    assert.deepEqual(kvStore.get('defaults').slide.directories, []);
    assert.equal(slideshow.isActive, false);
    // Stopping also cancels a launch that is still pending
    t.mock.timers.tick(1000);
    assert.equal(launches().length, 1);
});

test('folder and image API validates requests and answers failures as JSON', async (t) => {
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    t.mock.method(require('../util/system'), 'execute', () => {});
    const config = require('../util/config');
    const libraryRouter = require('../routes/library');
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    await fs.mkdir(config.getFoldersPath(), { recursive: true });
    await fs.mkdir(config.getTmpImagePath(), { recursive: true });
    t.after(async () => {
        if (previousEnvironment === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousEnvironment;
        }
        await fs.rm(testDirectory, { recursive: true, force: true });
    });

    const translate = (req, res, next) => {
        res.__ = (key) => key;
        next();
    };
    const url = await serve(t, express().use(express.json(), translate, libraryRouter));
    const api = async (method, route, body) => {
        const response = await fetch(url + route, {
            method,
            headers: body instanceof FormData || !body ? undefined : { 'Content-Type': 'application/json' },
            body: body instanceof FormData || !body ? body : JSON.stringify(body),
        });
        const text = await response.text();
        return [response.status, text ? JSON.parse(text) : null];
    };

    assert.deepEqual(await api('POST', '/folders', { name: 'holiday' }), [201, null]);
    assert.deepEqual(await api('POST', '/folders', { name: 'holiday' }), [409, { error: 'DirectoryExists' }]);
    assert.deepEqual(await api('POST', '/folders', { name: 'not valid' }), [400, { error: 'RequestInvalid' }]);
    assert.deepEqual(await api('POST', '/folders'), [400, { error: 'RequestInvalid' }]);

    const png = await require('sharp')({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
        .png()
        .toBuffer();
    const form = new FormData();
    form.append('image', new Blob([png], { type: 'image/png' }), 'beach day.png');
    assert.deepEqual(await api('POST', '/folders/holiday/images', form), [201, { name: 'beach_day.jpg' }]);
    assert.deepEqual(await fs.readdir(config.getTmpImagePath()), []);

    await fs.writeFile(path.join(config.getFoldersPath(), 'holiday', '.DS_Store'), '');
    assert.deepEqual(await api('GET', '/folders/holiday/images'), [200, ['beach_day.jpg']]);
    for (const kind of ['images', 'thumbnails']) {
        const response = await fetch(`${url}/folders/holiday/${kind}/beach_day.jpg`);
        assert.equal(response.headers.get('content-type'), 'image/jpeg');
    }
    assert.deepEqual(
        await api('GET', '/folders/holiday/images/..%2F..%2F..%2Fsettings%2Fkvstore.json'),
        [400, { error: 'RequestInvalid' }]
    );

    // An image that is already gone does not keep the others from being deleted
    const names = ['gone.jpg', 'beach_day.jpg'];
    assert.deepEqual(await api('DELETE', '/folders/holiday/images', { names }), [204, null]);
    assert.deepEqual(await api('GET', '/folders/holiday/images'), [200, []]);

    assert.deepEqual(await api('PATCH', '/folders/holiday', { name: 'summer' }), [204, null]);
    assert.deepEqual(await api('DELETE', '/folders/holiday'), [404, { error: 'DirectoryMissing' }]);
    assert.deepEqual(await api('DELETE', '/folders/summer'), [204, null]);
});

test('logs endpoint returns only a bounded tail', async (t) => {
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const logPath = path.join(testDirectory, 'imageframe.log');
    await fs.mkdir(testDirectory, { recursive: true });
    t.after(async () => {
        if (previousEnvironment === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousEnvironment;
        }
        await fs.rm(testDirectory, { recursive: true, force: true });
    });

    const lines = Array.from({ length: 700 }, (_, index) => `line-${index}: ${'x'.repeat(1024)}`);
    await fs.writeFile(logPath, lines.join('\n'), 'utf-8');

    const response = await fetch(await serve(t, logsApp) + '/logs');
    assert.equal(response.status, 200);
    const { logs: tail } = await response.json();
    assert.ok(tail.length < 500);
    assert.ok(tail.every((line) => /^line-\d+: x+$/.test(line)));
    assert.equal(tail.at(-1), lines.at(-1));
});

test('scheduling handles DST boundaries, overnight durations, and overlaps', async (t) => {
    const previousTimeZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    t.after(() => {
        if (previousTimeZone === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = previousTimeZone;
        }
    });

    const springTransition = dateHelper.constructDate(new Date(2026, 2, 29), { hours: 2, minutes: 30 });
    assert.equal(springTransition.getHours(), 3);
    assert.equal(springTransition.getMinutes(), 30);

    const fallTransition = dateHelper.constructDate(new Date(2026, 9, 25), { hours: 2, minutes: 30 });
    assert.equal(fallTransition.getHours(), 2);
    assert.equal(fallTransition.getTimezoneOffset(), -120);

    const overnight = {
        name: 'overnight',
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: { thursday: true },
            holidays: 'ignore',
            startTime: { hours: 23, minutes: 30 },
            hours: 2,
            minutes: 15,
        },
    };
    const overnightEvents = dateHelper.getScheduleEvents(
        [overnight],
        new Date(2025, 11, 31),
        [],
        2
    );
    const overnightStop = overnightEvents.find((event) => event.action === data.EventActions.STOP);
    assert.equal(overnightStop.date.getDate(), 2);
    assert.equal(overnightStop.date.getHours(), 1);
    assert.equal(overnightStop.date.getMinutes(), 45);

    const makeSchedule = (name, startHour, hours) => ({
        name,
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: { monday: true },
            holidays: 'ignore',
            startTime: { hours: startHour, minutes: 0 },
            hours,
            minutes: 0,
        },
    });
    const [activeEvent, nextEvent] = await dateHelper.getCurrentAndNextEvent(
        [makeSchedule('earlier', 10, 3), makeSchedule('later', 11, 1)],
        new Date(2026, 0, 5, 11, 30),
        []
    );
    assert.equal(activeEvent.scheduleName, 'later');
    assert.equal(nextEvent.action, data.EventActions.STOP);
    assert.equal(nextEvent.scheduleName, 'later');
});

test('manual playback stays on when no schedule is active, but removed schedules stop', async (t) => {
    const scheduler = require('../util/scheduler');
    const system = require('../util/system');
    const slideshow = require('../util/slideshow');
    const wasActive = slideshow.isActive;
    const wasAutomation = kvStore.get('automation');
    const noneEvent = new data.Event(new Date(), data.EventActions.NONE, {});
    const displayOff = [];

    t.mock.method(kvStore, 'load', async () => {});
    t.mock.method(dateHelper, 'getCurrentAndNextEvent', async () => [noneEvent, noneEvent]);
    t.mock.method(system, 'displayOff', () => displayOff.push(true));
    t.mock.method(slideshow, 'stop', () => {
        slideshow.isActive = false;
    });

    t.after(() => {
        scheduler.reset();
        scheduler.playing = undefined;
        scheduler.schedules = [];
        slideshow.isActive = wasActive;
        kvStore.set('automation', wasAutomation);
    });

    kvStore.set('automation', []);
    slideshow.isActive = true;
    scheduler.playing = new data.Event(new Date(), data.EventActions.START, { mode: 'slide', data: {} });

    await scheduler.reschedule(true);
    assert.equal(slideshow.isActive, true);
    assert.deepEqual(displayOff, []);

    scheduler.playing.scheduleId = 0;
    await scheduler.reschedule(true);
    assert.equal(slideshow.isActive, false);
    assert.deepEqual(displayOff, [true]);
    assert.equal(scheduler.playing, undefined);
});

test('schedules without an upcoming event are rechecked at local midnight', async (t) => {
    const scheduler = require('../util/scheduler');
    const { CronJob } = require('cron');
    const system = require('../util/system');
    const jobs = [];
    const noneEvent = new data.Event(new Date(), data.EventActions.NONE, {});
    const holidaySchedule = {
        name: 'Holidays only',
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: {},
            holidays: 'on',
            startTime: { hours: 10, minutes: 0 },
            hours: 1,
            minutes: 0,
        },
    };
    const previousAutomation = kvStore.get('automation');
    let lookups = 0;

    t.mock.method(kvStore, 'load', async () => {});
    t.mock.method(dateHelper, 'getCurrentAndNextEvent', async () => {
        lookups += 1;
        return [noneEvent, noneEvent];
    });
    t.mock.method(system, 'displayOff', () => {});
    t.mock.method(CronJob, 'from', (options) => {
        const job = {
            options,
            start() {},
            stop() {},
        };
        jobs.push(job);
        return job;
    });

    t.after(() => {
        scheduler.reset();
        scheduler.playing = undefined;
        scheduler.schedules = [];
        kvStore.set('automation', previousAutomation);
    });

    kvStore.set('automation', [holidaySchedule]);
    const expectedMidnight = new Date();
    expectedMidnight.setHours(24, 0, 0, 0);

    await scheduler.reschedule(false);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].options.cronTime.getTime(), expectedMidnight.getTime());

    await jobs[0].options.onTick();
    assert.equal(lookups, 2);
    assert.equal(jobs.length, 2);
});

test('holiday-only schedules can fall outside the scheduler lookahead', async () => {
    const schedule = {
        name: 'Holidays only',
        modeName: 'slide',
        modeData: {},
        schedulingInformation: {
            days: {},
            holidays: 'on',
            startTime: { hours: 10, minutes: 0 },
            hours: 1,
            minutes: 0,
        },
    };
    const now = new Date(2026, 11, 30, 8);
    const holiday = new Date(2027, 0, 12);
    const [, nextEvent] = await dateHelper.getCurrentAndNextEvent([schedule], now, [holiday]);

    assert.equal(nextEvent.action, data.EventActions.NONE);
});

test('daily schedule refresh does not restart an already-running schedule', async (t) => {
    const scheduler = require('../util/scheduler');
    const { CronJob } = require('cron');
    const current = new data.Event(new Date(Date.now() - 60_000), data.EventActions.START, {
        mode: 'slide',
        data: {},
    });
    current.scheduleId = 0;
    const next = new data.Event(new Date(Date.now() + 60_000), data.EventActions.STOP, {});
    const jobs = [];
    const executed = [];
    const wasPlaying = scheduler.playing;
    const previousAutomation = kvStore.get('automation');

    t.mock.method(kvStore, 'load', async () => {});
    t.mock.method(dateHelper, 'getCurrentAndNextEvent', async () => [current, next]);
    t.mock.method(scheduler, 'executeEvent', (event) => executed.push(event));
    t.mock.method(CronJob, 'from', (options) => {
        const job = { options, start() {}, stop() {} };
        jobs.push(job);
        return job;
    });
    t.after(() => {
        scheduler.reset();
        scheduler.playing = wasPlaying;
        scheduler.schedules = [];
        kvStore.set('automation', previousAutomation);
    });

    kvStore.set('automation', [{ name: 'Current' }]);
    scheduler.playing = current;
    await scheduler.reschedule(true, { preserveCurrent: true });

    assert.deepEqual(executed, []);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].options.cronTime, next.date);
});

test('schedule saves reject zero duration and immediately apply valid changes', async (t) => {
    const scheduler = require('../util/scheduler');
    const automationRouter = require('../routes/automation');
    const reschedules = [];
    const translate = (req, res, next) => {
        res.__ = (key) => key;
        next();
    };
    const app = express()
        .use(translate, automationRouter)
        .use((error, req, res, next) => res.status(error.status || 500).send(error.message));
    const baseUrl = await serve(t, app);

    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    const previousAutomation = kvStore.get('automation');
    t.mock.method(scheduler, 'reschedule', async (executeNow) => {
        reschedules.push(executeNow);
    });
    t.after(async () => {
        kvStore.set('automation', previousAutomation);
        await fs.rm(testDirectory, { recursive: true, force: true });
    });

    const save = async (minutes, { day = 'monday', folder = 'holiday' } = {}) => {
        const form = new FormData();
        form.append('SCHEDULE_NAME[item0]', 'Morning');
        form.append('DURATION_HOURS[item0]', '0');
        form.append('DURATION_MINUTES[item0]', String(minutes));
        form.append('START_TIME[item0]', '08:30');
        form.append('HOLIDAY_SELECTION[item0]', 'ignore');
        if (day) {
            form.append('DAYS_SELECTED[item0]', day);
        }
        if (folder) {
            form.append('SLIDE_DIRS[item0]', folder);
        }
        form.append('SELECTED_MODE[item0]', 'slide');
        return fetch(`${baseUrl}/save`, { method: 'POST', body: form, redirect: 'manual' });
    };

    const rejected = await save(0);
    assert.equal(rejected.status, 400);
    assert.equal(await rejected.text(), 'ScheduleDurationRequired');
    assert.deepEqual(reschedules, []);

    const noDay = await save(1, { day: null });
    assert.equal(noDay.status, 400);
    assert.equal(await noDay.text(), 'ScheduleDayRequired');

    const noFolder = await save(1, { folder: null });
    assert.equal(noFolder.status, 400);
    assert.equal(await noFolder.text(), 'ScheduleFolderRequired');

    const accepted = await save(1);
    assert.equal(accepted.status, 302);
    assert.equal(accepted.headers.get('location'), '/automation?saved=1');
    assert.deepEqual(reschedules, [true]);
    assert.equal(kvStore.get('automation')[0].schedulingInformation.minutes, 1);
});

test('custom slideshow minutes normalize into hours and minutes', () => {
    const duration = data.SlideshowDuration.FromData({
        SLIDE_SHOW_HOURS: '0',
        SLIDE_SHOW_MINUTES: '90',
    });
    assert.deepEqual([duration.hours, duration.minutes], [1, 30]);
});

test('image transform API matches CSS rotate/flip order, invalidates thumbnails, and validates input', async (t) => {
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const sharp = require('sharp');
    const config = require('../util/config');
    const storage = require('../util/storage');
    const libraryRouter = require('../routes/library');
    const folderPath = path.join(config.getFoldersPath(), 'transform');
    await fs.mkdir(path.join(testDirectory, 'settings'), { recursive: true });
    await fs.mkdir(folderPath, { recursive: true });
    t.after(async () => {
        if (previousEnvironment === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousEnvironment;
        }
        await fs.rm(testDirectory, { recursive: true, force: true });
    });

    const translate = (req, res, next) => {
        res.__ = (key) => key;
        next();
    };
    const url = await serve(t, express().use(translate, libraryRouter));
    const patch = async (route, rawBody) => {
        const response = await fetch(url + route, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody),
        });
        const text = await response.text();
        return [response.status, text ? JSON.parse(text) : null];
    };

    // 4x2 asymmetric PNG with a unique RGB color at each pixel
    const width = 4;
    const height = 2;
    const sourcePixels = [
        [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0],
        [255, 0, 255], [0, 255, 255], [128, 64, 0], [32, 128, 192],
    ];
    const sourcePng = await sharp(Buffer.from(sourcePixels.flat()), {
        raw: { width, height, channels: 3 },
    }).png().toBuffer();

    const expectedPixels = (rotate, flipHorizontal, flipVertical) => {
        const outWidth = rotate === 90 || rotate === 270 ? height : width;
        const outHeight = rotate === 90 || rotate === 270 ? width : height;
        const out = Array.from({ length: outWidth * outHeight });
        for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
                const x1 = flipHorizontal ? width - 1 - x : x;
                const y1 = flipVertical ? height - 1 - y : y;
                let dx = x1;
                let dy = y1;
                if (rotate === 90) {
                    dx = height - 1 - y1;
                    dy = x1;
                } else if (rotate === 180) {
                    dx = width - 1 - x1;
                    dy = height - 1 - y1;
                } else if (rotate === 270) {
                    dx = y1;
                    dy = width - 1 - x1;
                }
                out[dy * outWidth + dx] = sourcePixels[y * width + x];
            }
        }
        return { width: outWidth, height: outHeight, pixels: out.flat() };
    };

    for (const rotate of [0, 90, 180, 270]) {
        for (const flipHorizontal of [false, true]) {
            for (const flipVertical of [false, true]) {
                const filePath = path.join(folderPath, 'grid.png');
                await fs.writeFile(filePath, sourcePng);
                const result = await patch('/folders/transform/images/grid.png', {
                    rotate,
                    flipHorizontal,
                    flipVertical,
                });
                assert.deepEqual(result, [204, null]);

                const { data: raw, info } = await sharp(await fs.readFile(filePath))
                    .raw()
                    .toBuffer({ resolveWithObject: true });
                const expected = expectedPixels(rotate, flipHorizontal, flipVertical);
                assert.equal(info.width, expected.width, `width mismatch for r=${rotate} fh=${flipHorizontal} fv=${flipVertical}`);
                assert.equal(info.height, expected.height, `height mismatch for r=${rotate} fh=${flipHorizontal} fv=${flipVertical}`);
                assert.deepEqual(
                    Array.from(raw),
                    expected.pixels,
                    `pixel mismatch for r=${rotate} fh=${flipHorizontal} fv=${flipVertical}`
                );
            }
        }
    }

    // No-op leaves file bytes and mtime untouched
    const gridPath = path.join(folderPath, 'grid.png');
    await fs.writeFile(gridPath, sourcePng);
    const beforeNoop = await fs.stat(gridPath);
    assert.deepEqual(
        await patch('/folders/transform/images/grid.png', { rotate: 0, flipHorizontal: false, flipVertical: false }),
        [204, null]
    );
    const afterNoop = await fs.stat(gridPath);
    assert.equal(afterNoop.mtimeMs, beforeNoop.mtimeMs);
    assert.deepEqual(await fs.readFile(gridPath), sourcePng);

    // JPEG transform swaps dimensions and invalidates cached thumbnails
    const jpegWidth = 40;
    const jpegHeight = 20;
    const jpegRaw = Buffer.alloc(jpegWidth * jpegHeight * 3);
    for (let y = 0; y < jpegHeight; y += 1) {
        for (let x = 0; x < jpegWidth; x += 1) {
            const offset = (y * jpegWidth + x) * 3;
            const left = x < jpegWidth / 2;
            const top = y < jpegHeight / 2;
            const color = top
                ? (left ? [255, 0, 0] : [0, 255, 0])
                : (left ? [0, 0, 255] : [255, 255, 0]);
            jpegRaw[offset] = color[0];
            jpegRaw[offset + 1] = color[1];
            jpegRaw[offset + 2] = color[2];
        }
    }
    const jpegPath = path.join(folderPath, 'photo.jpg');
    await fs.writeFile(
        jpegPath,
        await sharp(jpegRaw, { raw: { width: jpegWidth, height: jpegHeight, channels: 3 } })
            .jpeg({ quality: 95 })
            .toBuffer()
    );

    const thumbBefore = await fetch(`${url}/folders/transform/thumbnails/photo.jpg`);
    assert.equal(thumbBefore.status, 200);
    const thumbBeforeMeta = await sharp(Buffer.from(await thumbBefore.arrayBuffer())).metadata();
    assert.ok(thumbBeforeMeta.width > thumbBeforeMeta.height);
    const thumbnailDir = storage.getThumbnailDirectory('transform', 'photo.jpg');
    const cachedFiles = await fs.readdir(thumbnailDir);
    assert.equal(cachedFiles.length, 1);
    const oldThumbPath = path.join(thumbnailDir, cachedFiles[0]);

    assert.deepEqual(await patch('/folders/transform/images/photo.jpg', { rotate: 90 }), [204, null]);
    assert.equal(await fs.lstat(oldThumbPath).catch(() => null), null);
    const rotatedMeta = await sharp(await fs.readFile(jpegPath)).metadata();
    assert.equal(rotatedMeta.format, 'jpeg');
    assert.equal(rotatedMeta.width, jpegHeight);
    assert.equal(rotatedMeta.height, jpegWidth);

    const thumbAfter = await fetch(`${url}/folders/transform/thumbnails/photo.jpg`);
    assert.equal(thumbAfter.status, 200);
    const thumbAfterRaw = await sharp(Buffer.from(await thumbAfter.arrayBuffer()))
        .raw()
        .toBuffer({ resolveWithObject: true });
    assert.ok(thumbAfterRaw.info.height > thumbAfterRaw.info.width);
    // Original bottom-left blue quadrant rotates 90 deg clockwise to top-left
    assert.ok(thumbAfterRaw.data[2] > 200 && thumbAfterRaw.data[0] < 50 && thumbAfterRaw.data[1] < 50);

    // Validation & error cases
    for (const invalidBody of [
        { rotate: 45 },
        { rotate: '90' },
        { flipHorizontal: 'yes' },
        { flipVertical: 1 },
        [],
        'null',
        '{invalid',
    ]) {
        assert.deepEqual(
            await patch('/folders/transform/images/grid.png', invalidBody),
            [400, { error: 'RequestInvalid' }]
        );
    }
    for (const invalidOptions of [undefined, null, 'invalid', 123]) {
        await assert.rejects(
            () => storage.transformImage('transform', 'grid.png', invalidOptions),
            { status: 400 }
        );
    }
    const emptyBodyResponse = await fetch(`${url}/folders/transform/images/grid.png`, { method: 'PATCH' });
    assert.equal(emptyBodyResponse.status, 400);
    assert.deepEqual(await emptyBodyResponse.json(), { error: 'RequestInvalid' });
    assert.deepEqual(
        await patch('/folders/missing/images/grid.png', { rotate: 90 }),
        [404, { error: 'DirectoryMissing' }]
    );
    assert.deepEqual(
        await patch('/folders/transform/images/missing.png', { rotate: 90 }),
        [404, { error: 'DirectoryMissing' }]
    );
    assert.deepEqual(
        await patch('/folders/transform/images/..%2F..%2F..%2Fsettings%2Fkvstore.json', { rotate: 90 }),
        [400, { error: 'RequestInvalid' }]
    );

    await fs.writeFile(path.join(folderPath, 'corrupt.jpg'), 'not an image');
    assert.deepEqual(
        await patch('/folders/transform/images/corrupt.jpg', { rotate: 90 }),
        [422, { error: 'UploadInvalidImage' }]
    );
});
