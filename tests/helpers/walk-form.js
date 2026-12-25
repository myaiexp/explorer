// The real page's walk form, for suites that run settings.js.
import { INDEX_HTML } from './index-html.js';

/**
 * Everything in the controls panel above the result card. settings.js looks up
 * every SETTINGS_FIELDS element without a null check, so a suite running it needs
 * all of them; taken from the page, a new control needs no fixture edit.
 *
 * #locationTypeSelect is empty, as in index.html: load 'poi-types' after
 * inserting the form when a test needs its options.
 */
export const WALK_FORM_HTML = (() => {
    const resultCard = new DOMParser()
        .parseFromString(INDEX_HTML, 'text/html')
        .getElementById('resultPanel');
    const controls = [];
    for (let el = resultCard.previousElementSibling; el; el = el.previousElementSibling) {
        controls.unshift(el.outerHTML);
    }
    return controls.join('\n');
})();
