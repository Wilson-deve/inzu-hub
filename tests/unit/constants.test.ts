import { describe, expect, it } from 'vitest';
import {
  AMENITIES,
  BOUNDS,
  DISTRICTS,
  isWithinRwandaBounds,
} from '../../src/shared/constants/rwanda.js';

describe('shared/constants/rwanda', () => {
  it('exports all 30 Rwandan districts with no duplicates', () => {
    expect(DISTRICTS).toHaveLength(30);
    expect(new Set(DISTRICTS).size).toBe(30);
  });

  it('defines valid geographic bounds for Rwanda', () => {
    expect(BOUNDS).toEqual({
      minLat: -2.9,
      maxLat: -1.0,
      minLng: 28.8,
      maxLng: 30.9,
    });

    // Kigali Convention Centre (-1.9546, 30.0897) & Rubavu Lake Kivu (-1.7068, 29.2562)
    expect(isWithinRwandaBounds(-1.9546, 30.0897)).toBe(true);
    expect(isWithinRwandaBounds(-1.7068, 29.2562)).toBe(true);

    // Swapped coordinates (lat=30.08, lng=-1.95) must fail
    expect(isWithinRwandaBounds(30.0897, -1.9546)).toBe(false);
  });

  it('exports unique standard amenities', () => {
    expect(AMENITIES).toHaveLength(12);
    expect(new Set(AMENITIES).size).toBe(12);
  });
});
