// Static page controls — which function each button and picker in index.html runs.
//
// The CSP refuses inline script (deploy/nginx-wander-headers.conf), so an onclick=
// attribute on the page would be a dead control. Elements are bound directly, by id
// or data-step-*, rather than by one delegated listener that reads an attribute at
// click time: that would hand the same functions to any markup injected later.
//
// Second-to-last script, and separate from app.js, so a throw while app.js restores
// saved data leaves the buttons working. The functions belong to the feature scripts
// and are resolved as globals at call time; the arrows keep the event out of their
// arguments.

const PAGE_CLICKS = {
    prefsBtn: () => openPreferencesModal(),
    overflowBtn: () => toggleOverflowMenu(),
    enableCloudBackupBtn: () => enableCloudBackup(),
    copyBackupLinkBtn: () => copyBackupLink(),
    deleteCloudDataBtn: () => confirmDeleteCloudData(),
    toggleVisitedLayerBtn: () => toggleVisitedLayer(),
    exportVisitsBtn: () => exportVisits(),
    exportGpxBtn: () => exportGPX(),
    exportFitBtn: () => openFITModal(),
    saveLocationBtn: () => toggleSaveLocation(),
    useLocationBtn: () => useMyLocation(),
    generateBtn: () => generateDestination(),
    surpriseBtn: () => surpriseMe(),
    pickDestBtn: () => togglePickMode(),
    sendToWatchBtn: () => openFITModal(),
    copyRouteLinkBtn: () => copyRouteLink(),
    markVisitedBtn: () => toggleVisited(),
    favoriteBtn: () => toggleFavorite(),
    historyMoreBtn: () => toggleHistoryExpanded(),
    fitCancelBtn: () => closeFITModal(),
    fitDownloadBtn: () => confirmFITExport(),
    prefsDoneBtn: () => closePreferencesModal(),
};
for (const [id, run] of Object.entries(PAGE_CLICKS)) {
    document.getElementById(id).addEventListener('click', run);
}

// A click inside the dialog bubbles to the backdrop, so only one that lands on the
// backdrop itself closes the modal.
const PAGE_BACKDROPS = {
    fitModal: () => closeFITModal(),
    prefsModal: () => closePreferencesModal(),
};
for (const [id, close] of Object.entries(PAGE_BACKDROPS)) {
    document.getElementById(id).addEventListener('click', (e) => {
        if (e.target === e.currentTarget) close();
    });
}

// The +/− steppers carry their target and step in the markup.
const PAGE_STEPPERS = [
    ['[data-step-input]', (d) => stepNumInput(d.stepInput, Number(d.step))],
    ['[data-step-minutes]', (d) => stepBudgetMinutes(Number(d.stepMinutes))],
    ['[data-step-spread]', (d) => adjustSpread(Number(d.stepSpread))],
];
for (const [selector, step] of PAGE_STEPPERS) {
    for (const btn of document.querySelectorAll(selector)) {
        btn.addEventListener('click', () => { step(btn.dataset); });
    }
}

document.getElementById('importVisitsBtn').addEventListener('click', () => {
    document.getElementById('importInput').click();
});
document.getElementById('importInput').addEventListener('change', (e) => importVisits(e));
