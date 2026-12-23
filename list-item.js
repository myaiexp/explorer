// Shared list-row DOM — the .history-item factory and the × delete button, plus
// the destination-row render loop behind the history and favorites lists, and the
// lookup from a rendered row back to its stored one. Loaded after visit-shape.js
// (for destCoordsOrNull and idOrNull).

// The × delete button every list row carries, saved-locations' rows included.
function buildDeleteButton(onDelete) {
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'history-delete';
    del.title = 'Remove';
    del.textContent = '×';
    del.addEventListener('click', onDelete);
    return del;
}

// Build the shared .history-item skeleton used by both the history and the
// favorites lists: a name line, a meta line, and a × delete button. Callers
// supply the label/meta text plus the select and delete click handlers.
function buildListItem(label, meta, onSelect, onDelete) {
    const item = document.createElement('div');
    item.className = 'history-item';
    item.addEventListener('click', onSelect);

    const nameEl = document.createElement('div');
    nameEl.className = 'history-item-name';
    nameEl.textContent = label;
    item.appendChild(nameEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'history-item-meta';
    metaEl.textContent = meta;
    item.appendChild(metaEl);

    item.appendChild(buildDeleteButton(onDelete));

    return item;
}

// A stored destination's row label: its name, or its coords when it has none.
// `dest` is the entry's destCoordsOrNull result.
function destListLabel(entry, dest) {
    return entry.destName ||
        `${dest.destLat.toFixed(4)}, ${dest.destLng.toFixed(4)}`;
}

// A stored destination's walk distance, or '' when the row carries none.
function destListDistance(entry) {
    return Number.isFinite(entry.distance) ? `${entry.distance.toFixed(1)} km` : '';
}

// Replace `list`'s rows with one per usable entry and return how many it drew.
// meta(entry) gives the meta line; onSelect(entry) and onDelete(entry, event)
// receive the entry the row shows, never its position: another tab can reorder the
// stored array without this list re-rendering. warnLabel names the caller in the
// skip warning.
function renderDestRows(entries, list, { meta, onSelect, onDelete, warnLabel }) {
    list.replaceChildren();
    let skipped = 0;
    let rendered = 0;
    entries.forEach((entry) => {
        // Skip rather than throw: both callers run from app.js's top level, so one
        // unusable stored row would abort hash restore and the rest of init —
        // the same class visitRenderParts guards for visits.
        const dest = destCoordsOrNull(entry);
        if (!dest) { skipped++; return; }
        list.appendChild(buildListItem(destListLabel(entry, dest), meta(entry),
            () => onSelect(entry),
            (e) => onDelete(entry, e)));
        rendered++;
    });
    if (skipped > 0) {
        console.warn(`${warnLabel}: skipped ${skipped} unusable row(s)`);
    }
    return rendered;
}

// A row's fields without its id, as a comparable string.
function rowContent(row) {
    return JSON.stringify({ ...row, id: undefined });
}

// Where a rendered entry sits in a freshly read stored array, or -1 when it is no
// longer there. Ids compare as strings because sync-repair.js rewrites numeric ids.
// Legacy rows can share an id, so a row matching on id and content wins over one
// matching on id alone. sync-repair.js also gives a new id to a row whose own is
// missing or unusable, so that entry is found by its content.
function storedRowIndex(rows, entry) {
    const content = rowContent(entry);
    const sameId = (row) => String(row?.id) === String(entry.id);
    const sameContent = (row) => rowContent(row) === content;
    const exact = rows.findIndex((row) => sameId(row) && sameContent(row));
    if (exact >= 0) return exact;
    return rows.findIndex(idOrNull(entry.id) === null ? sameContent : sameId);
}

globalThis.buildDeleteButton = buildDeleteButton;
globalThis.buildListItem = buildListItem;
globalThis.destListLabel = destListLabel;
globalThis.destListDistance = destListDistance;
globalThis.renderDestRows = renderDestRows;
globalThis.storedRowIndex = storedRowIndex;
