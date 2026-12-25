// Cloud-backup UI — consent toast plus the overflow-menu sync controls.

// WanderSync lives in sync.js; showError/showSuccess/showWarning in toast.js — both loaded
// before this and used as globals.

// accept() leaves the account's token in the address bar, so sharing the page
// from the browser hands over the backup.
const SHARE_REMINDER = 'Share walks with the route’s link button, not this page’s address.';

function showConsentToast() {
    return new Promise((resolve) => {
        if (document.getElementById('cloudConsentToast')) {
            resolve('declined');
            return;
        }

        const toast = document.createElement('div');
        toast.className = 'toast-consent';
        toast.id = 'cloudConsentToast';

        const msg = document.createElement('div');
        msg.className = 'toast-consent-message';
        msg.textContent =
            'Wander can save your visits, saved locations, and favorites ' +
            'to a database on mase.fi so they survive clearing your browser. ' +
            'This page’s address then becomes the private key to that backup: ' +
            'anyone you send it to can read, change, or delete it.';
        toast.appendChild(msg);

        const buttons = document.createElement('div');
        buttons.className = 'toast-consent-buttons';

        const declineBtn = document.createElement('button');
        declineBtn.type = 'button';
        declineBtn.textContent = 'Decline';

        const acceptBtn = document.createElement('button');
        acceptBtn.type = 'button';
        acceptBtn.className = 'primary';
        acceptBtn.textContent = 'Accept';

        const openedAs = WanderSync.getState().state;
        let settled = false;
        let autoTimer;
        const settle = (choice) => {
            if (settled) return;
            settled = true;
            clearTimeout(autoTimer);
            window.removeEventListener('wander-sync-state-change', closeIfAnswered);
            toast.remove();
            resolve(choice);
        };
        // The question can be answered in another tab while it is open here.
        const closeIfAnswered = () => {
            const { state } = WanderSync.getState();
            if (state === 'accepted') settle('accepted');
            else if (state === 'declined' && openedAs !== 'declined') settle('declined');
        };
        window.addEventListener('wander-sync-state-change', closeIfAnswered);

        declineBtn.addEventListener('click', () => {
            WanderSync.decline();
            settle('declined');
        });
        acceptBtn.addEventListener('click', () => {
            if (settled) return;
            // Drop the auto-decline timer as soon as Accept is in flight —
            // otherwise a slow POST /accounts that straddles the 30s mark
            // would persist declined on top of (or instead of) the accept.
            clearTimeout(autoTimer);
            acceptBtn.disabled = true;
            declineBtn.disabled = true;
            acceptBtn.textContent = 'Saving…';
            WanderSync.accept().then((result) => {
                const skipped = result ? result.skipped : 0;
                if (skipped > 0) {
                    showWarning(`Cloud backup enabled. ${skipped} damaged ${skipped === 1
                        ? 'entry could not be backed up and is'
                        : 'entries could not be backed up and are'} on this device only. ${SHARE_REMINDER}`);
                } else {
                    showSuccess(`Cloud backup enabled. ${SHARE_REMINDER}`);
                }
                settle('accepted');
            }).catch((err) => {
                console.warn('Cloud backup enable failed', err);
                // 413 is the server's size cap: the same data fails every time.
                showError(err && err.status === 413
                    ? 'Your saved walks are too large for cloud backup. Use “Export visits” in the menu to save them to a file.'
                    : 'Could not enable cloud backup. Try again later.');
                settle('declined');
            });
        });

        buttons.appendChild(declineBtn);
        buttons.appendChild(acceptBtn);
        toast.appendChild(buttons);

        autoTimer = setTimeout(() => {
            if (!settled) {
                WanderSync.decline();
                settle('declined');
            }
        }, 30000);
        document.body.appendChild(toast);
    });
}

window.WanderSyncUI = { showConsentToast };

function enableCloudBackup() {
    closeOverflowMenuIfOpen();
    WanderSync.requestConsent();
}

function copyBackupLink() {
    closeOverflowMenuIfOpen();
    const link = WanderSync.getState().link;
    if (!link) { showError('No backup link available.'); return; }
    navigator.clipboard.writeText(link).then(
        () => showSuccess('Backup link copied — open it on any device to restore your data.'),
        () => showError('Failed to copy link.')
    );
}

function confirmDeleteCloudData() {
    closeOverflowMenuIfOpen();
    if (!confirm('Delete your cloud data permanently? Your local data will be kept.')) return;
    WanderSync.deleteAccount().then((outcome) => {
        // The refusal can also mean a wrong token, so it cannot claim a deletion.
        if (outcome === 'disconnected') {
            showWarning('This device was disconnected: its backup link no longer opens an account. Your walks are still on this device.');
        } else {
            showSuccess('Cloud data deleted.');
        }
    }).catch((err) => {
        console.warn('Delete cloud data failed', err);
        showError('Could not delete cloud data. Try again later.');
    });
}

// closeOverflowMenuIfOpen lives in overflow-menu.js (sole owner of the menu's
// open state); called here as a global after acting on a menu item.

function updateSyncMenu() {
    const s = WanderSync.getState();
    const status = document.getElementById('syncStatus');
    const usernameEl = document.getElementById('syncUsername');
    const enableBtn = document.getElementById('enableCloudBackupBtn');
    const copyLinkBtn = document.getElementById('copyBackupLinkBtn');
    const deleteBtn = document.getElementById('deleteCloudDataBtn');
    if (s.state === 'accepted') {
        status.style.display = '';
        usernameEl.textContent = s.username || '';
        enableBtn.style.display = 'none';
        copyLinkBtn.style.display = '';
        deleteBtn.style.display = '';
    } else {
        status.style.display = 'none';
        usernameEl.textContent = '';
        enableBtn.style.display = '';
        copyLinkBtn.style.display = 'none';
        deleteBtn.style.display = 'none';
    }
}

window.addEventListener('wander-sync-state-change', updateSyncMenu);

globalThis.showConsentToast = showConsentToast;
globalThis.enableCloudBackup = enableCloudBackup;
globalThis.copyBackupLink = copyBackupLink;
globalThis.confirmDeleteCloudData = confirmDeleteCloudData;
globalThis.updateSyncMenu = updateSyncMenu;
