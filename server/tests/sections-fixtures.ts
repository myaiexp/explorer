// Request bodies shared by the sections*.test.ts files.

import { makeVisit } from './helpers.js';

export const visitPayload = (id: string, distance = 5) => ({ ...makeVisit(id), distance });
