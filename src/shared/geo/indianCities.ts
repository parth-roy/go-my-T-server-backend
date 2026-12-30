export interface CityCoordEntry {
  lat: number;
  lng: number;
  aliases: string[];
}

export const BARRACKPORE_LAT = 22.7667;
export const BARRACKPORE_LNG = 88.3667;

const INDIAN_CITY_COORDS: CityCoordEntry[] = [
  // West Bengal
  { lat: 22.7667, lng: 88.3667, aliases: ['barrackpore', 'barasat', 'madhyamgram', 'titagarh', 'panihati', 'north 24 parganas', 'khardah'] },
  { lat: 22.5726, lng: 88.3639, aliases: ['kolkata', 'howrah', 'calcutta', 'salt lake', 'new town', 'park street', 'rajarhat', 'behala', 'dumdum'] },
  { lat: 22.0667, lng: 88.0698, aliases: ['haldia', 'purba medinipur', 'ranichak'] },
  { lat: 26.7271, lng: 88.3953, aliases: ['siliguri', 'jalpaiguri', 'darjeeling'] },
  { lat: 23.5204, lng: 87.3119, aliases: ['durgapur', 'asansol', 'raniganj'] },
  { lat: 23.2324, lng: 87.8615, aliases: ['bardhaman', 'burdwan'] },
  { lat: 22.3460, lng: 87.2320, aliases: ['kharagpur', 'midnapore'] },

  // Karnataka
  { lat: 12.9716, lng: 77.5946, aliases: ['bengaluru', 'bangalore', 'benglor', 'bellandur', 'koramangala', 'indiranagar', 'whitefield', 'electronic city', 'hsr layout', 'marathahalli', 'yelahanka', 'peenya', 'karnataka'] },
  { lat: 12.2958, lng: 76.6394, aliases: ['mysuru', 'mysore'] },
  { lat: 12.9141, lng: 74.8560, aliases: ['mangaluru', 'mangalore'] },
  { lat: 15.3647, lng: 75.1240, aliases: ['hubli', 'hubballi', 'dharwad'] },
  { lat: 15.8497, lng: 74.4977, aliases: ['belagavi', 'belgaum'] },
  { lat: 16.8302, lng: 75.7100, aliases: ['vijayapura', 'bijapur'] },
  { lat: 16.2120, lng: 77.3439, aliases: ['raichur'] },
  { lat: 17.3297, lng: 76.8343, aliases: ['kalaburagi', 'gulbarga'] },

  // Maharashtra
  { lat: 19.0760, lng: 72.8777, aliases: ['mumbai', 'thane', 'navi mumbai', 'bhiwandi', 'kalyan', 'dombivli', 'vasai', 'panvel'] },
  { lat: 18.5204, lng: 73.8567, aliases: ['pune', 'pimpri', 'chinchwad', 'chakan', 'hinjewadi', 'hadapsar'] },
  { lat: 21.1458, lng: 79.0882, aliases: ['nagpur'] },
  { lat: 19.9975, lng: 73.7898, aliases: ['nashik'] },
  { lat: 19.8762, lng: 75.3433, aliases: ['aurangabad', 'chhatrapati sambhajinagar'] },
  { lat: 21.0077, lng: 75.5626, aliases: ['jalgaon', 'bhusawal'] },

  // Andhra Pradesh & Telangana
  { lat: 17.6868, lng: 83.2185, aliases: ['visakhapatnam', 'vizag', 'vishakhapatnam', 'gajuwaka', 'madhurawada'] },
  { lat: 16.3067, lng: 80.4365, aliases: ['guntur', 'tadepalli', 'mangalagiri', 'tenali'] },
  { lat: 16.5062, lng: 80.6480, aliases: ['vijayawada', 'krishna', 'tadepalligudem', 'andhra pradesh'] },
  { lat: 13.5500, lng: 80.0250, aliases: ['sri city', 'sricity', 'tada', 'satyavedu', 'sullurupeta'] },
  { lat: 13.6288, lng: 79.4192, aliases: ['tirupati', 'chittoor'] },
  { lat: 14.4426, lng: 79.9865, aliases: ['nellore'] },
  { lat: 17.3850, lng: 78.4867, aliases: ['hyderabad', 'secunderabad', 'gachibowli', 'madhapur', 'kukatpally', 'telangana'] },
  { lat: 17.9689, lng: 79.5941, aliases: ['warangal'] },

  // Tamil Nadu
  { lat: 13.0827, lng: 80.2707, aliases: ['chennai', 'madras', 'gummidipoondi', 'ambattur', 'sriperumbudur', 'tambaram', 'tamil nadu'] },
  { lat: 11.0168, lng: 76.9558, aliases: ['coimbatore', 'kovai', 'peelamedu', 'tiruppur'] },
  { lat: 9.9252, lng: 78.1198, aliases: ['madurai'] },
  { lat: 11.6643, lng: 78.1460, aliases: ['salem'] },
  { lat: 12.7409, lng: 77.8253, aliases: ['hosur'] },
  { lat: 10.7905, lng: 78.7047, aliases: ['tiruchirappalli', 'trichy'] },

  // Delhi NCR & Haryana & Punjab & UP & Uttarakhand & Rajasthan
  { lat: 28.6139, lng: 77.2090, aliases: ['delhi', 'new delhi', 'noida', 'greater noida', 'gurgaon', 'gurugram', 'ghaziabad', 'faridabad'] },
  { lat: 30.7333, lng: 76.7794, aliases: ['chandigarh', 'panchkula', 'mohali', 'zirakpur'] },
  { lat: 30.3398, lng: 76.3869, aliases: ['patiala', 'rajpura', 'haryana'] },
  { lat: 30.9010, lng: 75.8573, aliases: ['ludhiana', 'punjab'] },
  { lat: 31.3260, lng: 75.5762, aliases: ['jalandhar'] },
  { lat: 31.6340, lng: 74.8723, aliases: ['amritsar'] },
  { lat: 29.4727, lng: 77.7085, aliases: ['muzaffarnagar', 'shamli', 'meerut'] },
  { lat: 26.8467, lng: 80.9462, aliases: ['lucknow', 'kanpur', 'uttar pradesh'] },
  { lat: 25.3176, lng: 82.9739, aliases: ['varanasi', 'prayagraj', 'allahabad'] },
  { lat: 27.1767, lng: 78.0081, aliases: ['agra'] },
  { lat: 26.9124, lng: 75.7873, aliases: ['jaipur', 'rajasthan'] },
  { lat: 26.0216, lng: 76.3502, aliases: ['sawai madhopur'] },
  { lat: 26.2389, lng: 73.0243, aliases: ['jodhpur'] },
  { lat: 24.5854, lng: 73.7125, aliases: ['udaipur'] },

  // Gujarat & MP & Chhattisgarh & Bihar & Jharkhand & Odisha & Assam & Kerala & Goa
  { lat: 23.0225, lng: 72.5714, aliases: ['ahmedabad', 'gandhinagar', 'sanand', 'gujarat'] },
  { lat: 21.1702, lng: 72.8311, aliases: ['surat', 'ankleshwar'] },
  { lat: 21.7051, lng: 72.9959, aliases: ['bharuch', 'dahej'] },
  { lat: 22.3072, lng: 73.1812, aliases: ['vadodara', 'baroda'] },
  { lat: 22.3039, lng: 70.8022, aliases: ['rajkot'] },
  { lat: 22.7196, lng: 75.8577, aliases: ['indore', 'pithampur', 'madhya pradesh'] },
  { lat: 23.2599, lng: 77.4126, aliases: ['bhopal'] },
  { lat: 23.1815, lng: 79.9864, aliases: ['jabalpur'] },
  // Chhattisgarh
  { lat: 21.2514, lng: 81.6296, aliases: ['raipur', 'naya raipur', 'chhattisgarh'] },
  { lat: 22.0797, lng: 82.1391, aliases: ['bilaspur'] },
  { lat: 21.1938, lng: 81.3509, aliases: ['bhilai', 'durg'] },
  { lat: 22.3595, lng: 82.7501, aliases: ['korba'] },
  { lat: 21.0972, lng: 81.0309, aliases: ['rajnandgaon'] },
  { lat: 25.5941, lng: 85.1376, aliases: ['patna', 'bihar'] },
  { lat: 23.3441, lng: 85.3096, aliases: ['ranchi', 'jamshedpur', 'jharkhand'] },
  { lat: 20.2961, lng: 85.8245, aliases: ['bhubaneswar', 'cuttack', 'odisha'] },
  { lat: 26.1445, lng: 91.7362, aliases: ['guwahati', 'assam'] },
  { lat: 9.9312, lng: 76.2673, aliases: ['kochi', 'ernakulam', 'kerala'] },
  { lat: 8.5241, lng: 76.9366, aliases: ['thiruvananthapuram', 'trivandrum'] },
  { lat: 15.2993, lng: 74.1240, aliases: ['goa', 'panaji', 'margao'] },
  { lat: 32.7266, lng: 74.8570, aliases: ['jammu', 'srinagar'] },
];

export function isNearCoord(
  lat1: number | null | undefined,
  lng1: number | null | undefined,
  lat2: number,
  lng2: number,
  epsilon = 0.03,
): boolean {
  if (lat1 == null || lng1 == null || !Number.isFinite(lat1) || !Number.isFinite(lng1)) {
    return false;
  }
  return Math.abs(lat1 - lat2) < epsilon && Math.abs(lng1 - lng2) < epsilon;
}

export function isBarrackporeText(text?: string | null): boolean {
  const normalized = (text || '').toLowerCase();
  return (
    normalized.includes('barrackpore') ||
    normalized.includes('barasat') ||
    normalized.includes('north 24 parganas') ||
    normalized.includes('titagarh') ||
    normalized.includes('panihati') ||
    normalized.includes('khardah')
  );
}

export function isFallbackCoordinate(lat?: number | null, lng?: number | null): boolean {
  if (lat == null || lng == null || (lat === 0 && lng === 0)) return true;
  return (
    isNearCoord(lat, lng, BARRACKPORE_LAT, BARRACKPORE_LNG) ||
    isNearCoord(lat, lng, 22.5726, 88.3639) ||
    isNearCoord(lat, lng, 28.6139, 77.2090)
  );
}

/**
 * Resolves coordinates from Indian city/state/locality text when coordinates are missing or
 * poisoned by the legacy Barrackpore (22.7667, 88.3667) / Kolkata / Delhi fallback.
 */
export function resolveIndianCoordinates(
  locationLat: number | null | undefined,
  locationLng: number | null | undefined,
  addressText: string | null | undefined,
): { lat: number; lng: number } {
  const text = (addressText || '').toLowerCase().trim();
  const hasRealCoords =
    locationLat != null &&
    locationLng != null &&
    Number.isFinite(locationLat) &&
    Number.isFinite(locationLng) &&
    !(locationLat === 0 && locationLng === 0);

  if (text.length > 0) {
    for (const entry of INDIAN_CITY_COORDS) {
      if (entry.aliases.some((alias) => text.includes(alias))) {
        const matchesEntry =
          hasRealCoords && isNearCoord(locationLat, locationLng, entry.lat, entry.lng, 0.15);
        if (!hasRealCoords || (!matchesEntry && isFallbackCoordinate(locationLat, locationLng))) {
          return { lat: entry.lat, lng: entry.lng };
        }
        return { lat: locationLat!, lng: locationLng! };
      }
    }
  }

  if (hasRealCoords) {
    return { lat: locationLat!, lng: locationLng! };
  }

  // Last-resort geographic centroid of India (Nagpur) if no coordinates or text matched
  return { lat: 21.1458, lng: 79.0882 };
}
