// Transient #notification toast — single showToast helper + named variant wrappers.
// Loaded before app.js; the ~30 call sites call showError/showSuccess/showWarning.

// Per-variant config. Backgrounds are opaque because the toast lies over the map. `styles` is the exact set of inline style writes applied
// on show (insertion order = write order); every variant writes the same three
// props, so a toast that replaces another leaves none of its palette behind.
// `reset` lists the style props the hide-timeout clears — none for 'error',
// whose look is the stylesheet's own.
const TOAST_VARIANTS = {
    error: {
        styles: { color: '', background: '', borderColor: '' },
        timeout: 5000,
        reset: [],
    },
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
};

// The pending hide for the toast on screen. All toasts share one element, so a
// new one cancels it — otherwise the earlier toast's timer hides the later one.
let toastHideTimer;

function showToast(message, { variant = 'error' } = {}) {
    const config = TOAST_VARIANTS[variant];
    const el = document.getElementById('notification');
    el.textContent = message;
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
    }, config.timeout);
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
