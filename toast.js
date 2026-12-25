// Transient #notification toast — single showToast helper + named variant wrappers.
// Loaded before app.js; the ~30 call sites call showError/showSuccess/showWarning.

// Per-variant config, least serious first (TOAST_SEVERITY reads the order).
// Backgrounds are opaque because the toast lies over the map. `styles` is the
// exact set of inline style writes applied on show (insertion order = write
// order); every variant writes the same three props, so a toast that replaces
// another leaves none of its palette behind.
// `reset` lists the style props the hide-timeout clears — none for 'error',
// whose look is the stylesheet's own.
const TOAST_VARIANTS = {
    success: {
        styles: {
            color: '#86efac',
            background: 'rgb(37, 61, 46)',
            borderColor: 'rgba(34, 197, 94, 0.3)',
        },
        timeout: 4000,
        reset: ['color', 'background', 'borderColor'],
    },
    warning: {
        styles: {
            color: '#fcd34d',
            background: 'rgb(68, 55, 33)',
            borderColor: 'rgba(245, 158, 11, 0.3)',
        },
        timeout: 5000,
        reset: ['color', 'background', 'borderColor'],
    },
    error: {
        styles: { color: '', background: '', borderColor: '' },
        timeout: 5000,
        reset: [],
    },
};

// The pending hide for the toast on screen. All toasts share one element, so a
// new one cancels it — otherwise the earlier toast's timer hides the later one.
let toastHideTimer;

const TOAST_SEVERITY = Object.keys(TOAST_VARIANTS);

// What the current task has shown so far: { messages, variant, timeout }, or null.
// The browser paints between tasks, so a second toast in the same task would
// replace the first before anyone saw it (a build's storage-full error, then its
// route warning). Those are joined instead; a later task's toast replaces.
let toastBurst = null;

function joinBurst(message, variant) {
    const { timeout } = TOAST_VARIANTS[variant];
    if (!toastBurst) {
        setTimeout(() => { toastBurst = null; }, 0);
        return { messages: [message], variant, timeout };
    }
    if (toastBurst.messages.includes(message)) return toastBurst;
    const moreSerious = TOAST_SEVERITY.indexOf(variant) > TOAST_SEVERITY.indexOf(toastBurst.variant);
    return {
        messages: [...toastBurst.messages, message],
        variant: moreSerious ? variant : toastBurst.variant,
        timeout: toastBurst.timeout + timeout,
    };
}

function showToast(message, { variant = 'error' } = {}) {
    const el = document.getElementById('notification');
    // Taken down since (a new build clears it): its message is not wanted back.
    if (!el.classList.contains('active')) toastBurst = null;
    toastBurst = joinBurst(message, variant);
    const { messages, timeout } = toastBurst;
    const config = TOAST_VARIANTS[toastBurst.variant];
    el.textContent = messages.join(' ');
    for (const [prop, value] of Object.entries(config.styles)) {
        el.style[prop] = value;
    }
    el.classList.add('active');
    clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(() => {
        el.classList.remove('active');
        for (const prop of config.reset) {
            el.style[prop] = '';
        }
    }, timeout);
}

// Thin delegates — keep call sites byte-identical.
function showError(message) { showToast(message, { variant: 'error' }); }
function showSuccess(message) { showToast(message, { variant: 'success' }); }
function showWarning(message) { showToast(message, { variant: 'warning' }); }

// Browser script tags hoist top-level function declarations to window
// automatically. Explicit globalThis assignment makes the helpers loadable
// from non-script consumers (vm.compileFunction in tests/helpers/load.js).
globalThis.TOAST_VARIANTS = TOAST_VARIANTS;
globalThis.showToast = showToast;
globalThis.showError = showError;
globalThis.showSuccess = showSuccess;
globalThis.showWarning = showWarning;
