// FIT turn cues — turns a routed leg's OSRM steps into Garmin course points.
// Loaded after geo-utils.js (haversineM, cumulativeMeters).

(function (global) {
    'use strict';

    // FIT course_point type codes.
    const CP = {
        GENERIC: 0, SUMMIT: 1, LEFT: 6, RIGHT: 7, STRAIGHT: 8,
        LEFT_FORK: 16, RIGHT_FORK: 17, MIDDLE_FORK: 18,
        SLIGHT_LEFT: 19, SHARP_LEFT: 20, SLIGHT_RIGHT: 21, SHARP_RIGHT: 22,
        U_TURN: 23
    };

    function osrmStepToType(step) {
        if (!step || !step.maneuver) return CP.GENERIC;
        const { type = '', modifier = '' } = step.maneuver;
        if (type === 'depart' || type === 'arrive') return null;
        if (type === 'fork') {
            if (modifier.includes('right')) return CP.RIGHT_FORK;
            if (modifier.includes('left'))  return CP.LEFT_FORK;
            return CP.MIDDLE_FORK;
        }
        switch (modifier) {
            case 'uturn':         return CP.U_TURN;
            case 'sharp right':   return CP.SHARP_RIGHT;
            case 'right':         return CP.RIGHT;
            case 'slight right':  return CP.SLIGHT_RIGHT;
            case 'straight':      return CP.STRAIGHT;
            case 'slight left':   return CP.SLIGHT_LEFT;
            case 'left':          return CP.LEFT;
            case 'sharp left':    return CP.SHARP_LEFT;
            default:              return CP.GENERIC;
        }
    }

    // The vertex a maneuver happens at. A leg can pass one corner several times, each
    // time with a vertex at the same coordinates; of those this is the one closest to
    // the distance the steps before it cover.
    function maneuverIndex(coords, walkedTo, [lng, lat], walkedM) {
        const away = coords.map((c) => globalThis.haversineM(c[0], c[1], lat, lng));
        const nearest = away.reduce((min, d) => Math.min(min, d), Infinity);
        let best = -1;
        for (let i = 0; i < coords.length; i++) {
            if (away[i] > nearest) continue;
            if (best < 0 || Math.abs(walkedTo[i] - walkedM) < Math.abs(walkedTo[best] - walkedM)) best = i;
        }
        return best;
    }

    // coords and steps are those of one leg; startIndex is where that leg begins in the
    // exported course, which joins the outbound and return legs.
    function osrmStepsToCoursePoints(coords, steps, startIndex = 0) {
        if (!steps || !steps.length || !coords || !coords.length) return [];
        const walkedTo = globalThis.cumulativeMeters(coords);
        const out = [];
        let walkedM = 0;
        for (const step of steps) {
            const loc = step.maneuver && step.maneuver.location;
            if (loc) {
                const index = maneuverIndex(coords, walkedTo, loc, walkedM);
                const type = osrmStepToType(step);
                if (type !== null) {
                    out.push({ index: startIndex + index, type, name: (step.name || '').slice(0, 15) });
                }
                // Measured from the vertex just found, so OSRM's and our own distances
                // cannot drift apart over a long leg.
                walkedM = walkedTo[index];
            }
            walkedM += step.distance || 0;
        }
        return out;
    }

    global.FitCoursePoints = { osrmStepsToCoursePoints, CP, _internals: { osrmStepToType } };
})(typeof window !== 'undefined' ? window : globalThis);
