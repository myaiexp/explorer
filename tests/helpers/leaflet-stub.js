// A fake Leaflet: layers record their type, position, options, icon and popup, and maps and groups list what is on them.
function layer(type, extra = {}) {
    return {
        type,
        ...extra,
        addTo(target) {
            target.addLayer(this);
            return this;
        },
        bindPopup(html) {
            this.popup = html;
            return this;
        },
        setStyle(style) {
            this.options = { ...this.options, ...style };
            return this;
        },
        setIcon(icon) {
            this.icon = icon;
            return this;
        },
    };
}

function container() {
    const layers = new Set();
    return {
        addLayer(l) { layers.add(l); },
        removeLayer(l) { layers.delete(l); },
        clearLayers() { layers.clear(); },
        layers() { return [...layers]; },
        ofType(type) { return [...layers].filter((l) => l.type === type); },
    };
}

/** Install `L` on globalThis. Call it before loading map-view.js. */
export function installLeafletStub() {
    const pointLayer = (type) => (latlng, options) => layer(type, { latlng, options: { ...options } });
    globalThis.L = {
        tileLayer: (url, options) => layer('tileLayer', { url, options }),
        map: () => ({ ...container(), setView() { return this; } }),
        control: { layers: (bases) => layer('control', { bases }) },
        layerGroup: () => layer('layerGroup', container()),
        polyline: (coords, options) => layer('polyline', { coords, options: { ...options } }),
        circleMarker: pointLayer('circleMarker'),
        marker: pointLayer('marker'),
        circle: pointLayer('circle'),
        divIcon: (options) => options,
    };
}
