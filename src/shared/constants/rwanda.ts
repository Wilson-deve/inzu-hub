export const DISTRICTS_BY_PROVINCE = {
  Kigali: ['Gasabo', 'Kicukiro', 'Nyarugenge'],
  Southern: [
    'Nyanza',
    'Gisagara',
    'Nyaruguru',
    'Huye',
    'Nyamagabe',
    'Ruhango',
    'Muhanga',
    'Kamonyi',
  ],
  Western: ['Karongi', 'Rutsiro', 'Rubavu', 'Nyabihu', 'Ngororero', 'Rusizi', 'Nyamasheke'],
  Northern: ['Rulindo', 'Gakenke', 'Musanze', 'Burera', 'Gicumbi'],
  Eastern: ['Rwamagana', 'Nyagatare', 'Gatsibo', 'Kayonza', 'Kirehe', 'Ngoma', 'Bugesera'],
} as const;

export const DISTRICTS = [
  ...DISTRICTS_BY_PROVINCE.Kigali,
  ...DISTRICTS_BY_PROVINCE.Southern,
  ...DISTRICTS_BY_PROVINCE.Western,
  ...DISTRICTS_BY_PROVINCE.Northern,
  ...DISTRICTS_BY_PROVINCE.Eastern,
] as const;

export type District = (typeof DISTRICTS)[number];

/**
 * Geographic bounding box covering Rwanda:
 * - Real extreme points: lat -2.8397 to -1.0475, lng 28.8617 to 30.8992
 * - Validation bounds (with clean buffer): lat -2.9 to -1.0, lng 28.8 to 30.9
 */
export const BOUNDS = {
  minLat: -2.9,
  maxLat: -1.0,
  minLng: 28.8,
  maxLng: 30.9,
} as const;

export const AMENITIES = [
  'water',
  'electricity',
  'parking',
  'security',
  'internet',
  'furnished',
  'garden',
  'balcony',
  'borehole',
  'solar_water_heater',
  'gated_compound',
  'generator',
] as const;

export type Amenity = (typeof AMENITIES)[number];

export function isWithinRwandaBounds(lat: number, lng: number): boolean {
  return (
    lat >= BOUNDS.minLat && lat <= BOUNDS.maxLat && lng >= BOUNDS.minLng && lng <= BOUNDS.maxLng
  );
}
