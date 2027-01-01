// Chapters & autoplay panel: automatic next episode countdown (cancellable by
// anyone present), chapter navigation, skip intro/credits using Jellyfin media
// segments, and a hover-scrub timeline preview. The preview prefers Jellyfin
// Trickplay tiles; when Trickplay isn't available (as on this deployment) it
// falls back to frames captured client-side from the video element itself as
// playback progresses, and finally to a plain time/chapter tooltip.

const CAPTURE_BUCKET_S = 10;
const CAPTURE_MAX = 200;
const CAPTURE_WIDTH = 160;
const CAPTURE_HEIGHT = 90;

const SKIP_LABELS = { intro: 'Skip intro', recap: 'Skip recap', preview: 'Skip preview', outro: 'Skip credits', commercial: 'Skip' };

function formatClock(seconds) {
    seconds = Math.max(0, Math.floor(seconds || 0));
    const m = Math.floor(seconds / 60), s = seconds % 60, h = Math.floor(m / 60);
    if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

export function createEpisodes(ctx) {
    const { el, panel, overlay, getState, request, seekTo, toast } = ctx;
    const video = el.video;

    // ---------- Panel: autoplay toggle + chapter list ----------
    panel.innerHTML = `
      <label class="tracks-menu__toggle episodes-autonext" hidden>
        <input type="checkbox" />
        <span>Play the next episode automatically</span>
      </label>
      <div class="episodes-chapters" hidden>
        <p class="episodes-chapters__label">Chapters</p>
        <ul class="episodes-chapters__list"></ul>
      </div>
    `;
    const autoNextToggle = panel.querySelector('.episodes-autonext');
    const autoNextInput = autoNextToggle.querySelector('input');
    const chaptersWrap = panel.querySelector('.episodes-chapters');
    const chaptersList = panel.querySelector('.episodes-chapters__list');

    let autoNextBusy = false;
    autoNextInput.addEventListener('change', async () => {
        const allow = autoNextInput.checked;
        if (autoNextBusy) return;
        autoNextBusy = true;
        try { await request('episode:autoNext', { allow }); }
        catch { autoNextInput.checked = !allow; toast('Could not change autoplay.'); }
        finally { autoNextBusy = false; }
    });

    // ---------- Overlay: up-next countdown, skip intro/credits, hover preview ----------
    overlay.innerHTML = `
      <div class="episodes-countdown" hidden role="status" aria-live="polite">
        <span class="episodes-countdown__text"></span>
        <button type="button" class="text-btn episodes-countdown__cancel">Cancel</button>
      </div>
      <div class="episodes-skip" hidden>
        <button type="button" class="btn btn--accent episodes-skip__btn"></button>
      </div>
      <div class="episodes-preview" hidden>
        <div class="episodes-preview__image"></div>
        <span class="episodes-preview__time"></span>
      </div>
    `;
    const countdownEl = overlay.querySelector('.episodes-countdown');
    const countdownText = countdownEl.querySelector('.episodes-countdown__text');
    const cancelBtn = countdownEl.querySelector('.episodes-countdown__cancel');
    const skipWrap = overlay.querySelector('.episodes-skip');
    const skipBtn = skipWrap.querySelector('.episodes-skip__btn');
    const preview = overlay.querySelector('.episodes-preview');
    const previewImage = preview.querySelector('.episodes-preview__image');
    const previewTime = preview.querySelector('.episodes-preview__time');

    let cancelBusy = false;
    cancelBtn.addEventListener('click', async () => {
        if (cancelBusy) return;
        cancelBusy = true;
        try { await request('episode:cancelNext'); }
        catch { toast('Could not cancel.'); }
        finally { cancelBusy = false; }
    });

    let skipTarget = null;
    skipBtn.addEventListener('click', () => {
        if (skipTarget == null) return;
        seekTo(skipTarget);
        skipWrap.hidden = true;
        skipTarget = null;
    });

    // ---------- State ----------
    let chapters = [];
    let segments = {};
    let trickplay = null;
    let titleKey = null;
    let chapterHost = null;

    // ---------- Client-side frame capture (fallback hover preview) ----------
    const captures = new Map(); // bucket seconds -> object URL, insertion-ordered for FIFO eviction
    const captureCanvas = document.createElement('canvas');
    captureCanvas.width = CAPTURE_WIDTH;
    captureCanvas.height = CAPTURE_HEIGHT;
    const captureCtx = captureCanvas.getContext('2d', { alpha: false });
    let capturing = false;

    function clearCaptures() {
        for (const url of captures.values()) URL.revokeObjectURL(url);
        captures.clear();
    }

    function captureFrame() {
        if (capturing || trickplay || !video.videoWidth || video.seeking || video.paused) return;
        const bucket = Math.floor(video.currentTime / CAPTURE_BUCKET_S) * CAPTURE_BUCKET_S;
        if (captures.has(bucket)) return;
        capturing = true;
        const title = titleKey;
        try {
            captureCtx.drawImage(video, 0, 0, CAPTURE_WIDTH, CAPTURE_HEIGHT);
            captureCanvas.toBlob(blob => {
                capturing = false;
                if (!blob || title !== titleKey || captures.has(bucket)) return;
                captures.set(bucket, URL.createObjectURL(blob));
                while (captures.size > CAPTURE_MAX) {
                    const oldest = captures.keys().next().value;
                    URL.revokeObjectURL(captures.get(oldest));
                    captures.delete(oldest);
                }
            }, 'image/jpeg', 0.6);
        } catch {
            // A tainted canvas (cross-origin frame) throws here; the text-only
            // fallback still works without it.
            capturing = false;
        }
    }
    video.addEventListener('timeupdate', captureFrame);

    function nearestCapture(seconds) {
        const bucket = Math.round(seconds / CAPTURE_BUCKET_S) * CAPTURE_BUCKET_S;
        return captures.get(bucket) ?? captures.get(bucket - CAPTURE_BUCKET_S) ?? captures.get(bucket + CAPTURE_BUCKET_S) ?? null;
    }

    // ---------- Chapters ----------
    function chapterAt(seconds) {
        let best = null;
        for (const c of chapters) if (c.start <= seconds && (!best || c.start > best.start)) best = c;
        return best;
    }

    function renderChapters(host) {
        chaptersWrap.hidden = chapters.length === 0;
        chaptersList.replaceChildren(...chapters.map(c => {
            const li = document.createElement('li');
            const label = `${formatClock(c.start)} \u00b7 ${c.name}`;
            if (host) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'text-btn episodes-chapters__item';
                btn.textContent = label;
                btn.addEventListener('click', () => seekTo(c.start));
                li.append(btn);
            } else {
                li.className = 'episodes-chapters__item episodes-chapters__item--static';
                li.textContent = label;
            }
            return li;
        }));
    }

    // ---------- Skip intro/credits ----------
    function updateSkip(host, position) {
        if (!host) { skipWrap.hidden = true; skipTarget = null; return; }
        const active = Object.entries(segments).find(([, seg]) => position >= seg.start && position < seg.end - 1);
        if (!active) { skipWrap.hidden = true; skipTarget = null; return; }
        const [type, seg] = active;
        skipTarget = seg.end;
        skipBtn.textContent = SKIP_LABELS[type] || 'Skip';
        skipWrap.hidden = false;
    }

    // ---------- Hover timeline preview ----------
    // Listens on the scrub container, not the (possibly disabled-for-guests) seek
    // input itself, so the preview stays useful to guests who can't seek.
    const scrub = el.seek.parentElement;

    function hidePreview() { preview.hidden = true; }

    function showPreview(clientX) {
        const duration = getState()?.duration;
        if (!duration) return;
        const rect = el.seek.getBoundingClientRect();
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const seconds = ratio * duration;
        const chapter = chapterAt(seconds);
        previewTime.textContent = chapter ? `${formatClock(seconds)} \u00b7 ${chapter.name}` : formatClock(seconds);

        let width = 120, height = 68, hasImage = false;
        if (trickplay) {
            const idx = Math.min(trickplay.thumbnailCount - 1, Math.max(0, Math.floor((seconds * 1000) / trickplay.interval)));
            const perTile = trickplay.tileWidth * trickplay.tileHeight;
            const page = Math.floor(idx / perTile);
            const within = idx % perTile;
            const col = within % trickplay.tileWidth;
            const row = Math.floor(within / trickplay.tileWidth);
            width = trickplay.width; height = trickplay.height;
            previewImage.style.backgroundImage = `url(/api/episode/trickplay?width=${trickplay.width}&index=${page})`;
            previewImage.style.backgroundPosition = `-${col * width}px -${row * height}px`;
            previewImage.style.backgroundSize = `${width * trickplay.tileWidth}px ${height * trickplay.tileHeight}px`;
            hasImage = true;
        } else {
            const captured = nearestCapture(seconds);
            if (captured) {
                width = CAPTURE_WIDTH; height = CAPTURE_HEIGHT;
                previewImage.style.backgroundImage = `url(${captured})`;
                previewImage.style.backgroundPosition = '0 0';
                previewImage.style.backgroundSize = `${width}px ${height}px`;
                hasImage = true;
            }
        }
        previewImage.hidden = !hasImage;
        previewImage.style.width = `${width}px`;
        previewImage.style.height = `${height}px`;

        const left = Math.min(window.innerWidth - width / 2 - 8, Math.max(width / 2 + 8, clientX));
        preview.style.left = `${left}px`;
        preview.style.bottom = `${window.innerHeight - rect.top + 10}px`;
        preview.hidden = false;
    }

    scrub.addEventListener('mousemove', event => showPreview(event.clientX));
    scrub.addEventListener('mouseleave', hidePreview);

    // ---------- update/reset (called by player.js) ----------
    function update(data) {
        const ep = data.episodes;
        if (!ep || !ep.active) { reset(); return; }
        const key = `${data.posterId}|${data.episode ?? ''}`;
        const changed = key !== titleKey;
        if (changed) { titleKey = key; clearCaptures(); hidePreview(); }
        if (changed || chapterHost !== ep.host || chapters.length !== ep.chapters.length) {
            chapters = ep.chapters;
            chapterHost = ep.host;
            renderChapters(ep.host);
        }
        segments = ep.segments;
        trickplay = ep.trickplay;
        updateSkip(ep.host && !data.poll, data.position);

        autoNextToggle.hidden = !ep.episodeMode || !ep.host || !ep.hasNext;
        panel.closest('details').hidden = chaptersWrap.hidden && autoNextToggle.hidden;
        autoNextInput.checked = Boolean(ep.autoNext);

        if (ep.countdown) {
            countdownText.textContent = `Next episode in ${ep.countdown.secondsLeft}s`;
            countdownEl.hidden = false;
        } else {
            countdownEl.hidden = true;
        }
    }

    function reset() {
        chapters = [];
        segments = {};
        trickplay = null;
        titleKey = null;
        clearCaptures();
        chaptersWrap.hidden = true;
        autoNextToggle.hidden = true;
        countdownEl.hidden = true;
        skipWrap.hidden = true;
        skipTarget = null;
        hidePreview();
    }

    reset();
    return { update, reset };
}
