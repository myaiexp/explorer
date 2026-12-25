// @vitest-environment jsdom
/**
 * Tests for spread-control.js's rerouteWithCurrentSpread — the session rewrite
 * that must keep visitId so the mark-visited button stays honest.
 * buildRouteForMode's null legs (routing failed, not a throw) must not wipe the
 * previous session or clear the drawn polylines first. What a reroute asks
 * junctions-cache for is spread-reroute-corridor.test.js.
 */

import { describe, test, expect } from 'vitest';
import { SPREAD, installRouteOptionsStub } from './helpers/route-options-stub.js';
import {
    installSpreadControlSuite, baseSession, OUTBOUND, RETURN,
    errors, clearRouteLines, buildRouteForMode, renderRouteTail,
} from './helpers/spread-control-suite.js';

installSpreadControlSuite();

describe('rerouteWithCurrentSpread', () => {
    test('preserves visitId, forwards the form options, and writes the new legs', async () => {
        const session = baseSession();
        setCurrentSession(session);
        installRouteOptionsStub({ winterMode: true, avoidBacktracking: true });

        await rerouteWithCurrentSpread();

        expect(buildRouteForMode).toHaveBeenCalledTimes(1);
        expect(readRouteBuildOptions).toHaveBeenCalledWith('round');
        const [lat, lng, dLat, dLng, opts] = buildRouteForMode.mock.calls[0];
        expect([lat, lng, dLat, dLng]).toEqual([62.1, 25.7, 62.2, 25.8]);
        expect(opts.tripMode).toBe('round');
        expect(opts.winterMode).toBe(true);
        expect(opts.spread).toBe(SPREAD);
        expect(opts.maxKm).toBe(5);
        expect(opts.avoidBacktracking).toBe(true);
        expect(clearRouteLines).toHaveBeenCalledTimes(1);

        const next = getCurrentSession();
        expect(next).not.toBe(session);
        expect(next.visitId).toBe('visit-1');
        expect(next.destName).toBe('Park');
        expect(next.distance).toBe(2.4);
        expect(next.routeCoords).toBe(OUTBOUND.coords);
        expect(next.returnRouteCoords).toBe(RETURN.coords);
    });

    test('clears the old lines before drawing the new ones, so the reroute is not wiped', async () => {
        setCurrentSession(baseSession());
        const order = [];
        clearRouteLines.mockImplementation(() => { order.push('clear'); });
        renderRouteTail.mockImplementation(() => { order.push('draw'); return { totalWalkKm: 2.4 }; });

        await rerouteWithCurrentSpread();

        expect(order).toEqual(['clear', 'draw']);
    });

    test('one-way reroutes in the trip mode of the session and keeps visitId', async () => {
        setCurrentSession(baseSession({ tripMode: 'one-way' }));
        await rerouteWithCurrentSpread();
        expect(getCurrentSession().visitId).toBe('visit-1');
        expect(readRouteBuildOptions).toHaveBeenCalledWith('one-way');
    });

    test('one-way with outbound and no return is a usable replacement', async () => {
        setCurrentSession(baseSession({ tripMode: 'one-way', routeCoords: OUTBOUND.coords }));
        buildRouteForMode.mockResolvedValue({ outbound: OUTBOUND, return: null });
        await rerouteWithCurrentSpread();
        expect(errors).toEqual([]);
        expect(clearRouteLines).toHaveBeenCalledTimes(1);
        expect(renderRouteTail).toHaveBeenCalled();
        expect(getCurrentSession().routeCoords).toBe(OUTBOUND.coords);
    });

    test('buildRouteForMode throw shows the error without wiping the previous session', async () => {
        const session = baseSession({
            routeCoords: OUTBOUND.coords,
            returnRouteCoords: RETURN.coords,
        });
        setCurrentSession(session);
        buildRouteForMode.mockRejectedValue(new Error('OSRM unreachable'));

        await rerouteWithCurrentSpread();

        expect(errors).toEqual(['OSRM unreachable']);
        expect(getCurrentSession()).toBe(session);
        expect(getCurrentSession().visitId).toBe('visit-1');
        expect(getCurrentSession().routeCoords).toBe(OUTBOUND.coords);
        expect(getCurrentSession().distance).toBe(2.0);
        expect(renderRouteTail).not.toHaveBeenCalled();
        // A failed build must not blank the map before the replacement
        // exists — clearRouteLines used to run above the await, so a throw left
        // markers with no polylines and no way to redraw the previous route.
        expect(clearRouteLines).not.toHaveBeenCalled();
    });

    test('null legs keep the previous session and do not clear the drawn route', async () => {
        // buildRouteForMode returns null legs when routing fails — it does
        // not throw. That used to fall through to setCurrentSession
        // with nulled coords after the map had already been wiped.
        const session = baseSession({
            routeCoords: OUTBOUND.coords,
            returnRouteCoords: RETURN.coords,
            distance: 2.0,
        });
        setCurrentSession(session);
        buildRouteForMode.mockResolvedValue({ outbound: null, return: null });

        await rerouteWithCurrentSpread();

        expect(getCurrentSession()).toBe(session);
        expect(getCurrentSession().visitId).toBe('visit-1');
        expect(getCurrentSession().routeCoords).toBe(OUTBOUND.coords);
        expect(getCurrentSession().returnRouteCoords).toBe(RETURN.coords);
        expect(getCurrentSession().distance).toBe(2.0);
        expect(clearRouteLines).not.toHaveBeenCalled();
        expect(renderRouteTail).not.toHaveBeenCalled();
        expect(errors).toEqual(['Failed to adjust route.']);
    });

    test('loop with outbound but no return keeps the previous route', async () => {
        // A usable replacement for a loop is BOTH legs. Outbound-only used to
        // clear the map and rewrite the session.
        const session = baseSession({
            routeCoords: OUTBOUND.coords,
            returnRouteCoords: RETURN.coords,
            distance: 2.0,
        });
        setCurrentSession(session);
        buildRouteForMode.mockResolvedValue({ outbound: OUTBOUND, return: null });

        await rerouteWithCurrentSpread();

        expect(getCurrentSession()).toBe(session);
        expect(getCurrentSession().returnRouteCoords).toBe(RETURN.coords);
        expect(clearRouteLines).not.toHaveBeenCalled();
        expect(renderRouteTail).not.toHaveBeenCalled();
        expect(errors).toEqual(['Failed to adjust route.']);
    });

    test('a leg with empty coords is a failed route and keeps the previous one', async () => {
        const session = baseSession({
            routeCoords: OUTBOUND.coords,
            returnRouteCoords: RETURN.coords,
        });
        setCurrentSession(session);
        buildRouteForMode.mockResolvedValue({
            outbound: OUTBOUND, return: { ...RETURN, coords: [] },
        });

        await rerouteWithCurrentSpread();

        expect(getCurrentSession()).toBe(session);
        expect(clearRouteLines).not.toHaveBeenCalled();
        expect(errors).toEqual(['Failed to adjust route.']);
    });

    test('one-way with no outbound keeps the previous route even if a return is present', async () => {
        const session = baseSession({
            tripMode: 'one-way',
            routeCoords: OUTBOUND.coords,
            distance: 2.0,
        });
        setCurrentSession(session);
        buildRouteForMode.mockResolvedValue({ outbound: null, return: RETURN });

        await rerouteWithCurrentSpread();

        expect(getCurrentSession()).toBe(session);
        expect(getCurrentSession().routeCoords).toBe(OUTBOUND.coords);
        expect(clearRouteLines).not.toHaveBeenCalled();
        expect(renderRouteTail).not.toHaveBeenCalled();
        expect(errors).toEqual(['Failed to adjust route.']);
    });

    test('no session is a no-op', async () => {
        await rerouteWithCurrentSpread();
        expect(buildRouteForMode).not.toHaveBeenCalled();
    });
});
