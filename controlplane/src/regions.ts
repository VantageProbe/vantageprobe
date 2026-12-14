/**
 * Where agents are. A cloud provider's region is a city (or near one), so an agent that reports
 * "aws eu-central-1" can be placed on the map without anyone typing
 * coordinates. Coordinates are to the nearest city, which is as precise as a region is. Anywhere
 * else (a data centre, an office, a home lab) is placed by choosing a
 * city or typing latitude and longitude on the agent.
 */
export interface Place {
  city: string;
  lat: number;
  lon: number;
}

const P = (city: string, lat: number, lon: number): Place => ({ city, lat, lon });
const C = {
  ashburn: P('Ashburn, Virginia', 39.04, -77.49),
  columbus: P('Columbus, Ohio', 39.96, -83.0),
  sanFrancisco: P('San Francisco', 37.77, -122.42),
  portland: P('Portland, Oregon', 45.52, -122.68),
  montreal: P('Montréal', 45.5, -73.57),
  toronto: P('Toronto', 43.65, -79.38),
  calgary: P('Calgary', 51.05, -114.07),
  saoPaulo: P('São Paulo', -23.55, -46.63),
  santiago: P('Santiago', -33.45, -70.67),
  dublin: P('Dublin', 53.35, -6.26),
  london: P('London', 51.51, -0.13),
  paris: P('Paris', 48.86, 2.35),
  frankfurt: P('Frankfurt', 50.11, 8.68),
  zurich: P('Zurich', 47.38, 8.54),
  stockholm: P('Stockholm', 59.33, 18.07),
  milan: P('Milan', 45.46, 9.19),
  madrid: P('Madrid', 40.42, -3.7),
  warsaw: P('Warsaw', 52.23, 21.01),
  amsterdam: P('Amsterdam', 52.37, 4.9),
  helsinki: P('Helsinki', 60.17, 24.94),
  oslo: P('Oslo', 59.91, 10.75),
  bahrain: P('Manama', 26.23, 50.59),
  dubai: P('Dubai', 25.2, 55.27),
  doha: P('Doha', 25.29, 51.53),
  telAviv: P('Tel Aviv', 32.09, 34.78),
  capeTown: P('Cape Town', -33.92, 18.42),
  johannesburg: P('Johannesburg', -26.2, 28.05),
  mumbai: P('Mumbai', 19.08, 72.88),
  hyderabad: P('Hyderabad', 17.39, 78.49),
  delhi: P('Delhi', 28.61, 77.21),
  chennai: P('Chennai', 13.08, 80.27),
  pune: P('Pune', 18.52, 73.86),
  bangalore: P('Bangalore', 12.97, 77.59),
  singapore: P('Singapore', 1.35, 103.82),
  jakarta: P('Jakarta', -6.21, 106.85),
  hongKong: P('Hong Kong', 22.32, 114.17),
  tokyo: P('Tokyo', 35.68, 139.65),
  osaka: P('Osaka', 34.69, 135.5),
  seoul: P('Seoul', 37.57, 126.98),
  taipei: P('Taiwan', 24.07, 120.54),
  sydney: P('Sydney', -33.87, 151.21),
  melbourne: P('Melbourne', -37.81, 144.96),
  losAngeles: P('Los Angeles', 34.05, -118.24),
  dallas: P('Dallas', 32.78, -96.8),
  councilBluffs: P('Council Bluffs, Iowa', 41.26, -95.86),
  southCarolina: P('South Carolina', 33.2, -80.01),
  theDalles: P('The Dalles, Oregon', 45.59, -121.18),
  saltLake: P('Salt Lake City', 40.76, -111.89),
  lasVegas: P('Las Vegas', 36.17, -115.14),
  phoenix: P('Phoenix', 33.45, -112.07),
  newYork: P('New York', 40.71, -74.01),
  atlanta: P('Atlanta', 33.75, -84.39),
  chicago: P('Chicago', 41.88, -87.63),
  sanAntonio: P('San Antonio', 29.42, -98.49),
  quebec: P('Québec', 46.81, -71.21),
  cardiff: P('Cardiff', 51.48, -3.18),
  belgium: P('St. Ghislain, Belgium', 50.45, 3.82),
  eemshaven: P('Eemshaven, Netherlands', 53.44, 6.84),
  hamina: P('Hamina, Finland', 60.57, 27.2),
  turin: P('Turin', 45.07, 7.69),
  gavle: P('Gävle', 60.67, 17.14),
  falkenstein: P('Falkenstein', 50.48, 12.37),
  nuremberg: P('Nuremberg', 49.45, 11.08),
  hillsboro: P('Hillsboro, Oregon', 45.52, -122.99),
  washington: P('Washington State', 47.23, -119.85),
  dammam: P('Dammam', 26.43, 50.1),
};

/** Provider -> region -> place. The provider names are what the agent reports (see agent/cloudmeta.go). */
export const CLOUD_REGIONS: Record<string, Record<string, Place>> = {
  aws: {
    'us-east-1': C.ashburn,
    'us-east-2': C.columbus,
    'us-west-1': C.sanFrancisco,
    'us-west-2': C.portland,
    'ca-central-1': C.montreal,
    'ca-west-1': C.calgary,
    'sa-east-1': C.saoPaulo,
    'eu-west-1': C.dublin,
    'eu-west-2': C.london,
    'eu-west-3': C.paris,
    'eu-central-1': C.frankfurt,
    'eu-central-2': C.zurich,
    'eu-north-1': C.stockholm,
    'eu-south-1': C.milan,
    'eu-south-2': P('Zaragoza', 41.65, -0.89),
    'me-south-1': C.bahrain,
    'me-central-1': C.dubai,
    'il-central-1': C.telAviv,
    'af-south-1': C.capeTown,
    'ap-south-1': C.mumbai,
    'ap-south-2': C.hyderabad,
    'ap-southeast-1': C.singapore,
    'ap-southeast-2': C.sydney,
    'ap-southeast-3': C.jakarta,
    'ap-southeast-4': C.melbourne,
    'ap-northeast-1': C.tokyo,
    'ap-northeast-2': C.seoul,
    'ap-northeast-3': C.osaka,
    'ap-east-1': C.hongKong,
  },
  gcp: {
    'us-central1': C.councilBluffs,
    'us-east1': C.southCarolina,
    'us-east4': C.ashburn,
    'us-east5': C.columbus,
    'us-south1': C.dallas,
    'us-west1': C.theDalles,
    'us-west2': C.losAngeles,
    'us-west3': C.saltLake,
    'us-west4': C.lasVegas,
    'northamerica-northeast1': C.montreal,
    'northamerica-northeast2': C.toronto,
    'southamerica-east1': C.saoPaulo,
    'southamerica-west1': C.santiago,
    'europe-west1': C.belgium,
    'europe-west2': C.london,
    'europe-west3': C.frankfurt,
    'europe-west4': C.eemshaven,
    'europe-west6': C.zurich,
    'europe-west8': C.milan,
    'europe-west9': C.paris,
    'europe-west12': C.turin,
    'europe-north1': C.hamina,
    'europe-southwest1': C.madrid,
    'europe-central2': C.warsaw,
    'me-west1': C.telAviv,
    'me-central1': C.doha,
    'me-central2': C.dammam,
    'asia-east1': C.taipei,
    'asia-east2': C.hongKong,
    'asia-northeast1': C.tokyo,
    'asia-northeast2': C.osaka,
    'asia-northeast3': C.seoul,
    'asia-south1': C.mumbai,
    'asia-south2': C.delhi,
    'asia-southeast1': C.singapore,
    'asia-southeast2': C.jakarta,
    'australia-southeast1': C.sydney,
    'australia-southeast2': C.melbourne,
    'africa-south1': C.johannesburg,
  },
  azure: {
    eastus: P('Virginia', 37.43, -78.66),
    eastus2: P('Virginia', 37.43, -78.66),
    centralus: P('Iowa', 41.59, -93.62),
    northcentralus: C.chicago,
    southcentralus: C.sanAntonio,
    westus: C.sanFrancisco,
    westus2: C.washington,
    westus3: C.phoenix,
    canadacentral: C.toronto,
    canadaeast: C.quebec,
    brazilsouth: C.saoPaulo,
    northeurope: C.dublin,
    westeurope: C.amsterdam,
    uksouth: C.london,
    ukwest: C.cardiff,
    francecentral: C.paris,
    germanywestcentral: C.frankfurt,
    switzerlandnorth: C.zurich,
    norwayeast: C.oslo,
    swedencentral: C.gavle,
    italynorth: C.milan,
    polandcentral: C.warsaw,
    uaenorth: C.dubai,
    qatarcentral: C.doha,
    israelcentral: C.telAviv,
    southafricanorth: C.johannesburg,
    centralindia: C.pune,
    southindia: C.chennai,
    westindia: C.mumbai,
    eastasia: C.hongKong,
    southeastasia: C.singapore,
    japaneast: C.tokyo,
    japanwest: C.osaka,
    koreacentral: C.seoul,
    australiaeast: C.sydney,
    australiasoutheast: C.melbourne,
  },
  digitalocean: {
    nyc1: C.newYork,
    nyc2: C.newYork,
    nyc3: C.newYork,
    sfo1: C.sanFrancisco,
    sfo2: C.sanFrancisco,
    sfo3: C.sanFrancisco,
    tor1: C.toronto,
    ams2: C.amsterdam,
    ams3: C.amsterdam,
    lon1: C.london,
    fra1: C.frankfurt,
    blr1: C.bangalore,
    sgp1: C.singapore,
    syd1: C.sydney,
    atl1: C.atlanta,
  },
  hetzner: {
    fsn1: C.falkenstein,
    nbg1: C.nuremberg,
    hel1: C.helsinki,
    ash: C.ashburn,
    hil: C.hillsboro,
    sin: C.singapore,
  },
};

export const PROVIDER_NAMES: Record<string, string> = {
  aws: 'AWS',
  gcp: 'Google Cloud',
  azure: 'Azure',
  digitalocean: 'DigitalOcean',
  hetzner: 'Hetzner',
};

/** The place for a provider and region, or null when the region is not one we know. */
export function locate(
  provider: string | null | undefined,
  region: string | null | undefined,
): Place | null {
  if (!provider || !region) return null;
  return CLOUD_REGIONS[provider.toLowerCase()]?.[region.toLowerCase()] ?? null;
}

/** Cities offered when placing an agent by hand: every city a cloud region is in, plus some that have none. */
export const CITIES: Place[] = (() => {
  const extra = [
    P('Mexico City', 19.43, -99.13),
    P('Bogotá', 4.71, -74.07),
    P('Buenos Aires', -34.6, -58.38),
    P('Lima', -12.05, -77.04),
    P('Denver', 39.74, -104.99),
    P('Seattle', 47.61, -122.33),
    P('Miami', 25.76, -80.19),
    P('Boston', 42.36, -71.06),
    P('Houston', 29.76, -95.37),
    P('Honolulu', 21.31, -157.86),
    P('Anchorage', 61.22, -149.9),
    P('Reykjavik', 64.15, -21.94),
    P('Lisbon', 38.72, -9.14),
    P('Vienna', 48.21, 16.37),
    P('Prague', 50.08, 14.44),
    P('Copenhagen', 55.68, 12.57),
    P('Berlin', 52.52, 13.4),
    P('Rome', 41.9, 12.5),
    P('Athens', 37.98, 23.73),
    P('Istanbul', 41.01, 28.98),
    P('Moscow', 55.76, 37.62),
    P('Kyiv', 50.45, 30.52),
    P('Cairo', 30.04, 31.24),
    P('Lagos', 6.52, 3.38),
    P('Nairobi', -1.29, 36.82),
    P('Riyadh', 24.71, 46.68),
    P('Karachi', 24.86, 67.01),
    P('Kolkata', 22.57, 88.36),
    P('Bangkok', 13.76, 100.5),
    P('Manila', 14.6, 120.98),
    P('Beijing', 39.9, 116.41),
    P('Shanghai', 31.23, 121.47),
    P('Perth', -31.95, 115.86),
    P('Auckland', -36.85, 174.76),
    P('London', 51.51, -0.13),
    P('Paris', 48.86, 2.35),
    P('Madrid', 40.42, -3.7),
    P('Barcelona', 41.39, 2.17),
    P('Milan', 45.46, 9.19),
    P('Amsterdam', 52.37, 4.9),
    P('Brussels', 50.85, 4.35),
    P('Zurich', 47.38, 8.54),
    P('Geneva', 46.2, 6.14),
    P('Munich', 48.14, 11.58),
    P('Hamburg', 53.55, 9.99),
    P('Dublin', 53.35, -6.26),
    P('Edinburgh', 55.95, -3.19),
    P('Manchester', 53.48, -2.24),
    P('Oslo', 59.91, 10.75),
    P('Stockholm', 59.33, 18.07),
    P('Helsinki', 60.17, 24.94),
    P('Warsaw', 52.23, 21.01),
    P('Budapest', 47.5, 19.04),
    P('Bucharest', 44.43, 26.1),
    P('Sofia', 42.7, 23.32),
    P('Belgrade', 44.79, 20.45),
    P('Zagreb', 45.81, 15.98),
    P('Tallinn', 59.44, 24.75),
    P('Riga', 56.95, 24.11),
    P('Vilnius', 54.69, 25.28),
    P('Tel Aviv', 32.08, 34.78),
    P('Jerusalem', 31.77, 35.21),
    P('Abu Dhabi', 24.45, 54.38),
    P('Doha', 25.29, 51.53),
    P('Kuwait City', 29.38, 47.99),
    P('Tehran', 35.69, 51.39),
    P('Baghdad', 33.31, 44.36),
    P('Tashkent', 41.3, 69.24),
    P('Almaty', 43.24, 76.89),
    P('Dhaka', 23.81, 90.41),
    P('Colombo', 6.93, 79.85),
    P('Kathmandu', 27.72, 85.32),
    P('Hanoi', 21.03, 105.85),
    P('Ho Chi Minh City', 10.82, 106.63),
    P('Kuala Lumpur', 3.14, 101.69),
    P('Jakarta', -6.21, 106.85),
    P('Taipei', 25.03, 121.57),
    P('Busan', 35.18, 129.08),
    P('Osaka', 34.69, 135.5),
    P('Nagoya', 35.18, 136.91),
    P('Hong Kong', 22.32, 114.17),
    P('Shenzhen', 22.54, 114.06),
    P('Guangzhou', 23.13, 113.26),
    P('Chengdu', 30.57, 104.07),
    P('Brisbane', -27.47, 153.03),
    P('Melbourne', -37.81, 144.96),
    P('Adelaide', -34.93, 138.6),
    P('Canberra', -35.28, 149.13),
    P('Wellington', -41.29, 174.78),
    P('Christchurch', -43.53, 172.64),
    P('Johannesburg', -26.2, 28.05),
    P('Cape Town', -33.92, 18.42),
    P('Casablanca', 33.57, -7.59),
    P('Accra', 5.6, -0.19),
    P('Addis Ababa', 9.03, 38.74),
    P('Dar es Salaam', -6.79, 39.21),
    P('Luanda', -8.84, 13.23),
    P('Algiers', 36.75, 3.06),
    P('Tunis', 36.81, 10.18),
    P('New York', 40.71, -74.01),
    P('Los Angeles', 34.05, -118.24),
    P('Chicago', 41.88, -87.63),
    P('Dallas', 32.78, -96.8),
    P('Atlanta', 33.75, -84.39),
    P('Washington', 38.91, -77.04),
    P('San Francisco', 37.77, -122.42),
    P('San Jose', 37.34, -121.89),
    P('Phoenix', 33.45, -112.07),
    P('Las Vegas', 36.17, -115.14),
    P('Salt Lake City', 40.76, -111.89),
    P('Minneapolis', 44.98, -93.27),
    P('Detroit', 42.33, -83.05),
    P('Philadelphia', 39.95, -75.17),
    P('Charlotte', 35.23, -80.84),
    P('Raleigh', 35.78, -78.64),
    P('Nashville', 36.16, -86.78),
    P('Kansas City', 39.1, -94.58),
    P('St. Louis', 38.63, -90.2),
    P('Portland', 45.52, -122.68),
    P('San Diego', 32.72, -117.16),
    P('Austin', 30.27, -97.74),
    P('Toronto', 43.65, -79.38),
    P('Montréal', 45.5, -73.57),
    P('Vancouver', 49.28, -123.12),
    P('Calgary', 51.05, -114.07),
    P('Ottawa', 45.42, -75.7),
    P('Santiago', -33.45, -70.67),
    P('São Paulo', -23.55, -46.63),
    P('Rio de Janeiro', -22.91, -43.17),
    P('Brasília', -15.79, -47.88),
    P('Montevideo', -34.9, -56.16),
    P('Caracas', 10.48, -66.9),
    P('Quito', -0.18, -78.47),
    P('Panama City', 8.98, -79.52),
    P('San José, Costa Rica', 9.93, -84.08),
    P('Guatemala City', 14.63, -90.51),
    P('Havana', 23.11, -82.37),
    P('Santo Domingo', 18.49, -69.93),
    P('San Juan', 18.47, -66.11),
  ];
  const seen = new Map<string, Place>();
  for (const p of [...Object.values(CLOUD_REGIONS).flatMap((r) => Object.values(r)), ...extra])
    if (!seen.has(p.city)) seen.set(p.city, p);
  return [...seen.values()].sort((a, b) => a.city.localeCompare(b.city));
})();

/** A name for comparing places: no accents, no case, no punctuation or spare spaces ("São Paulo" and "sao paulo" are the same). */
const plain = (t: string) =>
  t
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export const cityByName = (name: string): Place | null => {
  const want = plain(name);
  return want ? (CITIES.find((c) => plain(c.city) === want) ?? null) : null;
};

/**
 * The place a person typed in the one location field: a city ("Frankfurt", "frankfurt, germany", "sao paulo") or coordinates ("50.11, 8.68",
 * "50.11 N 8.68 E"). Returns the place, the way it is named on the map, and how it was understood; or a sentence saying what is wrong.
 * A place given as coordinates is named after the site when there is one, else by its coordinates, so there is nothing more to type.
 */
export function placeFromText(
  text: string,
  site = '',
): { lat: number; lon: number; label: string; from: 'city' | 'coordinates' } | string {
  const t = text.trim();
  if (!t) return 'Type a city, or coordinates like 50.11, 8.68.';
  const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
  const m = new RegExp(`^${num}\\s*°?\\s*([NSns])?\\s*[,;/\\s]\\s*${num}\\s*°?\\s*([EWew])?$`).exec(
    t,
  );
  if (m) {
    let lat = Number(m[1]),
      lon = Number(m[3]);
    if (m[2]?.toUpperCase() === 'S') lat = -Math.abs(lat);
    if (m[4]?.toUpperCase() === 'W') lon = -Math.abs(lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
      return 'Latitude is from -90 to 90 and longitude from -180 to 180.';
    const r = (v: number) => Math.round(v * 1e4) / 1e4;
    return {
      lat: r(lat),
      lon: r(lon),
      label: site.trim() || `${lat.toFixed(1)}, ${lon.toFixed(1)}`,
      from: 'coordinates',
    };
  }
  const exact = cityByName(t) ?? cityByName(t.split(',')[0]);
  if (exact) return { lat: exact.lat, lon: exact.lon, label: exact.city, from: 'city' };
  const start = plain(t.split(',')[0]);
  const near = CITIES.filter((c) => plain(c.city).startsWith(start)).map((c) => c.city);
  if (start.length >= 3 && near.length === 1) {
    const c = cityByName(near[0])!;
    return { lat: c.lat, lon: c.lon, label: c.city, from: 'city' };
  }
  return `"${t}" is not a city we know${near.length ? ` (did you mean ${near.slice(0, 3).join(', ')}?)` : ''}. Pick one from the list, or type coordinates like 50.11, 8.68.`;
}

/** The map's projection: equirectangular, 84°N at the top and 58°S at the bottom (public/worldmap.svg is drawn the same way; see deploy/gen-worldmap.mjs). */
export const MAP_TOP = 84,
  MAP_BOTTOM = -58;
export const mapPosition = (lat: number, lon: number): { x: number; y: number } => ({
  x: Math.round(((lon + 180) / 360) * 10000) / 100,
  y:
    Math.round(
      ((MAP_TOP - Math.max(MAP_BOTTOM, Math.min(MAP_TOP, lat))) / (MAP_TOP - MAP_BOTTOM)) * 10000,
    ) / 100,
});

/** What an agent said about where it is (heartbeat body), cleaned. */
export interface Reported {
  provider: string | null;
  region: string | null;
  place: { lat: number; lon: number; label: string; source: 'detected' | 'declared' } | null;
}

export function readReported(body: unknown): Reported {
  const b = (body ?? {}) as {
    cloud?: { provider?: unknown; region?: unknown };
    location?: { lat?: unknown; lon?: unknown; label?: unknown; text?: unknown };
  };
  const provider =
    typeof b.cloud?.provider === 'string' && /^[a-z][a-z0-9-]{1,20}$/i.test(b.cloud.provider)
      ? b.cloud.provider.toLowerCase()
      : null;
  const region =
    typeof b.cloud?.region === 'string' && /^[a-z0-9][a-z0-9._-]{1,40}$/i.test(b.cloud.region)
      ? b.cloud.region.toLowerCase()
      : null;
  const lat = Number(b.location?.lat),
    lon = Number(b.location?.lon);
  if (
    b.location &&
    b.location.lat !== null &&
    b.location.lat !== '' &&
    b.location.lon !== null &&
    b.location.lon !== '' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  ) {
    const label =
      typeof b.location.label === 'string' && b.location.label.trim()
        ? b.location.label.trim().slice(0, 80)
        : [provider && PROVIDER_NAMES[provider], region].filter(Boolean).join(' ') ||
          `${lat.toFixed(1)}, ${lon.toFixed(1)}`;
    return { provider, region, place: { lat, lon, label, source: 'declared' } };
  }
  // a place named in words ("Berlin"), which the agent cannot turn into coordinates itself
  if (typeof b.location?.text === 'string' && b.location.text.trim()) {
    const p = placeFromText(b.location.text.slice(0, 80));
    if (typeof p !== 'string') {
      const label =
        typeof b.location.label === 'string' && b.location.label.trim()
          ? b.location.label.trim().slice(0, 80)
          : p.label;
      return { provider, region, place: { lat: p.lat, lon: p.lon, label, source: 'declared' } };
    }
  }
  const known = locate(provider, region);
  return {
    provider,
    region,
    place: known ? { lat: known.lat, lon: known.lon, label: known.city, source: 'detected' } : null,
  };
}
