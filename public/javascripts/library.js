(() => {
    'use strict';

    const MAX_FILE_SIZE = 32 * 1024 * 1024;
    const FILE_PATTERN = /\.(jpe?g|png)$/i;
    const FOLDER_SEARCH_THRESHOLD = 8;
    const VIEWER_TOOLBAR_LABELS = {
        '.viewer-zoom-in': 'ZoomIn',
        '.viewer-zoom-out': 'ZoomOut',
        '.viewer-one-to-one': 'ActualSize',
        '.viewer-reset': 'Reset',
        '.viewer-prev': 'Previous',
        '.viewer-play': 'Play',
        '.viewer-next': 'Next',
        '.viewer-rotate-left': 'RotateLeft',
        '.viewer-rotate-right': 'RotateRight',
        '.viewer-flip-horizontal': 'FlipHorizontal',
        '.viewer-flip-vertical': 'FlipVertical',
        '.viewer-save': 'Save',
    };

    const images = JSON.parse(document.getElementById('library').dataset.images);
    const grid = document.getElementById('photos');
    const folderInput = document.getElementById('folder-name');
    const folderModal = bootstrap.Modal.getOrCreateInstance('#folder-modal');
    const selected = new Set();
    const imageVersions = new Map();
    const imageVersionKey = (folderName, imageName) => `${folderName}\0${imageName}`;
    const imageVersionQuery = (folderName, imageName) => {
        const version = imageVersions.get(imageVersionKey(folderName, imageName));
        return version ? '?v=' + version : '';
    };
    const exists = (name) => Object.hasOwn(images, name);
    const folderNames = () => Object.keys(images).sort();
    const folderUrl = (name) => '/folders/' + encodeURIComponent(name);
    const imagesUrl = (name) => folderUrl(name) + '/images';
    let folder = [new URLSearchParams(location.search).get('folder'), localStorage.getItem('folder')]
        .find(exists) || folderNames()[0];
    let selecting = false;
    let viewer = null;
    let saving = false;
    let lastVersion = 0;
    let visibleImages = [];
    let queue = [];
    let retryFolder = null;
    let uploading = false;
    let uploadFailures = [];
    let renaming = null;

    function updateSelection() {
        grid.querySelectorAll('.photo').forEach((photo) => {
            if (selecting) {
                photo.setAttribute('aria-pressed', selected.has(photo.dataset.name));
            } else {
                photo.removeAttribute('aria-pressed');
            }
        });
        $('#selection-count').text(ui.t('SelectedCount', selected.size));
        $('#delete-selected').prop('disabled', selected.size === 0);
    }

    function setSelecting(value) {
        selecting = value;
        selected.clear();
        grid.classList.toggle('selecting', value);
        $('#selection-bar').prop('hidden', !value);
        renderPhotos();
    }

    function getPendingTransform() {
        const imageData = viewer?.imageData;
        if (!viewer || !viewer.isShown || !viewer.viewed || !imageData) {
            return null;
        }
        const rotate = ((Math.round(imageData.rotate || 0) % 360) + 360) % 360;
        const flipHorizontal = (imageData.scaleX ?? 1) < 0;
        const flipVertical = (imageData.scaleY ?? 1) < 0;
        if (rotate === 0 && !flipHorizontal && !flipVertical) {
            return null;
        }
        return { rotate, flipHorizontal, flipVertical };
    }

    function bindToolbarKey(button, handler) {
        if (!button || button.dataset.keyBound) {
            return;
        }
        button.dataset.keyBound = 'true';
        button.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                handler();
            }
        });
    }

    function updateSaveButton() {
        if (!viewer || !viewer.viewer) {
            return;
        }
        for (const [selector, key] of Object.entries(VIEWER_TOOLBAR_LABELS)) {
            const label = ui.t(key);
            viewer.viewer.querySelectorAll(selector).forEach((button) => {
                button.title = label;
                button.setAttribute('aria-label', label);
            });
        }
        const resetButton = viewer.viewer.querySelector('.viewer-reset');
        bindToolbarKey(resetButton, () => {
            if (viewer && !saving) {
                viewer.reset();
                updateSaveButton();
            }
        });

        const saveButton = viewer.viewer.querySelector('.viewer-save');
        if (!saveButton) {
            return;
        }
        if (!saveButton.querySelector('i.bi-floppy')) {
            const icon = document.createElement('i');
            icon.className = 'bi bi-floppy';
            icon.setAttribute('aria-hidden', 'true');
            saveButton.replaceChildren(icon);
        }
        bindToolbarKey(saveButton, saveCurrentTransform);

        const dirty = !!getPendingTransform();
        saveButton.classList.toggle('is-dirty', dirty && !saving);
        saveButton.classList.toggle('is-saving', saving);
        saveButton.setAttribute('aria-disabled', String(!dirty || saving));
        saveButton.setAttribute('aria-busy', String(saving));
    }

    async function saveCurrentTransform() {
        const transform = getPendingTransform();
        if (!viewer || !transform || saving) {
            return;
        }
        const targetFolder = folder;
        const targetIndex = viewer.index;
        const targetImage = visibleImages[targetIndex];
        if (!targetImage) {
            return;
        }

        saving = true;
        updateSaveButton();
        try {
            const saved = await ui.sendJson(
                'PATCH',
                imagesUrl(targetFolder) + '/' + encodeURIComponent(targetImage),
                transform
            );
            if (!saved) {
                return;
            }
            const version = Math.max(Date.now(), lastVersion + 1);
            lastVersion = version;
            if (exists(targetFolder)) {
                imageVersions.set(imageVersionKey(targetFolder, targetImage), version);
            }

            if (folder === targetFolder) {
                const photoButton = Array.from(grid.querySelectorAll('.photo'))
                    .find((item) => item.dataset.name === targetImage);
                const thumb = photoButton?.querySelector('img');
                if (thumb) {
                    const query = '?v=' + version;
                    thumb.src = folderUrl(targetFolder) + '/thumbnails/' + encodeURIComponent(targetImage) + query;
                    thumb.dataset.original = imagesUrl(targetFolder) + '/' + encodeURIComponent(targetImage) + query;
                }
            }

            if (viewer && viewer.isShown && folder === targetFolder) {
                // Avoid viewer.update(): with navbar disabled it computes index - changedIndex === 0 and jumps to image 0
                viewer.initList(viewer.index);
                if (visibleImages[viewer.index] === targetImage) {
                    viewer.viewed = false;
                    viewer.view(viewer.index);
                }
            }
            ui.toast(ui.t('Saved'));
        } finally {
            saving = false;
            updateSaveButton();
        }
    }

    function renderPhotos() {
        const all = images[folder] || [];
        const query = $('#photo-search').val().trim().toLocaleLowerCase();
        const sort = $('#photo-sort').val();
        visibleImages = all.filter((image) => image.toLocaleLowerCase().includes(query));
        if (sort === 'name-asc' || sort === 'name-desc') {
            visibleImages.sort((first, second) => {
                const order = first.localeCompare(second, document.documentElement.lang, {
                    numeric: true,
                    sensitivity: 'base',
                });
                return sort === 'name-asc' ? order : -order;
            });
        }

        grid.replaceChildren(...visibleImages.map((image) => {
            const item = document.createElement('li');
            const button = $('<button type="button" class="photo">').attr('data-name', image)[0];
            const versionQuery = imageVersionQuery(folder, image);
            const imagePath = imagesUrl(folder) + '/' + encodeURIComponent(image) + versionQuery;
            $('<img loading="lazy">')
                .attr({
                    src: folderUrl(folder) + '/thumbnails/' + encodeURIComponent(image) + versionQuery,
                    'data-original': imagePath,
                    alt: image,
                })
                .appendTo(button);
            item.append(button);
            return item;
        }));

        $('#photo-count').text(query
            ? ui.t('PhotoSearchResults', visibleImages.length, all.length)
            : ui.t('PhotoCount', all.length));
        $('#dropzone').prop('hidden', all.length > 0);
        $('#photo-filters').prop('hidden', all.length === 0);
        $('#photos-empty').prop('hidden', all.length === 0 || visibleImages.length > 0);
        $('#select-mode').prop('hidden', selecting || visibleImages.length === 0);

        if (viewer) {
            viewer.destroy();
            viewer = null;
        }
        if (!selecting && visibleImages.length > 0) {
            viewer = new Viewer(grid, {
                navbar: false,
                url: 'data-original',
                toolbar: {
                    zoomIn: 1,
                    zoomOut: 1,
                    oneToOne: 1,
                    reset: {
                        show: 1,
                        click() {
                            if (viewer && !saving) {
                                viewer.reset();
                                updateSaveButton();
                            }
                        },
                    },
                    prev: 1,
                    play: 1,
                    next: 1,
                    rotateLeft: 1,
                    rotateRight: 1,
                    flipHorizontal: 1,
                    flipVertical: 1,
                    save: {
                        show: 1,
                        click: saveCurrentTransform,
                    },
                },
                ready: updateSaveButton,
                viewed: updateSaveButton,
                rotate(event) {
                    if (saving) {
                        event.preventDefault();
                    }
                },
                scale(event) {
                    if (saving) {
                        event.preventDefault();
                    }
                },
                rotated: updateSaveButton,
                scaled: updateSaveButton,
                hidden: updateSaveButton,
            });
        }
        updateSelection();
    }

    function folderItem(name) {
        const label = $('<span class="name">');
        // Allow line breaks after _ and -, e.g. Kalender_|2000
        name.split(/(?<=[_-])/).forEach((part) => label.append(document.createTextNode(part), '<wbr>'));
        return $('<button type="button" class="folder-item">')
            .attr({ 'data-folder': name, 'data-folder-item': name })
            .append(label, $('<small>').text(images[name].length))[0];
    }

    function renderFolders() {
        const names = folderNames();
        $('#folder-list').empty().append(names.map(folderItem));
        const search = document.getElementById('folder-search');
        search.hidden = names.length <= FOLDER_SEARCH_THRESHOLD;
        if (search.hidden) {
            search.value = '';
        }
        // Applies the current filter to the new list
        search.dispatchEvent(new Event('input'));
        $('#no-folders').prop('hidden', names.length > 0);
        $('#library-layout').prop('hidden', names.length === 0);
    }

    function showFolder(name) {
        folder = name;
        if (name) {
            localStorage.setItem('folder', name);
        }
        history.replaceState(null, '', name ? '?folder=' + encodeURIComponent(name) : location.pathname);

        $('#folder-list .folder-item').each(function() {
            const active = this.dataset.folder === name;
            $(this).toggleClass('active', active).attr('aria-pressed', active);
        });

        $('#folder-current, #folder-title').text(name || '');
        setFolderMenu(false);
        $('#upload-target, #drop-target').text(ui.t('UploadInto', name));
        setSelecting(false);
    }

    // On small screens the folder list is collapsed behind a button
    function setFolderMenu(open) {
        $('#folder-nav').toggleClass('open', open);
        $('#folder-toggle').attr('aria-expanded', open);
        if (open) {
            revealCurrentFolder();
        }
    }

    // Brings the current folder into view without scrolling the page
    function revealCurrentFolder() {
        const list = document.getElementById('folder-list');
        const current = list.querySelector('.active');
        if (current) {
            list.scrollTop = current.offsetTop - (list.clientHeight - current.offsetHeight) / 2;
        }
    }

    function validateFolderName() {
        const taken = folderInput.value !== renaming && exists(folderInput.value);
        folderInput.setCustomValidity(taken ? ui.t('DirectoryExists') : '');
    }

    function openFolderDialog(name) {
        renaming = name;
        $('#folder-modal-title').text(ui.t(name ? 'RenameDirectory' : 'CreateDirectory'));
        $('#folder-submit').text(ui.t(name ? 'Rename' : 'Create'));
        folderInput.value = name || '';
        validateFolderName();
        folderModal.show();
    }

    async function saveFolder() {
        const previous = renaming;
        const name = folderInput.value;
        if (name === previous) {
            folderModal.hide();
            return;
        }
        $('#folder-submit').prop('disabled', true);
        const saved = previous
            ? await ui.sendJson('PATCH', folderUrl(previous), { name })
            : await ui.sendJson('POST', '/folders', { name });
        $('#folder-submit').prop('disabled', false);
        if (!saved) {
            return;
        }
        folderModal.hide();

        images[name] = previous ? images[previous] : [];
        if (previous) {
            delete images[previous];
            const prefix = previous + '\0';
            for (const [key, version] of [...imageVersions]) {
                if (key.startsWith(prefix)) {
                    imageVersions.delete(key);
                    imageVersions.set(name + '\0' + key.slice(prefix.length), version);
                }
            }
            if (retryFolder === previous) {
                retryFolder = name;
            }
        }
        renderFolders();
        showFolder(name);
    }

    async function deleteFolder() {
        const name = folder;
        const accepted = await ui.confirm({
            title: ui.t('DeleteDirectory'),
            text: ui.t('DirectoryDeleteConfirm', name),
            danger: true,
            confirmLabel: ui.t('Delete'),
        });
        if (!accepted || !await ui.sendJson('DELETE', folderUrl(name))) {
            return;
        }

        const position = folderNames().indexOf(name);
        delete images[name];
        const prefix = name + '\0';
        for (const key of [...imageVersions.keys()]) {
            if (key.startsWith(prefix)) {
                imageVersions.delete(key);
            }
        }
        const names = folderNames();
        if (retryFolder === name || names.length === 0) {
            queueFiles([]);
        }
        renderFolders();
        showFolder(names[Math.min(position, names.length - 1)]);
    }

    function queueFiles(files) {
        const all = Array.from(files);
        queue = all.filter((file) => FILE_PATTERN.test(file.name) && file.size <= MAX_FILE_SIZE);
        uploadFailures = [];
        retryFolder = null;
        if (queue.length < all.length) {
            ui.toast(ui.t('FilesSkipped', all.length - queue.length), true);
        }
        $('#upload-queue').prop('hidden', queue.length === 0);
        $('#upload-status').text(ui.t('PhotoCount', queue.length));
        $('#upload-count, #upload-errors').empty().prop('hidden', true);
        $('#upload-start').prop('hidden', false);
        $('#upload-retry').prop('hidden', true);
        // Files can be dropped while scrolled far down
        if (queue.length > 0) {
            document.getElementById('upload-queue').scrollIntoView({ block: 'nearest' });
        }
    }

    function setUploading(value) {
        uploading = value;
        $('#upload-queue .progress').prop('hidden', !value);
        $('#upload-start, #upload-cancel, #upload-button, #dropzone, #folder-actions').prop('disabled', value);
        $('#folder-list .folder-item, [data-folder-create]').prop('disabled', value);
        $('#upload-retry').prop('disabled', value);
    }

    function setProgress(percent) {
        $('#upload-progress').css('width', percent + '%').attr('aria-valuenow', percent);
    }

    async function refreshFolder(name) {
        try {
            const response = await fetch(imagesUrl(name));
            if (!response.ok) {
                throw new Error(response.statusText);
            }
            images[name] = await response.json();
        } catch (error) {
            console.warn('Unable to refresh the folder:', name, error);
            return;
        }
        $('#folder-list .folder-item').filter((_, item) => item.dataset.folder === name)
            .find('small').text(images[name].length);
        renderPhotos();
    }

    async function upload() {
        if (uploading || queue.length === 0) {
            return;
        }
        // A retry belongs to the folder of the failed attempt, even after browsing elsewhere
        if (retryFolder && retryFolder !== folder) {
            showFolder(retryFolder);
        }
        const target = folder;
        setUploading(true);
        setProgress(0);
        $('#upload-errors').empty().prop('hidden', true);
        $('#upload-start').prop('hidden', true);
        $('#upload-retry').prop('hidden', true);
        $('#upload-count').text('0 / ' + queue.length).prop('hidden', false);

        const files = queue;
        uploadFailures = await window.uploadPhotos(
            imagesUrl(target),
            files,
            (file, status) => $('#upload-status').text(file.name + ': ' + status),
            (done, total) => $('#upload-count').text(done + ' / ' + total),
            (file, fraction) => {
                setProgress(Math.floor(fraction * 100));
                if (fraction === 0) {
                    $('#upload-status').text(file.name + ': ' + ui.t('UploadPreparing'));
                }
            }
        );

        if (uploadFailures.length < files.length) {
            await refreshFolder(target);
        }
        setUploading(false);
        if (uploadFailures.length === 0) {
            queueFiles([]);
            ui.toast(ui.t('Saved'));
            return;
        }

        retryFolder = target;
        queue = uploadFailures.map(({ file }) => file);
        $('#upload-status').text(ui.t('UploadFailed'));
        const list = document.getElementById('upload-errors');
        for (const { file, error } of uploadFailures) {
            const item = document.createElement('li');
            item.textContent = file.name + ': ' + error;
            list.append(item);
        }
        $(list).prop('hidden', false);
        $('#upload-retry').prop('hidden', false);
    }

    async function deleteSelected() {
        const accepted = await ui.confirm({
            title: ui.t('DeleteImages'),
            text: ui.t('ImagesDeleteConfirm', selected.size),
            danger: true,
            confirmLabel: ui.t('Delete'),
        });
        if (!accepted) {
            return;
        }
        const target = folder;
        const deletedNames = [...selected];
        $('#delete-selected').prop('disabled', true);
        if (await ui.sendJson('DELETE', imagesUrl(target), { names: deletedNames })) {
            deletedNames.forEach((image) => imageVersions.delete(imageVersionKey(target, image)));
        }
        await refreshFolder(target);
        setSelecting(false);
    }

    $('#folder-list').on('click', '.folder-item', function() {
        showFolder(this.dataset.folder);
    });
    $('#folder-toggle').on('click', () => setFolderMenu(!$('#folder-nav').hasClass('open')));
    $('[data-folder-create]').on('click', () => openFolderDialog(null));
    $('#folder-rename').on('click', () => openFolderDialog(folder));
    $('#folder-delete').on('click', deleteFolder);
    $('#folder-name').on('input', () => {
        validateFolderName();
        folderInput.reportValidity();
    });
    $('#folder-modal').on('shown.bs.modal', () => folderInput.select());
    $('#folder-form').on('submit', (event) => {
        event.preventDefault();
        saveFolder();
    });

    $(grid).on('click', '.photo', function(event) {
        if (selecting) {
            const name = this.dataset.name;
            if (!selected.delete(name)) {
                selected.add(name);
            }
            updateSelection();
        } else if (event.target === this) {
            // Keyboard activation hits the button, pointer clicks reach the viewer through the image
            viewer.view(visibleImages.indexOf(this.dataset.name));
        }
    });

    $('#photo-search').on('input', renderPhotos);
    $('#photo-sort').on('change', renderPhotos);
    $('#select-mode').on('click', () => setSelecting(true));
    $('#select-cancel').on('click', () => setSelecting(false));
    $('#select-all').on('click', () => {
        visibleImages.forEach((image) => selected.add(image));
        updateSelection();
    });
    $('#delete-selected').on('click', deleteSelected);

    $('#upload-button, #dropzone').on('click', () => $('#file-input').trigger('click'));
    $('#file-input').on('change', function() {
        queueFiles(this.files);
        this.value = '';
    });
    $('#upload-start').on('click', upload);
    $('#upload-retry').on('click', upload);
    $('#upload-cancel').on('click', () => {
        if (!uploading) {
            queueFiles([]);
        }
    });

    // Accept drops anywhere on the page and keep the browser from opening the file
    const isFileDrag = (event) => event.dataTransfer.types.includes('Files');
    const setDropping = (value) => $('#drop-overlay').prop('hidden', !value);
    window.addEventListener('dragover', (event) => {
        if (isFileDrag(event)) {
            event.preventDefault();
            setDropping(!uploading && !!folder);
        }
    });
    window.addEventListener('dragleave', (event) => {
        if (!event.relatedTarget) {
            setDropping(false);
        }
    });
    window.addEventListener('drop', (event) => {
        if (isFileDrag(event)) {
            event.preventDefault();
            setDropping(false);
            if (!uploading && folder) {
                queueFiles(event.dataTransfer.files);
            }
        }
    });

    window.addEventListener('beforeunload', (event) => {
        if (uploading) {
            event.preventDefault();
        }
    });

    renderFolders();
    showFolder(folder);
    revealCurrentFolder();
})();
