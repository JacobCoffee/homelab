export function createAudience({ el, panel, request, toast, openPanel, acceptHost }) {
    const list = panel.querySelector('ul');
    const auto = panel.querySelector('input');
    const offer = document.getElementById('host-offer');
    const results = document.getElementById('preflight');
    const rows = new Map();
    const send = (action, payload) => request(`audience:${action}`, payload).catch(() => toast('Room changed. Try again.'));
    el.viewers.addEventListener('click', () => openPanel(panel));
    auto.addEventListener('change', () => send('autoPause', { enabled: auto.checked }));
    offer.querySelector('[data-accept]').addEventListener('click', acceptHost);
    offer.querySelector('[data-decline]').addEventListener('click', () => send('decline'));

    function addViewer(id) {
        const row = document.createElement('li');
        const avatar = document.createElement('img');
        avatar.alt = '';
        avatar.loading = 'lazy';
        avatar.addEventListener('error', () => { avatar.hidden = true; });
        const label = document.createElement('div');
        const name = document.createElement('bdi');
        const status = document.createElement('small');
        label.append(name, status);
        const handoff = document.createElement('button');
        handoff.type = 'button';
        handoff.className = 'text-btn';
        handoff.addEventListener('click', () => send('offer', { seat: handoff.dataset.pending ? null : id }));
        row.append(avatar, label, handoff);
        list.append(row);
        const entry = { row, avatar, name, status, handoff };
        rows.set(id, entry);
        return entry;
    }

    function update(data) {
        const audience = data.audience;
        if (!audience) return;
        auto.parentElement.hidden = !data.host;
        auto.checked = audience.autoPause;
        offer.hidden = !audience.offered;
        if (!audience.offered && el.reclaimDialog.dataset.transfer && el.reclaimDialog.open) el.reclaimDialog.close();
        const missing = new Set(rows.keys());
        for (const member of audience.roster) {
            missing.delete(member.id);
            const { avatar, name, status, handoff } = rows.get(member.id) ?? addViewer(member.id);
            if (member.avatar && !avatar.hasAttribute('src')) avatar.src = `/api/avatar/${member.id}`;
            if (!member.avatar) avatar.hidden = true;
            name.textContent = member.name + (member.me ? ' (you)' : '') + (member.host ? ' · Host' : '');
            const readiness = member.ready === undefined ? '' : member.ready === null ? 'Waiting' : member.ready ? 'Ready' : 'Not yet';
            status.textContent = [readiness, member.status, member.height && `${member.height}p`,
                member.buffer != null && `${member.buffer}s buffered`].filter(Boolean).join(' · ');
            status.classList.toggle('lagging', ['Disconnected', 'Buffering'].includes(member.status) || !!member.status?.endsWith('behind'));
            handoff.hidden = !data.host || member.me || !member.here;
            handoff.disabled = !!data.poll;
            if (audience.pending === member.id) handoff.dataset.pending = 'yes';
            else delete handoff.dataset.pending;
            handoff.textContent = handoff.dataset.pending ? 'Cancel' : 'Offer host';
            handoff.setAttribute('aria-label', `${handoff.textContent} · ${member.name}`);
        }
        for (const id of missing) {
            rows.get(id).row.remove();
            rows.delete(id);
        }
        results.hidden = !data.host || !data.checks;
        if (!results.hidden) {
            for (const [key, value] of Object.entries(data.checks)) {
                const field = results.querySelector(`[data-check="${key}"]`);
                field.textContent = value;
                field.classList.toggle('lagging', value === 'Failed' || value === 'Missing');
            }
        }
    }
    function reset() {
        rows.clear();
        list.replaceChildren();
        results.hidden = offer.hidden = true;
    }
    return { update, reset };
}
