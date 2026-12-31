(() => {
    'use strict';

    const MAX_FILE_SIZE = 32 * 1024 * 1024;
    const FILE_PATTERN = /\.(jpe?g|png)$/i;
    const FOLDER_SEARCH_THRESHOLD = 8;

    const images = JSON.parse(document.getElementById('library').dataset.images);
    const grid = document.getElementById('photos');
    const folderInput = document.getElementById('folder-name');
    const folderModal = bootstrap.Modal.getOrCreateInstance('#folder-modal');
    const selected = new Set();
    const exists = (name) => Object.hasOwn(images, name);
    const folderNames = () => Object.keys(images).sort();
    const folderUrl = (name) => '/folders/' + encodeURIComponent(name);
    const imagesUrl = (name) => folderUrl(name) + '/images';
    let folder = [new URLSearchParams(location.search).get('folder'), localStorage.getItem('folder')]
        .find(exists) || folderNames()[0];
    let selecting = false;
    let viewer = null;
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

    function createViewer() {
        const save = $('<button type="button" class="btn btn-accent position-fixed top-0 start-0 m-3" hidden>')
            .text(ui.t('SaveOrientation'))[0];
        let imageVersion;
        const preview = new Viewer(grid, {
            navbar: false,
            url: 'data-original',
            zIndex: 1050,
            transition: !matchMedia('(prefers-reduced-motion: reduce)').matches,
            ready() {
                preview.viewer.append(save);
                $(preview.toolbar).on('click keydown', '.viewer-reset', (event) => {
                    if (event.type === 'click' || event.key === 'Enter') {
                        save.hidden = true;
                    }
                });
            },
            view(event) {
                if (save.disabled) {
                    event.preventDefault();
                    return;
                }
                save.hidden = true;
                imageVersion = fetch(event.detail.image.src, { method: 'HEAD', cache: 'no-store' })
                    .then((response) => response.headers.get('X-Image-Version'))
                    .catch(() => null);
            },
            rotate({ detail: { degree, originalEvent } }) {
                if (originalEvent?.type !== 'click' && originalEvent?.type !== 'keydown') {
                    return;
                }
                const { width, height } = preview.viewerData;
                const { naturalWidth, naturalHeight, ratio } = preview.initialImageData;
                const fit = Math.min(width / naturalHeight, height / naturalWidth) * preview.options.initialCoverage;
                preview.zoomTo(degree % 180 === 0 ? ratio : Math.min(1, fit));
            },
            rotated: updateSave,
            scaled: updateSave,
        });

        function orientation() {
            const { rotate, scaleX, scaleY } = preview.imageData;
            const rotation = (rotate % 360 + 360) % 360;
            return { rotation, flipHorizontal: scaleX < 0, flipVertical: scaleY < 0 };
        }

        function updateSave() {
            const { rotation, flipHorizontal, flipVertical } = orientation();
            save.hidden = rotation % 90 !== 0
                || (rotation === 0 && !flipHorizontal && !flipVertical)
                || (rotation === 180 && flipHorizontal && flipVertical);
        }

        function setSaving(value) {
            save.disabled = value;
            preview.toolbar.inert = value;
            preview.canvas.inert = value;
        }

        save.addEventListener('click', async () => {
            const photo = preview.images[preview.index];
            const url = photo.dataset.original.split('?')[0];
            const edits = orientation();
            setSaving(true);
            const version = await imageVersion;
            if (!version) {
                setSaving(false);
                ui.toast(ui.t('RequestFailed'), true);
                return;
            }
            const saved = await ui.sendJson('PATCH', url, { ...edits, version });
            setSaving(false);
            if (!saved) {
                return;
            }

            const suffix = '?v=' + Date.now();
            photo.dataset.original = url + suffix;
            photo.src = photo.src.split('?')[0] + suffix;
            if (viewer === preview && preview.images[preview.index] === photo) {
                preview.hide(true);
            }
            ui.toast(ui.t('Saved'));
        });
        return preview;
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
            const imagePath = imagesUrl(folder) + '/' + encodeURIComponent(image);
            $('<img loading="lazy">')
                .attr({
                    src: folderUrl(folder) + '/thumbnails/' + encodeURIComponent(image),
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
            viewer = createViewer();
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
        $('#delete-selected').prop('disabled', true);
        await ui.sendJson('DELETE', imagesUrl(target), { names: [...selected] });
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
