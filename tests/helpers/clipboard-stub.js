// Fake navigator.clipboard — jsdom has none, so a suite installs its own writeText.
export function stubClipboard(writeText) {
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
    });
}
