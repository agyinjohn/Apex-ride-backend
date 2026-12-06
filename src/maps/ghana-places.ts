// Well-known places, searched when no Google Maps key is set (or Google is unreachable).
// Name first, then the area. Coordinates are the main entrance or centre, to about 100 m.
export type LocalPlace = { name: string; area: string; lat: number; lng: number; aliases?: string[] };

export const GHANA_PLACES: LocalPlace[] = [
  // Accra: transport
  { name: 'Kotoka International Airport', area: 'Airport, Accra', lat: 5.6052, lng: -0.1668, aliases: ['KIA', 'airport'] },
  { name: 'Kotoka Airport Terminal 3', area: 'Airport, Accra', lat: 5.6031, lng: -0.1705, aliases: ['T3', 'terminal 3'] },
  { name: 'Circle (Kwame Nkrumah Interchange)', area: 'Accra', lat: 5.5700, lng: -0.2170, aliases: ['Kwame Nkrumah Circle'] },
  { name: 'Tema Station', area: 'Accra Central', lat: 5.5485, lng: -0.2065 },
  { name: 'Kaneshie Station', area: 'Kaneshie, Accra', lat: 5.5660, lng: -0.2370 },
  { name: 'Madina Zongo Junction', area: 'Madina, Accra', lat: 5.6745, lng: -0.1705 },
  { name: 'Kasoa Toll Booth', area: 'Kasoa', lat: 5.5290, lng: -0.3880, aliases: ['Kasoa tollbooth'] },
  { name: 'Tetteh Quarshie Interchange', area: 'Accra', lat: 5.6150, lng: -0.1810, aliases: ['Tetteh Quarshie'] },
  { name: 'Achimota Interchange', area: 'Achimota, Accra', lat: 5.6150, lng: -0.2290 },

  // Accra: shopping and markets
  { name: 'Accra Mall', area: 'Spintex Road, Accra', lat: 5.6214, lng: -0.1737 },
  { name: 'Achimota Retail Centre', area: 'Achimota, Accra', lat: 5.6219, lng: -0.2273, aliases: ['Achimota Mall'] },
  { name: 'West Hills Mall', area: 'Weija, Accra', lat: 5.5655, lng: -0.3266 },
  { name: 'Junction Mall', area: 'Nungua, Accra', lat: 5.6055, lng: -0.0750 },
  { name: 'Marina Mall', area: 'Airport City, Accra', lat: 5.6040, lng: -0.1800 },
  { name: 'Palace Mall', area: 'Spintex Road, Accra', lat: 5.6330, lng: -0.1240 },
  { name: 'Makola Market', area: 'Accra Central', lat: 5.5495, lng: -0.2087 },
  { name: 'Kaneshie Market', area: 'Kaneshie, Accra', lat: 5.5650, lng: -0.2380 },
  { name: 'Madina Market', area: 'Madina, Accra', lat: 5.6697, lng: -0.1658 },
  { name: 'Agbogbloshie Market', area: 'Accra Central', lat: 5.5480, lng: -0.2210 },
  { name: 'Oxford Street', area: 'Osu, Accra', lat: 5.5560, lng: -0.1822, aliases: ['Osu'] },

  // Accra: health, education, government
  { name: 'Korle Bu Teaching Hospital', area: 'Korle Bu, Accra', lat: 5.5367, lng: -0.2266, aliases: ['Korle Bu'] },
  { name: '37 Military Hospital', area: 'Accra', lat: 5.5870, lng: -0.1840, aliases: ['37'] },
  { name: 'Ridge Hospital (Greater Accra Regional Hospital)', area: 'Ridge, Accra', lat: 5.5630, lng: -0.1990 },
  { name: 'University of Ghana', area: 'Legon, Accra', lat: 5.6508, lng: -0.1870, aliases: ['Legon', 'UG'] },
  { name: 'University of Professional Studies (UPSA)', area: 'East Legon, Accra', lat: 5.6620, lng: -0.1670, aliases: ['UPSA'] },
  { name: 'Ghana Institute of Management and Public Administration (GIMPA)', area: 'Achimota, Accra', lat: 5.6380, lng: -0.2170, aliases: ['GIMPA'] },
  { name: 'Accra Technical University', area: 'Barnes Road, Accra', lat: 5.5580, lng: -0.2070 },
  { name: 'Jubilee House', area: 'Accra', lat: 5.5790, lng: -0.1880, aliases: ['Flagstaff House', 'presidency'] },
  { name: 'Ministries', area: 'Accra', lat: 5.5520, lng: -0.1960 },

  // Accra: leisure and landmarks
  { name: 'Kwame Nkrumah Memorial Park', area: 'Accra Central', lat: 5.5444, lng: -0.2041 },
  { name: 'Independence Square (Black Star Square)', area: 'Accra', lat: 5.5480, lng: -0.1920, aliases: ['Black Star Square'] },
  { name: 'Accra Sports Stadium', area: 'Osu, Accra', lat: 5.5517, lng: -0.1975, aliases: ['Ohene Djan Stadium'] },
  { name: 'National Theatre', area: 'Accra', lat: 5.5580, lng: -0.1950 },
  { name: 'Labadi Beach', area: 'La, Accra', lat: 5.5600, lng: -0.1490, aliases: ['La Pleasure Beach'] },
  { name: 'Jamestown Lighthouse', area: 'Jamestown, Accra', lat: 5.5330, lng: -0.2120, aliases: ['Jamestown'] },
  { name: 'Accra International Conference Centre', area: 'Accra', lat: 5.5590, lng: -0.1930, aliases: ['AICC'] },
  { name: 'Silver Star Tower', area: 'Airport City, Accra', lat: 5.6020, lng: -0.1820 },
  { name: 'A&C Mall', area: 'East Legon, Accra', lat: 5.6340, lng: -0.1570 },
  { name: 'East Legon (American House)', area: 'East Legon, Accra', lat: 5.6370, lng: -0.1600, aliases: ['American House'] },
  { name: 'Spintex Road (Coca-Cola Roundabout)', area: 'Spintex, Accra', lat: 5.6260, lng: -0.1280, aliases: ['Coca Cola roundabout'] },
  { name: 'Dansoman Last Stop', area: 'Dansoman, Accra', lat: 5.5420, lng: -0.2700, aliases: ['Dansoman'] },
  { name: 'Lapaz', area: 'Accra', lat: 5.6070, lng: -0.2510, aliases: ['Abeka Lapaz'] },
  { name: 'Adenta Barrier', area: 'Adenta, Accra', lat: 5.7070, lng: -0.1650, aliases: ['Adenta'] },
  { name: 'Teshie Nungua', area: 'Teshie, Accra', lat: 5.5900, lng: -0.1000, aliases: ['Teshie'] },
  { name: 'Cantonments', area: 'Accra', lat: 5.5800, lng: -0.1700 },
  { name: 'Airport Residential Area', area: 'Accra', lat: 5.6000, lng: -0.1750 },
  { name: 'Dzorwulu', area: 'Accra', lat: 5.6100, lng: -0.2000 },

  // Tema
  { name: 'Tema Community 1', area: 'Tema', lat: 5.6698, lng: -0.0166 },
  { name: 'Tema Harbour', area: 'Tema', lat: 5.6380, lng: -0.0080, aliases: ['Tema Port'] },
  { name: 'Tema General Hospital', area: 'Tema', lat: 5.6680, lng: -0.0060 },

  // Other cities
  { name: 'Kejetia Market', area: 'Kumasi', lat: 6.6970, lng: -1.6230, aliases: ['Kejetia'] },
  { name: 'Kumasi City Mall', area: 'Kumasi', lat: 6.6730, lng: -1.6050 },
  { name: 'KNUST', area: 'Kumasi', lat: 6.6750, lng: -1.5720, aliases: ['Kwame Nkrumah University of Science and Technology'] },
  { name: 'Komfo Anokye Teaching Hospital', area: 'Kumasi', lat: 6.6970, lng: -1.6300, aliases: ['Komfo Anokye'] },
  { name: 'Kumasi Airport', area: 'Kumasi', lat: 6.7140, lng: -1.5910 },
  { name: 'Takoradi Market Circle', area: 'Takoradi', lat: 4.8960, lng: -1.7560, aliases: ['Market Circle'] },
  { name: 'Cape Coast Castle', area: 'Cape Coast', lat: 5.1030, lng: -1.2410 },
  { name: 'University of Cape Coast', area: 'Cape Coast', lat: 5.1150, lng: -1.2900, aliases: ['UCC'] },
];
