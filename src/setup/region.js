// Where the team's Convex project lives. It can't be moved later, so setup picks the closest of Convex's four regions
// from the owner's time zone, and says so out loud. Convex has no region in Asia: India and the Gulf go to Europe,
// East and Southeast Asia and Oceania to Sydney.

export const REGIONS = {
  'aws-us-east-1': 'US East (Virginia)',
  'aws-eu-west-1': 'Europe (Ireland)',
  'aws-ca-central-1': 'Canada (Montreal)',
  'aws-ap-southeast-2': 'Australia (Sydney)',
};

const CANADA =
  /^America\/(Toronto|Montreal|Vancouver|Edmonton|Winnipeg|Halifax|Regina|St_Johns|Moncton|Glace_Bay|Goose_Bay|Whitehorse|Yellowknife|Iqaluit|Dawson|Dawson_Creek|Creston|Fort_Nelson|Swift_Current|Rankin_Inlet|Resolute|Cambridge_Bay|Inuvik|Atikokan|Blanc-Sablon|Nipigon|Thunder_Bay|Rainy_River|Pangnirtung)$|^Canada\//;
const EAST_ASIA =
  /^Asia\/(Tokyo|Seoul|Pyongyang|Shanghai|Chongqing|Harbin|Hong_Kong|Macau|Taipei|Manila|Singapore|Kuala_Lumpur|Kuching|Jakarta|Makassar|Jayapura|Pontianak|Bangkok|Ho_Chi_Minh|Saigon|Hanoi|Phnom_Penh|Vientiane|Yangon|Rangoon|Brunei|Dili|Ulaanbaatar|Choibalsan|Hovd|Vladivostok|Magadan|Sakhalin|Kamchatka|Anadyr|Srednekolymsk|Ust-Nera|Yakutsk|Khandyga|Chita|Irkutsk|Krasnoyarsk)$/;

// Older names some systems still report, said the way people know them.
const NEWER = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Europe/Kiev': 'Europe/Kyiv',
};

/** The region for a time zone, and why. */
export function regionFor(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  const tz = NEWER[String(timeZone)] ?? String(timeZone);
  let region = 'aws-us-east-1';
  if (CANADA.test(tz)) region = 'aws-ca-central-1';
  else if (/^(America|US|Brazil|Chile|Mexico)\//.test(tz) || /^Pacific\/(Honolulu|Galapagos|Easter)$/.test(tz))
    region = 'aws-us-east-1';
  else if (
    /^(Europe|Africa|Atlantic)\//.test(tz) ||
    /^(GB|Eire|Portugal|Iceland|Poland|Turkey|Israel|Egypt|Libya|Iran)$/.test(tz)
  )
    region = 'aws-eu-west-1';
  else if (
    /^(Australia|Antarctica)\//.test(tz) ||
    /^(Pacific|NZ)/.test(tz) ||
    EAST_ASIA.test(tz) ||
    /^(Japan|ROK|ROC|PRC|Singapore|Hongkong)$/.test(tz)
  )
    region = 'aws-ap-southeast-2';
  else if (/^(Asia|Indian)\//.test(tz)) region = 'aws-eu-west-1'; // India, Pakistan, the Gulf, Central Asia
  return { region, name: REGIONS[region], timeZone: tz };
}
